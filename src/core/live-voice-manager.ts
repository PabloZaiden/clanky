/**
 * User-owned Live call lifecycle, admission, leases and teardown.
 */

import { createLogger } from "@pablozaiden/webapp/server";
import type { Chat, LiveVoiceCallState, LiveVoiceMode, LiveVoiceSessionResponse } from "@/shared";
import { decodeCollaborationResourceReference } from "@/shared/collaboration-reference";
import type { ControlClientContext } from "@/shared/control-interactions";
import { DomainError, isDomainError } from "../domain/domain-error";
import { requireCurrentUser, runWithCurrentUser } from "../context/user-context";
import { chatEventEmitter } from "./event-emitter";
import { chatManager } from "./chat-manager";
import { preferencesManager } from "./preferences-manager";
import { workspaceManager } from "./workspace-manager";
import { voiceManager } from "./voice-manager";
import { createLiveVoiceSession, type LiveVoiceCredentials } from "./live-voice-provider";
import { LiveVoiceCall } from "./live-voice-call";
import { LiveVoiceMemory } from "./live-voice-memory";
import {
  prepareLiveVoiceChatSession,
  resolveEligibleLiveVoiceChat,
} from "./live-voice-chat-bridge";
import type { LiveVoiceAvailabilityResponse } from "@/contracts/schemas/voice";

const log = createLogger("core:live-voice-manager");
const LEASE_MS = 30_000;
const RETENTION_MS = 10 * 60_000;
const DEFAULT_GLOBAL_LIVE_VOICE_CHAT_NAME = "Live Voice";

interface LiveVoiceSessionOptions {
  sdp: string;
  clientId: string;
  context: ControlClientContext;
  signal: AbortSignal;
  forceGlobal?: boolean;
  forceCreateGlobalChat?: boolean;
}

interface PendingLiveCreation {
  controller: AbortController;
  done: Promise<void>;
}

export class LiveVoiceManager {
  private readonly calls = new Map<string, LiveVoiceCall>();
  private readonly memory = new LiveVoiceMemory();
  private readonly creating = new Map<string, PendingLiveCreation>();
  private readonly slotSeq = new Map<string, number>();
  private nextCreationSeq = 0;
  private readonly globalChatResolutions = new Map<string, Promise<unknown>>();
  private readonly creatingChats = new Set<{ userId: string; chatId: string; deleted: boolean }>();
  private readonly shutdown = new AbortController();
  private readonly attempts = new Map<string, { times: number[]; retryAt: number }>();
  private maintenance?: ReturnType<typeof setInterval>;
  private unsubscribeChatEvents?: () => void;
  private readonly providerSessions = new Map<string, string>();

  private slotKey(userId: string, chatId: string): string {
    return `${userId}:${chatId}`;
  }

  private async serializeGlobalChatResolution<T>(owner: string, run: () => Promise<T>): Promise<T> {
    const prior = this.globalChatResolutions.get(owner);
    const next = (prior ? prior.catch(() => {}) : Promise.resolve()).then(run);
    const marker = next.then(() => {}, () => {});
    this.globalChatResolutions.set(owner, marker);
    try {
      return await next;
    } finally {
      if (this.globalChatResolutions.get(owner) === marker) {
        this.globalChatResolutions.delete(owner);
      }
    }
  }

  private async supersedeChatCalls(owner: string, chatId: string, signal: AbortSignal): Promise<void> {
    const existingCalls = [...this.calls.values()].filter((existing) =>
      existing.scope.user.id === owner
      && existing.state.chatId === chatId
      && !["closed", "failed"].includes(existing.state.status),
    );
    if (existingCalls.length === 0) return;
    await Promise.all(existingCalls.map((existing) =>
      this.close(existing.scope.id, existing.scope.clientId).catch(() => {}),
    ));
    if (signal.aborted) {
      throw new DomainError("voice_provider_unreachable", "Live session creation was cancelled.");
    }
  }

  private ensureChatDeletionListener(): void {
    if (this.unsubscribeChatEvents) return;
    this.unsubscribeChatEvents = chatEventEmitter.subscribe((event, context) => {
      if (event.type !== "chat.deleted" || !context.userId) return;
      this.memory.deleteChat(context.userId, event.chatId);
      this.slotSeq.delete(this.slotKey(context.userId, event.chatId));
      for (const call of this.calls.values()) {
        if (call.scope.user.id === context.userId && call.state.chatId === event.chatId) {
          call.chatDeleted = true;
        }
      }
      for (const pending of this.creatingChats) {
        if (pending.userId === context.userId && pending.chatId === event.chatId) {
          pending.deleted = true;
        }
      }
    });
  }

  getAvailability(): LiveVoiceAvailabilityResponse {
    return { supported: true };
  }

  private async syncGlobalLiveVoiceChatModel(chat: Chat): Promise<Chat> {
    if (!chat.config.liveVoiceGlobal || !chat.config.workspaceId) return chat;
    const quickChat = await preferencesManager.getQuickChatSettings();
    if (
      quickChat.workspaceId !== chat.config.workspaceId
      || !quickChat.model?.providerID
      || !quickChat.model?.modelID
    ) {
      return chat;
    }
    const modelMismatch =
      chat.config.model.providerID !== quickChat.model.providerID
      || chat.config.model.modelID !== quickChat.model.modelID
      || (chat.config.model.variant ?? "") !== (quickChat.model.variant ?? "");
    if (!modelMismatch) return chat;
    const updated = await chatManager.updateChat(chat.config.id, {
      model: quickChat.model,
    });
    return updated ?? chat;
  }

  private async resolveOrCreateGlobalLiveVoiceChat(options?: { forceCreate?: boolean }): Promise<Chat> {
    const quickChat = await preferencesManager.getQuickChatSettings();
    if (!quickChat.workspaceId) {
      throw new DomainError(
        "voice_live_quick_chat_required",
        "Choose a Quick Chat workspace in Settings before starting Live Voice outside a chat.",
      );
    }
    if (decodeCollaborationResourceReference(quickChat.workspaceId)) {
      throw new DomainError(
        "voice_live_quick_chat_required",
        "General Live Voice requires a local Quick Chat workspace. Choose a local workspace in Settings.",
      );
    }
    if (!quickChat.model?.providerID || !quickChat.model?.modelID) {
      throw new DomainError(
        "voice_live_quick_chat_required",
        "Choose a Quick Chat model in Settings before starting Live Voice outside a chat.",
      );
    }
    const workspace = await workspaceManager.getWorkspace(quickChat.workspaceId);
    if (!workspace || workspace.archived) {
      throw new DomainError(
        "voice_live_quick_chat_required",
        "The configured Quick Chat workspace is unavailable. Choose a workspace in Settings.",
      );
    }
    if (workspace.access === "read") {
      throw new DomainError(
        "voice_live_quick_chat_required",
        "The configured Quick Chat workspace is read-only. Choose a writable workspace in Settings.",
      );
    }

    if (!options?.forceCreate) {
      const existingChats = await chatManager.getChatsByWorkspace(workspace.id);
      const existing = existingChats
        .filter((chat) =>
          chat.config.liveVoiceGlobal === true
          && !chat.config.deletedAt
          && chat.state.status !== "done",
        )
        .sort((left, right) => {
          const leftTime = left.state.lastActivityAt ?? left.config.updatedAt ?? left.config.createdAt;
          const rightTime = right.state.lastActivityAt ?? right.config.updatedAt ?? right.config.createdAt;
          return rightTime.localeCompare(leftTime);
        })[0];

      if (existing) {
        const fullChat = await chatManager.getChat(existing.config.id);
        if (fullChat && !fullChat.config.deletedAt && fullChat.state.status !== "done") {
          return await this.syncGlobalLiveVoiceChatModel(fullChat);
        }
      }
    }

    return await chatManager.createChat({
      name: DEFAULT_GLOBAL_LIVE_VOICE_CHAT_NAME,
      workspaceId: workspace.id,
      modelProviderID: quickChat.model.providerID,
      modelID: quickChat.model.modelID,
      modelVariant: quickChat.model.variant,
      useWorktree: workspace.workspaceType === "multi-git",
      syncBaseBranch: false,
      liveVoiceGlobal: true,
    });
  }

  async create(options: LiveVoiceSessionOptions): Promise<LiveVoiceSessionResponse> {
    const { sdp, clientId, context } = options;
    let { signal } = options;
    signal = AbortSignal.any([signal, this.shutdown.signal]);
    if (signal.aborted) throw new DomainError("voice_provider_unreachable", "Live sessions are shutting down.");
    const user = requireCurrentUser();
    const owner = user.id;
    // Capture request arrival order before any async resolution so a slower older request
    // cannot supersede a newer request that resolved the same (userId, chatId) first.
    const creationSeq = ++this.nextCreationSeq;

    this.ensureChatDeletionListener();
    const routeChatId = !options.forceGlobal
      && context.route["view"] === "chat"
      && typeof context.route["chatId"] === "string"
      ? context.route["chatId"]
      : null;

    let targetChat: Chat;
    let mode: LiveVoiceMode;
    const eligibleRouteSession = routeChatId ? await resolveEligibleLiveVoiceChat(routeChatId) : null;
    if (eligibleRouteSession) {
      if (eligibleRouteSession.chat.config.liveVoiceGlobal) {
        targetChat = await this.syncGlobalLiveVoiceChatModel(eligibleRouteSession.chat);
        mode = "global";
      } else {
        targetChat = eligibleRouteSession.chat;
        mode = "chat";
      }
    } else {
      targetChat = await this.serializeGlobalChatResolution(owner, () => {
        if (signal.aborted) {
          throw new DomainError("voice_provider_unreachable", "Live session creation was cancelled.");
        }
        return this.resolveOrCreateGlobalLiveVoiceChat({
          forceCreate: options.forceCreateGlobalChat,
        });
      });
      mode = "global";
    }

    if (signal.aborted) {
      throw new DomainError("voice_provider_unreachable", "Live session creation was cancelled.");
    }

    const targetChatId = targetChat.config.id;
    const key = this.slotKey(owner, targetChatId);
    if (creationSeq < (this.slotSeq.get(key) ?? 0)) {
      throw new DomainError("voice_provider_unreachable", "Live session creation was superseded.");
    }
    this.slotSeq.set(key, creationSeq);

    const creationController = new AbortController();
    const startup = Promise.withResolvers<void>();
    const pending: PendingLiveCreation = {
      controller: creationController,
      done: startup.promise,
    };

    // Claim this (userId, chatId) slot: the newest request always supersedes any older one.
    const previous = this.creating.get(key);
    this.creating.set(key, pending);
    const effectiveSignal = AbortSignal.any([signal, creationController.signal]);

    let call: LiveVoiceCall | undefined;
    let creatingChat: { userId: string; chatId: string; deleted: boolean } | undefined;
    try {
      if (previous) {
        previous.controller.abort();
        await previous.done;
      }
      if (effectiveSignal.aborted || this.creating.get(key) !== pending) {
        throw new DomainError("voice_provider_unreachable", "Live session creation was superseded.");
      }

      await this.supersedeChatCalls(owner, targetChatId, effectiveSignal);
      if (effectiveSignal.aborted || this.creating.get(key) !== pending) {
        throw new DomainError("voice_provider_unreachable", "Live session creation was superseded.");
      }

      const freshChat = await chatManager.getChat(targetChatId);
      if (!freshChat || freshChat.config.deletedAt) {
        throw new DomainError("chat_not_found", "The chat was deleted while Live voice was connecting.");
      }
      const priorChatContinuity = this.memory.getChat(owner, targetChatId);
      const resolvedSession = prepareLiveVoiceChatSession(freshChat, priorChatContinuity);

      creatingChat = { userId: owner, chatId: resolvedSession.chat.config.id, deleted: false };
      this.creatingChats.add(creatingChat);

      const { credentials, voice, personalInstructions } = await voiceManager.requireLiveConfiguration({
        requireTextModel: false,
      });
      const limiter = this.admit(credentials);
      const conversationHistory = priorChatContinuity?.voiceHistory ?? [];
      const started = await createLiveVoiceSession(credentials, sdp, {
        signal: effectiveSignal,
        history: resolvedSession.history,
        voice,
        personalInstructions,
        mode,
        chatTarget: resolvedSession.target,
      }).catch((error: unknown) => {
        if (isDomainError(error) && error.code === "voice_provider_rate_limited") {
          const retryAfter = String(error.details["retryAfter"] ?? "");
          const seconds = Number(retryAfter);
          const date = Date.parse(retryAfter);
          limiter.retryAt = retryAfter && Number.isFinite(seconds)
            ? Date.now() + Math.max(1, seconds) * 1_000
            : Number.isFinite(date) ? Math.max(Date.now() + 1_000, date) : Date.now() + 60_000;
        }
        throw error;
      });
      const id = crypto.randomUUID();
      call = new LiveVoiceCall({
        id,
        mode,
        chat: {
          id: resolvedSession.chat.config.id,
          name: resolvedSession.chat.config.name,
          status: resolvedSession.chat.state.status,
          priorSessionCount: priorChatContinuity?.sessionCount ?? 0,
        },
        clientId,
        user,
        credentials,
      }, () => {
        // A provider close/error is a long-lived session event. Finalization
        // reports its own failures, independent of HTTP.
        void runWithCurrentUser(user, () => this.closeCall(this.requireCall(id, clientId))).catch(() => {
          log.error("Live call finalization failed", { callId: id });
        });
      }, conversationHistory, resolvedSession.chat.state.messages);
      if (creatingChat.deleted) call.chatDeleted = true;
      this.calls.set(id, call);
      this.providerSessions.set(id, started.id);
      await call.connection.connect(credentials, started.id, effectiveSignal);
      if (call.chatDeleted || creatingChat.deleted) {
        call.chatDeleted = true;
        throw new DomainError("chat_not_found", "The chat was deleted while Live voice was connecting.");
      }
      if (call.state.error || effectiveSignal.aborted || this.creating.get(key) !== pending) {
        throw new DomainError("voice_provider_unreachable", "Live sideband could not be established.");
      }
      call.activate();
      this.startMaintenance();
      log.info(mode === "chat" ? "Chat-bound Live call started" : "Global Live call started", {
        callId: id,
        clientId,
        mode,
        chatId: resolvedSession.chat.config.id,
      });
      return { call: { ...call.state }, sdp: started.sdp };
    } catch (error) {
      if (call) {
        if (!call.connection.connected) {
          call.connection.dispose();
          // One bounded cleanup attachment can close a provider session whose
          // initial sideband failed. This does not create another session.
          try {
            await call.connection.connect(call.scope.credentials, this.providerSessions.get(call.scope.id)!, AbortSignal.timeout(10_000));
          } catch {
            log.error("Created Live session could not be attached for cleanup", { callId: call.scope.id });
          }
        }
        call.closePromise ??= this.finalize(call);
        await call.closePromise;
        this.calls.delete(call.scope.id);
      }
      throw error;
    } finally {
      if (creatingChat) this.creatingChats.delete(creatingChat);
      if (this.creating.get(key) === pending) {
        this.creating.delete(key);
      }
      startup.resolve();
    }
  }

  async startNewConversation(id: string, options: LiveVoiceSessionOptions): Promise<LiveVoiceSessionResponse> {
    const call = this.requireCall(id, options.clientId);
    if (call.state.status !== "active") throw new DomainError("voice_live_busy", "A new conversation requires an active Live call.");
    if (call.state.mode === "chat") {
      throw new DomainError("voice_live_busy", "New conversation is only available for global Live calls.");
    }
    if (options.signal.aborted) throw new DomainError("voice_provider_unreachable", "The conversation change was cancelled.");
    const settled = Promise.withResolvers<void>();
    const replacement: NonNullable<LiveVoiceCall["replacement"]> = {
      controller: new AbortController(), settled: settled.promise,
    };
    call.replacement = replacement;
    const previousChatId = call.state.chatId;
    const userId = call.scope.user.id;
    try {
      const closed = await this.closeCall(call);
      if (closed.error) throw new DomainError("voice_provider_unreachable", closed.error);
      if (replacement.controller.signal.aborted || options.signal.aborted) {
        throw new DomainError("voice_provider_unreachable", "The conversation change was cancelled.");
      }
      if (previousChatId) {
        this.memory.deleteChat(userId, previousChatId);
        await chatManager.trashChat(previousChatId).catch((error: unknown) => {
          if (isDomainError(error) && (error.code === "chat_not_found" || error.code === "not_found")) return;
          throw error;
        });
      }
      const session = await this.create({
        ...options,
        forceGlobal: true,
        forceCreateGlobalChat: true,
        signal: AbortSignal.any([options.signal, replacement.controller.signal]),
      });
      replacement.callId = session.call.id;
      return session;
    } finally { settled.resolve(); }
  }

  heartbeat(id: string, clientId: string): LiveVoiceCallState {
    const call = this.requireCall(id, clientId);
    call.lastHeartbeat = Date.now();
    return { ...call.state };
  }

  getState(id: string): LiveVoiceCallState { return { ...this.requireCall(id).state }; }

  setCameraActive(id: string, clientId: string, active: boolean): LiveVoiceCallState {
    const call = this.requireCall(id, clientId);
    call.setCameraActive(active);
    return { ...call.state };
  }

  setMediaState(
    id: string,
    clientId: string,
    update: {
      videoSource?: "off" | "camera" | "screen";
      videoLabel?: string | null;
      appAudioActive?: boolean;
      appAudioLabel?: string | null;
    },
  ): LiveVoiceCallState {
    const call = this.requireCall(id, clientId);
    call.setMediaState(update);
    return { ...call.state };
  }

  submitCameraSnapshot(
    id: string,
    clientId: string,
    requestId: string,
    mimeType: "image/jpeg",
    data: string,
  ): { accepted: boolean } {
    const call = this.requireCall(id, clientId);
    return { accepted: call.submitCameraSnapshot(requestId, mimeType, data) };
  }

  async close(id: string, clientId: string): Promise<LiveVoiceCallState> {
    const call = this.requireCall(id, clientId);
    // A cancelled response can hide the successor's ID from the browser.
    if (call.replacement) {
      call.replacement.controller.abort();
      await call.replacement.settled;
      if (call.replacement.callId) return await this.close(call.replacement.callId, clientId);
    }
    return await this.closeCall(call);
  }

  private async closeCall(call: LiveVoiceCall): Promise<LiveVoiceCallState> {
    if (call.closePromise) return await call.closePromise;
    if (["closed", "failed"].includes(call.state.status)) return { ...call.state };
    call.closePromise = this.finalize(call);
    return await call.closePromise;
  }

  private requireCall(id: string, clientId?: string): LiveVoiceCall {
    const call = this.calls.get(id);
    if (!call || call.scope.user.id !== requireCurrentUser().id || clientId !== undefined && call.scope.clientId !== clientId) {
      throw new DomainError("voice_live_not_found", "The Live call is unavailable.");
    }
    return call;
  }

  private admit(credentials: LiveVoiceCredentials) {
    const key = new Bun.CryptoHasher("sha256").update(`${credentials.baseUrl}:${credentials.apiKey}`).digest("hex");
    const now = Date.now();
    for (const [id, entry] of this.attempts) {
      entry.times = entry.times.filter((time) => now - time < 60_000);
      if (!entry.times.length && entry.retryAt <= now) this.attempts.delete(id);
    }
    if (!this.attempts.has(key) && this.attempts.size >= 128) throw new DomainError("voice_live_busy", "Live connection capacity is in use.");
    const entry = this.attempts.get(key) ?? { times: [], retryAt: 0 };
    const retryAt = Math.max(entry.retryAt, entry.times.length >= 10 ? entry.times[0]! + 60_000 : 0);
    if (retryAt > now) {
      throw new DomainError("voice_provider_rate_limited", "Wait before opening another Live call.", {
        details: { retryAfter: String(Math.ceil((retryAt - now) / 1_000)) },
      });
    }
    entry.times.push(now);
    this.attempts.set(key, entry);
    return entry;
  }

  private async finalize(call: LiveVoiceCall): Promise<LiveVoiceCallState> {
    const remember = call.started;
    call.state.status = "closing";
    call.stopActions();
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(call.activeOperations),
        new Promise<never>((_resolve, reject) => {
          drainTimer = setTimeout(() => reject(new Error("Live actions did not drain.")), 10_000);
        }),
      ]);
    } catch {
      call.state.error ??= "An action is still settling. Inspect its target before repeating it.";
    } finally {
      clearTimeout(drainTimer);
    }
    try {
      const finalized = await call.connection.close();
      if (!finalized) call.state.error ??= "The connection ended without confirmed Live finalization.";
    } catch {
      call.state.error ??= "The Live connection could not be closed cleanly.";
      call.connection.dispose();
    }
    {
      call.state.status = call.state.error ? "failed" : "closed";
      call.state.processing = false;
      call.state.paused = false;
      call.state.intention = null;
      call.lastHeartbeat = Date.now();
      if (remember && call.state.chatId) {
        if (call.chatDeleted) {
          this.memory.deleteChat(call.scope.user.id, call.state.chatId);
        } else {
          const snapshot = call.chatBridge?.getContinuitySnapshot();
          this.memory.retainChat(call.scope.user.id, call.state.chatId, {
            voiceHistory: call.conversation.takeHistory(),
            closedAt: Date.now(),
            sessionCount: (call.scope.chat.priorSessionCount ?? 0) + 1,
            lastSeenMessageId: snapshot?.lastSeenMessageId ?? null,
            seenMessageIds: snapshot?.seenMessageIds ?? [],
            lastChatStatus: snapshot?.lastChatStatus ?? "idle",
            interrupted: Boolean(call.state.error),
          });
        }
      }
      call.release();
      this.providerSessions.delete(call.scope.id);
      const retained = [...this.calls.values()].filter((entry) => ["closed", "failed"].includes(entry.state.status));
      for (const entry of retained.slice(0, Math.max(0, retained.length - 64))) this.calls.delete(entry.scope.id);
      log.info(call.state.mode === "chat" ? "Chat-bound Live call ended" : "Global Live call ended", {
        callId: call.scope.id,
        mode: call.state.mode,
      });
    }
    return { ...call.state };
  }

  private startMaintenance(): void {
    if (this.maintenance) return;
    this.maintenance = setInterval(() => {
      this.memory.prune();
      for (const [id, call] of this.calls) {
        const age = Date.now() - call.lastHeartbeat;
        if (["closed", "failed"].includes(call.state.status)) {
          if (age > RETENTION_MS) this.calls.delete(id);
        } else if (age > LEASE_MS && !call.closePromise) {
          void runWithCurrentUser(call.scope.user, () => this.close(id, call.scope.clientId)).catch(() => {
            log.error("Expired Live call cleanup failed", { callId: id });
          });
        }
      }
      if (!this.calls.size && !this.creating.size && !this.memory.hasEntries) { clearInterval(this.maintenance); this.maintenance = undefined; }
    }, 5_000);
    this.maintenance.unref();
  }

  async closeAll(): Promise<void> {
    this.shutdown.abort();
    await Promise.all([...this.creating.values()].map((entry) => entry.done));
    await Promise.all([...this.calls.values()].map((call) =>
      runWithCurrentUser(call.scope.user, () => this.close(call.scope.id, call.scope.clientId)),
    ));
    clearInterval(this.maintenance);
    this.maintenance = undefined;
    this.unsubscribeChatEvents?.();
    this.unsubscribeChatEvents = undefined;
    this.creatingChats.clear();
    this.slotSeq.clear();
    this.calls.clear();
    this.memory.clear();
  }
}

export const liveVoiceManager = new LiveVoiceManager();

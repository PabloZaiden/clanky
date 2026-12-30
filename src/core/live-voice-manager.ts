/**
 * User-owned Live call lifecycle, admission, leases and teardown.
 */

import { createLogger } from "@pablozaiden/webapp/server";
import type { Chat, LiveVoiceCallState, LiveVoiceMode, LiveVoiceSessionResponse } from "@/shared";
import type { ControlClientContext } from "@/shared/control-interactions";
import { DomainError, isDomainError } from "../domain/domain-error";
import { requireCurrentUser, runWithCurrentUser } from "../context/user-context";
import { chatEventEmitter } from "./event-emitter";
import { chatManager } from "./chat-manager";
import { voiceManager } from "./voice-manager";
import { createLiveVoiceSession, type LiveVoiceCredentials } from "./live-voice-provider";
import { LiveVoiceCall, type LiveVoiceMediaStateUpdate } from "./live-voice-call";
import { LiveVoiceMemory } from "./live-voice-memory";
import { liveVoiceContextService } from "./live-voice-context-service";
import {
  prepareLiveVoiceChatSession,
  resolveEligibleLiveVoiceChat,
} from "./live-voice-chat-bridge";
import type { LiveVoiceAvailabilityResponse } from "@/contracts/schemas/voice";

const log = createLogger("core:live-voice-manager");
const latencyLog = createLogger("core:live-voice-latency");
const LEASE_MS = 30_000;
const RETENTION_MS = 10 * 60_000;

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

  constructor() {
    liveVoiceContextService.setActiveCallChecker((chatId) => this.hasActiveCallForChat(chatId));
  }

  hasActiveCallForChat(chatId: string): boolean {
    for (const call of this.calls.values()) {
      if (call.state.chatId === chatId && !["closed", "failed"].includes(call.state.status)) {
        return true;
      }
    }
    for (const pending of this.creatingChats) {
      if (pending.chatId === chatId && !pending.deleted) {
        return true;
      }
    }
    return false;
  }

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

  private async supersedeChatCalls(owner: string, chatId: string, signal: AbortSignal): Promise<number> {
    const existingCalls = [...this.calls.values()].filter((existing) =>
      existing.scope.user.id === owner
      && existing.state.chatId === chatId
      && !["closed", "failed"].includes(existing.state.status),
    );
    if (existingCalls.length === 0) return 0;
    await Promise.all(existingCalls.map((existing) =>
      this.close(existing.scope.id, existing.scope.clientId).catch(() => {}),
    ));
    if (signal.aborted) {
      throw new DomainError("voice_provider_unreachable", "Live session creation was cancelled.");
    }
    return existingCalls.length;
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

  async create(options: LiveVoiceSessionOptions): Promise<LiveVoiceSessionResponse> {
    const createStartedAt = performance.now();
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
    // Resolve Live credentials in parallel with chat/context lookup so settings decryption
    // does not add serial latency to the connection critical path.
    const liveConfigPromise = voiceManager.requireLiveConfiguration();
    void liveConfigPromise.catch(() => {});

    const routeChatId = !options.forceGlobal
      && context.route["view"] === "chat"
      && typeof context.route["chatId"] === "string"
      ? context.route["chatId"]
      : null;

    const resolveStartedAt = performance.now();
    let targetChat: Chat;
    let mode: LiveVoiceMode;
    const eligibleRouteChat = routeChatId ? await resolveEligibleLiveVoiceChat(routeChatId) : null;
    if (eligibleRouteChat) {
      targetChat = eligibleRouteChat;
      mode = "chat";
    } else {
      targetChat = await this.serializeGlobalChatResolution(owner, () => {
        if (signal.aborted) {
          throw new DomainError("voice_provider_unreachable", "Live session creation was cancelled.");
        }
        return liveVoiceContextService.resolveOrCreateContext({
          forceCreate: options.forceCreateGlobalChat,
        });
      });
      mode = "global";
    }
    const resolveMs = Math.round(performance.now() - resolveStartedAt);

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
      const supersedeStartedAt = performance.now();
      if (previous) {
        previous.controller.abort();
        await previous.done;
      }
      if (effectiveSignal.aborted || this.creating.get(key) !== pending) {
        throw new DomainError("voice_provider_unreachable", "Live session creation was superseded.");
      }

      const supersededCount = await this.supersedeChatCalls(owner, targetChatId, effectiveSignal);
      if (effectiveSignal.aborted || this.creating.get(key) !== pending) {
        throw new DomainError("voice_provider_unreachable", "Live session creation was superseded.");
      }
      const supersedeMs = Math.round(performance.now() - supersedeStartedAt);

      const freshChat = previous || supersededCount > 0
        ? await chatManager.getChat(targetChatId)
        : targetChat;
      if (!freshChat || freshChat.config.deletedAt) {
        throw new DomainError("chat_not_found", "The chat was deleted while Live voice was connecting.");
      }
      const priorChatContinuity = this.memory.getChat(owner, targetChatId);
      const resolvedSession = prepareLiveVoiceChatSession(freshChat, priorChatContinuity);

      creatingChat = { userId: owner, chatId: resolvedSession.chat.config.id, deleted: false };
      this.creatingChats.add(creatingChat);

      const configWaitStartedAt = performance.now();
      const { credentials, voice, personalInstructions } = await liveConfigPromise;
      const configWaitMs = Math.round(performance.now() - configWaitStartedAt);
      const limiter = this.admit(credentials);
      const conversationHistory = priorChatContinuity?.voiceHistory ?? [];
      const providerStartedAt = performance.now();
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
      const providerSessionMs = Math.round(performance.now() - providerStartedAt);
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
        onTurnActivity: mode === "global"
          ? () => liveVoiceContextService.touchActivityByChatId(resolvedSession.chat.config.id)
          : undefined,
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
      if (call.chatDeleted || creatingChat.deleted) {
        call.chatDeleted = true;
        throw new DomainError("chat_not_found", "The chat was deleted while Live voice was connecting.");
      }
      if (call.state.error || effectiveSignal.aborted || this.creating.get(key) !== pending) {
        throw new DomainError("voice_provider_unreachable", "Live sideband could not be established.");
      }

      // Attach sideband concurrently with returning the SDP answer so browser
      // WebRTC ICE/DTLS/SCTP negotiation overlaps the server WebSocket handshake.
      // Use an independent bounded signal so graceful controller shutdown lets
      // finalize() await the in-flight attach and send session.close cleanly.
      const activeCall = call;
      const sidebandStartedAt = performance.now();
      const sidebandPromise = activeCall.connection.connect(credentials, started.id, AbortSignal.timeout(10_000));
      activeCall.activate();
      this.startMaintenance();

      void sidebandPromise.then(
        () => {
          latencyLog.info("Live voice sideband attached", {
            callId: id,
            mode,
            sidebandMs: Math.round(performance.now() - sidebandStartedAt),
            totalSinceCreateMs: Math.round(performance.now() - createStartedAt),
          });
          if (activeCall.chatDeleted && !activeCall.closePromise && !["closing", "closed", "failed"].includes(activeCall.state.status)) {
            void runWithCurrentUser(user, () => this.closeCall(activeCall)).catch(() => {
              log.error("Live call finalization failed after chat deletion", { callId: id });
            });
          }
        },
        () => {
          if (activeCall.closePromise || ["closing", "closed", "failed"].includes(activeCall.state.status)) {
            return;
          }
          activeCall.state.error ??= "Live sideband could not be established.";
          activeCall.state.status = "closing";
          log.warn("Live sideband failed to attach after SDP answer", { callId: id, mode });
          void runWithCurrentUser(user, () => this.closeCall(activeCall)).catch(() => {
            log.error("Live call cleanup failed after sideband attach error", { callId: id });
          });
        },
      );

      const httpResponseMs = Math.round(performance.now() - createStartedAt);
      latencyLog.info("Live voice connection timing", {
        callId: id,
        mode,
        resolveMs,
        supersedeMs,
        configWaitMs,
        providerSessionMs,
        httpResponseMs,
      });
      log.info(mode === "chat" ? "Chat-bound Live call started" : "Global Live call started", {
        callId: id,
        clientId,
        mode,
        chatId: resolvedSession.chat.config.id,
      });
      return { call: { ...activeCall.state }, sdp: started.sdp };
    } catch (error) {
      if (call) {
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
      let purgePromise: Promise<void> = Promise.resolve();
      if (previousChatId) {
        this.memory.deleteChat(userId, previousChatId);
        const finishPurge = await liveVoiceContextService.beginRetireByChatId(previousChatId);
        purgePromise = finishPurge().catch((error: unknown) => {
          log.warn("Failed to purge replaced Global Live Voice context", {
            chatId: previousChatId,
            error: String(error),
          });
        });
      }
      try {
        const session = await this.create({
          ...options,
          forceGlobal: true,
          forceCreateGlobalChat: true,
          signal: AbortSignal.any([options.signal, replacement.controller.signal]),
        });
        await purgePromise;
        replacement.callId = session.call.id;
        return session;
      } catch (error) {
        await purgePromise;
        throw error;
      }
    } finally { settled.resolve(); }
  }

  async promoteToQuickChat(id: string, clientId: string): Promise<Chat> {
    const call = this.requireCall(id, clientId);
    if (["closed", "failed", "closing"].includes(call.state.status)) {
      throw new DomainError("voice_live_busy", "Continuing in chat requires an active Live call.");
    }
    if (call.state.mode !== "global" || !call.state.chatId) {
      throw new DomainError("voice_live_busy", "Continue in chat is only available for global Live calls.");
    }
    const ephemeralChatId = call.state.chatId;
    const userId = call.scope.user.id;
    call.beginPromotion();
    let promotedChat: Chat;
    try {
      const voiceHistory = call.conversation.peekHistory();
      promotedChat = await liveVoiceContextService.promoteEphemeralChatToQuickChat(ephemeralChatId, {
        voiceHistory,
      });
    } catch (error) {
      call.cancelPromotion();
      throw error;
    }
    await this.closeCall(call);
    this.memory.deleteChat(userId, ephemeralChatId);
    await liveVoiceContextService.retireAndPurgeByChatId(ephemeralChatId);
    return promotedChat;
  }

  heartbeat(id: string, clientId: string): LiveVoiceCallState {
    const call = this.requireCall(id, clientId);
    call.lastHeartbeat = Date.now();
    if (call.state.mode === "global" && call.state.chatId) {
      liveVoiceContextService.touchActivityByChatId(call.state.chatId);
    }
    return { ...call.state };
  }

  getState(id: string): LiveVoiceCallState { return { ...this.requireCall(id).state }; }

  setMediaState(
    id: string,
    clientId: string,
    update: LiveVoiceMediaStateUpdate,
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
    const drainOperations = (async (): Promise<void> => {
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
    })();
    const closeConnection = (async (): Promise<void> => {
      try {
        await call.connection.waitForConnect(10_000);
        const providerSessionId = this.providerSessions.get(call.scope.id);
        if (
          !call.connection.connected
          && !call.connection.isFinalized
          && !call.connection.wasOpened
          && providerSessionId
        ) {
          call.connection.dispose();
          // One bounded cleanup attachment can close a provider session whose
          // initial sideband failed, including when Stop or shutdown raced it.
          try {
            await call.connection.connect(call.scope.credentials, providerSessionId, AbortSignal.timeout(10_000));
          } catch {
            log.error("Created Live session could not be attached for cleanup", { callId: call.scope.id });
          }
        }
        const finalized = await call.connection.close();
        if (!finalized) call.state.error ??= "The connection ended without confirmed Live finalization.";
      } catch {
        call.state.error ??= "The Live connection could not be closed cleanly.";
        call.connection.dispose();
      }
    })();
    await Promise.all([drainOperations, closeConnection]);
    {
      call.state.status = call.state.error ? "failed" : "closed";
      call.state.processing = false;
      call.state.paused = false;
      call.state.intention = null;
      call.lastHeartbeat = Date.now();
      if (remember && call.state.chatId) {
        if (call.state.mode === "global" && !call.chatDeleted) {
          liveVoiceContextService.touchActivityByChatId(call.state.chatId);
        }
        if (call.chatDeleted) {
          this.memory.deleteChat(call.scope.user.id, call.state.chatId);
        } else {
          const snapshot = call.chatBridge?.getContinuitySnapshot();
          this.memory.retainChat(call.scope.user.id, call.state.chatId, {
            voiceHistory: call.conversation.takeHistory(),
            closedAt: Date.now(),
            sessionCount: (call.scope.chat.priorSessionCount ?? 0) + 1,
            seenMessageIds: snapshot?.seenMessageIds ?? [],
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
    await liveVoiceContextService.stopMaintenance();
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

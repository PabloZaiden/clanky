/**
 * Harness backend connection and chat session lifecycle.
 */

import type {
  AgentSession,
  Backend,
} from "../backends/types";
import type { Chat, PersistedRemoteExecutionTarget } from "@/shared";
import {
  getChatWorkspaceId,
  hasActiveChatBackgroundWork,
  hasPersistedRemoteExecution,
  isExecutionHostChat,
  hasRemoteChatContinuity,
  resolveChatAdapter,
} from "@/shared/chat";
import { createTimestamp } from "@/shared/events";
import { executionHostBindingsEqual } from "@/shared/execution-host";
import { createAgentSettings, type HarnessAdapter } from "@/shared/settings";
import { backendManager, buildConnectionConfig } from "./backend";
import { raceWithAbort, throwIfAborted } from "./chat-startup-abort";
import { withTimeout } from "../utils/async-operation";
import { sshKeyAccessService } from "./ssh-key-access-service";
import { managedContextIdentityResolver } from "./managed-context-identity";
import { createExecutionControlConnection } from "./control-tool-transport";
import { workspaceMcpService } from "./workspace-mcp-service";
import { workspaceSecretService } from "./workspace-secret-service";
import { workspaceMcpEventEmitter, harnessEventEmitter } from "./event-emitter";
import type { WorkspaceSecretResolver } from "@/shared/harness-secrets";
import { toHarnessMcpStdioEndpoint, WorkerMcpProxy } from "./worker-mcp-proxy";
import { computeWorkspaceMcpSignature, type HarnessMcpProxyEndpoint } from "@/shared/workspace-mcp";
import { MeshHarnessBackend } from "../backends/mesh-harness-backend";
import { createLogger } from "@pablozaiden/webapp/server";
import { requireExecutionOwnerUser, requireExecutionOwnerUserId, runWithExecutionOwner } from "../context/user-context";
import type { CurrentUser } from "@/platform/contracts";
import { createOwnedHarnessSession, forkOwnedHarnessSession, resumeOwnedHarnessSession } from "./harness-session";
import { requireMatchingHarnessBinding } from "../backends/harness-binding";
import { HarnessError } from "../backends/harness-errors";
import { logHarnessFailure, runHarnessOperation } from "../backends/harness-diagnostics";
import { harnessActivityService } from "./harness-activity-service";
import { DomainError, isDomainError } from "../domain/domain-error";
import { isHarnessActivitySettled, type HarnessCapabilities, type HarnessConversationBinding, type HarnessUsageReadOptions } from "@/shared/harness-control";
import type { SubscriptionLimitsSnapshot } from "@/shared/harness-usage";
import { saveHarnessUsage } from "../persistence/harness-usage";
import { closeOpenQuestions, isQuestionOpen } from "@/shared/harness-questions";
import { isAutomationCodeEnabled } from "@/shared/automation";
import { loadAutomationRunSummaryByChatId } from "../persistence/automations";
import { isClankyControlChat, hasScopedAgentControl } from "@/shared/clanky-control";
import { composeCustomAgentInstructions } from "@/shared/agent-instructions";
import { loadChatAgentBundle } from "@/persistence/chat-agent-bundles";
import {
  createDirectHostAgentControlConnection,
  getHomeDispatchInstructions,
  getLiveVoiceInstructions,
} from "./automation-agent-tools";
import {
  createDirectHostSideChatControlConnection,
  SIDE_CHAT_INSTRUCTIONS,
} from "./side-chat-parent-tool";
import { preferencesManager } from "./preferences-manager";
import type {
  ChatSessionPort,
  ChatStatePort,
  ChatDirectoryResolution,
  ChatWorktreePort,
  ReconnectChatOptions,
} from "./chat-service-contracts";

const log = createLogger("chat-session-service");

const PREWARM_IDLE_TTL_MS = 3 * 60_000;
const MAX_CONCURRENT_PREWARMS = 2;
const IDLE_HARNESS_TTL_MS = 5 * 60_000;
const IDLE_HARNESS_SWEEP_INTERVAL_MS = 60_000;
const RELEASABLE_IDLE_STATUSES = new Set<Chat["state"]["status"]>([
  "idle",
  "done",
  "stopped",
  "failed",
  "blocked",
]);

interface InflightConnection {
  promise: Promise<Backend>;
  directory: string;
  controlTools: boolean;
  mcpSignature: string;
  controller: AbortController;
  background: boolean;
}

interface PrewarmedChatEntry {
  timer: ReturnType<typeof setTimeout>;
  owner: CurrentUser;
}

interface TrackedConnectedChat {
  owner: CurrentUser;
  lastBusyAt: number;
}

export interface ChatSessionServiceDependencies {
  state: ChatStatePort;
  worktree: ChatWorktreePort;
  backendManager?: Pick<
    typeof backendManager,
    "getBackendAsync" | "getChatBackend" | "getInitializedContextBackend" | "disconnectConversation" | "createBackendForExecutionHost" | "getConnectedExecutionHostBackend" | "getWorkspaceSettings"
  >;
  hasActiveStream?: (chatId: string) => boolean;
  hasPendingStartup?: (chatId: string) => boolean;
  isLiveObservedSession?: (chatId: string, backend: Backend, binding: HarnessConversationBinding) => boolean;
  onNativeSession?: (chat: Chat, backend: Backend, binding: HarnessConversationBinding, recover: boolean | "live", signal?: AbortSignal) => Promise<void>;
  onNativeDisconnect?: (chatId: string) => Promise<void>;
}

export class ChatSessionService implements ChatSessionPort {
  private readonly state: ChatStatePort;
  private readonly worktree: ChatWorktreePort;
  private readonly backendManager: Pick<
    typeof backendManager,
    "getBackendAsync" | "getChatBackend" | "getInitializedContextBackend" | "disconnectConversation" | "createBackendForExecutionHost" | "getConnectedExecutionHostBackend" | "getWorkspaceSettings"
  >;
  private readonly hasActiveStream: (chatId: string) => boolean;
  private readonly hasPendingStartup: (chatId: string) => boolean;
  private readonly isLiveObservedSession?: (chatId: string, backend: Backend, binding: HarnessConversationBinding) => boolean;
  private readonly directChatBackends = new Map<string, Backend>();
  private readonly connectedControlStates = new WeakMap<Backend, boolean>();
  private readonly connectedMcpSignatures = new WeakMap<Backend, string>();
  private readonly sessionCustomInstructions = new WeakMap<Backend, Map<string, string | undefined>>();
  private readonly inflightConnections = new Map<string, InflightConnection>();
  private readonly prewarmedChats = new Map<string, PrewarmedChatEntry>();
  private readonly connectedChats = new Map<string, TrackedConnectedChat>();
  private readonly idleReleases = new Map<string, Promise<boolean>>();
  private readonly pendingConnectionSetups = new Map<string, number>();
  private idleSweepTimer?: ReturnType<typeof setInterval>;
  private idleSweepRunning = false;
  private activeBackgroundPrewarms = 0;
  private shuttingDown = false;
  private readonly localMcpProxies = new Map<string, { workspaceId: string; proxy: WorkerMcpProxy }>();
  private readonly onNativeSession: ChatSessionServiceDependencies["onNativeSession"];
  private readonly onNativeDisconnect: ChatSessionServiceDependencies["onNativeDisconnect"];

  constructor(dependencies: ChatSessionServiceDependencies) {
    this.state = dependencies.state;
    this.worktree = dependencies.worktree;
    this.backendManager = dependencies.backendManager ?? backendManager;
    this.hasActiveStream = dependencies.hasActiveStream ?? (() => false);
    this.hasPendingStartup = dependencies.hasPendingStartup ?? (() => false);
    this.isLiveObservedSession = dependencies.isLiveObservedSession;
    this.onNativeSession = dependencies.onNativeSession;
    this.onNativeDisconnect = dependencies.onNativeDisconnect;
    workspaceMcpEventEmitter.subscribe((event) => {
      if (!event.credentialInvalidated) return;
      for (const entry of this.localMcpProxies.values()) {
        if (entry.workspaceId !== event.workspaceId) continue;
        if (event.serverId) {
          entry.proxy.invalidateTarget(event.serverId);
        } else {
          entry.proxy.invalidateAll();
        }
      }
    });
  }

  async getChatAdapter(chat: Chat): Promise<HarnessCapabilities["adapter"]> {
    const source = chat.config.source;
    if (source?.kind === "execution_host") {
      if (!source.adapter) {
        throw new HarnessError("harness_model_not_available", "The selected execution-host adapter is unavailable.");
      }
      return source.adapter;
    }
    const workspaceId = getChatWorkspaceId(chat);
    const workspace = await this.state.getWorkspace(workspaceId);
    const resolved = resolveChatAdapter(chat, workspace ?? undefined);
    if (resolved) {
      return resolved;
    }
    const backend = await this.backendManager.getBackendAsync(workspaceId);
    return backend.harness.capabilities.adapter;
  }

  getChatBackend(chatId: string, workspaceId?: string, adapter?: HarnessAdapter): Backend {
    const directBackend = this.directChatBackends.get(chatId);
    if (directBackend) {
      return directBackend;
    }
    if (!workspaceId) {
      throw new Error(`Workspace-backed chat is missing workspaceId: ${chatId}`);
    }
    return this.backendManager.getChatBackend(chatId, workspaceId, adapter);
  }

  getInitializedChatBackend(chatId: string): Backend | undefined {
    return this.directChatBackends.get(chatId)
      ?? this.backendManager.getInitializedContextBackend(chatId)
      ?? undefined;
  }

  async getActivity(chatId: string) {
    const chat = await this.state.getChatSummary(chatId);
    if (!chat) throw new HarnessError("harness_session_not_found", "The chat is unavailable.");
    const backend = this.getInitializedChatBackend(chatId);
    if (backend?.harness.capabilities.activity === "unavailable") return { observation: "unavailable" as const, reason: "unsupported" as const };
    if (!backend?.isConnected()) return { observation: "unavailable" as const, reason: "disconnected" as const };
    const binding = chat.state.session?.binding;
    if (!binding) throw new HarnessError("harness_session_not_owned", "Activity requires an owned conversation.");
    return harnessActivityService.getActivity({ kind: "chat", id: chatId }, binding, backend);
  }

  async refreshUsage(
    chatId: string,
    options?: HarnessUsageReadOptions,
  ): Promise<SubscriptionLimitsSnapshot | undefined> {
    const chat = await this.state.getChatSummary(chatId);
    const fallback = chat?.state.usage?.subscriptionLimits;
    const binding = chat?.state.session?.binding;
    const backend = this.getInitializedChatBackend(chatId);
    if (!binding || !backend?.isConnected() || backend.harness.capabilities.usage !== "tokens" || !backend.harness.getUsage) {
      return fallback;
    }
    try {
      const snapshot = await backend.harness.getUsage(binding.nativeId, options);
      const change = await saveHarnessUsage({ kind: "chat", id: chatId }, binding, snapshot);
      if (change) {
        const userId = requireExecutionOwnerUserId();
        for (const context of change.contexts) {
          harnessEventEmitter.emit({
            type: "harness.changed",
            context,
            ...(context.kind === "chat" ? { runs: change.runs } : {}),
          }, { userId });
        }
      }
      return snapshot.subscriptionLimits;
    } catch (error) {
      log.warn("Unable to refresh subscription limits", { chatId, adapter: binding.adapter, error: String(error) });
      return fallback;
    }
  }

  async stopActivity(chatId: string, activityId: string) {
    const chat = await this.state.getChatSummary(chatId);
    if (!chat) throw new HarnessError("harness_session_not_found", "The chat is unavailable.");
    const backend = this.getInitializedChatBackend(chatId);
    if (!backend?.isConnected()) throw new HarnessError("harness_transport_closed", "Reconnect before stopping native activity.");
    const binding = chat.state.session?.binding;
    if (!binding) throw new HarnessError("harness_session_not_owned", "Activity control requires an owned conversation.");
    return harnessActivityService.stopActivity({ kind: "chat", id: chatId }, binding, backend, activityId);
  }

  prewarmChatBackend(chat: Chat, workingDirectory?: ChatDirectoryResolution): void {
    const chatId = chat.config.id;
    // Automation and ephemeral control discovery must wait for their runner to bind custom tools.
    if (chat.config.scope === "automation" || chat.config.scope === "home_dispatch" || chat.config.scope === "live_voice") return;
    if (this.shuttingDown || this.activeBackgroundPrewarms >= MAX_CONCURRENT_PREWARMS) {
      return;
    }
    if (chat.state.status !== "idle" || chat.state.session?.id || this.hasActiveStream(chatId)) {
      return;
    }
    if (this.inflightConnections.has(chatId) || this.getInitializedChatBackend(chatId)?.isConnected()) {
      return;
    }
    let resolvedWorking = workingDirectory;
    if (!isExecutionHostChat(chat)) {
      if (chat.config.useWorktree) {
        const worktreePath = workingDirectory?.directory ?? chat.state.worktree?.worktreePath;
        if (!worktreePath || chat.state.worktree?.group) {
          return;
        }
        resolvedWorking = { chat, directory: worktreePath };
      } else {
        if (chat.config.baseBranch?.trim()) {
          return;
        }
        resolvedWorking = { chat, directory: chat.config.directory };
      }
    }

    let owner: CurrentUser;
    try {
      owner = requireExecutionOwnerUser();
    } catch {
      return;
    }

    this.activeBackgroundPrewarms += 1;
    void runWithExecutionOwner(owner, async () => {
      try {
        await this.ensureBackendConnected(
          chat,
          { background: true },
          resolvedWorking,
        );
        if (this.shuttingDown) {
          return;
        }
        const latest = await this.state.getChatSummary(chatId);
        if (!latest || latest.state.status === "done" || this.shuttingDown) {
          if (!latest?.state.session?.id && !this.hasActiveStream(chatId)) {
            await this.disconnectChat(chatId).catch(() => undefined);
          }
          return;
        }
        if (latest.state.status !== "idle" || latest.state.session?.id || this.hasActiveStream(chatId)) {
          return;
        }
        this.armPrewarmIdleTimer(chatId, owner);
      } catch (error) {
        log.debug("Background chat backend pre-warm did not complete", {
          chatId,
          error: String(error),
        });
      } finally {
        this.activeBackgroundPrewarms = Math.max(0, this.activeBackgroundPrewarms - 1);
      }
    });
  }

  private armPrewarmIdleTimer(chatId: string, owner: CurrentUser): void {
    this.clearPrewarmTimer(chatId);
    const timer = setTimeout(() => {
      const entry = this.prewarmedChats.get(chatId);
      if (!entry || entry.timer !== timer) {
        return;
      }
      this.prewarmedChats.delete(chatId);
      void runWithExecutionOwner(entry.owner, async () => {
        try {
          if (this.hasActiveStream(chatId) || this.hasPendingConnection(chatId)) {
            return;
          }
          const latest = await this.state.getChatSummary(chatId);
          if (latest && (latest.state.session?.id || latest.state.status !== "idle")) {
            return;
          }
          await this.disconnectChat(chatId);
        } catch (error) {
          log.debug("Pre-warmed chat idle cleanup failed", { chatId, error: String(error) });
        }
      });
    }, PREWARM_IDLE_TTL_MS);
    timer.unref?.();
    this.prewarmedChats.set(chatId, { timer, owner });
  }

  private clearPrewarmTimer(chatId: string): boolean {
    const entry = this.prewarmedChats.get(chatId);
    if (!entry) {
      return false;
    }
    clearTimeout(entry.timer);
    this.prewarmedChats.delete(chatId);
    return true;
  }

  async cancelPrewarm(chatId: string, options: { disconnectIfUnused?: boolean } = {}): Promise<void> {
    const hadPrewarmed = this.clearPrewarmTimer(chatId);
    const inflight = this.inflightConnections.get(chatId);
    let cancelledInflight = false;
    if (inflight?.background) {
      cancelledInflight = true;
      inflight.controller.abort();
      await inflight.promise.catch(() => undefined);
    }
    if (options.disconnectIfUnused && (hadPrewarmed || cancelledInflight) && !this.hasActiveStream(chatId)) {
      const latest = await this.state.getChatSummary(chatId);
      if (!latest || !latest.state.session?.id) {
        await this.disconnectChat(chatId).catch(() => undefined);
      }
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.idleSweepTimer) {
      clearInterval(this.idleSweepTimer);
      this.idleSweepTimer = undefined;
    }
    this.connectedChats.clear();
    const prewarmedEntries = [...this.prewarmedChats.entries()];
    for (const [chatId, entry] of prewarmedEntries) {
      clearTimeout(entry.timer);
      this.prewarmedChats.delete(chatId);
    }
    const backgroundInflights: Array<{ chatId: string; inflight: InflightConnection }> = [];
    for (const [chatId, inflight] of this.inflightConnections.entries()) {
      if (inflight.background) {
        inflight.controller.abort();
        backgroundInflights.push({ chatId, inflight });
      }
    }
    await Promise.allSettled([
      ...backgroundInflights.map(({ inflight }) => inflight.promise),
      ...this.idleReleases.values(),
    ]);
    await Promise.allSettled(
      prewarmedEntries.map(([chatId, entry]) =>
        runWithExecutionOwner(entry.owner, async () => {
          if (!this.hasActiveStream(chatId)) {
            await this.disconnectChat(chatId).catch(() => undefined);
          }
        }),
      ),
    );
  }

  private hasPendingConnection(chatId: string): boolean {
    return this.inflightConnections.has(chatId) || (this.pendingConnectionSetups.get(chatId) ?? 0) > 0;
  }

  async releaseIdleChat(chatId: string): Promise<boolean> {
    const existing = this.idleReleases.get(chatId);
    if (existing) {
      return await existing;
    }
    if (this.hasPendingConnection(chatId)) {
      this.touchConnectedChat(chatId);
      return false;
    }
    const backend = this.getInitializedChatBackend(chatId);
    if (!backend?.isConnected()) {
      this.untrackConnectedChat(chatId);
      return false;
    }
    const task = (async (): Promise<boolean> => {
      const chat = await this.state.getChatSummary(chatId);
      if (!chat) {
        this.untrackConnectedChat(chatId);
        return false;
      }
      if (!await this.canSafelyReleaseConnectedBackend(chat, backend)) {
        this.touchConnectedChat(chatId);
        return false;
      }
      if (this.hasPendingConnection(chatId)) {
        this.touchConnectedChat(chatId);
        return false;
      }
      if (this.getInitializedChatBackend(chatId) !== backend || !backend.isConnected()) {
        this.untrackConnectedChat(chatId);
        return false;
      }
      let disconnected = false;
      try {
        disconnected = await this.disconnectChat(chatId);
      } finally {
        if (!this.shuttingDown && this.getInitializedChatBackend(chatId)?.isConnected()) {
          this.trackConnectedChat(chatId);
        }
      }
      return disconnected && !this.getInitializedChatBackend(chatId)?.isConnected();
    })();
    this.idleReleases.set(chatId, task);
    try {
      return await task;
    } finally {
      if (this.idleReleases.get(chatId) === task) {
        this.idleReleases.delete(chatId);
      }
    }
  }

  private trackConnectedChat(chatId: string): void {
    if (this.shuttingDown) return;
    let owner: CurrentUser;
    try {
      owner = requireExecutionOwnerUser();
    } catch {
      return;
    }
    this.connectedChats.set(chatId, { owner, lastBusyAt: Date.now() });
    this.ensureIdleSweepTimer();
  }

  private touchConnectedChat(chatId: string): void {
    const existing = this.connectedChats.get(chatId);
    if (existing) {
      existing.lastBusyAt = Date.now();
    }
  }

  private untrackConnectedChat(chatId: string): void {
    this.connectedChats.delete(chatId);
    if (this.connectedChats.size === 0 && this.idleSweepTimer) {
      clearInterval(this.idleSweepTimer);
      this.idleSweepTimer = undefined;
    }
  }

  private ensureIdleSweepTimer(): void {
    if (this.shuttingDown || this.idleSweepTimer || this.connectedChats.size === 0) return;
    this.idleSweepTimer = setInterval(() => {
      void this.sweepIdleChats();
    }, IDLE_HARNESS_SWEEP_INTERVAL_MS);
    this.idleSweepTimer.unref?.();
  }

  private async sweepIdleChats(): Promise<void> {
    if (this.shuttingDown || this.idleSweepRunning) return;
    this.idleSweepRunning = true;
    try {
      const entries = [...this.connectedChats.entries()];
      const now = Date.now();
      for (const [chatId, record] of entries) {
        if (this.shuttingDown) break;
        if (this.idleReleases.has(chatId)) continue;
        await runWithExecutionOwner(record.owner, async () => {
          try {
            const backend = this.getInitializedChatBackend(chatId);
            if (!backend?.isConnected()) {
              this.untrackConnectedChat(chatId);
              return;
            }
            if (this.hasActiveStream(chatId) || this.hasPendingStartup(chatId) || this.hasPendingConnection(chatId)) {
              record.lastBusyAt = now;
              return;
            }
            const chat = await this.state.getChatSummary(chatId);
            if (!chat || chat.config.scope === "automation" || chat.config.scope === "home_dispatch" || chat.config.scope === "live_voice") {
              this.untrackConnectedChat(chatId);
              return;
            }
            if (!this.isChatStateReleasable(chat) || hasActiveChatBackgroundWork(chat.state)) {
              record.lastBusyAt = now;
              return;
            }
            const lastActivityMs = Math.max(
              record.lastBusyAt,
              Date.parse(chat.state.lastActivityAt ?? "") || 0,
            );
            const isDue = chat.state.status === "done"
              || (now - lastActivityMs) >= IDLE_HARNESS_TTL_MS;
            if (!isDue) {
              return;
            }
            const released = await this.releaseIdleChat(chatId);
            if (released) {
              log.info("Released idle chat harness", { chatId, status: chat.state.status });
            }
          } catch (error) {
            log.debug("Idle chat harness release skipped", { chatId, error: String(error) });
          }
        });
      }
    } finally {
      this.idleSweepRunning = false;
    }
  }

  async ensureBackendConnected(
    chat: Chat,
    options: ReconnectChatOptions & { releaseOnly?: boolean; background?: boolean } = {},
    workingDirectory?: ChatDirectoryResolution,
  ): Promise<Backend> {
    const chatId = chat.config.id;
    if (!options.background) {
      this.clearPrewarmTimer(chatId);
    }
    if (!options.releaseOnly) {
      while (true) {
        const pendingRelease = this.idleReleases.get(chatId);
        if (!pendingRelease) break;
        await raceWithAbort(pendingRelease, options.signal);
      }
      this.pendingConnectionSetups.set(chatId, (this.pendingConnectionSetups.get(chatId) ?? 0) + 1);
    }
    try {
      return await this.connectChatBackend(chat, options, workingDirectory);
    } finally {
      if (!options.releaseOnly) {
        const remaining = (this.pendingConnectionSetups.get(chatId) ?? 1) - 1;
        if (remaining <= 0) {
          this.pendingConnectionSetups.delete(chatId);
        } else {
          this.pendingConnectionSetups.set(chatId, remaining);
        }
      }
    }
  }

  private async connectChatBackend(
    chat: Chat,
    options: ReconnectChatOptions & { releaseOnly?: boolean; background?: boolean },
    workingDirectory?: ChatDirectoryResolution,
  ): Promise<Backend> {
    const chatId = chat.config.id;
    const shouldTrack = !options.background
      && !options.releaseOnly
      && chat.config.scope !== "automation"
      && chat.config.scope !== "home_dispatch"
      && chat.config.scope !== "live_voice";
    const source = chat.config.source;
    if (source?.kind === "execution_host") {
      const directory = source.directory || chat.config.directory;
      const existingInflight = this.inflightConnections.get(chatId);
      if (existingInflight) {
        if (existingInflight.directory === directory) {
          const joined = await this.joinInflightConnection(existingInflight, options);
          if (shouldTrack) this.trackConnectedChat(chatId);
          return joined;
        }
        if (!options.background && existingInflight.background) {
          existingInflight.controller.abort();
        }
        await existingInflight.promise.catch(() => undefined);
      }
      if (!options.releaseOnly && !options.background) {
        await this.state.updateStartupStage(chat, "connecting_provider", {
          expectedStatus: chat.state.status,
        });
      }
      const connected = await this.runTrackedConnection(
        chatId,
        { directory, controlTools: false, mcpSignature: "", background: Boolean(options.background) },
        options.signal,
        (signal) => this.ensureExecutionHostBackendConnected(chat, { ...options, signal }),
      );
      if (shouldTrack) this.trackConnectedChat(chatId);
      return connected;
    }
    const workspaceId = getChatWorkspaceId(chat);
    const workspace = await this.state.getWorkspace(workspaceId);
    if (!workspace) {
      throw new Error(`Workspace not found: ${chat.config.workspaceId}`);
    }

    const working = workingDirectory ?? (options.releaseOnly
      ? { chat, directory: chat.state.session?.binding?.directory ?? chat.config.directory }
      : await this.worktree.resolveWorkingDirectory(chat, {
      prepareWorkspace: !this.worktree.hasEstablishedWorkspaceContext(chat),
      signal: options.signal,
    }));
    const stagedWorking = workingDirectory || options.releaseOnly || options.background
      ? working
      : {
          ...working,
          chat: await this.state.updateStartupStage(working.chat, "connecting_provider", {
            expectedStatus: working.chat.state.status,
          }),
        };
    const chatAdapter = resolveChatAdapter(stagedWorking.chat, workspace)
      ?? workspace.serverSettings.agent.adapter;
    await this.backendManager.getBackendAsync(workspaceId, chatAdapter);
    const backend = this.getChatBackend(stagedWorking.chat.config.id, workspaceId, chatAdapter);
    const controlTools = !options.releaseOnly && isClankyControlChat(stagedWorking.chat, backend.harness.capabilities.adapter);
    const ownerUserId = requireExecutionOwnerUserId();
    const runtimeMcp = options.releaseOnly
      || stagedWorking.chat.config.scope === "home_dispatch"
      || stagedWorking.chat.config.scope === "live_voice"
      ? { targets: [], stdioTargets: [] }
      : await workspaceMcpService.getRuntimeTargetsForWorkspace(workspaceId);
    const mcpTargets = runtimeMcp.targets;
    const stdioTargets = runtimeMcp.stdioTargets;
    const mcpSignature = computeWorkspaceMcpSignature(mcpTargets, stdioTargets);

    const existingInflight = this.inflightConnections.get(chatId);
    if (existingInflight) {
      if (
        existingInflight.directory === stagedWorking.directory
        && existingInflight.controlTools === controlTools
        && existingInflight.mcpSignature === mcpSignature
      ) {
        const joined = await this.joinInflightConnection(existingInflight, options);
        if (shouldTrack) this.trackConnectedChat(chatId);
        return joined;
      }
      if (!options.background && existingInflight.background) {
        existingInflight.controller.abort();
      }
      await existingInflight.promise.catch(() => undefined);
    }

    const backendConnected = backend.isConnected();
    const directoryChanged = backendConnected && backend.getDirectory() !== stagedWorking.directory;
    const controlModeDiffers = backendConnected
      && this.connectedControlStates.get(backend) !== controlTools;
    const mcpModeDiffers = backendConnected
      && (this.connectedMcpSignatures.get(backend) ?? "") !== mcpSignature;
    const canReloadConnectedBackend = (controlModeDiffers || mcpModeDiffers)
      ? await this.canSafelyReloadConnectedBackend(stagedWorking.chat, backend)
      : false;
    if (!backendConnected || directoryChanged || canReloadConnectedBackend) {
      return await this.runTrackedConnection(
        chatId,
        {
          directory: stagedWorking.directory,
          controlTools,
          mcpSignature,
          background: Boolean(options.background),
        },
        options.signal,
        async (signal) => {
          await this.onNativeDisconnect?.(chat.config.id);
          await harnessActivityService.close({ kind: "chat", id: chat.config.id });
          await this.stopLocalMcpProxy(chat.config.id);
          if (backendConnected && backend.harness.capabilities.remoteContinuity === 1) {
            if (!backend.releaseRemoteExecution) {
              throw new HarnessError("harness_unsupported_feature", "The retained remote runtime cannot be explicitly released.");
            }
            try {
              await backend.releaseRemoteExecution(signal);
            } finally {
              await backend.disconnect();
            }
          } else {
            await backend.disconnect();
          }
          const control = controlTools ? await createExecutionControlConnection(
            await managedContextIdentityResolver.forChat(stagedWorking.chat.config.id, workspaceId),
            stagedWorking.chat.config.id,
          ) : undefined;
          const workspaceSettings = await this.backendManager.getWorkspaceSettings(workspaceId, chatAdapter);
          let localProxy: WorkerMcpProxy | undefined;
          let mcpServers: HarnessMcpProxyEndpoint[] | undefined;
          let workspaceMcp: { workspaceId: string; ownerUserId: string } | undefined;
          if (mcpTargets.length > 0 || stdioTargets.length > 0) {
            if (backend instanceof MeshHarnessBackend) {
              if (stdioTargets.length > 0) {
                await workspaceMcpService.assertExecutionHostSupportsStdio(workspaceId, ownerUserId, signal);
              }
              workspaceMcp = { workspaceId, ownerUserId };
            } else {
              const endpoints: HarnessMcpProxyEndpoint[] = [];
              if (mcpTargets.length > 0) {
                localProxy = new WorkerMcpProxy(mcpTargets, {
                  refreshTarget: (serverId, expectedTokenVersion, forceRefresh) =>
                    workspaceMcpService.refreshProxyTarget({
                      workspaceId,
                      ownerUserId,
                      serverId,
                      expectedTokenVersion,
                      forceRefresh,
                    }),
                });
                await localProxy.start();
                this.localMcpProxies.set(chat.config.id, { workspaceId, proxy: localProxy });
                endpoints.push(...localProxy.getEndpoints());
              }
              for (const target of stdioTargets) {
                endpoints.push(toHarnessMcpStdioEndpoint(target));
              }
              mcpServers = endpoints;
            }
          }
          const workspaceSecrets: WorkspaceSecretResolver | undefined = options.releaseOnly
            ? undefined
            : {
                listNames: () => workspaceSecretService.listSecretNames(workspaceId, ownerUserId),
                resolve: (name) => workspaceSecretService.resolveSecretByName(workspaceId, name, ownerUserId),
              };
          try {
            await runHarnessOperation({ adapter: backend.harness.capabilities.adapter, operation: "connect", chatId: chat.config.id }, async () => backend.connect({
              ...buildConnectionConfig(
                workspaceSettings,
                stagedWorking.directory,
                await sshKeyAccessService.environment(ownerUserId, { kind: "workspace", id: workspaceId }),
              ),
              control,
              controlTools,
              mcpServers,
              workspaceMcp,
              workspaceSecrets,
              continuity: await this.continuityConfig(chat, options.releaseOnly),
            }, signal));
          } catch (error) {
            if (localProxy) {
              await this.stopLocalMcpProxy(chat.config.id);
            }
            if (chat.config.useWorktree) {
              this.worktree.invalidateCachedWorktree(chat.config.id);
            }
            throw error;
          }
          this.connectedControlStates.set(backend, controlTools);
          this.connectedMcpSignatures.set(backend, mcpSignature);
          if (shouldTrack) this.trackConnectedChat(chatId);
          return backend;
        },
      );
    }

    if (shouldTrack) this.trackConnectedChat(chatId);
    return backend;
  }

  private async joinInflightConnection(
    inflight: InflightConnection,
    options: ReconnectChatOptions & { background?: boolean },
  ): Promise<Backend> {
    if (!options.background && inflight.background) {
      inflight.background = false;
    }
    const unlink = linkConnectionAbort(options.signal, inflight.controller);
    try {
      return await raceWithAbort(inflight.promise, options.signal);
    } finally {
      unlink();
    }
  }

  private async runTrackedConnection(
    chatId: string,
    meta: { directory: string; controlTools: boolean; mcpSignature: string; background: boolean },
    externalSignal: AbortSignal | undefined,
    connect: (signal: AbortSignal) => Promise<Backend>,
  ): Promise<Backend> {
    const controller = new AbortController();
    const unlink = linkConnectionAbort(externalSignal, controller);
    let entry!: InflightConnection;
    const promise = (async () => {
      try {
        return await connect(controller.signal);
      } finally {
        unlink();
        if (this.inflightConnections.get(chatId) === entry) {
          this.inflightConnections.delete(chatId);
        }
      }
    })();
    entry = {
      promise,
      directory: meta.directory,
      controlTools: meta.controlTools,
      mcpSignature: meta.mcpSignature,
      controller,
      background: meta.background,
    };
    this.inflightConnections.set(chatId, entry);
    return await promise;
  }

  private rememberSessionCustomInstructions(backend: Backend, nativeId: string, customInstructions: string | undefined): void {
    let sessions = this.sessionCustomInstructions.get(backend);
    if (!sessions) {
      sessions = new Map();
      this.sessionCustomInstructions.set(backend, sessions);
    }
    sessions.set(nativeId, customInstructions);
  }

  private resumedConfigStale(chat: Chat, backend: Backend, session: AgentSession, instructions: string | undefined): boolean {
    // A live Mesh reattach does not apply resume instructions. After a controller
    // upgrade the retained worker may never have received the automation link.
    if (session.continuity === "live" && (session.configStale || (chat.config.automationContext
      && this.sessionCustomInstructions.get(backend)?.get(session.id) !== instructions))) {
      return true;
    }
    this.rememberSessionCustomInstructions(backend, session.id, instructions);
    return false;
  }

  async ensureSession(
    chat: Chat,
    backend: Backend,
    options?: {
      workingDirectory?: ChatDirectoryResolution;
      signal?: AbortSignal;
      skipStaleReload?: boolean;
    },
  ): Promise<Chat> {
    throwIfAborted(options?.signal);
    if (chat.state.session?.id) {
      let existing: Awaited<ReturnType<typeof resumeOwnedHarnessSession>>;
      let customInstructions: string | undefined;
      try {
        const context = await this.sessionContext(chat, backend);
        customInstructions = await this.resolveCustomInstructions(chat);
        const storedBinding = chat.state.session.binding;
        const expectedBinding: HarnessConversationBinding = {
          ...context,
          adapter: backend.harness.capabilities.adapter,
          nativeId: chat.state.session.id,
          ...(storedBinding?.htmlArtifacts === 1 ? { htmlArtifacts: 1 as const } : {}),
        };
        const recordedInstructions = this.sessionCustomInstructions.get(backend);
        if (
          storedBinding
          && backend.isConnected()
          && this.connectedMcpSignatures.get(backend) !== "\0stale"
          && this.isLiveObservedSession?.(chat.config.id, backend, expectedBinding)
          && recordedInstructions?.has(expectedBinding.nativeId)
          && recordedInstructions.get(expectedBinding.nativeId) === customInstructions
        ) {
          requireMatchingHarnessBinding(JSON.stringify(storedBinding), expectedBinding);
          return chat;
        }
        existing = await raceWithAbort(
          runHarnessOperation({ adapter: backend.harness.capabilities.adapter, operation: "resume", chatId: chat.config.id },
            () => resumeOwnedHarnessSession(
              backend,
              chat.state.session!,
              context,
              customInstructions || chat.config.scope === "home_dispatch" || chat.config.scope === "live_voice"
                ? {
                    ...(customInstructions ? { customInstructions } : {}),
                    ...(chat.config.scope === "home_dispatch" || chat.config.scope === "live_voice" ? { isolateInstructions: true } : {}),
                  }
                : undefined,
            )),
          options?.signal,
        );
        throwIfAborted(options?.signal);
      } catch (error) {
        if (error instanceof HarnessError && error.code === "harness_session_not_found") {
          await this.failChat(chat, error);
        }
        throw error;
      }
      if (!existing) {
        const error = new HarnessError("harness_session_not_found", "The saved harness session is unavailable.");
        await this.failChat(chat, error);
        throw error;
      }
      const configStale = this.resumedConfigStale(chat, backend, existing, customInstructions);
      const intentionallyReleased = chat.state.harness?.remoteExecutionReleased === true;
      const lostRemoteExecution = existing.continuity === "cold" && !intentionallyReleased;
      if (existing.binding) chat = await this.state.updateState(chat, {
        ...chat.state, session: { id: existing.id, binding: existing.binding },
        ...(lostRemoteExecution || intentionallyReleased ? {
          harness: {
            ...chat.state.harness,
            remoteExecutionReleased: undefined,
            ...(lostRemoteExecution ? { remoteExecutionLost: true as const } : {}),
          },
        } : {}),
      });
      if (existing.binding) await this.observe(chat.config.id, existing.binding, backend, existing.continuity === "live" ? "live" : true, options?.signal);
      const updated = await this.state.getChat(chat.config.id) ?? chat;
      if (configStale) {
        this.connectedMcpSignatures.set(backend, "\0stale");
        if (!options?.skipStaleReload
          && await this.canSafelyReloadConnectedBackend(updated, backend)) {
          const freshBackend = await this.ensureBackendConnected(updated, { signal: options?.signal });
          if (this.connectedMcpSignatures.get(freshBackend) !== "\0stale") {
            return await this.ensureSession(updated, freshBackend, { ...options, skipStaleReload: true });
          }
        }
      }
      return updated;
    }

    return this.createSession(chat, backend, {
      prepareWorkspace: !this.worktree.hasEstablishedWorkspaceContext(chat),
      workingDirectory: options?.workingDirectory,
      signal: options?.signal,
    });
  }

  async createSession(
    chat: Chat,
    backend: Backend,
    options: {
      prepareWorkspace: boolean;
      workingDirectory?: ChatDirectoryResolution;
      signal?: AbortSignal;
    },
  ): Promise<Chat> {
    throwIfAborted(options.signal);
    const working = options.workingDirectory
      ? { ...options.workingDirectory, chat }
      : await this.worktree.resolveWorkingDirectory(chat, options);
    const stagedWorking = {
      ...working,
      chat: await this.state.updateStartupStage(working.chat, "creating_session", {
        expectedStatus: working.chat.state.status,
      }),
    };
    throwIfAborted(options.signal);
    const context = await this.sessionContext(stagedWorking.chat, backend);
    const customInstructions = await this.resolveCustomInstructions(stagedWorking.chat);
    const sessionPromise = runHarnessOperation({ adapter: backend.harness.capabilities.adapter, operation: "create", chatId: chat.config.id }, () => createOwnedHarnessSession(backend, {
      title: `Clanky Chat: ${stagedWorking.chat.config.name}`,
      directory: stagedWorking.directory,
      model: stagedWorking.chat.config.model.modelID,
      providerID: stagedWorking.chat.config.model.providerID,
      ...(customInstructions ? { customInstructions } : {}),
      ...(stagedWorking.chat.config.scope === "home_dispatch" || stagedWorking.chat.config.scope === "live_voice" ? { isolateInstructions: true } : {}),
    }, context));
    let session: Awaited<typeof sessionPromise>;
    try {
      session = await raceWithAbort(sessionPromise, options.signal);
    } catch (error) {
      if (options.signal) {
        void sessionPromise.then(async (lateSession) => {
          if (!options.signal?.aborted) {
            return;
          }
          try {
            await withTimeout(
              backend.deleteSession(lateSession.id),
              5_000,
              `Timed out deleting cancelled chat session ${lateSession.id}`,
            );
          } catch (cleanupError) {
            log.warn("Failed to clean up a chat session created after cancellation", {
              chatId: chat.config.id,
              sessionId: lateSession.id,
              error: String(cleanupError),
            });
          }
        }).catch((lateError) => {
          log.debug("Cancelled chat session creation rejected after cancellation", {
            chatId: chat.config.id,
            error: String(lateError),
          });
        });
      }
      throw error;
    }
    throwIfAborted(options.signal);

    const created = await this.state.updateState(stagedWorking.chat, {
      ...stagedWorking.chat.state,
      session: {
        id: session.id,
        binding: session.binding,
      },
      ...(stagedWorking.chat.state.harness?.remoteExecutionReleased
        ? { harness: { ...stagedWorking.chat.state.harness, remoteExecutionReleased: undefined } }
        : {}),
      startedAt: stagedWorking.chat.state.startedAt ?? createTimestamp(),
      lastActivityAt: createTimestamp(),
      error: undefined,
    }, {
      expectedStatus: options.signal ? stagedWorking.chat.state.status : undefined,
    });
    this.rememberSessionCustomInstructions(backend, session.id, customInstructions);
    if (session.binding) await this.observe(chat.config.id, session.binding, backend);
    return await this.state.getChat(chat.config.id) ?? created;
  }

  async forkSession(
    chat: Chat,
    sourceSessionId: string,
    backend: Backend,
    options: {
      directory: string;
      signal?: AbortSignal;
    },
  ): Promise<Chat> {
    throwIfAborted(options.signal);
    const context = await this.sessionContext(chat, backend);
    const customInstructions = await this.resolveCustomInstructions(chat);
    const sessionPromise = runHarnessOperation(
      { adapter: backend.harness.capabilities.adapter, operation: "create", chatId: chat.config.id },
      () => forkOwnedHarnessSession(backend, sourceSessionId, {
        title: `Clanky Side chat: ${chat.config.name}`,
        directory: options.directory,
        model: chat.config.model.modelID,
        providerID: chat.config.model.providerID,
        ...(chat.config.model.variant ? { variant: chat.config.model.variant } : {}),
        ...(customInstructions ? { customInstructions } : {}),
      }, context),
    );
    const session = await raceWithAbort(sessionPromise, options.signal);
    throwIfAborted(options.signal);

    const forked = await this.state.mutateState(chat.config.id, (current) => ({
      ...current.state,
      session: {
        id: session.id,
        binding: session.binding,
      },
      startedAt: current.state.startedAt ?? createTimestamp(),
      lastActivityAt: createTimestamp(),
      error: undefined,
    }));
    this.rememberSessionCustomInstructions(backend, session.id, customInstructions);
    if (session.binding) await this.observe(chat.config.id, session.binding, backend);
    return await this.state.getChat(chat.config.id) ?? forked;
  }

  async reconnectSession(chat: Chat, options: ReconnectChatOptions = {}): Promise<Chat> {
    let reconnectingChat = chat;
    const restoreDoneOnLimit = chat.state.status === "done"
      || chat.state.harness?.providerLimit?.restoreStatus === "done";
    const doneRestorePatch = (current: Chat) => {
      const limit = current.state.harness?.providerLimit;
      if (!limit || limit.restoreStatus === "done" || (!restoreDoneOnLimit && current.state.status !== "done")) {
        return {};
      }
      return {
        harness: {
          ...current.state.harness,
          providerLimit: { ...limit, restoreStatus: "done" as const },
        },
      };
    };
    let cancelRecovery: (() => void) | undefined;
    try {
      const backend = await this.ensureBackendConnected(chat, options);
      if (backend.harness.capabilities.remoteContinuity === 1 && options.signal) {
        // Cancel this attachment's I/O, not the worker-owned native execution.
        cancelRecovery = () => backend.abortAllSubscriptions(
          new HarnessError("harness_transport_closed", "Remote conversation reattachment was cancelled."),
        );
        options.signal.addEventListener("abort", cancelRecovery, { once: true });
        if (options.signal.aborted) {
          cancelRecovery();
          options.signal.throwIfAborted();
        }
      }
      const retainedRemote = backend.harness.capabilities.remoteContinuity === 1;
      reconnectingChat = await this.state.mutateState(chat.config.id, (current) => {
        const currentLimit = current.state.harness?.providerLimit;
        return {
          ...current.state,
          status: "reconnecting",
          error: currentLimit ? current.state.error : undefined,
          ...doneRestorePatch(current),
          ...(retainedRemote ? { connectionStatus: "connecting" as const } : { lastActivityAt: createTimestamp() }),
        };
      }, { statusChangedAt: retainedRemote || restoreDoneOnLimit ? null : undefined });
      if (!reconnectingChat.state.session?.id) {
        reconnectingChat = await this.ensureSession(reconnectingChat, backend, {
          signal: options.signal,
        });
        return await this.finishReconnect(reconnectingChat, restoreDoneOnLimit);
      }

      const context = await this.sessionContext(reconnectingChat, backend);
      const customInstructions = await this.resolveCustomInstructions(reconnectingChat);
      const savedSession = reconnectingChat.state.session;
      const existing = await runHarnessOperation({ adapter: backend.harness.capabilities.adapter, operation: "resume", chatId: chat.config.id }, () => resumeOwnedHarnessSession(
        backend,
        savedSession,
        context,
        customInstructions || reconnectingChat.config.scope === "home_dispatch" || reconnectingChat.config.scope === "live_voice"
          ? {
              ...(customInstructions ? { customInstructions } : {}),
              ...(reconnectingChat.config.scope === "home_dispatch" || reconnectingChat.config.scope === "live_voice" ? { isolateInstructions: true } : {}),
            }
          : undefined,
      ));
      if (!existing) {
        throw new HarnessError("harness_session_not_found", "The saved harness session is unavailable.");
      }
      const configStale = this.resumedConfigStale(reconnectingChat, backend, existing, customInstructions);
      const continuityUnsupported = hasRemoteChatContinuity(reconnectingChat)
        && backend.harness.capabilities.remoteContinuity !== 1;
      const intentionallyReleased = reconnectingChat.state.harness?.remoteExecutionReleased === true;
      if (existing.continuity === "cold" || continuityUnsupported) {
        const lostRemoteExecution = continuityUnsupported || !intentionallyReleased;
        reconnectingChat = await this.state.mutateState(chat.config.id, (current) => ({
          ...current.state, pendingPermissionRequests: [],
          harness: {
            ...current.state.harness,
            remoteExecutionReleased: undefined,
            ...(lostRemoteExecution ? { remoteExecutionLost: true as const } : {}),
            questions: closeOpenQuestions(current.state.harness?.questions, "expired"),
          },
        }));
      } else if (existing.continuity === "live" && existing.pendingInteractions) {
        const pending = existing.pendingInteractions;
        reconnectingChat = await this.state.mutateState(chat.config.id, (current) => ({
          ...current.state,
          pendingPermissionRequests: current.state.pendingPermissionRequests?.filter((request) => pending.permissions.includes(request.requestId)),
          harness: {
            ...current.state.harness,
            questions: current.state.harness?.questions?.map((request) =>
              request.responseMode !== "message" && request.conversation.nativeId === existing.id
                && isQuestionOpen(request) && !pending.questions.includes(request.requestId)
                ? { ...request, status: pending.resolvedQuestions[request.requestId] ?? "expired", resolvedAt: createTimestamp() }
                : request),
          },
        }));
      }
      if (existing.binding) reconnectingChat = await this.state.mutateState(chat.config.id, (current) => ({
        ...current.state, session: { id: existing.id, binding: existing.binding },
      }));
      if (existing.binding) await this.observe(chat.config.id, existing.binding, backend, existing.continuity === "live" ? "live" : true, options.signal);
      if (configStale) {
        this.connectedMcpSignatures.set(backend, "\0stale");
      }
      return await this.finishReconnect(reconnectingChat, restoreDoneOnLimit);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (reconnectingChat === chat && !hasRemoteChatContinuity(chat)) throw error;
      if (hasRemoteChatContinuity(reconnectingChat) && isDomainError(error)
        && ["harness_transport_closed", "mesh_execution_unreachable", "mesh_execution_endpoint_unavailable",
          "mesh_worker_connection_unavailable", "mesh_relay_unavailable", "mesh_execution_session_invalid"].includes(error.code)) {
        const disconnected = await this.state.mutateState(chat.config.id, (current) => ({
          ...current.state,
          status: "reconnecting",
          connectionStatus: "disconnected",
          startupStage: undefined,
          ...doneRestorePatch(current),
        }), { statusChangedAt: null });
        this.state.emitChatUpdated(disconnected);
        throw error;
      }
      await this.failChat(reconnectingChat, error);
      throw error;
    } finally {
      if (cancelRecovery) options.signal?.removeEventListener("abort", cancelRecovery);
    }
  }

  async createSessionFromHistory(
    chat: Chat,
    options: ReconnectChatOptions & { directory: string },
  ): Promise<Chat> {
    const recovery = chat.state.harness?.historyRecovery;
    const recoveryId = recovery?.id;
    if (
      chat.state.status !== "starting"
      || !recoveryId
      || recovery?.status !== "exporting"
    ) {
      throw new HarnessError(
        "harness_runtime_unavailable",
        "The chat is not in a valid history-recovery session startup.",
      );
    }

    const originalExecutionHost = chat.config.executionHostBinding;
    const originalSessionId = chat.state.session?.id;
    let hostUpdated = false;
    try {
      const source = chat.config.source;
      const currentHost = source?.kind === "execution_host"
        ? source.executionHost
        : (await this.state.getWorkspace(getChatWorkspaceId(chat)))?.executionHostBinding;
      if (!currentHost || !executionHostBindingsEqual(currentHost, recovery.executionHost)) {
        throw new DomainError(
          "chat_history_recovery_conflict",
          "The chat's execution host changed while its recovery history was being exported. Continue from history again.",
        );
      }
      if (
        !originalExecutionHost
        || !executionHostBindingsEqual(originalExecutionHost, recovery.executionHost)
      ) {
        if (!await this.disconnectChat(chat.config.id)) {
          throw new HarnessError(
            "harness_transport_closed",
            "The previous chat backend could not be disconnected. The chat was not rebound.",
          );
        }
        throwIfAborted(options.signal);
        const updated = await this.state.updateConfig(chat.config.id, {
          ...chat.config,
          executionHostBinding: recovery.executionHost,
          updatedAt: createTimestamp(),
        });
        if (!updated) {
          throw new HarnessError("harness_session_not_found", "The chat is unavailable.");
        }
        hostUpdated = true;
        chat = updated;
      }
      const workingDirectory: ChatDirectoryResolution = {
        chat,
        directory: options.directory,
      };
      const backend = await this.ensureBackendConnected(
        chat,
        options,
        workingDirectory,
      );
      if (backend.getDirectory() !== options.directory) {
        throw new HarnessError(
          "harness_runtime_unavailable",
          "The selected execution host is not using the directory that contains the recovery history.",
        );
      }
      const created = await this.createSession(chat, backend, {
        prepareWorkspace: false,
        workingDirectory,
        signal: options.signal,
      });
      if (
        created.state.status !== "starting"
        || created.state.harness?.historyRecovery?.id !== recoveryId
        || created.state.harness.historyRecovery.status !== "exporting"
      ) {
        throw new HarnessError(
          "harness_runtime_unavailable",
          "The chat changed while the replacement provider session was being created.",
        );
      }
      return created;
    } catch (error) {
      if (hostUpdated) {
        const latest = await this.state.getChat(chat.config.id);
        if (latest && latest.state.session?.id === originalSessionId) {
          await this.state.updateConfig(chat.config.id, {
            ...latest.config,
            executionHostBinding: originalExecutionHost,
            updatedAt: createTimestamp(),
          });
        }
      }
      if (!options.signal?.aborted) {
        const latest = await this.state.getChat(chat.config.id);
        if (latest) {
          await this.failChat(latest, error);
        }
      }
      throw error;
    }
  }

  async disconnectChat(chatId: string, options: { preserveRemote?: boolean; signal?: AbortSignal } = {}): Promise<boolean> {
    const previousTracked = this.connectedChats.get(chatId);
    this.untrackConnectedChat(chatId);
    try {
      await this.cancelPrewarm(chatId, { disconnectIfUnused: false });
      const chat = await this.state.getChat(chatId);
      let backend = this.getInitializedChatBackend(chatId);
      if (
        !options.preserveRemote
        && chat
        && (hasRemoteChatContinuity(chat) || hasPersistedRemoteExecution(chat))
        && !backend?.isConnected()
      ) {
        backend = await this.ensureBackendConnected(chat, { signal: options.signal, releaseOnly: true });
      }
      const preserve = options.preserveRemote && backend?.harness.capabilities.remoteContinuity === 1;
      const retained = backend?.harness.capabilities.remoteContinuity === 1;
      await this.onNativeDisconnect?.(chatId);
      await harnessActivityService.close({ kind: "chat", id: chatId }, retained ? "detach" : "settle");
      let releaseError: unknown;
      if (backend && retained && !preserve) {
        try {
          if (!backend.releaseRemoteExecution) throw new HarnessError("harness_unsupported_feature", "The retained remote runtime cannot be explicitly released.");
          await backend.releaseRemoteExecution(options.signal);
        } catch (error) {
          releaseError = error;
          log.warn("Remote execution release remains unconfirmed", { chatId, error: String(error) });
        }
      }
      if (!preserve && chat) {
        let stateChanged = false;
        const markReleased = !releaseError && retained;
        try {
          const updated = await this.state.mutateState(chatId, (current) => {
            const hasOpenQuestions = current.state.harness?.questions?.some(
              (question) => isQuestionOpen(question) && question.status !== "queued",
            ) ?? false;
            const questions = hasOpenQuestions
              ? closeOpenQuestions(current.state.harness?.questions, "expired")
              : current.state.harness?.questions;
            const activity = current.state.harness?.activity?.observation === "available"
              ? { observation: "unavailable" as const, reason: "disconnected" as const }
              : current.state.harness?.activity;
            const questionsChanged = questions !== current.state.harness?.questions;
            const activityChanged = activity !== current.state.harness?.activity;
            const releasedChanged = markReleased && current.state.harness?.remoteExecutionReleased !== true;
            const connectionChanged = current.state.connectionStatus !== "disconnected";
            if (!questionsChanged && !activityChanged && !releasedChanged && !connectionChanged) return undefined;
            stateChanged = true;
            return {
              ...current.state,
              connectionStatus: "disconnected",
              harness: questionsChanged || activityChanged || releasedChanged
                ? {
                    ...current.state.harness,
                    ...(questionsChanged ? { questions } : {}),
                    ...(activityChanged ? { activity } : {}),
                    ...(releasedChanged ? { remoteExecutionReleased: true as const } : {}),
                  }
                : current.state.harness,
            };
          });
          if (stateChanged && !updated.state.interruptRequested && updated.state.status !== "interrupting") {
            this.state.emitChatUpdated(updated);
          }
        } catch (error) {
          if (!(isDomainError(error) && error.code === "harness_session_not_found")) throw error;
        }
      }
      const directBackend = this.directChatBackends.get(chatId);
      let directDisconnectError: unknown;
      if (directBackend) {
        try {
          directBackend.abortAllSubscriptions();
          await directBackend.disconnect();
          this.directChatBackends.delete(chatId);
        } catch (error) {
          directDisconnectError = error;
          log.error("Failed to disconnect execution-host chat backend", { chatId, error: String(error) });
        }
      }
      await this.stopLocalMcpProxy(chatId);
      const backendDisconnected = await this.backendManager.disconnectConversation(chatId);
      if (releaseError) throw releaseError;
      if (directDisconnectError) {
        throw directDisconnectError;
      }
      return backendDisconnected;
    } finally {
      if (previousTracked && !this.shuttingDown && this.getInitializedChatBackend(chatId)?.isConnected()) {
        this.connectedChats.set(chatId, { ...previousTracked, lastBusyAt: Date.now() });
        this.ensureIdleSweepTimer();
      }
    }
  }

  async releasePersistedRemoteExecution(
    target: PersistedRemoteExecutionTarget,
    signal?: AbortSignal,
  ): Promise<void> {
    if (target.binding.executionHost?.host.kind !== "mesh") {
      return;
    }
    const isDirectHost = target.source?.kind === "execution_host";
    if (!isDirectHost) {
      if (!target.workspaceId) {
        throw new DomainError("workspace_not_found", "Workspace not found for pending remote release.");
      }
      const workspace = await this.state.getWorkspace(target.workspaceId);
      if (!workspace) {
        throw new DomainError("workspace_not_found", `Workspace not found: ${target.workspaceId}`);
      }
    }
    const now = createTimestamp();
    const snapshot: Chat = {
      config: {
        id: target.chatId,
        name: `Home Dispatch ${target.chatId.slice(0, 8)}`,
        workspaceId: target.workspaceId ?? undefined,
        source: target.source ?? (target.workspaceId ? { kind: "workspace", workspaceId: target.workspaceId } : undefined),
        directory: target.binding.directory || target.directory,
        scope: "home_dispatch",
        mode: "chat",
        useWorktree: false,
        model: { providerID: "", modelID: "", variant: "" },
        createdAt: now,
        updatedAt: now,
      },
      state: {
        id: target.chatId,
        revision: 0,
        status: "stopped",
        connectionStatus: "disconnected",
        session: {
          id: target.binding.nativeId,
          binding: target.binding,
        },
        harness: {
          capabilities: {
            adapter: target.binding.adapter,
            experimental: false,
            steering: "unsupported",
            activity: "unavailable",
            stopScopes: [],
            remoteContinuity: 1,
          },
        },
        messages: [],
        logs: [],
        toolCalls: [],
        lastActivityAt: now,
      },
    };
    const backend = await this.ensureBackendConnected(snapshot, { signal, releaseOnly: true });
    let releaseError: unknown;
    try {
      if (backend.harness.capabilities.remoteContinuity === 1) {
        if (!backend.releaseRemoteExecution) {
          throw new HarnessError(
            "harness_unsupported_feature",
            "The retained remote runtime cannot be explicitly released.",
          );
        }
        await backend.releaseRemoteExecution(signal);
      }
    } catch (error) {
      releaseError = error;
    } finally {
      const directBackend = this.directChatBackends.get(target.chatId);
      if (directBackend) {
        try {
          directBackend.abortAllSubscriptions();
          await directBackend.disconnect();
        } catch {
          // Best-effort local proxy disconnect after release attempt.
        } finally {
          this.directChatBackends.delete(target.chatId);
        }
      }
      await this.backendManager.disconnectConversation(target.chatId).catch(() => {});
    }
    if (releaseError) {
      throw releaseError;
    }
  }

  private async stopLocalMcpProxy(chatId: string): Promise<void> {
    const entry = this.localMcpProxies.get(chatId);
    if (!entry) return;
    this.localMcpProxies.delete(chatId);
    try {
      await entry.proxy.stop();
    } catch (error) {
      log.warn("Failed to stop local MCP proxy", { chatId, error: String(error) });
    }
  }

  private async resolveCustomInstructions(chat: Chat): Promise<string | undefined> {
    if (chat.config.scope === "home_dispatch") {
      return getHomeDispatchInstructions(chat.config.id);
    }
    if (chat.config.scope === "live_voice") {
      return getLiveVoiceInstructions(chat.config.id);
    }
    const agentBundle = chat.config.agentProfile
      ? await loadChatAgentBundle(chat.config.id)
      : null;
    if (chat.config.agentProfile && !agentBundle) {
      throw new DomainError(
        "agent_bundle_missing",
        "The saved agent configuration bundle for this chat is missing. Recreate the chat to continue.",
      );
    }
    const appendSideChatInstructions = (base: string | undefined): string | undefined => {
      if (chat.config.scope !== "side_chat") return base;
      return base ? `${base}\n\n${SIDE_CHAT_INSTRUCTIONS}` : SIDE_CHAT_INSTRUCTIONS;
    };
    if (isExecutionHostChat(chat)) {
      const base = agentBundle
        ? composeCustomAgentInstructions({
            agentProfile: chat.config.agentProfile,
            agentBundle,
          })
        : undefined;
      return appendSideChatInstructions(base);
    }
    const workspace = await this.state.getWorkspace(getChatWorkspaceId(chat));
    if (!workspace) {
      const base = agentBundle
        ? composeCustomAgentInstructions({ agentProfile: chat.config.agentProfile, agentBundle })
        : undefined;
      return appendSideChatInstructions(base);
    }
    const userInstructions = workspace.includeUserInstructions
      ? await preferencesManager.getAgentInstructions(requireExecutionOwnerUserId())
      : undefined;
    return appendSideChatInstructions(composeCustomAgentInstructions({
      userInstructions,
      workspaceInstructions: workspace.agentInstructions,
      automationContext: chat.config.automationContext,
      agentProfile: chat.config.agentProfile,
      agentBundle,
    }));
  }

  private async sessionContext(chat: Chat, backend: Backend): Promise<Omit<HarnessConversationBinding, "adapter" | "nativeId">> {
    const adapter = backend.harness.capabilities.adapter;
    const controlTools = isClankyControlChat(chat, adapter) || hasScopedAgentControl(chat, adapter);
    const connectedControl = this.connectedControlStates.get(backend);
    if (connectedControl !== undefined && connectedControl !== controlTools) {
      throw new HarnessError("harness_transport_closed", "The Clanky control mode changed while the chat was connected. Reconnect before continuing.");
    }
    if (controlTools && backend.harness.capabilities.clankyControlTools !== true) {
      throw new HarnessError("harness_unsupported_feature", "This execution host does not support Clanky control tools.");
    }
    const unattended = chat.config.scope === "home_dispatch"
      || chat.config.scope === "live_voice"
      || (chat.config.scope === "automation"
        && (await managedContextIdentityResolver.forChatSnapshot(chat)).contextType === "automation_run");
    return {
      ownerId: requireExecutionOwnerUserId(),
      contextId: chat.config.id,
      questionPolicy: unattended ? "unattended" as const : "interactive" as const,
      ...(backend.harness.capabilities.secretFiles === 1 ? { secretFiles: 1 as const } : {}),
      directory: backend.getDirectory(),
      executionHost: chat.config.source?.kind === "execution_host" ? chat.config.source.executionHost : chat.config.executionHostBinding,
      ...(controlTools ? {
        controlTools: true,
        controlChatId: chat.config.id,
      } : {}),
    };
  }

  private async observe(chatId: string, binding: HarnessConversationBinding, backend: Backend, recover: boolean | "live" = false, signal?: AbortSignal): Promise<void> {
    if (this.onNativeSession) {
      const chat = await this.state.getChat(chatId);
      if (!chat) throw new HarnessError("harness_session_not_found", "The chat is unavailable.");
      await this.onNativeSession(chat, backend, binding, recover, signal);
    }
    await harnessActivityService.observe({ kind: "chat", id: chatId }, binding, backend);
    await backend.startObservation?.(binding.nativeId, signal);
    if (backend.harness.capabilities.remoteContinuity === 1) {
      await this.state.mutateState(chatId, (current) => ({
        ...current.state,
        connectionStatus: "connected",
        ...(current.state.harness?.remoteExecutionReleased
          ? { harness: { ...current.state.harness, remoteExecutionReleased: undefined } }
          : {}),
      }));
    }
    this.touchConnectedChat(chatId);
  }

  async configureSessionModel(
    backend: Backend,
    sessionId: string,
    desiredModel: string,
    desiredVariant?: string,
  ): Promise<void> {
    const adapter = backend.harness.capabilities.adapter;
    await runHarnessOperation({ adapter, operation: "configure", conversationId: sessionId }, async () => {
      await backend.setSessionModel(sessionId, desiredModel);
      if (desiredVariant !== undefined) {
        const optionId = adapter === "opencode2" ? "variant" : "reasoning_effort";
        await backend.setConfigOption(sessionId, optionId, desiredVariant);
      }
    });
  }

  private async ensureExecutionHostBackendConnected(
    chat: Chat,
    options: ReconnectChatOptions & { releaseOnly?: boolean },
  ): Promise<Backend> {
    const source = chat.config.source;
    if (source?.kind !== "execution_host") {
      throw new Error(`Chat is not execution-host backed: ${chat.config.id}`);
    }
    const directory = source.directory || chat.config.directory;
    if (!source.adapter) throw new HarnessError("harness_model_not_available", "The selected execution-host adapter is unavailable.");
    const { provider } = createAgentSettings(source.adapter);
    const existing = await this.backendManager.getConnectedExecutionHostBackend({
      connectionId: chat.config.id,
      binding: source.executionHost,
      provider,
      directory,
    });
    if (existing) {
      this.directChatBackends.set(chat.config.id, existing);
      return existing;
    }
    const { backend, settings } = await this.backendManager.createBackendForExecutionHost(
      chat.config.id,
      source.executionHost,
      provider,
    );
    const agentBundle = !options.releaseOnly && chat.config.agentProfile
      ? await loadChatAgentBundle(chat.config.id)
      : null;
    if (!options.releaseOnly && chat.config.agentProfile && !agentBundle) {
      throw new DomainError(
        "agent_bundle_missing",
        "The saved agent configuration bundle for this chat is missing. Recreate the chat to continue.",
      );
    }
    const baseScopedControl = agentBundle
      ? createDirectHostAgentControlConnection(chat, agentBundle)
      : undefined;
    const scopedControl = chat.config.scope === "side_chat"
      ? createDirectHostSideChatControlConnection(chat, baseScopedControl)
      : baseScopedControl;
    const controlTools = Boolean(scopedControl);
    this.directChatBackends.set(chat.config.id, backend);
    await runHarnessOperation({ adapter: backend.harness.capabilities.adapter, operation: "connect", chatId: chat.config.id }, async () => backend.connect({
      ...buildConnectionConfig(settings, directory,
        await sshKeyAccessService.environment(requireExecutionOwnerUserId(), { kind: "host", host: source.executionHost.host }),
      ),
      ...(scopedControl ? { control: scopedControl, controlTools: true } : {}),
      continuity: await this.continuityConfig(chat, options.releaseOnly),
    }, options.signal));
    this.connectedControlStates.set(backend, controlTools);
    return backend;
  }

  private async failChat(chat: Chat, error: unknown): Promise<Chat> {
    const message = error instanceof Error ? error.message : String(error);
    const errorCode = isDomainError(error) ? error.code : undefined;
    const details = isDomainError(error) ? error.details : undefined;
    const diagnostic = logHarnessFailure(error, {
      adapter: chat.state.session?.binding?.adapter, operation: "resume", chatId: chat.config.id, details,
    });
    return this.state.markChatError(chat, message, errorCode, { ...details, diagnostic });
  }

  private isChatStateReleasable(chat: Chat): boolean {
    if (chat.config.scope === "automation" || chat.config.scope === "home_dispatch" || chat.config.scope === "live_voice") return false;
    if (!RELEASABLE_IDLE_STATUSES.has(chat.state.status)) return false;
    if (chat.state.interruptRequested) return false;
    if (chat.state.queuedMessages?.some((entry) => entry.draft !== true)) return false;
    if (chat.state.pendingPermissionRequests?.some((request) => request.status === "pending")) return false;
    if (chat.state.harness?.questions?.some(isQuestionOpen)) return false;
    if (chat.state.harness?.providerLimit?.continuation?.status === "attempting") return false;
    return true;
  }

  private async canSafelyReleaseConnectedBackend(chat: Chat, backend: Backend): Promise<boolean> {
    const chatId = chat.config.id;
    if (this.hasActiveStream(chatId) || this.hasPendingStartup(chatId) || this.hasPendingConnection(chatId)) {
      return false;
    }
    const latest = await this.state.getChat(chatId) ?? chat;
    if (!this.isChatStateReleasable(latest)) return false;
    const sessionId = latest.state.session?.id;
    if (!sessionId) return true;
    if (backend.isObservationRecovering?.(sessionId)) return false;
    if (backend.harness.capabilities.activity === "unavailable") return true;
    try {
      const activity = await backend.harness.getActivity(sessionId);
      if (activity.observation !== "available"
        || activity.principalProcessing
        || activity.activities.some((entry) => !isHarnessActivitySettled(entry))) {
        return false;
      }
    } catch {
      return false;
    }
    if (this.hasActiveStream(chatId) || this.hasPendingStartup(chatId) || this.hasPendingConnection(chatId)) {
      return false;
    }
    const afterProbe = await this.state.getChatSummary(chatId);
    return afterProbe !== null && this.isChatStateReleasable(afterProbe);
  }

  private async canSafelyReloadConnectedBackend(chat: Chat, backend: Backend): Promise<boolean> {
    const latest = await this.state.getChat(chat.config.id) ?? chat;
    if (this.hasActiveStream(latest.config.id)) return false;
    if (["streaming", "waiting"].includes(latest.state.status)) return false;
    if (latest.state.pendingPermissionRequests?.length) return false;
    if (latest.state.harness?.questions?.some(isQuestionOpen)) return false;
    const sessionId = latest.state.session?.id;
    if (!sessionId) return true;
    if (backend.isObservationRecovering?.(sessionId)) return false;
    if (backend.harness.capabilities.activity === "unavailable") return true;
    try {
      const activity = await backend.harness.getActivity(sessionId);
      return activity.observation === "available"
        && !activity.principalProcessing
        && !activity.activities.some((entry) => !isHarnessActivitySettled(entry));
    } catch {
      return false;
    }
  }

  private async continuityConfig(chat: Chat, releaseOnly = false) {
    if (!releaseOnly && chat.config.scope === "home_dispatch") return undefined;
    if (!releaseOnly && chat.config.scope === "automation") {
      const run = await loadAutomationRunSummaryByChatId(chat.config.id);
      if (!run) throw new DomainError("automation_run_not_found", "The automation execution owner is unavailable.");
      if (isAutomationCodeEnabled(run.configSnapshot)) return undefined;
    }
    return { contextId: chat.config.id, binding: chat.state.session?.binding ?? undefined };
  }

  private async finishReconnect(chat: Chat, restoreDoneOnLimit = false): Promise<Chat> {
    const retainedRemote = hasRemoteChatContinuity(chat);
    const preserveDoneTimestamp = restoreDoneOnLimit
      || chat.state.harness?.providerLimit?.restoreStatus === "done";
    return this.state.mutateState(chat.config.id, (current) => {
      if (current.state.status !== "reconnecting") return undefined;
      const waiting = current.state.harness?.questions?.some((request) => request.blocking && isQuestionOpen(request));
      const limit = current.state.harness?.providerLimit;
      const shouldRestoreDone = Boolean(limit && (restoreDoneOnLimit || limit.restoreStatus === "done"));
      const status = waiting ? "waiting" : this.hasActiveStream(chat.config.id) ? "streaming"
        : limit ? (shouldRestoreDone ? "done" : "blocked") : "idle";
      return {
        ...current.state,
        status,
        error: status === "blocked" || (status === "done" && Boolean(limit))
          ? current.state.error
          : undefined,
        connectionStatus: isExecutionHostChat(current) || hasRemoteChatContinuity(current)
          ? "connected"
          : current.state.connectionStatus,
        startupStage: undefined,
        ...(retainedRemote ? {} : { lastActivityAt: createTimestamp() }),
      };
    }, { statusChangedAt: retainedRemote || preserveDoneTimestamp ? null : undefined });
  }
}

function linkConnectionAbort(signal: AbortSignal | undefined, controller: AbortController): () => void {
  if (!signal) return () => {};
  const onAbort = () => controller.abort(signal.reason);
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}

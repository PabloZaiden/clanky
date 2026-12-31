/**
 * Public orchestration facade for long-lived harness-backed chats.
 */

import type {
  Chat,
  ChatSnapshot,
  TranscriptSnapshotOptions,
  ToolCallRecord,
  ConversationLogEntry,
} from "@/shared";
import { isStandaloneChat, shouldIncludeConversationTranscriptLog } from "@/shared";
import { isChatProviderLimitBlocked } from "@/shared/provider-limit";
import { HarnessError } from "../backends/harness-errors";
import type { ChatEvent } from "@/shared/events";
import { isQuestionOpen } from "@/shared/harness-questions";
import { chatEventEmitter, SimpleEventEmitter } from "./event-emitter";
import { KeyedOperationQueue } from "../utils/keyed-operation-queue";
import { ChatStateService } from "./chat-state-service";
import { ChatLifecycleService } from "./chat-lifecycle-service";
import { ChatSideChatService, type CreateSideChatOptions } from "./chat-side-chat-service";
import { registerSideChatParentMessageSender } from "./side-chat-parent-tool";
import { ChatTrashService } from "./chat-trash-service";
import type { ChatTrashQuery } from "@/contracts/schemas/chat-trash";
import type { ChatTotalsQuery, StatsQuery } from "@/contracts/schemas/stats";
import { listChatTotals, listUsageStats } from "../persistence/usage-stats";
import { ChatWorktreeService } from "./chat-worktree-service";
import { ChatSessionService } from "./chat-session-service";
import { ChatConversationService } from "./chat-conversation-service";
import { ChatInteractionService } from "./chat-interaction-service";
import { ChatQuestionService } from "./chat-question-service";
import { ChatHistoryExportService } from "./chat-history-export-service";
import { ChatHistoryRecoveryService } from "./chat-history-recovery-service";
import {
  CliSessionImportService,
  type CliSessionOptions,
} from "./cli-session-import-service";
import type { ExecutionHostRef } from "@/shared/execution-host";
import type { ListCliSessionsResult } from "@/shared/cli-session-import";
import type {
  ImportCliSessionRequest,
  ListCliSessionsQuery,
} from "@/contracts/schemas/cli-session-import";
import { ChatAttachmentService } from "./chat-attachment-service";
import { ChatDirectoryService } from "./chat-directory-service";
import type {
  ChatConfigUpdates,
  ChatInteractionPort,
  ChatMessageOptions,
  ChatServiceBundle,
  CreateAutomationRunChatOptions,
  CreateChatOptions,
  CreateExecutionHostChatOptions,
  ReconnectChatOptions,
} from "./chat-service-contracts";
import {
  canServeLiveTranscriptWithoutStorageRead,
  createTranscriptFromLiveState,
  getTranscriptSnapshotEtag,
  includeLiveTranscript,
  withLiveToolCallRevision,
} from "./transcript-service";
import type { ReplyToChatQuestionRequest } from "@/contracts/api";

export type {
  ChatConfigUpdates,
  ChatMessageOptions,
  CreateAutomationRunChatOptions,
  CreateChatOptions,
  CreateExecutionHostChatOptions,
  ReconnectChatOptions,
} from "./chat-service-contracts";

function createChatServices(emitter: SimpleEventEmitter<ChatEvent>): ChatServiceBundle {
  const state = new ChatStateService(emitter);
  const repositoryGroupOperations = new KeyedOperationQueue();
  const parentLifecycleOperations = new KeyedOperationQueue();
  const worktree = new ChatWorktreeService({ state, repositoryGroupOperations });
  const historyExport = new ChatHistoryExportService({ state });
  const attachments = new ChatAttachmentService(state);

  let conversation: ChatConversationService | undefined;
  let interaction: ChatInteractionService | undefined;
  let sideChats: ChatSideChatService | undefined;
  const session = new ChatSessionService({
    state,
    worktree,
    hasActiveStream: (chatId: string) => conversation?.hasActiveStream(chatId) ?? false,
    hasPendingStartup: (chatId: string) => (conversation?.hasPendingStartup(chatId) ?? false) || (sideChats?.hasPendingBootstrap(chatId) ?? false),
    isLiveObservedSession: (chatId, backend, binding) =>
      conversation?.isLiveObservedSession(chatId, backend, binding) ?? false,
    onNativeSession: async (chat, backend, binding, recover, signal) => {
      if (!conversation) throw new Error("Chat conversation service is not initialized");
      await conversation.observeNativeSession({ chat, backend, binding, recover, signal });
    },
    onNativeDisconnect: async (chatId) => {
      await conversation?.stopNativeObservation(chatId);
    },
  });
  worktree.setWorktreeReadyHandler((chat, directory) => {
    session.prewarmChatBackend(chat, { chat, directory });
  });
  const conversationService = new ChatConversationService({
    state,
    session,
    worktree,
    historyExport,
    attachments,
    emitter,
    scheduleQueuedMessageDrain: (chatId: string) => {
      if (!interaction) {
        throw new Error("Chat interaction service is not initialized");
      }
      interaction.scheduleQueuedMessageDrain(chatId);
    },
    hasSideChatBootstrap: (chatId: string) => sideChats?.hasPendingBootstrap(chatId) ?? false,
    cancelSideChatBootstrap: async (chatId: string) => {
      await sideChats?.cancelBootstrap(chatId);
    },
  });
  conversation = conversationService;
  const questions = new ChatQuestionService({
    state,
    session,
    attachments,
    hasActiveStream: (id: string) => conversationService.hasActiveStream(id),
    sendMessage: async (id, options) => {
      if (!interaction) throw new Error("Chat interaction service is not initialized");
      return interaction.sendMessage(id, options);
    },
  });
  conversationService.setQuestionHandler(async (chat, event, questionMessageId) => {
    if (!chat.state.session?.binding) throw new Error("Questions require an owned conversation");
    await questions.handle(chat.config.id, chat.state.session.binding, { event, questionMessageId });
  });

  const interactionService = new ChatInteractionService({
    state,
    conversation: conversationService,
    session,
    questions,
    attachments,
    assertSideChatRetryable: async (chatId: string) => {
      await sideChats?.assertCanRetryBootstrap(chatId);
    },
    retrySideChatBootstrap: async (chatId: string) => {
      if (!sideChats) {
        throw new Error("Side chat service is unavailable.");
      }
      return sideChats.retrySideChatBootstrap(chatId);
    },
  });
  interaction = interactionService;
  conversationService.setPermissionHandler((chat, backend, request) =>
    interactionService.handlePermissionAsked(chat, backend, request)
  );

  const lifecycle = new ChatLifecycleService({
    state,
    worktree,
    session,
    conversation: conversationService,
    historyExport,
    repositoryGroupOperations,
    parentLifecycleOperations,
    cancelSideChatBootstrap: async (chatId: string) => {
      await sideChats?.cancelBootstrap(chatId);
    },
  });
  const historyRecovery = new ChatHistoryRecoveryService({
    state,
    session,
    worktree,
    conversation: conversationService,
    historyExport,
  });
  const cliSessionImport = new CliSessionImportService({
    state,
    lifecycle,
    worktree,
    conversation: conversationService,
    historyExport,
  });

  const sideChatService = new ChatSideChatService({
    state,
    session,
    lifecycle,
    interaction: interactionService,
    conversation: conversationService,
    parentLifecycleOperations,
  });
  sideChats = sideChatService;

  return {
    trash: new ChatTrashService(state, lifecycle, conversationService, parentLifecycleOperations),
    state,
    lifecycle,
    sideChats: sideChatService,
    worktree,
    session,
    conversation: conversationService,
    interaction: interactionService,
    historyRecovery,
    cliSessionImport,
  };
}

export class ChatManager {
  private readonly services: ChatServiceBundle = createChatServices(chatEventEmitter);

  constructor() {
    registerSideChatParentMessageSender(async (parentChatId, message) => {
      const updated = await this.enqueueMessageOnly(parentChatId, { message });
      return { parentChatId, parentStatus: updated.state.status };
    });
  }

  emitPublishedHtmlRender(chatId: string, scope: Chat["config"]["scope"], log: ConversationLogEntry): void {
    this.services.conversation.emitPublishedHtmlRender(chatId, scope, log);
  }
  beginShutdown(): void {
    this.services.sideChats.beginShutdown();
    this.services.trash.beginShutdown();
    this.services.interaction.beginShutdown();
    this.services.conversation.beginShutdown();
  }

  async shutdown(): Promise<void> {
    this.beginShutdown();
    const failures: unknown[] = [];
    for (const shutdown of [
      () => this.services.sideChats.shutdown(),
      () => this.services.interaction.shutdown(),
      () => this.services.trash.drain(),
      () => this.services.conversation.shutdown(),
      () => this.services.session.shutdown(),
    ]) {
      try {
        await shutdown();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, "Chat shutdown failed.");
  }

  async createChat(options: CreateChatOptions): Promise<Chat> {
    return this.services.lifecycle.createChat(options);
  }

  async createChatHere(sourceChatId: string): Promise<Chat> {
    return this.services.lifecycle.createChatHere(sourceChatId);
  }

  async createAutomationRunChat(options: CreateAutomationRunChatOptions): Promise<Chat> {
    return this.services.lifecycle.createAutomationRunChat(options);
  }

  async createExecutionHostChat(options: CreateExecutionHostChatOptions): Promise<Chat> {
    return this.services.lifecycle.createExecutionHostChat(options);
  }

  async listSideChats(parentChatId: string): Promise<Chat[]> {
    return this.services.sideChats.listSideChats(parentChatId);
  }

  async listAttentionSideChats() {
    return this.services.sideChats.listAttentionSideChats();
  }

  async createSideChat(parentChatId: string, options: CreateSideChatOptions): Promise<Chat> {
    return this.services.sideChats.createSideChat(parentChatId, options);
  }

  async moveQueuedMessageToSideChat(parentChatId: string, queuedMessageId: string) {
    return this.services.sideChats.moveQueuedMessageToSideChat(parentChatId, queuedMessageId);
  }

  async deleteSideChat(parentChatId: string, sideChatId: string): Promise<boolean> {
    return this.services.sideChats.deleteSideChat(parentChatId, sideChatId);
  }

  async retrySideChatBootstrap(parentChatId: string, sideChatId: string): Promise<Chat> {
    return this.services.sideChats.retrySideChatBootstrap(sideChatId, parentChatId);
  }

  async getChat(chatId: string): Promise<Chat | null> {
    return this.services.state.getChat(chatId);
  }

  recoverProviderLimit(chatId: string, action: "continue" | "schedule" | "cancel"): Promise<Chat> {
    return this.services.interaction.recoverProviderLimit(chatId, action);
  }

  attemptProviderContinuation(chatId: string, interruptionId: string, recovering = false): Promise<Chat | null> {
    return this.services.interaction.attemptProviderContinuation(chatId, interruptionId, recovering);
  }

  async getAssistantMessage(chatId: string, messageId: string) {
    return this.services.conversation.getAssistantMessage(chatId, messageId);
  }

  async getMessage(chatId: string, messageId: string) {
    return this.services.conversation.getMessage(chatId, messageId);
  }

  async getChatSummary(chatId: string): Promise<Chat | null> {
    const chat = await this.services.state.getChatSummary(chatId);
    return chat ? this.services.conversation.withLiveActivity(chat) : null;
  }

  getActivity(chatId: string) { return this.services.session.getActivity(chatId); }

  stopActivity(chatId: string, activityId: string) { return this.services.session.stopActivity(chatId, activityId); }

  async getChatSummaries(): Promise<Chat[]> {
    return (await this.services.state.getChatSummaries())
      .map((chat) => this.services.conversation.withLiveActivity(chat));
  }

  async getChatsByWorkspace(workspaceId: string): Promise<Chat[]> {
    return this.services.state.getChatsByWorkspace(workspaceId);
  }

  async getWorkingDirectory(chat: Chat): Promise<string> {
    return (await this.services.worktree.resolveWorkingDirectory(chat, { prepareWorkspace: false })).directory;
  }

  getDiff(chatId: string, repository?: string) {
    return new ChatDirectoryService(this.services.state).getDiff(chatId, repository);
  }

  getFileDiff(chatId: string, base: string, path: string, repository?: string) {
    return new ChatDirectoryService(this.services.state).getFileDiff(chatId, base, path, repository);
  }

  getPlanningFile(chatId: string, file: "plan" | "status") {
    return new ChatDirectoryService(this.services.state).getPlanningFile(chatId, file);
  }

  getRepositoryContext(chatId: string, repository?: string) {
    return new ChatDirectoryService(this.services.state).getRepositoryContext(chatId, repository);
  }

  resolveGitHubReferences(
    chatId: string,
    references: readonly import("@/contracts/schemas/github-references").GitHubReferenceQueryItem[],
    options?: { forceRefresh?: boolean },
  ) {
    return new ChatDirectoryService(this.services.state).resolveGitHubReferences(chatId, references, options);
  }

  withCachedPullRequests(chats: Chat[], includePrivate: boolean): Promise<Chat[]> {
    const directory = new ChatDirectoryService(this.services.state);
    return Promise.all(chats.map((chat) => directory.withCachedPullRequests(chat, includePrivate)));
  }

  refreshPullRequests(chat: Chat, signal: AbortSignal): Promise<boolean> {
    return new ChatDirectoryService(this.services.state).refreshPullRequests(chat, { signal });
  }

  async getChatSummariesByWorkspace(workspaceId: string): Promise<Chat[]> {
    return (await this.services.state.getChatSummariesByWorkspace(workspaceId))
      .map((chat) => this.services.conversation.withLiveActivity(chat));
  }

  async getChildChatSummaries(parentChatId: string): Promise<Chat[]> {
    return (await this.services.state.getChildChatSummaries(parentChatId))
      .map((chat) => this.services.conversation.withLiveActivity(chat));
  }

  async deleteWorkspaceSubagentChats(workspaceId: string): Promise<void> {
    await this.services.lifecycle.deleteWorkspaceSubagentChats(workspaceId);
  }

  async getMostRecentWorkspaceChatModel(workspaceId: string) {
    return this.services.state.getMostRecentWorkspaceChatModel(workspaceId);
  }

  async getMostRecentExecutionHostChatModel(targetKey: string) {
    return this.services.state.getMostRecentExecutionHostChatModel(targetKey);
  }

  async getChatSnapshotHeaderRevision(
    chatId: string,
    options?: TranscriptSnapshotOptions,
  ): Promise<string | null> {
    const header = await this.services.state.getChatSnapshotHeader(chatId);
    if (!header) return null;
    const live = this.services.conversation.getLiveTranscript(chatId);
    const transcriptRevision = live
      ? `${header.transcriptMeta.revision}:${live.position.epoch}:${String(live.position.revision)}`
      : header.transcriptMeta.revision;
    return getTranscriptSnapshotEtag(
      transcriptRevision,
      { config: header.config, state: header.state },
      options,
    );
  }

  async getChatSnapshot(
    chatId: string,
    options?: TranscriptSnapshotOptions,
  ): Promise<ChatSnapshot | null> {
    const live = this.services.conversation.getLiveTranscript(chatId);
    if (live && canServeLiveTranscriptWithoutStorageRead(live, options)) {
      const header = await this.services.state.getChatSnapshotHeader(chatId);
      if (!header) return null;
      const latestLive = this.services.conversation.getLiveTranscript(chatId);
      if (latestLive && canServeLiveTranscriptWithoutStorageRead(latestLive, options)) {
        const transcript = createTranscriptFromLiveState(latestLive, {
          persistedRevision: header.transcriptMeta.revision,
          shouldIncludeLog: shouldIncludeConversationTranscriptLog,
        });
        return { config: header.config, state: header.state, transcript };
      }
    }
    const snapshot = await this.services.state.getChatSnapshot(chatId, options);
    if (!snapshot) return null;
    const currentLive = this.services.conversation.getLiveTranscript(chatId);
    const transcript = includeLiveTranscript(snapshot.transcript, currentLive,
      { window: options ?? {}, shouldIncludeLog: shouldIncludeConversationTranscriptLog });
    if (!options?.before && transcript.isPartial) {
      const loaded = new Set(transcript.messages.map((message) => message.id));
      const pending = new Set(snapshot.state.harness?.questions?.flatMap((request) =>
        isQuestionOpen(request) && request.transcript && request.secretIdentifier === undefined
          ? [request.transcript.questionMessageId] : []));
      const outsideWindow = [...pending].filter((id) => !loaded.has(id));
      if (outsideWindow.length) {
        const messages = await Promise.all(outsideWindow.map((id) =>
          currentLive?.messages.find((message) => message.id === id) ?? this.services.state.getChatMessage(chatId, id)));
        const openQuestionMessages = messages.filter((message) => message !== null);
        if (openQuestionMessages.length) return { ...snapshot, transcript: { ...transcript, openQuestionMessages } };
      }
    }
    return { ...snapshot, transcript };
  }

  async getChatToolCall(chatId: string, toolCallId: string): Promise<ToolCallRecord | null> {
    if (!await this.services.state.getChatSummary(chatId)) return null;
    const tool = this.services.conversation.getLiveTranscript(chatId)?.toolCalls.find((tool) => tool.id === toolCallId);
    return tool ? withLiveToolCallRevision(tool) : this.services.state.getChatToolCall(chatId, toolCallId);
  }

  async updateChat(chatId: string, updates: ChatConfigUpdates): Promise<Chat | null> {
    const updated = await this.services.lifecycle.updateChat(chatId, updates);
    if (!updated || updates.autoContinueOnProviderLimit === undefined || !isStandaloneChat(updated)) {
      return updated;
    }
    const limit = updated.state.harness?.providerLimit;
    if (updates.autoContinueOnProviderLimit) {
      if (
        updated.state.status === "blocked"
        && isChatProviderLimitBlocked(updated.state)
        && limit
        && limit.kind !== "billing"
        && limit.continuation?.status !== "scheduled"
        && limit.continuation?.status !== "attempting"
      ) {
        try {
          return await this.services.interaction.recoverProviderLimit(chatId, "schedule");
        } catch (error) {
          if (error instanceof HarnessError) {
            return updated;
          }
          throw error;
        }
      }
      return updated;
    }
    if (limit?.continuation) {
      return await this.services.interaction.recoverProviderLimit(chatId, "cancel");
    }
    return updated;
  }

  async markChatDone(chatId: string): Promise<Chat | null> {
    return this.services.lifecycle.markChatDone(chatId);
  }

  async reconnectSession(chatId: string, options: ReconnectChatOptions = {}): Promise<Chat | null> {
    return await this.services.trash.runLiveOperation(chatId, () => this.services.conversation.runStartupOperation(chatId, async (signal) => {
      const chat = await this.services.state.getChat(chatId);
      if (!chat) return null;
      const reconnected = await this.services.session.reconnectSession(chat, { ...options, signal });
      if (reconnected.state.status === "idle") {
        this.services.interaction.scheduleQueuedMessageDrain(chatId);
      }
      return reconnected;
    }, options.signal));
  }

  async continueFromHistory(
    chatId: string,
    options: ReconnectChatOptions = {},
  ): Promise<Chat | null> {
    return this.services.trash.runLiveOperation(chatId, () =>
      this.services.historyRecovery.continueFromHistory(chatId, options));
  }

  async listCliSessions(
    ref: ExecutionHostRef,
    query: ListCliSessionsQuery,
    options?: CliSessionOptions,
  ): Promise<ListCliSessionsResult> {
    return this.services.cliSessionImport.listSessions(ref, query, options);
  }

  async importCliSession(
    request: ImportCliSessionRequest,
    options?: CliSessionOptions,
  ): Promise<Chat> {
    return this.services.cliSessionImport.importSession(request, options);
  }

  async sendMessage(chatId: string, options: ChatMessageOptions): Promise<Chat> {
    return this.services.interaction.sendMessage(chatId, options);
  }

  async enqueueMessageOnly(chatId: string, options: ChatMessageOptions): Promise<Chat> {
    return this.services.interaction.enqueueMessageOnly(chatId, options);
  }

  async editQueuedMessage(chatId: string, queuedMessageId: string) {
    return this.services.interaction.editQueuedMessage(chatId, queuedMessageId);
  }

  async removeQueuedMessage(chatId: string, queuedMessageId: string): Promise<Chat | null> {
    return this.services.interaction.removeQueuedMessage(chatId, queuedMessageId);
  }

  steerQueuedMessage(chatId: string, queuedMessageId: string) {
    return this.services.interaction.steerQueuedMessage(chatId, queuedMessageId);
  }

  reconcileQueuedMessage(chatId: string, queuedMessageId: string) {
    return this.services.interaction.reconcileQueuedMessage(chatId, queuedMessageId);
  }

  async waitForChatIdle(chatId: string, timeoutMs?: number, signal?: AbortSignal): Promise<Chat> {
    return this.services.conversation.waitForChatIdle(chatId, timeoutMs, signal);
  }

  async interruptChat(chatId: string, reason?: string, signal?: AbortSignal): Promise<Chat | null> {
    return this.services.conversation.interruptChat(chatId, reason, signal);
  }

  async replyToPermission(
    chatId: string,
    requestId: string,
    decision: Parameters<ChatInteractionPort["replyToPermission"]>[2],
  ): Promise<Chat | null> {
    return this.services.interaction.replyToPermission(chatId, requestId, decision);
  }

  replyToQuestion(chatId: string, requestId: string, reply: ReplyToChatQuestionRequest): Promise<Chat> {
    return this.services.interaction.replyToQuestion(chatId, requestId, reply);
  }

  replyToSecret(chatId: string, requestId: string, value: string | null): Promise<Chat> {
    return this.services.interaction.replyToSecret(chatId, requestId, value);
  }

  async deleteChat(chatId: string): Promise<boolean> {
    return this.services.lifecycle.deleteChat(chatId);
  }

  async purgeHomeDispatchChat(chatId: string): Promise<{ deleted: boolean; runtimeCleaned: boolean }> {
    return this.services.lifecycle.purgeHomeDispatchChat(chatId);
  }

  async releasePersistedRemoteExecution(
    target: import("@/shared").PersistedRemoteExecutionTarget,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.services.session.releasePersistedRemoteExecution(target, signal);
  }

  listUsageStats(options: StatsQuery) { return listUsageStats(options); }
  listChatTotals(options: ChatTotalsQuery) { return listChatTotals(options); }
  listTrash(options: ChatTrashQuery) { return this.services.trash.list(options); }
  getTrashedChatSnapshotHeaderRevision(chatId: string, options?: TranscriptSnapshotOptions) {
    return this.services.trash.getSnapshotHeaderRevision(chatId, options);
  }
  getTrashedChatSnapshot(chatId: string, options?: TranscriptSnapshotOptions) {
    return this.services.trash.getSnapshot(chatId, options);
  }
  getTrashedChatToolCall(chatId: string, toolCallId: string) {
    return this.services.trash.getToolCall(chatId, toolCallId);
  }
  getTrashedChatMessage(chatId: string, messageId: string) {
    return this.services.trash.getMessage(chatId, messageId);
  }
  getTrashedChatHtmlRender(chatId: string, artifactId: string) {
    return this.services.trash.getHtmlRender(chatId, artifactId);
  }
  trashChat(chatId: string) { return this.services.trash.move(chatId); }
  restoreChat(chatId: string) { return this.services.trash.restore(chatId); }
  purgeTrashedChat(chatId: string, options: Parameters<ChatTrashService["purge"]>[1] = {}) {
    return this.services.trash.purge(chatId, options);
  }
  emptyTrash(options: Parameters<ChatTrashService["empty"]>[0] = {}) { return this.services.trash.empty(options); }
  expireTrash() { return this.services.trash.expire(); }
}

export const chatManager = new ChatManager();

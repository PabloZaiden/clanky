/**
 * Public orchestration facade for long-lived harness-backed chats.
 */

import type {
  Chat,
  ChatSnapshot,
  ChatStatus,
  SessionInfo,
  TranscriptSnapshotOptions,
  ToolCallRecord,
  ConversationLogEntry,
} from "@/shared";
import { shouldIncludeConversationTranscriptLog } from "@/shared";
import type { ChatEvent } from "@/shared/events";
import { isQuestionOpen } from "@/shared/harness-questions";
import { chatEventEmitter, SimpleEventEmitter } from "./event-emitter";
import { KeyedOperationQueue } from "../utils/keyed-operation-queue";
import { ChatStateService } from "./chat-state-service";
import { ChatLifecycleService } from "./chat-lifecycle-service";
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
  type ImportCliSessionOptions,
  type ListCliSessionsOptions,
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
  DeleteChatOptions,
  ChatInteractionPort,
  ChatMessageOptions,
  ChatServiceBundle,
  CreateAutomationRunChatOptions,
  CreateChatOptions,
  CreateExecutionHostChatOptions,
  ReconnectChatOptions,
} from "./chat-service-contracts";
import type { Backend } from "../backends/types";
import {
  canServeLiveTranscriptWithoutStorageRead,
  createTranscriptFromLiveState,
  includeLiveTranscript,
  withLiveToolCallRevision,
} from "./transcript-service";
import type { ReplyToChatQuestionRequest } from "@/contracts/api";

export type {
  ChatConfigUpdates,
  ChatMessageOptions,
  DeleteChatOptions,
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
  let questions: ChatQuestionService | undefined;
  const session = new ChatSessionService({
    state,
    worktree,
    hasActiveStream: (chatId: string) => conversation?.hasActiveStream(chatId) ?? false,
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
  });
  conversation = conversationService;
  questions = new ChatQuestionService({ state, session, attachments,
    hasActiveStream: (id: string) => conversationService.hasActiveStream(id),
    sendMessage: async (id, options) => {
      if (!interaction) throw new Error("Chat interaction service is not initialized");
      return interaction.sendMessage(id, options);
    } });
  const questionService = questions;
  conversationService.setQuestionHandler(async (chat, event, questionMessageId) => {
    if (!chat.state.session?.binding) throw new Error("Questions require an owned conversation");
    await questionService.handle(chat.config.id, chat.state.session.binding, { event, questionMessageId });
  });

  const interactionService = new ChatInteractionService({
    state,
    conversation: conversationService,
    session,
    questions,
    attachments,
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

  return {
    trash: new ChatTrashService(state, lifecycle, conversationService, parentLifecycleOperations),
    state,
    lifecycle,
    worktree,
    session,
    conversation: conversationService,
    interaction: interactionService,
    historyRecovery,
    cliSessionImport,
  };
}

function isChatServiceBundle(
  value: ChatServiceBundle | SimpleEventEmitter<ChatEvent>,
): value is ChatServiceBundle {
  return "state" in value;
}

export class ChatManager {
  emitPublishedHtmlRender(chatId: string, scope: Chat["config"]["scope"], log: ConversationLogEntry): void {
    this.services.conversation.emitPublishedHtmlRender(chatId, scope, log);
  }
  beginShutdown(): void {
    this.services.trash.beginShutdown();
    this.services.interaction.beginShutdown();
    this.services.conversation.beginShutdown();
  }

  async shutdown(): Promise<void> {
    this.beginShutdown();
    const failures: unknown[] = [];
    for (const shutdown of [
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
  private readonly services: ChatServiceBundle;

  constructor(emitter?: SimpleEventEmitter<ChatEvent>);
  constructor(services: ChatServiceBundle);
  constructor(
    servicesOrEmitter: ChatServiceBundle | SimpleEventEmitter<ChatEvent> = chatEventEmitter,
  ) {
    this.services = isChatServiceBundle(servicesOrEmitter)
      ? servicesOrEmitter
      : createChatServices(servicesOrEmitter);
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

  getChatAdapter(chat: Chat) { return this.services.session.getChatAdapter(chat); }

  getActivity(chatId: string) { return this.services.session.getActivity(chatId); }

  stopActivity(chatId: string, activityId: string) { return this.services.session.stopActivity(chatId, activityId); }

  async getAllChats(): Promise<Chat[]> {
    return this.services.state.getAllChats();
  }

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
    return this.services.lifecycle.updateChat(chatId, updates);
  }

  async updateChatStatus(chatId: string, status: ChatStatus): Promise<Chat | null> {
    return this.services.lifecycle.updateChatStatus(chatId, status);
  }

  async markChatDone(chatId: string): Promise<Chat | null> {
    return this.services.lifecycle.markChatDone(chatId);
  }

  async attachSession(chatId: string, session: SessionInfo): Promise<Chat | null> {
    return this.services.lifecycle.attachSession(chatId, session);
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
    options?: ListCliSessionsOptions,
  ): Promise<ListCliSessionsResult> {
    return this.services.cliSessionImport.listSessions(ref, query, options);
  }

  async importCliSession(
    request: ImportCliSessionRequest,
    options?: ImportCliSessionOptions,
  ): Promise<Chat> {
    return this.services.cliSessionImport.importSession(request, options);
  }

  async sendMessage(chatId: string, options: ChatMessageOptions): Promise<Chat> {
    return this.services.interaction.sendMessage(chatId, options);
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

  async deleteChat(chatId: string, options?: DeleteChatOptions): Promise<boolean> {
    return this.services.lifecycle.deleteChat(chatId, options);
  }

  listUsageStats(options: StatsQuery) { return listUsageStats(options); }
  listChatTotals(options: ChatTotalsQuery) { return listChatTotals(options); }
  listTrash(options: ChatTrashQuery) { return this.services.trash.list(options); }
  trashChat(chatId: string) { return this.services.trash.move(chatId); }
  restoreChat(chatId: string) { return this.services.trash.restore(chatId); }
  purgeTrashedChat(chatId: string, options: Parameters<ChatTrashService["purge"]>[1] = {}) {
    return this.services.trash.purge(chatId, options);
  }
  emptyTrash(options: Parameters<ChatTrashService["empty"]>[0] = {}) { return this.services.trash.empty(options); }
  expireTrash() { return this.services.trash.expire(); }

  getChatBackend(chatId: string, workspaceId?: string): Backend {
    return this.services.session.getChatBackend(chatId, workspaceId);
  }

  async disconnectChat(chatId: string): Promise<boolean> {
    return this.services.session.disconnectChat(chatId);
  }
}

export const chatManager = new ChatManager();

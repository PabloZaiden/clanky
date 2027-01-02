/**
 * Contracts shared by the focused chat domain services.
 *
 * These ports keep ChatManager as a composition boundary and prevent
 * extracted services from reaching into one another's private state.
 */

import type {
  Backend,
} from "../backends/types";
import type {
  Chat,
  ChatMetadata,
  ChatMetadataState,
  ChatConfig,
  ChatPermissionDecision,
  ChatSnapshot,
  ChatState,
  ChatStatus,
  ChatTranscriptStorageEntry,
  ChatStreamControlState,
  ChatStartupStage,
  ChatWorktreeState,
  ExecutionHostBinding,
  PersistedMessage,
  ConversationLogEntry,
  TranscriptChangeSet,
  TranscriptSnapshotOptions,
  ToolCallRecord,
  MessageData,
  RecentExecutionHostChatModel,
  RecentWorkspaceChatModel,
} from "@/shared";
import type { ChatEvent } from "@/shared/events";
import type { MessageAttachment } from "@/shared/message-attachments";
import type { Workspace } from "@/shared/workspace";
import type { HarnessActivitySnapshot, HarnessActivityStopResult, HarnessCapabilities, HarnessInputAdmission, HarnessUsageReadOptions } from "@/shared/harness-control";
import type { SubscriptionLimitsSnapshot } from "@/shared/harness-usage";
import type { PersistedRemoteExecutionTarget, QueuedChatMessage } from "@/shared/chat";
import type { ChatTrashService } from "./chat-trash-service";
import type { CliSessionImportService } from "./cli-session-import-service";
import type { LiveTranscriptState } from "./transcript-stream-projection";
import type { ReplyToChatQuestionRequest } from "@/contracts/api";
import type { HarnessAdapter } from "@/shared/harness-events";
import type { ChatRepositoryBaseSelection } from "@/shared/repository-group";
import type { ChatAgentBundle, ChatAgentConfigInput, ChatAgentProfile } from "@/shared/agent-profile";

import { DomainError } from "../domain/domain-error";

export class SideChatUncertainAdmissionError extends DomainError {
  readonly sideChatId: string;

  constructor(sideChatId: string, cause: unknown) {
    const message = cause instanceof Error
      ? cause.message
      : "The Side chat's initial message admission is uncertain.";
    super("side_chat_uncertain_admission", message);
    this.name = "SideChatUncertainAdmissionError";
    this.sideChatId = sideChatId;
    if (cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = cause;
    }
  }
}

export type ChatPullRequestRefreshTrigger =
  | boolean
  | { immediate?: boolean; requestedAt?: number; ifUnresolvedSince?: number };

export interface CreateChatOptions {
  automationContext?: ChatConfig["automationContext"];
  agentConfig?: ChatAgentConfigInput;
  agentProfile?: ChatAgentProfile;
  agentBundle?: ChatAgentBundle;
  chatId?: string;
  name?: string;
  workspaceId: string;
  adapter?: HarnessAdapter;
  scope?: ChatConfig["scope"];
  parentChatId?: string;
  modelProviderID?: string;
  modelID?: string;
  modelVariant?: string;
  useWorktree?: boolean;
  useSelectedBranchForWorktree?: boolean;
  useChatNameAsBranch?: boolean;
  startWithPlan?: boolean;
  autoContinueOnProviderLimit?: boolean;
  isPrivate?: boolean;
  baseBranch?: string;
  repositoryBases?: ChatRepositoryBaseSelection[];
  pinnedRepositoryCommits?: ReadonlyMap<string, string>;
  sharedGroup?: ChatWorktreeState;
  directory?: string;
  expectedExecutionHostBinding?: ExecutionHostBinding;
  syncBaseBranch?: boolean;
  prepareWorktreeOnCreate?: boolean;
  initialStatus?: Extract<ChatStatus, "idle" | "starting">;
  initialStartupStage?: ChatStartupStage;
  initialMessages?: PersistedMessage[];
  initialToolCalls?: ToolCallRecord[];
  onRetainedGroup?: (chat: Chat) => void;
}

export interface CreateAutomationRunChatOptions extends Omit<CreateChatOptions, "scope" | "startWithPlan"> {}

export interface CreateExecutionHostChatOptions extends Pick<
  CreateChatOptions,
  "initialStatus" | "initialStartupStage" | "initialMessages" | "initialToolCalls"
> {
  agentConfig?: ChatAgentConfigInput;
  chatId?: string;
  name?: string;
  parentChatId?: string;
  adapter: HarnessAdapter;
  executionHost: ExecutionHostBinding;
  directory: string;
  modelProviderID?: string;
  modelID?: string;
  modelVariant?: string;
  startWithPlan?: boolean;
  autoContinueOnProviderLimit?: boolean;
  isPrivate?: boolean;
}

export interface ReconnectChatOptions {
  signal?: AbortSignal;
}

export interface MarkChatErrorOptions {
  rollbackMessageId?: string;
  commitMessage?: MessageData;
  requeueMessages?: readonly QueuedChatMessage[];
  subscriptionLimits?: SubscriptionLimitsSnapshot;
  blockedStatus?: "blocked" | "done";
  blockedCompletedAt?: string;
}

export interface DispatchMessageOptions {
  clearQueuedMessageIds?: readonly string[];
  deferUntilAccepted?: boolean;
  requeueOnLimit?: readonly QueuedChatMessage[];
  isProviderContinuation?: boolean;
  syncBaseBranchBeforeFirstDraft?: boolean;
  onStartupPersisted?: (chat: Chat) => void;
}

export type ChatConfigUpdates = Partial<
  Omit<ChatConfig, "id" | "createdAt" | "workspaceId" | "mode" | "scope" | "deletedAt" | "startWithPlan" | "planningKickoffMessageId">
>;

export interface ChatMessageOptions {
  message?: string;
  attachments?: MessageAttachment[];
  attachmentScopeId?: string;
  transcriptMessage?: MessageData;
  clientId?: string;
  submissionId?: string;
  draft?: boolean;
}

export interface NormalizedChatMessageInput {
  message: string;
  attachments: MessageAttachment[];
  transcriptMessage?: MessageData;
  clientId?: string;
  submissionId?: string;
  submissionIds?: string[];
}

export interface ChatDirectoryResolution {
  chat: Chat;
  directory: string;
}

export interface ChatStatePort {
  getChat(chatId: string): Promise<Chat | null>;
  getChatSummary(chatId: string): Promise<Chat | null>;
  hasSingleUserMessage(chatId: string): Promise<boolean>;
  claimPlanningKickoff(chatId: string, messageId: string): Promise<boolean>;
  getChatMessage(chatId: string, messageId: string): Promise<MessageData | null>;
  getChatStreamControlState(chatId: string): Promise<ChatStreamControlState | null>;
  getChatSnapshot(
    chatId: string,
    options?: TranscriptSnapshotOptions,
  ): Promise<ChatSnapshot | null>;
  getChatSnapshotHeader(
    chatId: string,
  ): Promise<{
    config: ChatSnapshot["config"];
    state: ChatSnapshot["state"];
    transcriptMeta: { revision: string; entryCount: number };
  } | null>;
  getChatTranscriptExportMeta(
    chatId: string,
  ): Promise<{ revision: string; entryCount: number } | null>;
  iterateChatTranscriptEntries(
    chatId: string,
    options?: { fileAttachmentsOnly?: boolean },
  ): AsyncIterable<ChatTranscriptStorageEntry>;
  getChatToolCall(chatId: string, toolCallId: string): Promise<ToolCallRecord | null>;
  getChatSummaries(): Promise<Chat[]>;
  getChatsByWorkspace(workspaceId: string): Promise<Chat[]>;
  getChatSummariesByWorkspace(workspaceId: string): Promise<Chat[]>;
  getChildChatSummaries(parentChatId: string): Promise<Chat[]>;
  getWorkspace(workspaceId: string): Promise<Workspace | null>;
  touchWorkspace(workspaceId: string): Promise<void>;
  getWorkspaceChatNameStats(workspaceId: string, namePrefixes: readonly string[]): Promise<{
    standaloneChatCount: number;
    maxGeneratedSuffix: number;
  }>;
  getMostRecentWorkspaceChatModel(
    workspaceId: string,
    options?: { adapter?: HarnessAdapter; includeLegacyDefault?: boolean },
  ): Promise<RecentWorkspaceChatModel | null>;
  getMostRecentExecutionHostChatModel(targetKey: string): Promise<RecentExecutionHostChatModel | null>;
  saveNewChat(chat: Chat, agentBundle?: ChatAgentBundle): Promise<void>;
  updateConfig(chatId: string, config: ChatConfig, options?: { expectedName?: string }): Promise<Chat | null>;
  updateState(
    chat: Chat,
    state: ChatState,
    options?: {
      transcriptChanges?: TranscriptChangeSet;
      expectedStatus?: ChatStatus;
      streaming?: boolean;
      completedTurn?: boolean;
      refreshPullRequests?: ChatPullRequestRefreshTrigger;
      /** null preserves work recency for transport-only status transitions. */
      statusChangedAt?: string | null;
    },
  ): Promise<Chat>;
  schedulePullRequestRefresh(
    chat: Chat,
    options?: { immediate?: boolean; requestedAt?: number; ifUnresolvedSince?: number },
  ): void;
  mutateState(
    chatId: string,
    update: (current: Chat) => ChatState | undefined,
    options?: {
      statusChangedAt?: string | null;
      revertAttachmentBlobs?: (nextState: ChatState, current: Chat) => {
        blobIds: readonly string[];
        expiresAt: string;
      } | undefined;
    },
  ): Promise<Chat>;
  mutateMetadata(
    chatId: string,
    update: (current: ChatMetadata) => ChatMetadataState | undefined,
  ): Promise<ChatMetadata>;
  updateStartupStage(
    chat: Chat,
    startupStage: ChatStartupStage | undefined,
    options?: { expectedStatus?: ChatStatus },
  ): Promise<Chat>;
  markChatError(
    chat: Chat,
    message: string,
    code?: string,
    details?: Readonly<Record<string, unknown>>,
    options?: MarkChatErrorOptions,
  ): Promise<Chat>;
  deletePersistedChat(chatId: string): Promise<boolean>;
  emitChatCreated(chat: Chat, timestamp: string): void;
  emitChatUpdated(chat: ChatMetadata, timestamp?: string): void;
  emitChatDeleted(chat: Chat, timestamp: string): void;
  emit(event: ChatEvent): void;
}

export interface ChatWorktreePort {
  hasEstablishedWorkspaceContext(chat: Chat): boolean;
  assertWorktreeBranchAvailable(chat: Chat): Promise<void>;
  resolveWorkingDirectory(
    chat: Chat,
    options: { prepareWorkspace: boolean; signal?: AbortSignal },
  ): Promise<ChatDirectoryResolution>;
  prepareWorktreeState(
    chat: Chat,
    options?: { syncBaseBranch?: boolean; signal?: AbortSignal },
  ): Promise<ChatWorktreeState>;
  ensureWorktree(chat: Chat, options?: { signal?: AbortSignal }): Promise<Chat>;
  prepareWorktreeInBackground(chat: Chat): void;
  invalidateCachedWorktree(chatId: string): void;
  waitForPreparation(chatId: string): Promise<void>;
  renameAutogeneratedWorktreeBranch(chat: Chat, previousName: string): Promise<ChatMetadata | null>;
  syncBaseBranchBeforeFirstDraftMessage(chat: Chat, options?: { signal?: AbortSignal }): Promise<Chat>;
  cleanupWorktree(chat: Chat): Promise<void>;
}

export interface ChatSessionPort {
  getChatAdapter(chat: Chat): Promise<HarnessCapabilities["adapter"]>;
  getActivity(chatId: string): Promise<HarnessActivitySnapshot>;
  refreshUsage(chatId: string, options?: HarnessUsageReadOptions): Promise<SubscriptionLimitsSnapshot | undefined>;
  stopActivity(chatId: string, activityId: string): Promise<HarnessActivityStopResult>;
  getChatBackend(chatId: string, workspaceId?: string, adapter?: HarnessAdapter): Backend;
  getInitializedChatBackend(chatId: string): Backend | undefined;
  prewarmChatBackend(chat: Chat, workingDirectory?: ChatDirectoryResolution): void;
  cancelPrewarm(chatId: string, options?: { disconnectIfUnused?: boolean }): Promise<void>;
  releaseIdleChat(chatId: string): Promise<boolean>;
  releasePersistedRemoteExecution(
    target: PersistedRemoteExecutionTarget,
    signal?: AbortSignal,
  ): Promise<void>;
  shutdown(): Promise<void>;
  ensureBackendConnected(
    chat: Chat,
    options?: ReconnectChatOptions,
    workingDirectory?: ChatDirectoryResolution,
  ): Promise<Backend>;
  ensureSession(
    chat: Chat,
    backend: Backend,
    options?: {
      workingDirectory?: ChatDirectoryResolution;
      signal?: AbortSignal;
    },
  ): Promise<Chat>;
  createSessionFromHistory(
    chat: Chat,
    options: ReconnectChatOptions & { directory: string },
  ): Promise<Chat>;
  createSession(
    chat: Chat,
    backend: Backend,
    options: {
      prepareWorkspace: boolean;
      workingDirectory?: ChatDirectoryResolution;
      signal?: AbortSignal;
    },
  ): Promise<Chat>;
  forkSession(
    chat: Chat,
    sourceSessionId: string,
    backend: Backend,
    options: {
      directory: string;
      signal?: AbortSignal;
    },
  ): Promise<Chat>;
  configureSessionModel(
    backend: Backend,
    sessionId: string,
    desiredModel: string,
    desiredVariant?: string,
  ): Promise<void>;
  reconnectSession(chat: Chat, options?: ReconnectChatOptions): Promise<Chat>;
  disconnectChat(chatId: string, options?: { preserveRemote?: boolean; signal?: AbortSignal }): Promise<boolean>;
}

export interface ChatConversationPort {
  emitPublishedHtmlRender(chatId: string, scope: ChatConfig["scope"], log: ConversationLogEntry): void;
  beginShutdown(): void;
  shutdown(): Promise<void>;
  withLiveActivity(chat: Chat): Chat;
  getLiveTranscript(chatId: string): LiveTranscriptState | undefined;
  runStartupOperation<T>(
    chatId: string,
    operation: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
  getAssistantMessage(chatId: string, messageId: string): Promise<MessageData | null>;
  getMessage(chatId: string, messageId: string): Promise<MessageData | null>;
  recordSteeredMessage(chat: Chat, message: QueuedChatMessage, admission: HarnessInputAdmission): Promise<Chat>;
  dispatchMessage(
    chat: Chat,
    input: NormalizedChatMessageInput,
    options?: DispatchMessageOptions,
  ): Promise<Chat>;
  scheduleAutogeneratedChatNameForDraft(chat: Chat, message: string): void;
  interruptChat(chatId: string, reason?: string, signal?: AbortSignal): Promise<Chat | null>;
  waitForChatIdle(chatId: string, timeoutMs?: number, signal?: AbortSignal): Promise<Chat>;
  closeActiveStream(chatId: string): void;
  checkpointForDeletion(
    chatId: string,
    markDeleted: (chatId: string, checkpoint?: TranscriptChangeSet) => Promise<Chat | null>,
  ): Promise<Chat | null>;
  stopForDeletion(chatId: string): Promise<void>;
  hasActiveStream(chatId: string): boolean;
  emitChatLog(
    chat: Chat,
    level: ConversationLogEntry["level"],
    message: string,
    details?: Record<string, unknown>,
  ): Promise<Chat>;
}

export interface ChatInteractionPort {
  recoverProviderLimit(chatId: string, action: "continue" | "schedule" | "cancel"): Promise<Chat>;
  attemptProviderContinuation(chatId: string, interruptionId: string, recovering?: boolean): Promise<Chat | null>;
  updateAutoContinuePreference(chatId: string, persistConfig: () => Promise<Chat | null>): Promise<Chat | null>;
  beginShutdown(): void;
  shutdown(): Promise<void>;
  replyToQuestion(chatId: string, requestId: string, reply: ReplyToChatQuestionRequest): Promise<Chat>;
  replyToSecret(chatId: string, requestId: string, value: string | null): Promise<Chat>;
  reconcileQueuedMessage(chatId: string, queuedMessageId: string): Promise<{ chat: Chat; admission: HarnessInputAdmission }>;
  steerQueuedMessage(chatId: string, queuedMessageId: string): Promise<{ chat: Chat; admission: HarnessInputAdmission }>;
  sendQueuedMessage(chatId: string, queuedMessageId: string): Promise<Chat>;
  sendMessage(chatId: string, options: ChatMessageOptions): Promise<Chat>;
  startMessage(chatId: string, options: ChatMessageOptions): Promise<Chat>;
  enqueueMessageOnly(chatId: string, options: ChatMessageOptions): Promise<Chat>;
  editQueuedMessage(chatId: string, queuedMessageId: string): Promise<{ chat: Chat; queuedMessage: QueuedChatMessage } | null>;
  removeQueuedMessage(chatId: string, queuedMessageId: string): Promise<Chat | null>;
  moveQueuedMessageToSideChat<T>(
    chatId: string,
    queuedMessageId: string,
    createSideChat: (queuedMessage: QueuedChatMessage) => Promise<T>,
  ): Promise<{ parentChat: Chat; result: T }>;
  replyToPermission(
    chatId: string,
    requestId: string,
    decision: ChatPermissionDecision,
  ): Promise<Chat | null>;
  scheduleQueuedMessageDrain(chatId: string): void;
  drainQueuedMessages(chatId: string): Promise<void>;
}

export interface ChatLifecyclePort {
  createChat(options: CreateChatOptions): Promise<Chat>;
  createChatHere(sourceChatId: string): Promise<Chat>;
  createAutomationRunChat(options: CreateAutomationRunChatOptions): Promise<Chat>;
  createExecutionHostChat(options: CreateExecutionHostChatOptions): Promise<Chat>;
  updateChat(chatId: string, updates: ChatConfigUpdates): Promise<Chat | null>;
  markChatDone(chatId: string): Promise<Chat | null>;
  deleteChat(chatId: string): Promise<boolean>;
  purgeHomeDispatchChat(chatId: string): Promise<{ deleted: boolean; runtimeCleaned: boolean }>;
  deleteChatWithParentLifecycleLockHeld(
    chatId: string,
    options?: { emitDeleted?: boolean },
  ): Promise<boolean>;
  deleteWorkspaceSubagentChats(workspaceId: string): Promise<void>;
}

export interface ChatHistoryRecoveryPort {
  continueFromHistory(
    chatId: string,
    options?: ReconnectChatOptions,
  ): Promise<Chat | null>;
}

export interface ChatServiceBundle {
  trash: ChatTrashService;
  state: ChatStatePort;
  lifecycle: ChatLifecyclePort;
  sideChats: import("./chat-side-chat-service").ChatSideChatService;
  worktree: ChatWorktreePort;
  session: ChatSessionPort;
  conversation: ChatConversationPort;
  interaction: ChatInteractionPort;
  historyRecovery: ChatHistoryRecoveryPort;
  cliSessionImport: CliSessionImportService;
}

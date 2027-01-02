/**
 * Chat type definitions for long-lived harness-backed chat sessions.
 *
 * Chats represent one resumable agent session tied to a workspace or execution
 * host and optional git worktree, with persisted transcript and
 * streaming artifacts used only for UI hydration and presentation.
 *
 * @module types/chat
 */

import type { ModelConfig } from "./model";
import type {
  ConversationLogEntry,
  PersistedMessage,
  PersistedToolCall,
  SessionInfo,
} from "./conversation";
import type { MessageAttachment } from "./message-attachments";
import type { ExecutionHostBinding } from "./execution-host";
import type { HarnessActivity, HarnessConversationBinding, HarnessConversationState } from "./harness-control";
import { isQuestionOpen } from "./harness-questions";
import type { TokenUsageSummary } from "./harness-usage";
import type { CollaborationCreator } from "./collaboration";
import type { HarnessAdapter } from "./harness-events";
import type { ChatAgentProfile } from "./agent-profile";
import { createAgentSettings, type AgentProvider, type ServerSettings } from "./settings";

export type { ModelConfig };

export type ChatScope = "workspace" | "automation" | "subagent" | "side_chat" | "home_dispatch" | "live_voice";

export interface SideChatAttentionItem {
  chat: Chat;
  parentChatId: string;
  parentChatName: string;
  parentWorkspaceId?: string;
  parentIsPrivate?: boolean;
}

export function isEphemeralChatScope(scope: ChatScope): boolean {
  return scope === "home_dispatch" || scope === "live_voice";
}

export interface PersistedRemoteExecutionTarget {
  chatId: string;
  workspaceId: string | null;
  source?: ChatSource;
  directory: string;
  binding: HarnessConversationBinding;
}

export function hasPersistedRemoteExecution(chat: {
  state: Pick<ChatState, "harness" | "session">;
}): boolean {
  return chat.state.harness?.capabilities?.remoteContinuity === 1
    && chat.state.harness?.remoteExecutionReleased !== true
    && chat.state.session?.binding?.executionHost?.host.kind === "mesh";
}

export function hasRemoteChatContinuity(chat: {
  config?: Pick<ChatConfig, "scope">;
  state: Pick<ChatState, "harness" | "session">;
}): boolean {
  if (chat.config?.scope === "home_dispatch") return false;
  return chat.state.harness?.capabilities?.remoteContinuity === 1
    && chat.state.session?.binding?.executionHost?.host.kind === "mesh";
}

export interface ChatActivityUpdate {
  timestamp: string;
  source: "stream" | "user";
}

export type ChatConnectionStatus =
  | "connected"
  | "disconnected"
  | "connecting"
  | "provider_unavailable"
  | "resume_failed";

export type ChatSource =
  | {
      kind: "workspace";
      workspaceId: string;
      adapter?: HarnessAdapter | null;
    }
  | {
      kind: "execution_host";
      adapter: HarnessAdapter | null;
      executionHost: ExecutionHostBinding;
      directory: string;
    };

export interface ChatConfig {
  id: string;
  automationContext?: { runId: string; step?: string } | { folder: string; repository?: string };
  agentProfile?: ChatAgentProfile;
  creator?: CollaborationCreator;
  name: string;
  workspaceId?: string;
  source?: ChatSource;
  executionHostBinding?: ExecutionHostBinding;
  scope: ChatScope;
  parentChatId?: string;
  directory: string;
  model: ModelConfig;
  useWorktree: boolean;
  useSelectedBranchForWorktree?: boolean;
  useChatNameAsBranch?: boolean;
  startWithPlan?: boolean;
  planningKickoffMessageId?: string;
  autoApprovePermissions?: boolean;
  autoContinueOnProviderLimit?: boolean;
  skipBaseBranchSync?: boolean;
  baseBranch?: string;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
  isPrivate?: boolean;
  mode: "chat";
}

export interface ChatWorktreeState {
  originalBranch?: string;
  workingBranch?: string;
  workingBranchCreatedByClanky?: boolean;
  worktreePath?: string;
  group?: import("./repository-group").ChatWorktreeGroup;
}

export interface ChatPullRequest {
  number: number;
  url: string;
  state: "open" | "closed" | "merged";
}

export interface ChatRepositoryContext {
  isGitRepo: boolean;
  branch: string | null;
  pullRequest: ChatPullRequest | null;
  pullRequestLookup: "found" | "none" | "unavailable";
  hasChanges?: boolean;
  message?: string;
}

export interface ChatError {
  message: string;
  timestamp: string;
  code?: string;
}

export type ChatPermissionRequestStatus = "pending" | "approved" | "denied" | "cancelled";

export type ChatPermissionDecision = "allow" | "deny";

export interface ChatPermissionRequest {
  requestId: string;
  sessionId: string;
  permission: string;
  patterns: string[];
  status: ChatPermissionRequestStatus;
  createdAt: string;
  resolvedAt?: string;
  decision?: ChatPermissionDecision;
  error?: string;
}

export interface QueuedChatMessage {
  id: string;
  content: string;
  attachments?: MessageAttachment[];
  createdAt: string;
  transcriptMessage?: PersistedMessage;
  clientId?: string;
  submissionId?: string;
  draft?: boolean;
}

export function isDraftQueuedMessage(entry: Pick<QueuedChatMessage, "draft">): boolean {
  return entry.draft === true;
}

export function hasAcceptedChatSubmission(
  chat: {
    state: Pick<ChatMetadataState, "queuedMessages" | "harness"> & {
      messages?: readonly Pick<PersistedMessage, "role" | "submissionIds">[];
    };
  },
  submissionId: string,
  transcriptMessages?: readonly Pick<PersistedMessage, "role" | "submissionIds">[],
): boolean {
  if (!submissionId) {
    return false;
  }
  if (chat.state.harness?.acceptedSubmissionIds?.includes(submissionId)) {
    return true;
  }
  if (chat.state.messages?.some((message) => (
    message.role === "user" && message.submissionIds?.includes(submissionId)
  ))) {
    return true;
  }
  if (transcriptMessages?.some((message) => (
    message.role === "user" && message.submissionIds?.includes(submissionId)
  ))) {
    return true;
  }
  if (chat.state.queuedMessages?.some((entry) => (
    entry.submissionId === submissionId
    || entry.transcriptMessage?.submissionIds?.includes(submissionId)
  ))) {
    return true;
  }
  const deferredTurn = chat.state.harness?.deferredTurn;
  if (
    deferredTurn?.message.submissionIds?.includes(submissionId)
    || deferredTurn?.requeueOnLimit?.some((entry) => entry.submissionId === submissionId)
  ) {
    return true;
  }
  return false;
}

export type ChatStatus =
  | "idle"
  | "starting"
  | "streaming"
  | "waiting"
  | "interrupting"
  | "reconnecting"
  | "stopped"
  | "blocked"
  | "failed"
  | "done";

export interface ChatStreamControlState {
  status: ChatStatus;
  interruptRequested: boolean;
  binding?: HarnessConversationBinding | null;
}

export type ChatStartupStage =
  | "preparing_workspace"
  | "connecting_provider"
  | "creating_session"
  | "sending_prompt";

export const CHAT_STARTUP_STAGE_LABELS: Record<ChatStartupStage, string> = {
  preparing_workspace: "Preparing workspace",
  connecting_provider: "Connecting provider",
  creating_session: "Creating session",
  sending_prompt: "Sending prompt",
};

export interface ChatState {
  id: string;
  /** Monotonic persisted entity revision; independent of activity/provider clocks. */
  revision: number;
  status: ChatStatus;
  startedAt?: string;
  completedAt?: string;
  lastActivityAt?: string;
  /** Latest persisted transcript message sent with the user role. */
  lastUserMessageAt?: string;
  /** Latest meaningful work-status timestamp, excluding transport-only recovery. */
  lastStatusChangedAt?: string;
  session?: SessionInfo;
  harness?: HarnessConversationState;
  usage?: TokenUsageSummary;
  error?: ChatError;
  worktree?: ChatWorktreeState;
  messages: PersistedMessage[];
  hasMessages?: boolean;
  hasTranscript?: boolean;
  logs: ConversationLogEntry[];
  toolCalls: PersistedToolCall[];
  pendingPermissionRequests?: ChatPermissionRequest[];
  queuedMessages?: QueuedChatMessage[];
  activeMessageId?: string;
  interruptRequested?: boolean;
  connectionStatus?: ChatConnectionStatus;
  startupStage?: ChatStartupStage;
}

export interface Chat {
  config: ChatConfig;
  state: ChatState;
  pullRequests?: ChatPullRequest[];
}

export type ChatMetadataState = Omit<ChatState, "messages" | "logs" | "toolCalls">;

export interface ChatMetadata {
  config: ChatConfig;
  state: ChatMetadataState;
}

export const CHAT_TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export const DEFAULT_CHAT_INTERRUPT_REASON = "user requested stop";

export const DEFAULT_CHAT_CONFIG = {
  useWorktree: true,
  mode: "chat" as const,
  scope: "workspace" as const,
};

export function createInitialChatState(id: string): ChatState {
  return {
    id,
    revision: 0,
    status: "idle",
    messages: [],
    logs: [],
    toolCalls: [],
    pendingPermissionRequests: [],
    queuedMessages: [],
  };
}

export type ChatDisplayStatus = ChatStatus | "background";

const ACTIVE_HARNESS_ACTIVITY_STATUSES = new Set<HarnessActivity["status"]>([
  "queued",
  "running",
  "waiting",
  "stopping",
]);

export function isActiveOwnedHarnessActivity(
  activity: Pick<HarnessActivity, "ownership" | "status">,
): boolean {
  return activity.ownership === "owned" && ACTIVE_HARNESS_ACTIVITY_STATUSES.has(activity.status);
}

export function hasActiveChatBackgroundWork(state: Pick<ChatState, "harness">): boolean {
  const activity = state.harness?.activity;
  if (!activity || activity.observation !== "available") {
    return false;
  }
  return activity.principalProcessing
    || activity.activities.some(isActiveOwnedHarnessActivity);
}

export function getChatDisplayStatus(
  state: Pick<ChatState, "status" | "harness">,
): ChatDisplayStatus {
  if (state.status === "idle" && hasActiveChatBackgroundWork(state)) {
    return "background";
  }
  return state.status;
}

export function isChatActiveForWorkerUpdate(
  state: Pick<ChatState, "status" | "harness" | "pendingPermissionRequests">,
  options?: { hasActiveObservation?: boolean; ignoreReconnecting?: boolean },
): boolean {
  if (isChatBusyStatus(state.status) || (!options?.ignoreReconnecting && state.status === "reconnecting")) {
    return true;
  }
  if (hasActiveChatBackgroundWork(state)) {
    return true;
  }
  if (
    state.status !== "done"
    && !(options?.ignoreReconnecting && state.status === "reconnecting")
    && state.harness?.integrity !== "invalid"
    && state.harness?.activity?.observation === "unavailable"
    && (options?.hasActiveObservation === true
      || (options?.hasActiveObservation === undefined && state.harness.activity.reason === "gap"))
  ) {
    return true;
  }
  if (state.pendingPermissionRequests?.some((request) => request.status === "pending")) {
    return true;
  }
  if (state.harness?.questions?.some(isQuestionOpen)) {
    return true;
  }
  return false;
}

export function isChatBusyStatus(status: ChatStatus): boolean {
  return status === "starting" || status === "streaming" || status === "waiting" || status === "interrupting";
}

export function isSubagentChat(chat: Pick<Chat, "config"> | Pick<ChatConfig, "scope">): boolean {
  return "config" in chat ? chat.config.scope === "subagent" : chat.scope === "subagent";
}

export function isSideChat(chat: Pick<Chat, "config"> | Pick<ChatConfig, "scope">): boolean {
  return "config" in chat ? chat.config.scope === "side_chat" : chat.scope === "side_chat";
}

export function chatNeedsAttention(state: Pick<ChatState, "status" | "error" | "harness" | "pendingPermissionRequests">): boolean {
  if (state.harness?.questions?.some((question) => (
    isQuestionOpen(question) && question.status !== "queued" && question.status !== "submitting"
  ))) {
    return true;
  }
  if (state.pendingPermissionRequests?.some((request) => request.status === "pending")) {
    return true;
  }
  if (state.status === "waiting" || state.status === "blocked" || state.status === "failed" || Boolean(state.error)) {
    return true;
  }
  return false;
}

export function isStandaloneChat(chat: Pick<Chat, "config"> | Pick<ChatConfig, "scope">): boolean {
  const scope = "config" in chat ? chat.config.scope : chat.scope;
  return scope === "workspace";
}

export function isWorkspaceChat(chat: Pick<Chat, "config"> | ChatConfig): boolean {
  const config = "config" in chat ? chat.config : chat;
  return (config.source?.kind ?? "workspace") === "workspace";
}

export function getCurrentChatDirectory(chat: Pick<Chat, "config" | "state">): string | undefined {
  const worktreePath = chat.state.worktree?.worktreePath;
  if (worktreePath?.trim()) {
    return worktreePath;
  }

  return !chat.config.useWorktree && chat.config.directory.trim()
    ? chat.config.directory
    : undefined;
}

export function isExecutionHostChat(chat: Pick<Chat, "config"> | ChatConfig): boolean {
  const config = "config" in chat ? chat.config : chat;
  return config.source?.kind === "execution_host";
}

export function getChatWorkspaceId(chat: Pick<Chat, "config"> | ChatConfig): string {
  const config = "config" in chat ? chat.config : chat;
  if (config.source?.kind === "execution_host") {
    throw new Error(`Chat is not workspace-backed: ${config.id}`);
  }
  const workspaceId = config.source?.workspaceId ?? config.workspaceId;
  if (!workspaceId) {
    throw new Error(`Workspace-backed chat is missing workspaceId: ${config.id}`);
  }
  return workspaceId;
}

/**
 * Resolves a chat's explicit harness adapter without ever inferring from
 * `chat.config.model.providerID`.
 */
export function resolveChatAdapter(
  chat: Pick<Chat, "config"> & { state?: Pick<ChatMetadataState, "session"> },
  workspace?: { serverSettings: Pick<ServerSettings, "agent"> } | null,
): HarnessAdapter | null {
  const sourceAdapter = chat.config.source?.adapter ?? null;
  if (sourceAdapter) {
    return sourceAdapter;
  }
  const bindingAdapter = chat.state?.session?.binding?.adapter ?? null;
  if (bindingAdapter) {
    return bindingAdapter;
  }
  if (isWorkspaceChat(chat)) {
    return workspace?.serverSettings.agent.adapter ?? null;
  }
  return null;
}

export function resolveChatProvider(
  chat: Pick<Chat, "config"> & { state?: Pick<ChatMetadataState, "session"> },
  workspace?: { serverSettings: Pick<ServerSettings, "agent"> } | null,
): AgentProvider | null {
  const adapter = resolveChatAdapter(chat, workspace);
  return adapter ? createAgentSettings(adapter).provider : null;
}

export class ChatBusyError extends Error {
  readonly code = "chat_busy";
  readonly status = 409;

  constructor(message = "Chat is busy") {
    super(message);
    this.name = "ChatBusyError";
  }
}

export class ChatNotMarkableError extends Error {
  readonly code = "chat_not_markable";
  readonly status = 409;

  constructor(message = "Only standalone chats can be marked as done") {
    super(message);
    this.name = "ChatNotMarkableError";
  }
}

export class ChatPermissionRequestNotFoundError extends Error {
  readonly code = "permission_request_not_found";
  readonly status = 404;

  constructor(requestId: string) {
    super(`Pending permission request not found: ${requestId}`);
    this.name = "ChatPermissionRequestNotFoundError";
  }
}

export class ChatPermissionReplyError extends Error {
  readonly code = "permission_reply_failed";
  readonly status = 409;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ChatPermissionReplyError";
  }
}

export class InvalidChatBaseBranchError extends Error {
  readonly code = "invalid_chat_base_branch";
  readonly status = 400;
  readonly branchName: string;

  constructor(branchName: string) {
    super(`Standalone chat base branch '${branchName}' is not a valid git branch name.`);
    this.name = "InvalidChatBaseBranchError";
    this.branchName = branchName;
  }
}

export class ChatBranchCheckoutError extends Error {
  readonly code = "chat_branch_checkout_failed";
  readonly status = 409;
  readonly branchName: string;

  constructor(branchName: string, message = `Unable to switch the standalone chat to branch '${branchName}'.`, options?: ErrorOptions) {
    super(message, options);
    this.name = "ChatBranchCheckoutError";
    this.branchName = branchName;
  }
}

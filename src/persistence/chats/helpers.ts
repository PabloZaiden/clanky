import type { Chat, ChatConfig, ChatSource, ChatState } from "@/shared";
import type { PersistedMessage } from "@/shared/conversation";
import { DEFAULT_CHAT_CONFIG } from "@/shared/chat";
import { ChatWorktreeGroupSchema } from "@/contracts/schemas/repository-group";
import { ChatAutomationContextSchema } from "@/contracts/schemas/chat";
import { ChatAgentProfileSchema } from "@/contracts/schemas/agent-profile";
import { HARNESS_ADAPTER_IDS } from "@/shared/harness-events";
import { createLogger } from "@pablozaiden/webapp/server";
import { requireResourcePersistenceUserId } from "../ownership";
import type { SqlExecutor } from "../sql-connection";
import { collaborationCreatorFromRow } from "../collaboration-authorship";
import { parseStoredHarnessBinding, parseStoredHarnessState } from "../harness-binding";
import { parseStoredTokenUsage } from "../harness-usage";
import {
  executionHostBindingFromRow,
  resolveExecutionHostBindingId,
} from "../execution-hosts";

const log = createLogger("persistence:chats");

export const ALLOWED_CHAT_COLUMNS = new Set([
  "id",
  "user_id",
  "name",
  "source_kind",
  "harness_adapter",
  "workspace_id",
  "scope",
  "parent_chat_id",
  "directory",
  "created_at",
  "updated_at",
  "is_private",
  "is_live_voice_global",
  "model_provider_id",
  "model_model_id",
  "model_variant",
  "use_worktree",
  "use_selected_branch_for_worktree",
  "use_chat_name_as_branch",
  "start_with_plan",
  "planning_kickoff_message_id",
  "automation_context_json",
  "agent_profile_json",
  "auto_approve_permissions",
  "auto_continue_on_provider_limit",
  "skip_base_branch_sync",
  "base_branch",
  "mode",
  "status",
  "state_revision",
  "started_at",
  "completed_at",
  "last_activity_at",
  "last_status_changed_at",
  "session_id",
  "session_server_url",
  "session_binding_json",
  "harness_state_json",
  "error_message",
  "error_timestamp",
  "error_code",
  "worktree_original_branch",
  "worktree_working_branch",
  "worktree_working_branch_created",
  "worktree_path",
  "worktree_group_json",
  "pending_permission_requests",
  "queued_messages",
  "active_message_id",
  "interrupt_requested",
  "connection_status",
  "startup_stage",
  "execution_host_id",
  "execution_host_revision",
]);

export function validateChatColumnNames(columns: string[]): void {
  for (const column of columns) {
    if (!ALLOWED_CHAT_COLUMNS.has(column)) {
      throw new Error(`Invalid chat column name: ${column}`);
    }
  }
}

export function safeJsonParse<T>(json: string, fallback: T, fieldName: string, rowId: unknown): T {
  try {
    return JSON.parse(json);
  } catch (error) {
    log.warn(`Failed to parse JSON in field "${fieldName}" for chat ${String(rowId)}: ${String(error)}`);
    return fallback;
  }
}

export function hasMessageContent(message: PersistedMessage): boolean {
  return message.content.trim().length > 0 || (message.attachments?.length ?? 0) > 0;
}

function booleanColumn(row: Record<string, unknown>, columnName: string): boolean | undefined {
  const value = row[columnName];
  if (value === 1 || value === true) {
    return true;
  }
  if (value === 0 || value === false) {
    return false;
  }
  return undefined;
}

function requireChatString(row: Record<string, unknown>, columnName: string, rowId: unknown): string {
  const value = row[columnName];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Invalid chat row ${String(rowId)}: ${columnName} is required`);
  }
  return value;
}

function rowToChatSource(row: Record<string, unknown>, rowId: unknown): ChatSource {
  const sourceKind = (row["source_kind"] as string | null) ?? "workspace";
  if (sourceKind === "workspace") {
    const adapter = HARNESS_ADAPTER_IDS.find((candidate) => candidate === row["harness_adapter"]);
    return {
      kind: "workspace",
      workspaceId: requireChatString(row, "workspace_id", rowId),
      ...(adapter ? { adapter } : {}),
    };
  }
  if (sourceKind === "execution_host") {
    const executionHost = executionHostBindingFromRow(row);
    if (!executionHost) {
      throw new Error(`Invalid chat row ${String(rowId)}: execution host binding is required`);
    }
    return {
      kind: "execution_host",
      adapter: HARNESS_ADAPTER_IDS.find((adapter) => adapter === row["harness_adapter"]) ?? null,
      executionHost,
      directory: requireChatString(row, "directory", rowId),
    };
  }
  throw new Error(`Invalid chat row ${String(rowId)}: unsupported source_kind "${sourceKind}"`);
}

export type PersistedChatStateField = Exclude<keyof ChatState,
  "id" | "revision" | "messages" | "logs" | "toolCalls"
  | "hasMessages" | "hasTranscript" | "lastUserMessageAt" | "lastStatusChangedAt" | "usage"
>;

const CHAT_STATE_ENCODERS = {
  status: (state: ChatState) => ({ status: state.status }),
  startedAt: (state: ChatState) => ({ started_at: state.startedAt ?? null }),
  completedAt: (state: ChatState) => ({ completed_at: state.completedAt ?? null }),
  lastActivityAt: (state: ChatState) => ({ last_activity_at: state.lastActivityAt ?? null }),
  session: (state: ChatState) => ({
    session_id: state.session?.id ?? null,
    session_server_url: state.session?.serverUrl ?? null,
    session_binding_json: state.session?.binding !== undefined ? JSON.stringify(state.session.binding) : null,
  }),
  harness: (state: ChatState) => ({ harness_state_json: state.harness ? JSON.stringify(state.harness) : null }),
  error: (state: ChatState) => ({
    error_message: state.error?.message ?? null,
    error_timestamp: state.error?.timestamp ?? null,
    error_code: state.error?.code ?? null,
  }),
  worktree: (state: ChatState) => ({
    worktree_original_branch: state.worktree?.originalBranch ?? null,
    worktree_working_branch: state.worktree?.workingBranch ?? null,
    worktree_working_branch_created: state.worktree?.workingBranchCreatedByClanky ? 1 : 0,
    worktree_path: state.worktree?.worktreePath ?? null,
    worktree_group_json: state.worktree?.group ? JSON.stringify(state.worktree.group) : null,
  }),
  pendingPermissionRequests: (state: ChatState) => ({
    pending_permission_requests: JSON.stringify(state.pendingPermissionRequests ?? []),
  }),
  queuedMessages: (state: ChatState) => ({ queued_messages: JSON.stringify(state.queuedMessages ?? []) }),
  activeMessageId: (state: ChatState) => ({ active_message_id: state.activeMessageId ?? null }),
  interruptRequested: (state: ChatState) => ({ interrupt_requested: state.interruptRequested ? 1 : 0 }),
  connectionStatus: (state: ChatState) => ({ connection_status: state.connectionStatus ?? "disconnected" }),
  startupStage: (state: ChatState) => ({ startup_stage: state.startupStage ?? null }),
} satisfies Record<PersistedChatStateField, (state: ChatState) => Record<string, string | number | null>>;

export function chatStateToRow(
  state: ChatState,
  previousState?: ChatState,
): { row: Record<string, string | number | null>; fields: ReadonlySet<PersistedChatStateField> } {
  const row: Record<string, string | number | null> = {};
  const fields = new Set<PersistedChatStateField>();
  for (const field of Object.keys(CHAT_STATE_ENCODERS) as PersistedChatStateField[]) {
    if (previousState && state[field] === previousState[field]) continue;
    Object.assign(row, CHAT_STATE_ENCODERS[field](state));
    fields.add(field);
  }
  return { row, fields };
}

export async function chatToRow(chat: Chat, db: SqlExecutor): Promise<Record<string, unknown>> {
  const { config, state } = chat;
  const userId = await requireResourcePersistenceUserId("chat", chat.config.id, chat.config.workspaceId ?? null, db);
  const source = config.source ?? {
    kind: "workspace" as const,
    workspaceId: config.workspaceId,
  };
  await requireResourcePersistenceUserId("chat", config.id, source.kind === "workspace" ? source.workspaceId : null, db);
  const executionHostBinding = source.kind === "execution_host"
    ? source.executionHost
    : config.executionHostBinding;
  if (!executionHostBinding) {
    throw new Error(`Chat ${config.id} has no execution-host binding`);
  }
  return {
    id: config.id,
    user_id: userId,
    name: config.name,
    source_kind: source.kind,
    harness_adapter: "adapter" in source ? (source.adapter ?? null) : null,
    workspace_id: source.kind === "workspace" ? source.workspaceId : null,
    scope: config.scope,
    parent_chat_id: config.parentChatId ?? null,
    directory: config.directory,
    created_at: config.createdAt,
    updated_at: config.updatedAt,
    is_private: config.isPrivate ? 1 : 0,
    is_live_voice_global: 0,
    model_provider_id: config.model.providerID,
    model_model_id: config.model.modelID,
    model_variant: config.model.variant ?? null,
    use_worktree: config.useWorktree ? 1 : 0,
    use_selected_branch_for_worktree: config.useSelectedBranchForWorktree ? 1 : 0,
    use_chat_name_as_branch: config.useChatNameAsBranch ? 1 : 0,
    start_with_plan: config.startWithPlan ? 1 : 0,
    planning_kickoff_message_id: config.planningKickoffMessageId ?? null,
    automation_context_json: config.automationContext ? JSON.stringify(config.automationContext) : null,
    agent_profile_json: config.agentProfile ? JSON.stringify(config.agentProfile) : null,
    auto_approve_permissions: config.autoApprovePermissions === false ? 0 : 1,
    auto_continue_on_provider_limit: config.autoContinueOnProviderLimit === true ? 1 : 0,
    skip_base_branch_sync: config.skipBaseBranchSync ? 1 : 0,
    base_branch: config.baseBranch ?? null,
    mode: config.mode,
    state_revision: state.revision,
    ...chatStateToRow(state).row,
    execution_host_id: await resolveExecutionHostBindingId(userId, executionHostBinding, db),
    execution_host_revision: executionHostBinding.revision,
  };
}

export function rowToChat(row: Record<string, unknown>): Chat {
  const rowId = row["id"];

  const source = rowToChatSource(row, rowId);
  const config: ChatConfig = {
    id: requireChatString(row, "id", rowId),
    creator: collaborationCreatorFromRow(row),
    name: requireChatString(row, "name", rowId),
    ...(source.kind === "workspace" ? { workspaceId: source.workspaceId } : {}),
    source,
    executionHostBinding: executionHostBindingFromRow(row) ?? undefined,
    scope: ((row["scope"] as ChatConfig["scope"] | null) ?? DEFAULT_CHAT_CONFIG.scope),
    ...(typeof row["parent_chat_id"] === "string" && row["parent_chat_id"].length > 0
      ? { parentChatId: row["parent_chat_id"] }
      : {}),
    directory: requireChatString(row, "directory", rowId),
    model: {
      providerID: (row["model_provider_id"] as string) ?? "unknown",
      modelID: (row["model_model_id"] as string) ?? "not-configured",
      variant: (row["model_variant"] as string | null) ?? "",
    },
    useWorktree: row["use_worktree"] === 1,
    useSelectedBranchForWorktree: row["use_selected_branch_for_worktree"] === 1,
    useChatNameAsBranch: row["use_chat_name_as_branch"] === 1,
    startWithPlan: row["start_with_plan"] === 1,
    planningKickoffMessageId: (row["planning_kickoff_message_id"] as string | null) ?? undefined,
    automationContext: typeof row["automation_context_json"] === "string"
      ? ChatAutomationContextSchema.parse(JSON.parse(row["automation_context_json"])) : undefined,
    agentProfile: typeof row["agent_profile_json"] === "string"
      ? ChatAgentProfileSchema.parse(JSON.parse(row["agent_profile_json"])) : undefined,
    autoApprovePermissions: row["auto_approve_permissions"] === undefined
      || row["auto_approve_permissions"] === null
      || row["auto_approve_permissions"] === 1,
    autoContinueOnProviderLimit: row["auto_continue_on_provider_limit"] === 1,
    skipBaseBranchSync: row["skip_base_branch_sync"] === 1,
    baseBranch: (row["base_branch"] as string | null) ?? undefined,
    createdAt: row["created_at"] as string,
    updatedAt: row["updated_at"] as string,
    deletedAt: (row["deleted_at"] as string | null) ?? undefined,
    isPrivate: row["is_private"] === 1,
    mode: ((row["mode"] as ChatConfig["mode"] | null) ?? DEFAULT_CHAT_CONFIG.mode),
  };

  const hasMessages = booleanColumn(row, "has_messages") ?? false;
  const hasTranscript = booleanColumn(row, "has_transcript") ?? hasMessages;

  const state: ChatState = {
    id: config.id,
    revision: row["state_revision"] as number,
    status: row["status"] as ChatState["status"],
    startedAt: (row["started_at"] as string | null) ?? undefined,
    completedAt: (row["completed_at"] as string | null) ?? undefined,
    lastActivityAt: (row["last_activity_at"] as string | null) ?? undefined,
    lastStatusChangedAt: (row["last_status_changed_at"] as string | null) ?? undefined,
    ...(row["last_user_message_at"] !== null && row["last_user_message_at"] !== undefined
      ? { lastUserMessageAt: row["last_user_message_at"] as string }
      : {}),
    messages: [],
    logs: [],
    toolCalls: [],
    hasMessages,
    hasTranscript,
    pendingPermissionRequests: row["pending_permission_requests"]
      ? safeJsonParse(row["pending_permission_requests"] as string, [], "pending_permission_requests", rowId)
      : [],
    queuedMessages: row["queued_messages"]
      ? safeJsonParse(row["queued_messages"] as string, [], "queued_messages", rowId)
      : [],
    activeMessageId: (row["active_message_id"] as string | null) ?? undefined,
    interruptRequested: row["interrupt_requested"] === 1 ? true : undefined,
    connectionStatus: ((row["connection_status"] as ChatState["connectionStatus"] | null) ?? "disconnected"),
    startupStage: (row["startup_stage"] as ChatState["startupStage"] | null) ?? undefined,
  };

  state.harness = parseStoredHarnessState(row["harness_state_json"], String(rowId));
  state.usage = parseStoredTokenUsage(row["usage_json"], String(rowId));
  if (row["session_id"] !== null && row["session_id"] !== undefined) {
    state.session = {
      id: row["session_id"] as string,
      serverUrl: (row["session_server_url"] as string | null) ?? undefined,
      binding: parseStoredHarnessBinding(row["session_binding_json"], String(rowId)),
    };
  }

  if (row["error_message"] !== null && row["error_message"] !== undefined) {
    state.error = {
      message: row["error_message"] as string,
      timestamp: (row["error_timestamp"] as string | null) ?? new Date(0).toISOString(),
      code: (row["error_code"] as string | null) ?? undefined,
    };
  }

  if (typeof row["worktree_group_json"] === "string") {
    state.worktree = {
      group: ChatWorktreeGroupSchema.parse(JSON.parse(row["worktree_group_json"])),
      worktreePath: (row["worktree_path"] as string | null) ?? undefined,
    };
  } else if (
    row["worktree_original_branch"] !== null
    && row["worktree_original_branch"] !== undefined
    && row["worktree_working_branch"] !== null
    && row["worktree_working_branch"] !== undefined
  ) {
    state.worktree = {
      originalBranch: row["worktree_original_branch"] as string,
      workingBranch: row["worktree_working_branch"] as string,
      ...(row["worktree_working_branch_created"] === 1 ? { workingBranchCreatedByClanky: true } : {}),
      worktreePath: (row["worktree_path"] as string | null) ?? undefined,
    };
  }

  return { config, state };
}

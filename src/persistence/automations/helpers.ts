import { z } from "zod";
import type { Automation, AutomationConfig, AutomationRun } from "@/shared/automation";
import type { AutomationTrace } from "@/shared/automation-workflow";
import { createLogger } from "@pablozaiden/webapp/server";
import { requireResourcePersistenceUserId } from "../ownership";
import type { SqlExecutor } from "../sql-connection";
import { parseStoredTokenUsage } from "../harness-usage";
import { ChatWorktreeGroupSchema } from "@/contracts/schemas/repository-group";
import { MessageAttachmentsSchema } from "@/contracts/schemas/conversation";
import {
  AutomationConfigSnapshotSchema, AutomationPermissionSchema, AutomationStateSchema,
  AutomationTraceSchema, StoredAutomationSourceSchema,
} from "@/contracts/schemas/automation-storage";

const log = createLogger("persistence:automations");

const AUTOMATION_COLUMNS = [
  "id",
  "user_id",
  "name",
  "workspace_id",
  "directory",
  "source_json",
  "model_provider_id",
  "model_model_id",
  "model_variant",
  "base_branch",
  "repository_bases_json",
  "use_worktree",
  "schedule_start_at_local",
  "schedule_timezone",
  "schedule_interval_value",
  "schedule_interval_unit",
  "schedule_next_run_at",
  "enabled",
  "mode",
  "created_at",
  "updated_at",
  "is_private",
  "status",
  "last_run_at",
  "next_run_at",
  "last_skipped_at",
  "last_error_message",
  "last_error_timestamp",
  "last_error_code",
  "active_run_id",
];

const ALLOWED_AUTOMATION_COLUMNS = new Set([...AUTOMATION_COLUMNS, "prompt", "source_kind", "snapshot_id"]);
export const AUTOMATION_METADATA_COLUMNS = AUTOMATION_COLUMNS.join(", ");

const AUTOMATION_RUN_COLUMNS = [
  "id",
  "user_id",
  "automation_id",
  "chat_id",
  "status",
  "trigger",
  "scheduled_for",
  "started_at",
  "completed_at",
  "skip_reason",
  "error_message",
  "error_timestamp",
  "error_code",
  "session_id",
  "session_server_url",
  "worktree_original_branch",
  "worktree_working_branch",
  "worktree_path",
  "worktree_group_json",
  "pending_permission_requests",
  "config_snapshot",
  "request_key",
  "created_at",
  "updated_at",
];

const ALLOWED_AUTOMATION_RUN_COLUMNS = new Set([
  ...AUTOMATION_RUN_COLUMNS, "attachments", "source_kind", "trace_json", "trace_summary_json", "snapshot_id",
]);
const RUN_COLUMNS = [...AUTOMATION_RUN_COLUMNS, "usage_json"].join(", ");
export const AUTOMATION_RUN_METADATA_COLUMNS = `${RUN_COLUMNS}, trace_summary_json AS trace_json`;
export const AUTOMATION_RUN_LOAD_COLUMNS = `${RUN_COLUMNS}, trace_json, attachments`;

export function validateAutomationColumnNames(columns: string[]): void {
  for (const column of columns) {
    if (!ALLOWED_AUTOMATION_COLUMNS.has(column)) {
      throw new Error(`Invalid automation column name: ${column}`);
    }
  }
}

export function validateAutomationRunColumnNames(columns: string[]): void {
  for (const column of columns) {
    if (!ALLOWED_AUTOMATION_RUN_COLUMNS.has(column)) {
      throw new Error(`Invalid automation run column name: ${column}`);
    }
  }
}

class InvalidAutomationRow extends Error {}

export function readCatalogRows<T>(
  rows: Record<string, unknown>[],
  decode: (row: Record<string, unknown>) => T,
): T[] {
  const result: T[] = [];
  for (const row of rows) {
    try {
      result.push(decode(row));
    } catch (error) {
      if (!(error instanceof z.ZodError || error instanceof SyntaxError || error instanceof InvalidAutomationRow)) throw error;
      log.warn("Invalid automation record", {
        id: row["id"],
        fields: error instanceof z.ZodError ? error.issues.map(issue => issue.path.join(".")) : [error.name],
      });
    }
  }
  return result;
}

function requireString(row: Record<string, unknown>, columnName: string, rowId: unknown): string {
  const value = row[columnName];
  if (typeof value !== "string" || value.length === 0) {
    throw new InvalidAutomationRow(`Invalid automation row ${String(rowId)}: ${columnName} is required`);
  }
  return value;
}

export async function automationToRow(automation: Automation, db: SqlExecutor): Promise<Record<string, unknown>> {
  const { config, state } = automation;
  const { definition, source, paused, issue, retired } = config;
  if (source.chatId) await requireResourcePersistenceUserId("chat", source.chatId, config.workspaceId, db);
  return {
    id: config.id,
    user_id: await requireResourcePersistenceUserId("automation", config.id, config.workspaceId, db),
    name: config.name,
    workspace_id: config.workspaceId,
    directory: config.directory,
    source_kind: source.kind,
    source_json: JSON.stringify(StoredAutomationSourceSchema.parse({ definition, source, paused, issue, retired })),
    // The original physical table requires prompt and schedule columns even for manual code jobs.
    prompt: "",
    model_provider_id: config.model.providerID,
    model_model_id: config.model.modelID,
    model_variant: config.model.variant ?? null,
    base_branch: config.baseBranch ?? null,
    repository_bases_json: config.repositoryBases ? JSON.stringify(config.repositoryBases) : null,
    use_worktree: config.useWorktree ? 1 : 0,
    schedule_start_at_local: config.schedule?.startAtLocal ?? "",
    schedule_timezone: config.schedule?.timezone ?? "",
    schedule_interval_value: config.schedule?.interval.value ?? 0,
    schedule_interval_unit: config.schedule?.interval.unit ?? "",
    schedule_next_run_at: config.schedule?.nextRunAt ?? "",
    enabled: config.enabled ? 1 : 0,
    mode: config.mode,
    created_at: config.createdAt,
    updated_at: config.updatedAt,
    is_private: config.isPrivate ? 1 : 0,
    status: state.status,
    last_run_at: state.lastRunAt ?? null,
    next_run_at: state.nextRunAt ?? null,
    last_skipped_at: state.lastSkippedAt ?? null,
    last_error_message: state.lastError?.message ?? null,
    last_error_timestamp: state.lastError?.timestamp ?? null,
    last_error_code: state.lastError?.code ?? null,
    active_run_id: state.activeRunId ?? null,
  };
}

export function rowToAutomation(row: Record<string, unknown>): Automation {
  const rowId = row["id"];
  const { paused, retired, issue, ...source } = StoredAutomationSourceSchema.parse(
    JSON.parse(requireString(row, "source_json", rowId)),
  );
  const snapshot = AutomationConfigSnapshotSchema.parse({
    ...source,
    name: row["name"],
    workspaceId: row["workspace_id"],
    directory: row["directory"],
    model: {
      providerID: row["model_provider_id"],
      modelID: row["model_model_id"],
      variant: row["model_variant"] ?? "",
    },
    baseBranch: row["base_branch"] ?? undefined,
    ...(typeof row["repository_bases_json"] === "string"
      ? { repositoryBases: JSON.parse(row["repository_bases_json"]) } : {}),
    useWorktree: row["use_worktree"] === 1,
    schedule: row["schedule_next_run_at"] === "" ? undefined : {
      startAtLocal: row["schedule_start_at_local"],
      timezone: row["schedule_timezone"],
      interval: {
        value: row["schedule_interval_value"],
        unit: row["schedule_interval_unit"],
      },
      nextRunAt: row["schedule_next_run_at"],
    },
  });
  const config: AutomationConfig = {
    ...snapshot,
    id: requireString(row, "id", rowId),
    paused, issue, retired,
    enabled: row["enabled"] === 1,
    createdAt: requireString(row, "created_at", rowId),
    updatedAt: requireString(row, "updated_at", rowId),
    isPrivate: row["is_private"] === 1,
    mode: "automation",
  };

  const state = AutomationStateSchema.parse({
    id: config.id,
    status: row["status"],
    lastRunAt: row["last_run_at"] ?? undefined,
    nextRunAt: row["next_run_at"] ?? undefined,
    lastSkippedAt: row["last_skipped_at"] ?? undefined,
    activeRunId: row["active_run_id"] ?? undefined,
    lastError: row["last_error_message"] === null ? undefined : {
      message: row["last_error_message"],
      timestamp: row["last_error_timestamp"],
      code: row["last_error_code"] ?? undefined,
    },
  });

  return { config, state };
}

function traceSummary(trace: AutomationTrace): AutomationTrace {
  return {
    inputs: {},
    previousRunId: trace.previousRunId,
    requestKey: trace.requestKey,
    requestDigest: trace.requestDigest,
    stopping: trace.stopping,
    artifactLocation: trace.artifactLocation,
    steps: trace.steps.map(({ key, stepId, name, status, startedAt, completedAt, chatId, error, reusedFrom }) =>
      ({ key, stepId, name, status, startedAt, completedAt, chatId, error, reusedFrom })),
  };
}

export async function automationRunToRow(run: AutomationRun, db: SqlExecutor): Promise<Record<string, unknown>> {
  await requireResourcePersistenceUserId("automation-run", run.id, undefined, db);
  const trace = run.trace;
  return {
    id: run.id,
    user_id: await requireResourcePersistenceUserId("automation", run.automationId, run.configSnapshot.workspaceId, db),
    automation_id: run.automationId,
    source_kind: run.configSnapshot.source.kind,
    chat_id: run.chatId ?? null,
    status: run.status,
    trigger: run.trigger,
    scheduled_for: run.scheduledFor,
    started_at: run.startedAt ?? null,
    completed_at: run.completedAt ?? null,
    skip_reason: run.skipReason ?? null,
    error_message: run.error?.message ?? null,
    error_timestamp: run.error?.timestamp ?? null,
    error_code: run.error?.code ?? null,
    session_id: run.session?.id ?? null,
    session_server_url: run.session?.serverUrl ?? null,
    worktree_original_branch: run.worktree?.originalBranch ?? null,
    worktree_working_branch: run.worktree?.workingBranch ?? null,
    worktree_path: run.worktree?.worktreePath ?? null,
    worktree_group_json: run.worktree?.group ? JSON.stringify(run.worktree.group) : null,
    pending_permission_requests: JSON.stringify(run.pendingPermissionRequests ?? []),
    attachments: JSON.stringify(run.attachments ?? []),
    config_snapshot: JSON.stringify(AutomationConfigSnapshotSchema.parse(run.configSnapshot)),
    trace_json: JSON.stringify(trace),
    trace_summary_json: JSON.stringify(traceSummary(trace)),
    request_key: trace.requestKey ?? null,
    created_at: run.createdAt,
    updated_at: run.updatedAt,
  };
}

const PermissionRequests = z.array(AutomationPermissionSchema);
const RunStatus = z.enum(["scheduled", "starting", "running", "completed", "failed", "skipped", "cancelled", "interrupted"]);
const RunTrigger = z.enum(["schedule", "manual"]);

export function rowToAutomationRun(row: Record<string, unknown>): AutomationRun {
  const rowId = row["id"];
  const run: AutomationRun = {
    id: requireString(row, "id", rowId),
    automationId: requireString(row, "automation_id", rowId),
    chatId: (row["chat_id"] as string | null) ?? undefined,
    usage: parseStoredTokenUsage(row["usage_json"], String(rowId)),
    status: RunStatus.parse(row["status"]),
    trigger: RunTrigger.parse(row["trigger"]),
    scheduledFor: requireString(row, "scheduled_for", rowId),
    startedAt: (row["started_at"] as string | null) ?? undefined,
    completedAt: (row["completed_at"] as string | null) ?? undefined,
    skipReason: (row["skip_reason"] as string | null) ?? undefined,
    messages: [],
    logs: [],
    toolCalls: [],
    pendingPermissionRequests: PermissionRequests.parse(JSON.parse(requireString(row, "pending_permission_requests", rowId))),
    attachments: row["attachments"] === undefined ? [] :
      MessageAttachmentsSchema.parse(JSON.parse(requireString(row, "attachments", rowId))),
    configSnapshot: AutomationConfigSnapshotSchema.parse(JSON.parse(requireString(row, "config_snapshot", rowId))),
    trace: AutomationTraceSchema.parse(JSON.parse(requireString(row, "trace_json", rowId))),
    createdAt: requireString(row, "created_at", rowId),
    updatedAt: requireString(row, "updated_at", rowId),
  };

  if (row["error_message"] !== null && row["error_message"] !== undefined) {
    run.error = {
      message: row["error_message"] as string,
      timestamp: (row["error_timestamp"] as string | null) ?? new Date(0).toISOString(),
      code: (row["error_code"] as string | null) ?? undefined,
    };
  }

  if (row["session_id"] !== null && row["session_id"] !== undefined) {
    run.session = {
      id: row["session_id"] as string,
      serverUrl: (row["session_server_url"] as string | null) ?? undefined,
    };
  }

  if (typeof row["worktree_group_json"] === "string") {
    run.worktree = {
      group: ChatWorktreeGroupSchema.parse(JSON.parse(row["worktree_group_json"])),
      worktreePath: (row["worktree_path"] as string | null) ?? undefined,
    };
  } else if (
    row["worktree_original_branch"] !== null
    && row["worktree_original_branch"] !== undefined
    && row["worktree_working_branch"] !== null
    && row["worktree_working_branch"] !== undefined
  ) {
    run.worktree = {
      originalBranch: row["worktree_original_branch"] as string,
      workingBranch: row["worktree_working_branch"] as string,
      worktreePath: (row["worktree_path"] as string | null) ?? undefined,
    };
  }

  return run;
}

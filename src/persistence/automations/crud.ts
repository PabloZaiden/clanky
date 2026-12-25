import type { Automation, AutomationRun, AutomationRunStatus } from "@/shared/automation";
import { executionHostRefFromParts, type TranscriptChangeSet } from "@/shared";
import { getSqlConnection } from "../database";
import type { SqlExecutor } from "../sql-connection";
import { parseStoredHarnessBinding } from "../harness-binding";
import {
  automationRunToRow,
  automationToRow,
  rowToAutomation,
  rowToAutomationRun,
  validateAutomationColumnNames,
  validateAutomationRunColumnNames,
} from "./helpers";
import { requireResourcePersistenceUserId, workspacePersistenceParameters } from "../ownership";
import {
  deleteUnattachedScopedAttachmentBlobs,
  releaseAttachmentBlobRefsInTransaction,
} from "../attachment-blobs";
import { automationRunTranscriptStore } from "../transcripts/automation-run-store";

const DELETE_AUTOMATION_RUN_BATCH_SIZE = 500;
const AUTOMATION_RUN_METADATA_COLUMNS = [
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
  "usage_json",
  "worktree_original_branch",
  "worktree_working_branch",
  "worktree_path",
  "worktree_group_json",
  "pending_permission_requests",
  "config_snapshot",
  "created_at",
  "updated_at",
].join(", ");
const AUTOMATION_RUN_LOAD_COLUMNS = `${AUTOMATION_RUN_METADATA_COLUMNS}, attachments`;

export interface AutomationRunListOptions {
  limit?: number;
  offset?: number;
}

export interface AutomationRunPurgeOptions {
  before?: string;
  statuses?: AutomationRunStatus[];
}

function buildUpsertSql(tableName: "automations" | "automation_runs", row: Record<string, unknown>): {
  sql: string;
  values: (string | number | null | Uint8Array)[];
} {
  const columns = Object.keys(row);
  const placeholders = columns.map((_, index) => `$${index + 1}`).join(", ");
  const updateColumns = columns.filter((column) => column !== "id");
  const updateClause = updateColumns.map((column) => `${column} = excluded.${column}`).join(", ");
  const values = Object.values(row) as (string | number | null | Uint8Array)[];

  return {
    sql: `
      INSERT INTO ${tableName} (${columns.join(", ")})
      VALUES (${placeholders})
      ON CONFLICT(id) DO UPDATE SET ${updateClause}
      WHERE ${tableName}.user_id = excluded.user_id
    `,
    values,
  };
}

export async function saveAutomation(automation: Automation, db: SqlExecutor = getSqlConnection()): Promise<void> {
  const row = await automationToRow(automation, db);
  validateAutomationColumnNames(Object.keys(row));
  const { sql, values } = buildUpsertSql("automations", row);
  await db.run(sql, values);
}

export async function loadAutomation(automationId: string, db: SqlExecutor = getSqlConnection()): Promise<Automation | null> {
  const userId = await requireResourcePersistenceUserId("automation", automationId, undefined, db);
  const row = await db.get<Record<string, unknown>>(
    "SELECT * FROM automations WHERE id = $1 AND user_id = $2", [automationId, userId]);
  return row ? rowToAutomation(row) : null;
}

export async function clearMissingGenerationChat(
  automationId: string,
  chatId: string,
  updatedAt: string,
): Promise<Automation | null> {
  const userId = await requireResourcePersistenceUserId("automation", automationId);
  const row = await getSqlConnection().get<Record<string, unknown>>(`
    UPDATE automations SET generation_chat_id = NULL, updated_at = $4
    WHERE id = $1 AND user_id = $2 AND generation_chat_id = $3
      AND NOT EXISTS (SELECT 1 FROM chats WHERE id = $3 AND user_id = $2 AND deleted_at IS NULL)
    RETURNING *
  `, [automationId, userId, chatId, updatedAt]);
  return row ? rowToAutomation(row) : null;
}

export async function listAutomations(): Promise<Automation[]> {
  const userId = await requireResourcePersistenceUserId("automation");
  const rows = await getSqlConnection().all<Record<string, unknown>>(
    "SELECT * FROM automations WHERE user_id = $1 AND (CAST($2 AS TEXT) IS NULL OR workspace_id = $3) ORDER BY created_at DESC",
    [userId, ...workspacePersistenceParameters()]);
  return rows.map(rowToAutomation);
}

export async function listAutomationsByWorkspace(workspaceId: string): Promise<Automation[]> {
  const userId = await requireResourcePersistenceUserId("automation", undefined, workspaceId);
  const rows = await getSqlConnection().all<Record<string, unknown>>(
    "SELECT * FROM automations WHERE workspace_id = $1 AND user_id = $2 ORDER BY created_at DESC", [workspaceId, userId]);
  return rows.map(rowToAutomation);
}

export async function listDueAutomations(now: string): Promise<Automation[]> {
  const userId = await requireResourcePersistenceUserId("automation");
  const rows = await getSqlConnection().all<Record<string, unknown>>(`
      SELECT * FROM automations
      WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= $1 AND user_id = $2 AND (CAST($3 AS TEXT) IS NULL OR workspace_id = $4)
      ORDER BY next_run_at ASC
    `, [now, userId, ...workspacePersistenceParameters()]);
  return rows.map(rowToAutomation);
}

export async function deleteAutomation(automationId: string): Promise<boolean> {
  const userId = await requireResourcePersistenceUserId("automation", automationId);
  const db = getSqlConnection();
  // Do not cascade over a run admitted while the manager was cleaning up.
  const result = await db.run(`
    DELETE FROM automations WHERE id = $1 AND user_id = $2
      AND NOT EXISTS (SELECT 1 FROM automation_runs WHERE automation_id = $1)
  `, [automationId, userId]);
  if (result.changes > 0) {
    await deleteUnattachedScopedAttachmentBlobs("automation", automationId);
  } else if (await loadAutomation(automationId)) {
    throw new Error("The automation still has runs to clean up.");
  }
  return result.changes > 0;
}

export interface SaveAutomationRunOptions {
  previousState?: Pick<AutomationRun, "messages" | "logs" | "toolCalls">;
  transcriptChanges?: TranscriptChangeSet;
  beforePersist?: (tx: SqlExecutor, userId: string) => Promise<AutomationRun>;
}

export async function saveAutomationRun(
  run: AutomationRun,
  options: SaveAutomationRunOptions = {},
  transaction?: SqlExecutor,
): Promise<void> {
  const save = async (tx: SqlExecutor) => {
    const ownerUserId = await requireResourcePersistenceUserId("automation-run", run.id, run.configSnapshot.workspaceId, tx);
    const persistedRun = options.beforePersist
      ? await options.beforePersist(tx, ownerUserId)
      : run;
    const row = await automationRunToRow(persistedRun, tx);
    validateAutomationRunColumnNames(Object.keys(row));
    const { sql, values } = buildUpsertSql("automation_runs", row);
    const userId = String(row["user_id"]);
    await tx.run(sql, values);
    if (options.transcriptChanges) {
      await automationRunTranscriptStore.applyChangeSetInTransaction(
        tx,
        persistedRun.id,
        userId,
        options.transcriptChanges,
      );
    } else {
      const previousState = options.previousState ?? await automationRunTranscriptStore.hydrateForUser(persistedRun.id, userId, tx);
      await automationRunTranscriptStore.syncInTransaction(
        tx,
        persistedRun.id,
        userId,
        previousState,
        persistedRun,
      );
    }
  };
  return transaction ? save(transaction) : getSqlConnection().transaction(save);
}

export async function loadAutomationRun(runId: string): Promise<AutomationRun | null> {
  return getSqlConnection().transaction(async (tx) => {
    const userId = await requireResourcePersistenceUserId("automation-run", runId, undefined, tx);
    const row = await tx.get<Record<string, unknown>>(
      `SELECT ${AUTOMATION_RUN_LOAD_COLUMNS} FROM automation_runs WHERE id = $1 AND user_id = $2`, [runId, userId]);
    return row ? hydrateRun(tx, row, userId) : null;
  });
}

async function hydrateRun(db: SqlExecutor, row: Record<string, unknown>, userId: string): Promise<AutomationRun> {
  const run = rowToAutomationRun(row);
  return { ...run, ...await automationRunTranscriptStore.hydrateForUser(run.id, userId, db) };
}

/** Load automation-run metadata without parsing transcript or attachment columns. */
export async function loadAutomationRunSummary(runId: string): Promise<AutomationRun | null> {
  const userId = await requireResourcePersistenceUserId("automation-run", runId);
  const row = await getSqlConnection().get<Record<string, unknown>>(
    `SELECT ${AUTOMATION_RUN_METADATA_COLUMNS} FROM automation_runs WHERE id = $1 AND user_id = $2`, [runId, userId]);
  if (!row) {
    return null;
  }
  return rowToAutomationRun(row);
}

export async function loadAutomationRunSummaryByChatId(chatId: string): Promise<AutomationRun | null> {
  const userId = await requireResourcePersistenceUserId("chat", chatId);
  const row = await getSqlConnection().get<Record<string, unknown>>(`
      SELECT ${AUTOMATION_RUN_METADATA_COLUMNS} FROM automation_runs
      WHERE chat_id = $1 AND user_id = $2
      ORDER BY created_at DESC
      LIMIT 1
    `, [chatId, userId]);
  if (!row) {
    return null;
  }
  return rowToAutomationRun(row);
}

export async function listAutomationRuns(
  automationId: string,
  options: AutomationRunListOptions = {},
): Promise<AutomationRun[]> {
  const limit = options.limit ?? 50;
  const offset = options.offset ?? 0;
  const userId = await requireResourcePersistenceUserId("automation", automationId);
  const rows = await getSqlConnection().all<Record<string, unknown>>(`
      SELECT ${AUTOMATION_RUN_METADATA_COLUMNS} FROM automation_runs
      WHERE automation_id = $1 AND user_id = $2
      ORDER BY created_at DESC
      LIMIT $3 OFFSET $4
    `, [automationId, userId, limit, offset]);
  return rows.map(rowToAutomationRun);
}

export interface ActiveMeshAutomationRun {
  runId: string;
  automationId: string;
  chatId?: string;
  name: string;
}

export async function listActiveAutomationRunsByMeshWorkerForUser(
  userId: string,
): Promise<Map<string, ActiveMeshAutomationRun[]>> {
  const rows = await getSqlConnection().all<{
    run_id: string;
    automation_id: string;
    chat_id: string | null;
    automation_name: string;
    workspace_host_kind: string | null;
    workspace_host_source_id: string | null;
    chat_host_kind: string | null;
    chat_host_source_id: string | null;
    chat_session_binding_json: string | null;
  }>(`
    SELECT
      r.id AS run_id,
      r.automation_id,
      r.chat_id,
      a.name AS automation_name,
      w_eh.kind AS workspace_host_kind,
      w_eh.source_id AS workspace_host_source_id,
      c_eh.kind AS chat_host_kind,
      c_eh.source_id AS chat_host_source_id,
      c.session_binding_json AS chat_session_binding_json
    FROM automation_runs r
    JOIN automations a ON a.id = r.automation_id AND a.user_id = r.user_id
    LEFT JOIN workspaces w ON w.id = a.workspace_id AND w.user_id = r.user_id
    LEFT JOIN execution_hosts w_eh ON w_eh.id = w.execution_host_id
    LEFT JOIN chats c ON c.id = r.chat_id AND c.user_id = r.user_id AND c.deleted_at IS NULL
    LEFT JOIN execution_hosts c_eh ON c_eh.id = c.execution_host_id
    WHERE r.user_id = $1 AND r.status IN ('scheduled', 'starting', 'running')
    ORDER BY r.created_at DESC
  `, [userId]);

  const byWorker = new Map<string, ActiveMeshAutomationRun[]>();
  for (const row of rows) {
    const workerNodeIds = new Set<string>();
    const workspaceHost = row.workspace_host_kind && row.workspace_host_source_id
      ? executionHostRefFromParts(row.workspace_host_kind, row.workspace_host_source_id)
      : null;
    if (workspaceHost?.kind === "mesh") {
      workerNodeIds.add(workspaceHost.nodeId);
    }
    const chatHost = row.chat_host_kind && row.chat_host_source_id
      ? executionHostRefFromParts(row.chat_host_kind, row.chat_host_source_id)
      : null;
    if (chatHost?.kind === "mesh") {
      workerNodeIds.add(chatHost.nodeId);
    }
    if (row.chat_session_binding_json) {
      const binding = parseStoredHarnessBinding(row.chat_session_binding_json, row.chat_id ?? row.run_id);
      if (binding?.executionHost?.host.kind === "mesh") {
        workerNodeIds.add(binding.executionHost.host.nodeId);
      }
    }
    if (workerNodeIds.size === 0) {
      continue;
    }
    const item: ActiveMeshAutomationRun = {
      runId: row.run_id,
      automationId: row.automation_id,
      chatId: row.chat_id ?? undefined,
      name: row.automation_name,
    };
    for (const workerNodeId of workerNodeIds) {
      const existing = byWorker.get(workerNodeId);
      if (existing) {
        existing.push(item);
      } else {
        byWorker.set(workerNodeId, [item]);
      }
    }
  }
  return byWorker;
}

const ACTIVE_AUTOMATION_RUN_FILTER = "automation_id = $1 AND user_id = $2 AND status IN ('scheduled', 'starting', 'running')";

export async function hasActiveAutomationRun(automationId: string, db: SqlExecutor = getSqlConnection()): Promise<boolean> {
  const userId = await requireResourcePersistenceUserId("automation", automationId, undefined, db);
  return await db.get(
    `SELECT 1 FROM automation_runs WHERE ${ACTIVE_AUTOMATION_RUN_FILTER} LIMIT 1`, [automationId, userId],
  ) !== null;
}

export async function listActiveAutomationRuns(automationId: string): Promise<AutomationRun[]> {
  return getSqlConnection().transaction(async (tx) => {
    const userId = await requireResourcePersistenceUserId("automation", automationId, undefined, tx);
    const rows = await tx.all<Record<string, unknown>>(`
      SELECT ${AUTOMATION_RUN_LOAD_COLUMNS} FROM automation_runs
      WHERE ${ACTIVE_AUTOMATION_RUN_FILTER}
      ORDER BY created_at DESC
    `, [automationId, userId]);
    const runs: AutomationRun[] = [];
    for (const row of rows) runs.push(await hydrateRun(tx, row, userId));
    return runs;
  });
}

export async function deleteAutomationRun(runId: string): Promise<boolean> {
  return getSqlConnection().transaction(async (tx) => {
    const userId = await requireResourcePersistenceUserId("automation-run", runId, undefined, tx);
    const result = await tx.run("DELETE FROM automation_runs WHERE id = $1 AND user_id = $2", [runId, userId]);
    if (result.changes === 0) return false;
    await releaseAttachmentBlobRefsInTransaction(tx, "automation_run", runId);
    return true;
  });
}

export async function listAutomationRunsForDeletion(
  automationId: string,
  selection: AutomationRunPurgeOptions | "all",
): Promise<AutomationRun[]> {
  const userId = await requireResourcePersistenceUserId("automation", automationId);
  const clauses = ["automation_id = $1", "user_id = $2"];
  const values: Array<string | number> = [automationId, userId];
  if (selection !== "all") {
    clauses.push("status NOT IN ('scheduled', 'starting', 'running')");
    if (selection.before) clauses.push(`created_at < $${values.push(selection.before)}`);
    if (selection.statuses?.length) {
      clauses.push(`status IN (${selection.statuses.map((status) => `$${values.push(status)}`).join(", ")})`);
    }
  }
  const rows = await getSqlConnection().all<Record<string, unknown>>(`
    SELECT ${AUTOMATION_RUN_METADATA_COLUMNS} FROM automation_runs
    WHERE ${clauses.join(" AND ")}
    ORDER BY created_at DESC, id DESC LIMIT $${values.push(DELETE_AUTOMATION_RUN_BATCH_SIZE)}
  `, values);
  return rows.map(rowToAutomationRun);
}

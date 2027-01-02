import type { Automation, AutomationRun, AutomationRunStatus } from "@/shared/automation";
import { isManualSource, type AutomationTrace } from "@/shared/automation-workflow";
import { executionHostRefFromParts, type TranscriptChangeSet } from "@/shared";
import { AutomationConfigSnapshotSchema, AutomationTraceSchema } from "@/contracts/schemas/automation-storage";
import { getSqlConnection } from "../database";
import type { SqlExecutor } from "../sql-connection";
import { parseStoredHarnessBinding } from "../harness-binding";
import {
  AUTOMATION_METADATA_COLUMNS,
  AUTOMATION_RUN_LOAD_COLUMNS,
  AUTOMATION_RUN_METADATA_COLUMNS,
  automationRunToRow,
  automationToRow,
  readCatalogRows,
  rowToAutomation,
  rowToAutomationRun,
  validateAutomationColumnNames,
  validateAutomationRunColumnNames,
} from "./helpers";
import { requireResourcePersistenceUserId, requireWorkspaceUpdateUserId, workspacePersistenceParameters } from "../ownership";
import { pruneAutomationFiles, storeAutomationFiles } from "./snapshots";
import {
  deleteUnattachedScopedAttachmentBlobs,
  releaseAttachmentBlobRefsInTransaction,
} from "../attachment-blobs";
import { automationRunTranscriptStore } from "../transcripts/automation-run-store";

const DELETE_AUTOMATION_RUN_BATCH_SIZE = 500;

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
  const isRun = tableName === "automation_runs";
  const updateColumns = columns.filter((column) => column !== "id" && !(isRun && column === "snapshot_id"));
  const updateClause = updateColumns.map((column) => `${column} = excluded.${column}`).join(", ");
  const values = Object.values(row) as (string | number | null | Uint8Array)[];

  return {
    sql: `
      INSERT INTO ${tableName} (${columns.join(", ")})
      VALUES (${placeholders})
      ON CONFLICT(id) DO UPDATE SET ${updateClause}
      WHERE ${tableName}.user_id = excluded.user_id
        AND ${isRun ? `automation_runs.trace_json IS NOT NULL
          AND automation_runs.automation_id = excluded.automation_id
          AND automation_runs.request_key IS NOT DISTINCT FROM excluded.request_key`
          : "automations.source_json IS NOT NULL AND automations.workspace_id = excluded.workspace_id"}
    `,
    values,
  };
}

export async function getAutomationEnabled(
  workspaceId: string, db: SqlExecutor = getSqlConnection(),
): Promise<boolean> {
  const userId = await requireResourcePersistenceUserId("workspace", workspaceId, workspaceId, db);
  const row = await db.get<{ automations_enabled: number }>(
    "SELECT automations_enabled FROM workspaces WHERE id = $1 AND user_id = $2", [workspaceId, userId],
  );
  return row?.automations_enabled === 1;
}

export async function listAutomationEnabledWorkspaceIds(
  db: SqlExecutor = getSqlConnection(),
): Promise<Set<string>> {
  const userId = await requireResourcePersistenceUserId("workspace", undefined, undefined, db);
  const rows = await db.all<{ id: string }>(
    "SELECT id FROM workspaces WHERE user_id = $1 AND automations_enabled = 1",
    [userId],
  );
  return new Set(rows.map((row) => row.id));
}

export async function setAutomationEnabled(
  workspaceId: string, enabled: boolean, db: SqlExecutor = getSqlConnection(),
): Promise<void> {
  const userId = await requireWorkspaceUpdateUserId(workspaceId, { automationsEnabled: enabled }, db);
  const result = await db.run(
    "UPDATE workspaces SET automations_enabled = $3 WHERE id = $1 AND user_id = $2",
    [workspaceId, userId, enabled ? 1 : 0],
  );
  if (!result.changes) throw new Error("Workspace not found.");
}

export async function saveAutomation(
  automation: Automation, db?: SqlExecutor, files?: Record<string, string>,
): Promise<void> {
  if (!db) return getSqlConnection().transaction(tx => saveAutomation(automation, tx, files));
  const row = await automationToRow(automation, db);
  const userId = String(row["user_id"]);
  if (!await db.get("SELECT 1 FROM workspaces WHERE id = $1 AND user_id = $2", [automation.config.workspaceId, userId])) {
    throw new Error("Workspace not found.");
  }
  if (files) row["snapshot_id"] = await storeAutomationFiles(db, userId, files);
  validateAutomationColumnNames(Object.keys(row));
  const { sql, values } = buildUpsertSql("automations", row);
  if (!(await db.run(sql, values)).changes) throw new Error("Automation identity conflict.");
  if (files) await pruneAutomationFiles(db, userId);
}

export async function loadAutomation(automationId: string, db: SqlExecutor = getSqlConnection()): Promise<Automation | null> {
  const userId = await requireResourcePersistenceUserId("automation", automationId, undefined, db);
  const row = await db.get<Record<string, unknown>>(
    `SELECT ${AUTOMATION_METADATA_COLUMNS} FROM automations WHERE id = $1 AND user_id = $2 AND source_json IS NOT NULL`,
    [automationId, userId]);
  return row ? rowToAutomation(row) : null;
}

export async function listAutomations(includeChatHistory = false): Promise<Automation[]> {
  const userId = await requireResourcePersistenceUserId("automation");
  const rows = await getSqlConnection().all<Record<string, unknown>>(
    `SELECT ${AUTOMATION_METADATA_COLUMNS} FROM automations WHERE user_id = $1 AND source_json IS NOT NULL
      AND (CAST($2 AS TEXT) IS NULL OR workspace_id = $3)
      AND ($4 = 1 OR source_kind IN ('git', 'folder')) ORDER BY created_at DESC`,
    [userId, ...workspacePersistenceParameters(), includeChatHistory ? 1 : 0]);
  return readCatalogRows(rows, rowToAutomation);
}

export async function listAutomationsByWorkspace(workspaceId: string, includeChatHistory = false): Promise<Automation[]> {
  const userId = await requireResourcePersistenceUserId("automation", undefined, workspaceId);
  const rows = await getSqlConnection().all<Record<string, unknown>>(
    `SELECT ${AUTOMATION_METADATA_COLUMNS} FROM automations
      WHERE workspace_id = $1 AND user_id = $2 AND source_json IS NOT NULL
        AND ($3 = 1 OR source_kind IN ('git', 'folder')) ORDER BY created_at DESC`, [workspaceId, userId, includeChatHistory ? 1 : 0]);
  return readCatalogRows(rows, rowToAutomation);
}

export async function listDueAutomations(now: string): Promise<Automation[]> {
  const userId = await requireResourcePersistenceUserId("automation");
  const rows = await getSqlConnection().all<Record<string, unknown>>(`
      SELECT ${AUTOMATION_METADATA_COLUMNS} FROM automations
      WHERE source_json IS NOT NULL AND enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= $1
        AND user_id = $2 AND (CAST($3 AS TEXT) IS NULL OR workspace_id = $4)
        AND workspace_id IN (SELECT id FROM workspaces WHERE user_id = $2 AND automations_enabled = 1)
      ORDER BY next_run_at ASC
    `, [now, userId, ...workspacePersistenceParameters()]);
  return readCatalogRows(rows, rowToAutomation).filter(({ config }) =>
    config.schedule && !config.paused && !config.retired && !config.issue && !isManualSource(config.source));
}

export async function deleteAutomation(automationId: string): Promise<boolean> {
  const userId = await requireResourcePersistenceUserId("automation", automationId);
  const db = getSqlConnection();
  // Do not cascade over a run admitted while the manager was cleaning up.
  const result = await db.transaction(async tx => {
    const deleted = await tx.run(`
      DELETE FROM automations WHERE id = $1 AND user_id = $2 AND source_json IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM automation_runs WHERE automation_id = $1)
    `, [automationId, userId]);
    if (deleted.changes) await pruneAutomationFiles(tx, userId);
    return deleted;
  });
  if (result.changes > 0) {
    await deleteUnattachedScopedAttachmentBlobs("automation", automationId);
  } else if (await loadAutomation(automationId)) {
    throw new Error("The automation still has runs to clean up.");
  }
  return result.changes > 0;
}

export interface SaveAutomationRunOptions {
  files?: Record<string, string>;
  previousState?: Pick<AutomationRun, "messages" | "logs" | "toolCalls">;
  transcriptChanges?: TranscriptChangeSet;
  beforePersist?: (tx: SqlExecutor, userId: string) => Promise<AutomationRun>;
}

async function bindRunChats(tx: SqlExecutor, run: AutomationRun, userId: string): Promise<void> {
  const bindings = new Map<string, { key: string | null; digest: string | null }>();
  for (const step of run.trace.steps) {
    if (!step.chatId || step.status === "reused") continue;
    if (bindings.has(step.chatId)) throw new Error("Automation steps cannot share a managed chat.");
    const digest = step.submitted
      ? new Bun.CryptoHasher("sha256").update(JSON.stringify(step.submitted)).digest("hex") : null;
    bindings.set(step.chatId, { key: step.key, digest });
  }
  if (run.chatId && !bindings.has(run.chatId)) bindings.set(run.chatId, { key: null, digest: null });
  // The run upsert locks this run until commit. A stale checkpoint cannot erase a dispatch or result.
  const existing = await tx.all<{ chat_id: string; step_key: string | null; submission_digest: string | null }>(
    "SELECT chat_id, step_key, submission_digest FROM automation_run_chats WHERE run_id = $1 AND user_id = $2",
    [run.id, userId],
  );
  for (const row of existing) {
    const binding = bindings.get(row.chat_id);
    if (!binding || binding.key !== row.step_key || (row.submission_digest && row.submission_digest !== binding.digest)) {
      throw new Error("Automation chat binding or accepted result changed.");
    }
    if (binding.digest !== row.submission_digest) {
      await tx.run(`UPDATE automation_run_chats SET submission_digest = $1
        WHERE chat_id = $2 AND user_id = $3 AND run_id = $4 AND submission_digest IS NULL`,
      [binding.digest, row.chat_id, userId, run.id]);
    }
    bindings.delete(row.chat_id);
  }
  for (const [chatId, { key, digest }] of bindings) {
    const result = await tx.run(`
      INSERT INTO automation_run_chats (chat_id, user_id, run_id, step_key, submission_digest)
      SELECT $1, $2, $3, $5, $6 WHERE NOT EXISTS (
        SELECT 1 FROM chats WHERE id = $1 AND (
          user_id <> $2 OR workspace_id IS DISTINCT FROM $4 OR scope <> 'automation'
        )
      )
    `, [chatId, userId, run.id, run.configSnapshot.workspaceId, key, digest]);
    if (!result.changes) throw new Error("Automation chat belongs to another context.");
  }
}

export async function saveAutomationRun(
  run: AutomationRun,
  options: SaveAutomationRunOptions = {},
  transaction?: SqlExecutor,
): Promise<void> {
  const save = async (tx: SqlExecutor) => {
    const ownerUserId = await requireResourcePersistenceUserId("automation-run", run.id, run.configSnapshot.workspaceId, tx);
    const current = options.beforePersist
      ? await options.beforePersist(tx, ownerUserId)
      : run;
    // Parallel steps can mutate the live trace during SQL awaits. Bind exactly the serialized checkpoint.
    const persistedRun = { ...current, trace: AutomationTraceSchema.parse(current.trace) };
    const row = await automationRunToRow(persistedRun, tx);
    const userId = String(row["user_id"]);
    const source = await tx.get<{ snapshot_id: string | null }>(`
      SELECT snapshot_id FROM automations WHERE id = $1 AND user_id = $2 AND workspace_id = $3
        AND source_json IS NOT NULL
    `, [persistedRun.automationId, userId, persistedRun.configSnapshot.workspaceId]);
    if (!source) throw new Error("Automation not found.");
    row["snapshot_id"] = options.files ? await storeAutomationFiles(tx, userId, options.files) : source.snapshot_id;
    validateAutomationRunColumnNames(Object.keys(row));
    const { sql, values } = buildUpsertSql("automation_runs", row);
    if (!(await tx.run(sql, values)).changes) throw new Error("Automation run identity conflict.");
    await bindRunChats(tx, persistedRun, userId);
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

export async function loadAutomationRun(runId: string, db?: SqlExecutor): Promise<AutomationRun | null> {
  if (!db) return getSqlConnection().transaction(tx => loadAutomationRun(runId, tx));
  const userId = await requireResourcePersistenceUserId("automation-run", runId, undefined, db);
  const row = await db.get<Record<string, unknown>>(
    `SELECT ${AUTOMATION_RUN_LOAD_COLUMNS} FROM automation_runs WHERE id = $1 AND user_id = $2 AND trace_json IS NOT NULL`,
    [runId, userId]);
  return row ? hydrateRun(db, row, userId) : null;
}

export async function loadAutomationRunByRequestKey(
  automationId: string, requestKey: string, db?: SqlExecutor,
): Promise<AutomationRun | null> {
  if (!db) return getSqlConnection().transaction(tx => loadAutomationRunByRequestKey(automationId, requestKey, tx));
  const userId = await requireResourcePersistenceUserId("automation", automationId, undefined, db);
  const row = await db.get<Record<string, unknown>>(`
    SELECT ${AUTOMATION_RUN_LOAD_COLUMNS} FROM automation_runs
    WHERE automation_id = $1 AND user_id = $2 AND request_key = $3 AND trace_json IS NOT NULL
  `, [automationId, userId, requestKey]);
  return row ? hydrateRun(db, row, userId) : null;
}

async function hydrateRun(db: SqlExecutor, row: Record<string, unknown>, userId: string): Promise<AutomationRun> {
  const run = rowToAutomationRun(row);
  return { ...run, ...await automationRunTranscriptStore.hydrateForUser(run.id, userId, db) };
}

/** Load automation-run metadata without parsing transcript or attachment columns. */
export async function loadAutomationRunSummary(runId: string): Promise<AutomationRun | null> {
  const userId = await requireResourcePersistenceUserId("automation-run", runId);
  const row = await getSqlConnection().get<Record<string, unknown>>(
    `SELECT ${AUTOMATION_RUN_METADATA_COLUMNS} FROM automation_runs
      WHERE id = $1 AND user_id = $2 AND trace_json IS NOT NULL`, [runId, userId]);
  if (!row) {
    return null;
  }
  return rowToAutomationRun(row);
}

// Cleanup must also revoke pre-workflow run credentials without decoding old
// snapshots or treating their chat IDs as authorization to execute.
export async function automationRunIdForCleanup(chatId: string, workspaceId: string): Promise<string | undefined> {
  const userId = await requireResourcePersistenceUserId("chat", chatId, workspaceId);
  const row = await getSqlConnection().get<{ id: string }>(`
    SELECT r.id FROM automation_runs r
    JOIN automations a ON a.id = r.automation_id AND a.user_id = r.user_id
    WHERE r.user_id = $1 AND a.workspace_id = $2 AND (
      r.id = (SELECT run_id FROM automation_run_chats WHERE user_id = $1 AND chat_id = $3)
      OR (r.trace_json IS NULL AND r.chat_id = $3)
    )
  `, [userId, workspaceId, chatId]);
  return row?.id;
}

export async function loadAutomationRunSummaryByChatId(chatId: string): Promise<AutomationRun | null> {
  const userId = await requireResourcePersistenceUserId("chat", chatId);
  const row = await getSqlConnection().get<Record<string, unknown>>(`
      SELECT ${AUTOMATION_RUN_METADATA_COLUMNS} FROM automation_runs
      WHERE id = (SELECT run_id FROM automation_run_chats WHERE chat_id = $1 AND user_id = $2)
        AND user_id = $2 AND trace_json IS NOT NULL
        AND automation_id IN (SELECT id FROM automations WHERE user_id = $2
          AND (CAST($3 AS TEXT) IS NULL OR workspace_id = $4))
    `, [chatId, userId, ...workspacePersistenceParameters()]);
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
      WHERE automation_id = $1 AND user_id = $2 AND trace_json IS NOT NULL
      ORDER BY created_at DESC, id DESC
      LIMIT $3 OFFSET $4
    `, [automationId, userId, limit, offset]);
  return readCatalogRows(rows, rowToAutomationRun);
}

export interface ActiveMeshAutomationRun {
  automationId: string;
  chatId?: string;
  name: string;
}

export async function listActiveAutomationRunsByMeshWorkerForUser(
  userId: string,
): Promise<Map<string, ActiveMeshAutomationRun[]>> {
  const rows = await getSqlConnection().all<{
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
      r.automation_id,
      binding.chat_id,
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
    LEFT JOIN automation_run_chats binding ON binding.run_id = r.id AND binding.user_id = r.user_id
    LEFT JOIN chats c ON c.id = binding.chat_id AND c.user_id = r.user_id AND c.deleted_at IS NULL
    LEFT JOIN execution_hosts c_eh ON c_eh.id = c.execution_host_id
    WHERE r.user_id = $1 AND r.trace_json IS NOT NULL AND r.status IN ('scheduled', 'starting', 'running')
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
    if (row.chat_session_binding_json && row.chat_id !== null) {
      const binding = parseStoredHarnessBinding(row.chat_session_binding_json, row.chat_id);
      if (binding?.executionHost?.host.kind === "mesh") {
        workerNodeIds.add(binding.executionHost.host.nodeId);
      }
    }
    if (workerNodeIds.size === 0) {
      continue;
    }
    const item: ActiveMeshAutomationRun = {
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

const ACTIVE_AUTOMATION_RUN_FILTER =
  "automation_id = $1 AND user_id = $2 AND trace_json IS NOT NULL AND status IN ('scheduled', 'starting', 'running')";

export async function hasActiveChatAutomation(workspaceId: string, chatId: string): Promise<boolean> {
  const userId = await requireResourcePersistenceUserId("automation", undefined, workspaceId);
  const rows = await getSqlConnection().all<{ config_snapshot: string }>(`
    SELECT r.config_snapshot FROM automation_runs r
    JOIN automations a ON a.id = r.automation_id AND a.user_id = r.user_id
    WHERE a.workspace_id = $1 AND r.user_id = $2 AND r.source_kind = 'chat'
      AND r.status IN ('scheduled', 'starting', 'running')
  `, [workspaceId, userId]);
  return rows.some(row => AutomationConfigSnapshotSchema.parse(JSON.parse(row.config_snapshot)).source.chatId === chatId);
}

export async function activeCatalogRunId(automationId: string, db: SqlExecutor = getSqlConnection()): Promise<string | undefined> {
  const userId = await requireResourcePersistenceUserId("automation", automationId, undefined, db);
  // A worktree preview must recover like any other run, but never occupies a schedule slot.
  const row = await db.get<{ id: string }>(
    `SELECT id FROM automation_runs WHERE ${ACTIVE_AUTOMATION_RUN_FILTER} AND source_kind IN ('git', 'folder')
       ORDER BY created_at DESC, id DESC LIMIT 1`,
    [automationId, userId],
  );
  return row?.id;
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

export async function deleteAutomationRun(runId: string, automationId: string): Promise<boolean> {
  return getSqlConnection().transaction(async (tx) => {
    const userId = await requireResourcePersistenceUserId("automation-run", runId, undefined, tx);
    const result = await tx.run(
      "DELETE FROM automation_runs WHERE id = $1 AND user_id = $2 AND trace_json IS NOT NULL", [runId, userId],
    );
    if (result.changes === 0) return false;
    await releaseAttachmentBlobRefsInTransaction(tx, "automation_run", runId);
    await tx.run(`DELETE FROM automations WHERE user_id = $1 AND id = $2 AND source_kind IN ('chat', 'branch')
      AND NOT EXISTS (SELECT 1 FROM automation_runs r WHERE r.automation_id = automations.id)`, [userId, automationId]);
    await pruneAutomationFiles(tx, userId);
    return true;
  });
}

function collectReferencedRunIds(trace: AutomationTrace, runId: string): Set<string> {
  const referenced = new Set<string>();
  if (trace.previousRunId && trace.previousRunId !== runId) {
    referenced.add(trace.previousRunId);
  }
  for (const step of trace.steps) {
    if (step.reusedFrom && step.reusedFrom !== runId) {
      referenced.add(step.reusedFrom);
    }
  }
  return referenced;
}

export async function listAutomationRunDependents(
  automationId: string,
  db: SqlExecutor = getSqlConnection(),
): Promise<Map<string, Set<string>>> {
  const userId = await requireResourcePersistenceUserId("automation", automationId, undefined, db);
  const rows = await db.all<{ id: string; trace_summary_json: string }>(`
    SELECT id, trace_summary_json FROM automation_runs
    WHERE automation_id = $1 AND user_id = $2 AND trace_json IS NOT NULL
  `, [automationId, userId]);
  const dependents = new Map<string, Set<string>>();
  for (const row of rows) {
    const trace = AutomationTraceSchema.parse(JSON.parse(row.trace_summary_json));
    for (const sourceRunId of collectReferencedRunIds(trace, row.id)) {
      let set = dependents.get(sourceRunId);
      if (!set) {
        set = new Set();
        dependents.set(sourceRunId, set);
      }
      set.add(row.id);
    }
  }
  return dependents;
}

export async function hasDependentAutomationRuns(
  automationId: string,
  runId: string,
  db: SqlExecutor = getSqlConnection(),
): Promise<boolean> {
  const dependents = await listAutomationRunDependents(automationId, db);
  return (dependents.get(runId)?.size ?? 0) > 0;
}

export async function listAutomationRunsForDeletion(
  automationId: string,
  selection: AutomationRunPurgeOptions | "all",
): Promise<AutomationRun[]> {
  const userId = await requireResourcePersistenceUserId("automation", automationId);
  const clauses = ["automation_id = $1", "user_id = $2", "trace_json IS NOT NULL"];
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

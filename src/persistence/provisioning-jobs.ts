/**
 * Persistence for user-owned provisioning operations.
 *
 * Jobs are intentionally retained until the user dismisses them. Runtime
 * credentials are never written to this store.
 */

import type { ProvisioningJob, ProvisioningJobStatus, ProvisioningLogEntry } from "@/shared";
import { createLogger } from "@pablozaiden/webapp/server";
import { getSqlConnection } from "./database";
import type { SqlExecutor } from "./sql-connection";
import {
  executionHostBindingFromRow,
  resolveExecutionHostBindingId,
} from "./execution-hosts";

const log = createLogger("persistence:provisioning-jobs");

export interface PersistedProvisioningJob {
  job: ProvisioningJob;
  logs: ProvisioningLogEntry[];
}

interface ProvisioningJobRow {
  id: string;
  user_id: string;
  config_json: string;
  state_json: string;
  status: string;
  workspace_id: string | null;
  created_at: string;
  updated_at: string;
  execution_host_revision: number | null;
  execution_host_kind: "local" | "mesh" | null;
  execution_host_source_id: string | null;
  execution_host_target_key: string | null;
}

interface ProvisioningLogRow {
  id: string;
  source: ProvisioningLogEntry["source"];
  text: string;
  timestamp: string;
  step: ProvisioningLogEntry["step"] | null;
}

const PROVISIONING_STATUSES = new Set<ProvisioningJobStatus>([
  "pending",
  "running",
  "verifying",
  "completed",
  "not_started",
  "connection_failed",
  "failed",
  "cancelled",
  "interrupted",
  "unconfirmed",
]);

const PROVISIONING_JOB_COLUMNS = `
  job.id, job.user_id, job.config_json, job.state_json, job.status,
  job.workspace_id, job.created_at, job.updated_at,
  job.execution_host_revision,
  execution_host.kind AS execution_host_kind,
  execution_host.source_id AS execution_host_source_id,
  execution_host.target_key AS execution_host_target_key
`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson<T>(raw: string, label: string, jobId: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    log.warn("Ignoring corrupt provisioning JSON", {
      jobId,
      field: label,
      error: String(error),
    });
    return null;
  }
}

function isProvisioningStatus(value: unknown): value is ProvisioningJobStatus {
  return typeof value === "string" && PROVISIONING_STATUSES.has(value as ProvisioningJobStatus);
}

function parseJobRow(row: ProvisioningJobRow): ProvisioningJob | null {
  const config = parseJson<ProvisioningJob["config"]>(row.config_json, "config", row.id);
  const storedState = parseJson<ProvisioningJob["state"]>(row.state_json, "state", row.id);
  if (!config || !storedState || !isRecord(config) || !isRecord(storedState)) {
    return null;
  }

  if (typeof config["id"] !== "string" || config["id"] !== row.id) {
    log.warn("Ignoring provisioning row with an invalid config id", { jobId: row.id });
    return null;
  }
  if (!isProvisioningStatus(row.status)) {
    log.warn("Ignoring provisioning row with an invalid status", {
      jobId: row.id,
      status: row.status,
    });
    return null;
  }

  // Do not rehydrate server settings from storage. Older or manually edited
  // rows must not turn a persisted snapshot into a credential source.
  const {
    serverSettings: _serverSettings,
    ...safeState
  } = storedState;
  const {
    transport: _transport,
    ...currentConfig
  } = config;
  const executionHostBinding = executionHostBindingFromRow(
    row as unknown as Record<string, unknown>,
  );
  if (!executionHostBinding) {
    log.warn("Ignoring provisioning row without an execution-host binding", {
      jobId: row.id,
    });
    return null;
  }
  const job: ProvisioningJob = {
    config: {
      ...currentConfig,
      executionHostBinding,
    },
    state: {
      ...safeState,
      status: row.status,
      ...(row.workspace_id ? { workspaceId: row.workspace_id } : {}),
      updatedAt: typeof safeState["updatedAt"] === "string" ? safeState["updatedAt"] : row.updated_at,
    } as ProvisioningJob["state"],
  };
  return job.state.status === "interrupted" && job.state.error?.code === "server_restarted"
    ? recoverProvisioningJob(job) : job;
}

function recoverProvisioningJob(job: ProvisioningJob): ProvisioningJob {
  const now = new Date().toISOString();
  const notStarted = job.state.status === "pending"
    || job.state.hasDispatchedCommands === false
    || (job.state.status === "interrupted" && !job.state.currentStep && !job.state.startedAt);
  const status = notStarted ? "not_started" : "unconfirmed";
  return {
    ...job,
    state: {
      ...job.state,
      status,
      error: {
        code: notStarted ? "provisioning_not_started" : "provisioning_outcome_unconfirmed",
        message: notStarted ? "The server restarted before operation commands were dispatched."
          : "The server restarted. The operation outcome could not be confirmed.",
        step: job.state.currentStep,
      },
      ...(job.state.hasDispatchedCommands === undefined ? { startedAt: undefined } : {}),
      ...(job.state.execution && job.state.execution.state !== "finished" ? {
        execution: {
          ...job.state.execution,
          ...(notStarted ? {} : { outcome: "unconfirmed" as const }),
        },
      } : {}),
      ...(job.state.recovery ? {
        recovery: { ...job.state.recovery, status: "unconfirmed" as const },
      } : {}),
      completedAt: now,
      updatedAt: now,
    },
  };
}

function serializeState(state: ProvisioningJob["state"]): string {
  const {
    serverSettings: _serverSettings,
    ...safeState
  } = state;
  return JSON.stringify(safeState);
}

async function getLogs(db: SqlExecutor, userId: string, jobId: string): Promise<ProvisioningLogEntry[]> {
  const rows = await db.all<ProvisioningLogRow>(`
    SELECT l.id, l.source, l.text, l.timestamp, l.step
    FROM provisioning_job_logs l
    INNER JOIN provisioning_jobs j ON j.id = l.job_id
    WHERE l.job_id = $1 AND j.user_id = $2
    ORDER BY l.timestamp ASC, l.rowid ASC
  `, [jobId, userId]);

  return rows.map((row) => ({
    id: row.id,
    source: row.source,
    text: row.text,
    timestamp: row.timestamp,
    ...(row.step ? { step: row.step } : {}),
  }));
}

function loadJobRow(db: SqlExecutor, userId: string, jobId: string): Promise<ProvisioningJobRow | null> {
  return db.get<ProvisioningJobRow>(`
    SELECT ${PROVISIONING_JOB_COLUMNS}
    FROM provisioning_jobs job
    LEFT JOIN execution_hosts execution_host
      ON execution_host.id = job.execution_host_id
      AND execution_host.user_id = job.user_id
    WHERE job.id = $1 AND job.user_id = $2
  `, [jobId, userId]);
}

async function resolveProvisioningHost(
  db: SqlExecutor,
  userId: string,
  config: ProvisioningJob["config"],
): Promise<{ id: string; revision: number }> {
  return {
    id: await resolveExecutionHostBindingId(userId, config.executionHostBinding, db),
    revision: config.executionHostBinding.revision,
  };
}

export async function createProvisioningJob(userId: string, job: ProvisioningJob): Promise<void> {
  await getSqlConnection().transaction(async (db) => {
    const host = await resolveProvisioningHost(db, userId, job.config);
    await db.run(`
      INSERT INTO provisioning_jobs (
        id, user_id, config_json, state_json, status, workspace_id,
        created_at, updated_at, execution_host_id, execution_host_revision
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
    `, [
      job.config.id,
      userId,
      JSON.stringify(job.config),
      serializeState(job.state),
      job.state.status,
      job.state.workspaceId ?? null,
      job.config.createdAt,
      job.state.updatedAt,
      host.id,
      host.revision,
    ]);
  });
}

export async function updateProvisioningJob(userId: string, job: ProvisioningJob): Promise<void> {
  const result = await getSqlConnection().transaction(async (db) => {
    const host = await resolveProvisioningHost(db, userId, job.config);
    return await db.run(`
      UPDATE provisioning_jobs
      SET config_json = $1, state_json = $2, status = $3, workspace_id = $4,
        updated_at = $5, execution_host_id = $6, execution_host_revision = $7
      WHERE id = $8 AND user_id = $9
    `, [
      JSON.stringify(job.config),
      serializeState(job.state),
      job.state.status,
      job.state.workspaceId ?? null,
      job.state.updatedAt,
      host.id,
      host.revision,
      job.config.id,
      userId,
    ]);
  });
  if (result.changes === 0) {
    throw new Error(`Provisioning job "${job.config.id}" was not found for this user.`);
  }
}

export async function appendProvisioningJobLog(
  userId: string,
  jobId: string,
  entry: ProvisioningLogEntry,
  db: SqlExecutor = getSqlConnection(),
): Promise<void> {
  await db.run(`
    INSERT INTO provisioning_job_logs (id, job_id, source, text, timestamp, step)
    SELECT $1, $2, $3, $4, $5, $6
    WHERE EXISTS (
      SELECT 1 FROM provisioning_jobs WHERE id = $2 AND user_id = $7
    )
  `, [
    entry.id,
    jobId,
    entry.source,
    entry.text,
    entry.timestamp,
    entry.step ?? null,
    userId,
  ]);
}

export function loadProvisioningJob(userId: string, jobId: string): Promise<PersistedProvisioningJob | null> {
  return getSqlConnection().transaction(async (db) => {
    const row = await loadJobRow(db, userId, jobId);
    const job = row && parseJobRow(row);
    return job ? { job, logs: await getLogs(db, userId, jobId) } : null;
  });
}

export async function listProvisioningJobs(userId: string): Promise<ProvisioningJob[]> {
  const rows = await getSqlConnection().all<ProvisioningJobRow>(`
    SELECT ${PROVISIONING_JOB_COLUMNS}
    FROM provisioning_jobs job
    LEFT JOIN execution_hosts execution_host
      ON execution_host.id = job.execution_host_id
      AND execution_host.user_id = job.user_id
    WHERE job.user_id = $1
    ORDER BY job.updated_at DESC, job.created_at DESC
  `, [userId]);
  return rows.flatMap((row) => {
    const job = parseJobRow(row);
    return job ? [job] : [];
  });
}

export async function dismissProvisioningJob(userId: string, jobId: string): Promise<boolean> {
  const result = await getSqlConnection().run(
    "DELETE FROM provisioning_jobs WHERE id = $1 AND user_id = $2", [jobId, userId],
  );
  return result.changes > 0;
}

export function recoverProvisioningJobs(userId: string): Promise<number> {
  return getSqlConnection().transaction(async (db) => recoverJobs(db, userId));
}

async function recoverJobs(db: SqlExecutor, userId: string): Promise<number> {
  const rows = await db.all<ProvisioningJobRow>(`
    SELECT ${PROVISIONING_JOB_COLUMNS}
    FROM provisioning_jobs job
    LEFT JOIN execution_hosts execution_host
      ON execution_host.id = job.execution_host_id
      AND execution_host.user_id = job.user_id
    WHERE job.user_id = $1 AND job.status IN ('pending', 'running', 'verifying', 'interrupted')
  `, [userId]);
  let updated = 0;

  for (const row of rows) {
    const job = parseJobRow(row);
    if (!job) {
      continue;
    }
    if (row.status === "interrupted" && job.state.status === "interrupted") continue;
    const recovered = row.status === "interrupted" ? job : recoverProvisioningJob(job);
    const nextState = recovered.state;
    const now = nextState.updatedAt;
    const result = await db.run(`
      UPDATE provisioning_jobs
      SET state_json = $1, status = $2, updated_at = $3
      WHERE id = $4 AND user_id = $5 AND status = $6
    `, [
      serializeState(nextState),
      nextState.status,
      now,
      row.id,
      userId,
      row.status,
    ]);
    if (result.changes > 0) {
      const entry: ProvisioningLogEntry = {
        id: crypto.randomUUID(),
        source: "system",
        text: nextState.error!.message,
        timestamp: now,
        ...(nextState.error?.step ? { step: nextState.error.step } : {}),
      };
      await appendProvisioningJobLog(userId, row.id, entry, db);
      updated += 1;
    }
  }

  return updated;
}

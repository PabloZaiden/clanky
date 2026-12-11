/**
 * Persistence for user-owned Mesh worker update jobs.
 */

import type {
  WorkerUpdateJob,
  WorkerUpdateJobError,
  WorkerUpdateJobStatus,
  WorkerUpdateLogEntry,
  WorkerUpdateStepResult,
} from "@/shared";
import { createLogger } from "@pablozaiden/webapp/server";
import {
  WorkerUpdateJobSchema,
  WorkerUpdateLogEntrySchema,
} from "../contracts/schemas/worker-update";
import { getSqlConnection } from "./database";
import type { SqlExecutor } from "./sql-connection";

const log = createLogger("persistence:worker-update-jobs");
const MAX_WORKER_UPDATE_LOG_ENTRIES = 500;
const WORKER_UPDATE_STATUSES = new Set<WorkerUpdateJobStatus>([
  "pending",
  "connecting",
  "running",
  "verifying",
  "completed",
  "not_started",
  "skipped_active",
  "connection_failed",
  "failed",
  "interrupted",
  "unconfirmed",
]);

export interface PersistedWorkerUpdateJob {
  job: WorkerUpdateJob;
  logs: WorkerUpdateLogEntry[];
}

interface WorkerUpdateJobRow {
  id: string;
  user_id: string;
  config_json: string;
  state_json: string;
  status: string;
  updated_at: string;
}

interface WorkerUpdateLogRow {
  id: string;
  source: string;
  text: string;
  timestamp: string;
  step: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(raw: string, field: string, jobId: string): unknown | null {
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    log.warn("Ignoring corrupt worker update JSON", {
      jobId,
      field,
      error: String(error),
    });
    return null;
  }
}

function parseWorkerUpdateJobRow(row: WorkerUpdateJobRow): WorkerUpdateJob | null {
  const config = parseJson(row.config_json, "config", row.id);
  const storedState = parseJson(row.state_json, "state", row.id);
  if (!isRecord(config) || !isRecord(storedState)) {
    return null;
  }
  if (config["id"] !== row.id) {
    log.warn("Ignoring worker update row with an invalid config id", { jobId: row.id });
    return null;
  }
  if (!WORKER_UPDATE_STATUSES.has(row.status as WorkerUpdateJobStatus)) {
    log.warn("Ignoring worker update row with an invalid status", {
      jobId: row.id,
      status: row.status,
    });
    return null;
  }

  const parsed = WorkerUpdateJobSchema.safeParse({
    config,
    state: {
      ...storedState,
      status: row.status,
      updatedAt: typeof storedState["updatedAt"] === "string"
        ? storedState["updatedAt"]
        : row.updated_at,
    },
  });
  if (!parsed.success) {
    log.warn("Ignoring invalid persisted worker update job", {
      jobId: row.id,
      error: parsed.error.message,
    });
    return null;
  }
  const job = parsed.data;
  // Old runners used "interrupted" for lost observations, without execution proof.
  if (job.state.status === "interrupted"
    && (job.state.error?.code === "update_unconfirmed"
      || job.state.error?.code === "restart_unconfirmed"
      || job.state.error?.code === "server_restarted"
      || job.state.steps.update.status === "unconfirmed"
      || job.state.steps.restart.status === "unconfirmed")) {
    return recoverWorkerUpdateJob(job);
  }
  return job;
}

function mayHaveDispatched(step: WorkerUpdateStepResult): boolean {
  if (step.status === "succeeded" || step.status === "failed") return true;
  if (step.execution !== undefined) return step.execution !== "not_started";
  return !["pending", "connecting", "not_started", "connection_failed", "skipped"].includes(step.status);
}

function recoverWorkerUpdateJob(job: WorkerUpdateJob): WorkerUpdateJob {
  const now = new Date().toISOString();
  const steps = { ...job.state.steps };
  const currentStep = job.state.currentStep
    ?? (["running", "connecting", "verifying", "unconfirmed"].includes(steps.restart.status)
      ? "restart"
      : ["running", "connecting", "verifying", "unconfirmed"].includes(steps.update.status)
        ? "update" : undefined);
  const notStarted = !Object.values(steps).some(mayHaveDispatched);
  const unconfirmed = Object.values(steps).some((step) => mayHaveDispatched(step)
    && step.status !== "succeeded" && step.status !== "failed");
  const completed = steps.update.status === "succeeded" && steps.restart.status === "succeeded";
  const status: WorkerUpdateJobStatus = completed
    ? "completed" : notStarted ? "not_started" : unconfirmed ? "unconfirmed" : "failed";
  const error: WorkerUpdateJobError | undefined = completed ? undefined : {
    code: notStarted ? "worker_update_not_started" : unconfirmed ? "worker_update_outcome_unconfirmed" : "worker_update_pipeline_stopped",
    message: notStarted
      ? "The server restarted before command dispatch."
      : unconfirmed
        ? "The server restarted. The command outcome could not be confirmed."
        : "The server restarted before the next step started.",
    ...(currentStep ? { step: currentStep } : {}),
  };
  if (currentStep && error && steps[currentStep].status !== "succeeded"
    && steps[currentStep].status !== "failed") {
    steps[currentStep] = {
      ...steps[currentStep],
      status: mayHaveDispatched(steps[currentStep]) ? "unconfirmed" : "not_started",
      ...(steps[currentStep].execution === undefined ? { startedAt: undefined } : {}),
      completedAt: now,
      error: error.message,
    };
  }
  for (const step of ["update", "restart"] as const) {
    if (steps[step].status === "pending") {
      steps[step] = {
        ...steps[step],
        status: "skipped",
        execution: "not_started",
        completedAt: now,
      };
    }
  }
  return {
    ...job,
    state: {
      ...job.state, status, currentStep: null, steps, error,
      ...(Object.values(steps).some((step) => step.execution === "started"
        || step.execution === "finished" || step.status === "succeeded") ? {} : { startedAt: undefined }),
      completedAt: now, updatedAt: now,
    },
  };
}

function getJobRow(db: SqlExecutor, userId: string, jobId: string): Promise<WorkerUpdateJobRow | null> {
  return db.get<WorkerUpdateJobRow>(`
    SELECT id, user_id, config_json, state_json, status, updated_at
    FROM worker_update_jobs
    WHERE id = $1 AND user_id = $2
  `, [jobId, userId]);
}

async function getLogs(db: SqlExecutor, userId: string, jobId: string): Promise<WorkerUpdateLogEntry[]> {
  const rows = await db.all<WorkerUpdateLogRow>(`
    SELECT logs.id, logs.source, logs.text, logs.timestamp, logs.step
    FROM worker_update_job_logs logs
    INNER JOIN worker_update_jobs jobs ON jobs.id = logs.job_id
    WHERE logs.job_id = $1 AND jobs.user_id = $2
    ORDER BY logs.timestamp ASC, logs.rowid ASC
  `, [jobId, userId]);

  return rows.flatMap((row) => {
    const parsed = WorkerUpdateLogEntrySchema.safeParse({
      id: row.id,
      source: row.source,
      text: row.text,
      timestamp: row.timestamp,
      ...(row.step ? { step: row.step } : {}),
    });
    if (!parsed.success) {
      log.warn("Ignoring invalid persisted worker update log", {
        jobId,
        logId: row.id,
        error: parsed.error.message,
      });
      return [];
    }
    return [parsed.data];
  });
}

export function admitWorkerUpdateJob(
  userId: string,
  job: WorkerUpdateJob,
): Promise<"admitted" | "already_active"> {
  return getSqlConnection().transaction(async (db) => {
    const workerId = db.dialect === "sqlite"
      ? "json_extract(config_json, '$.workerNodeId')"
      : "(config_json::jsonb ->> 'workerNodeId')";
    const activeJob = await db.get(`
      SELECT 1
      FROM worker_update_jobs
      WHERE user_id = $1
        AND ${workerId} = $2
        AND status IN ('pending', 'connecting', 'running', 'verifying')
      LIMIT 1
    `, [userId, job.config.workerNodeId]);
    if (activeJob !== null) {
      return "already_active";
    }

    await db.run(`
      INSERT INTO worker_update_jobs (
        id, user_id, config_json, state_json, status, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7)
    `, [
      job.config.id,
      userId,
      JSON.stringify(job.config),
      JSON.stringify(job.state),
      job.state.status,
      job.config.createdAt,
      job.state.updatedAt,
    ]);
    return "admitted";
  });
}

export async function updateWorkerUpdateJob(userId: string, job: WorkerUpdateJob): Promise<void> {
  const result = await getSqlConnection().run(`
    UPDATE worker_update_jobs
    SET config_json = $1, state_json = $2, status = $3, updated_at = $4
    WHERE id = $5 AND user_id = $6
  `, [
    JSON.stringify(job.config),
    JSON.stringify(job.state),
    job.state.status,
    job.state.updatedAt,
    job.config.id,
    userId,
  ]);
  if (result.changes === 0) {
    throw new Error(`Worker update job "${job.config.id}" was not found for this user.`);
  }
}

export function appendWorkerUpdateJobLog(
  userId: string,
  jobId: string,
  entry: WorkerUpdateLogEntry,
): Promise<boolean> {
  return getSqlConnection().transaction(async (db) => appendLog(db, userId, jobId, entry));
}

async function appendLog(db: SqlExecutor, userId: string, jobId: string, entry: WorkerUpdateLogEntry): Promise<boolean> {
  const result = await db.run(`
    INSERT INTO worker_update_job_logs (id, job_id, source, text, timestamp, step)
    SELECT $1, $2, $3, $4, $5, $6
    WHERE EXISTS (
      SELECT 1 FROM worker_update_jobs WHERE id = $2 AND user_id = $7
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
  if (result.changes === 0) {
    return false;
  }
  await db.run(`
    DELETE FROM worker_update_job_logs
    WHERE job_id = $1
      AND id NOT IN (
        SELECT id
        FROM worker_update_job_logs
        WHERE job_id = $1
        ORDER BY timestamp DESC, rowid DESC
        LIMIT $2
      )
  `, [jobId, MAX_WORKER_UPDATE_LOG_ENTRIES]);
  return true;
}

export function loadWorkerUpdateJob(
  userId: string,
  jobId: string,
): Promise<PersistedWorkerUpdateJob | null> {
  return getSqlConnection().transaction(async (db) => {
    const row = await getJobRow(db, userId, jobId);
    const job = row && parseWorkerUpdateJobRow(row);
    return job ? { job, logs: await getLogs(db, userId, jobId) } : null;
  });
}

export async function listWorkerUpdateJobs(userId: string): Promise<WorkerUpdateJob[]> {
  const rows = await getSqlConnection().all<WorkerUpdateJobRow>(`
    SELECT id, user_id, config_json, state_json, status, updated_at
    FROM worker_update_jobs
    WHERE user_id = $1
    ORDER BY updated_at DESC, created_at DESC
  `, [userId]);

  return rows.flatMap((row) => {
    const job = parseWorkerUpdateJobRow(row);
    return job ? [job] : [];
  });
}

export async function dismissWorkerUpdateJob(userId: string, jobId: string): Promise<boolean> {
  const result = await getSqlConnection().run(
    "DELETE FROM worker_update_jobs WHERE id = $1 AND user_id = $2", [jobId, userId],
  );
  return result.changes > 0;
}

export function recoverWorkerUpdateJobs(userId: string): Promise<number> {
  return getSqlConnection().transaction(async (db) => recoverJobs(db, userId));
}

async function recoverJobs(db: SqlExecutor, userId: string): Promise<number> {
  const rows = await db.all<WorkerUpdateJobRow>(`
    SELECT id, user_id, config_json, state_json, status, updated_at
    FROM worker_update_jobs
    WHERE user_id = $1 AND status IN ('pending', 'connecting', 'running', 'verifying', 'interrupted')
  `, [userId]);
  let updated = 0;

  for (const row of rows) {
    const job = parseWorkerUpdateJobRow(row);
    if (!job) {
      continue;
    }
    if (row.status === "interrupted" && job.state.status === "interrupted") continue;
    const recovered = row.status === "interrupted" ? job : recoverWorkerUpdateJob(job);
    const now = recovered.state.updatedAt;
    const result = await db.run(`
      UPDATE worker_update_jobs
      SET state_json = $1, status = $2, updated_at = $3
      WHERE id = $4 AND user_id = $5 AND status = $6
    `, [
      JSON.stringify(recovered.state),
      recovered.state.status,
      now,
      row.id,
      userId,
      row.status,
    ]);
    if (result.changes === 0) {
      continue;
    }
    const entry: WorkerUpdateLogEntry = {
      id: crypto.randomUUID(),
      source: "system",
      text: recovered.state.error?.message ?? "Worker update completed.",
      timestamp: now,
      ...(recovered.state.error?.step ? { step: recovered.state.error.step } : {}),
    };
    if (!await appendLog(db, userId, row.id, entry)) {
      throw new Error(`Could not persist recovery log for worker update job "${row.id}".`);
    }
    updated += 1;
  }
  return updated;
}

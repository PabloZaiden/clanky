import { z } from "zod";
import { getSqlConnection } from "../database";
import { requireResourcePersistenceUserId } from "../ownership";
import type { SqlExecutor } from "../sql-connection";

const FilesSchema = z.record(z.string(), z.string());

export async function storeAutomationFiles(
  db: SqlExecutor, userId: string, files: Record<string, string>,
): Promise<string> {
  const values = FilesSchema.parse(files);
  const json = JSON.stringify(Object.fromEntries(Object.keys(values).sort().map(key => [key, values[key]])));
  const id = new Bun.CryptoHasher("sha256").update(JSON.stringify(userId)).update(json).digest("hex");
  await db.run(`
    INSERT INTO automation_snapshots (id, user_id, files_json) VALUES ($1, $2, $3)
    ON CONFLICT (id) DO NOTHING
  `, [id, userId, json]);
  return id;
}

export async function pruneAutomationFiles(db: SqlExecutor, userId: string): Promise<void> {
  await db.run(`
    DELETE FROM automation_snapshots WHERE user_id = $1
      AND NOT EXISTS (SELECT 1 FROM automations WHERE snapshot_id = automation_snapshots.id)
      AND NOT EXISTS (SELECT 1 FROM automation_runs WHERE snapshot_id = automation_snapshots.id)
  `, [userId]);
}

export async function loadAutomationFiles(
  automationId: string, db: SqlExecutor = getSqlConnection(),
): Promise<Record<string, string>> {
  const userId = await requireResourcePersistenceUserId("automation", automationId, undefined, db);
  const row = await db.get<{ files_json: string }>(`
    SELECT s.files_json FROM automations a JOIN automation_snapshots s ON s.id = a.snapshot_id AND s.user_id = a.user_id
    WHERE a.id = $1 AND a.user_id = $2 AND a.source_json IS NOT NULL
  `, [automationId, userId]);
  return row ? FilesSchema.parse(JSON.parse(row.files_json)) : {};
}

export async function loadAutomationRunFiles(
  runId: string, db: SqlExecutor = getSqlConnection(),
): Promise<Record<string, string>> {
  const userId = await requireResourcePersistenceUserId("automation-run", runId, undefined, db);
  const row = await db.get<{ files_json: string }>(`
    SELECT s.files_json FROM automation_runs r JOIN automation_snapshots s ON s.id = r.snapshot_id AND s.user_id = r.user_id
    WHERE r.id = $1 AND r.user_id = $2 AND r.trace_json IS NOT NULL
  `, [runId, userId]);
  return row ? FilesSchema.parse(JSON.parse(row.files_json)) : {};
}

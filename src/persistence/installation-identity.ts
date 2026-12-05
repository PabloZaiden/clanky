/**
 * Stable installation ID, independent of the Mesh signing identity.
 */

import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getSqlExecutor } from "./database";
import { DomainError } from "../domain/domain-error";

const INSTALLATION_ID_FILE_NAME = "installation-id";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SELECT_ID = "SELECT id FROM installation_identity WHERE singleton = 1";

function validateInstallationId(value: string): string {
  const normalized = value.trim();
  if (!UUID_PATTERN.test(normalized)) {
    throw new DomainError("installation_identity_invalid", "The local installation identity is invalid.");
  }
  return normalized;
}

export function initializeInstallationIdentityStore(db: Database, id?: string): void {
  db.exec(`CREATE TABLE IF NOT EXISTS installation_identity (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    id TEXT NOT NULL
  )`);
  if (id) writeInstallationId(db, id);
}

export function migrateInstallationIdentity(db: Database): void {
  initializeInstallationIdentityStore(db);
  if (readInstallationId(db)) return;
  let legacyId: string;
  try {
    legacyId = readFileSync(join(dirname(db.filename), INSTALLATION_ID_FILE_NAME), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw new DomainError("installation_identity_invalid", "The legacy installation ID could not be read.", { cause: error });
  }
  writeInstallationId(db, validateInstallationId(legacyId));
}

export function readInstallationId(db: Database): string | undefined {
  const row = db.query<{ id: string }, []>(SELECT_ID).get();
  return row ? validateInstallationId(row.id) : undefined;
}

export function writeInstallationId(db: Database, id: string): void {
  db.run(`INSERT INTO installation_identity (singleton, id) VALUES (1, ?)
    ON CONFLICT (singleton) DO UPDATE SET id = excluded.id`, [id]);
}

export async function ensureLocalInstallationId(): Promise<string> {
  const db = getSqlExecutor();
  const existing = await db.get<{ id: string }>(SELECT_ID);
  if (existing) return validateInstallationId(existing.id);

  await db.run("INSERT INTO installation_identity (singleton, id) VALUES (1, $1) ON CONFLICT (singleton) DO NOTHING", [crypto.randomUUID()]);
  const created = await db.get<{ id: string }>(SELECT_ID);
  if (!created) throw new DomainError("installation_identity_write_failed", "The local installation identity could not be persisted.");
  return validateInstallationId(created.id);
}

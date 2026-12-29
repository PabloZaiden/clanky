import type { Database } from "bun:sqlite";
import type { ExecutionHostBinding } from "@/shared/execution-host";
import { getSqlExecutor } from "./database";
import type { SqlExecutor } from "./sql-connection";

type SqlDialect = "sqlite" | "postgres";

const TEXT = (dialect: SqlDialect) => (dialect === "postgres" ? 'TEXT COLLATE "C"' : "TEXT");

export type LiveVoiceContextStatus = "active" | "retiring";

export interface StoredLiveVoiceContext {
  id: string;
  userId: string;
  workspaceId: string;
  ephemeralChatId: string | null;
  tempDir: string | null;
  ephemeralHostBinding: ExecutionHostBinding | null;
  status: LiveVoiceContextStatus;
  lastActivityAt: string;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

interface PersistedLiveVoiceContextRow {
  id: string;
  user_id: string;
  workspace_id: string;
  ephemeral_chat_id: string | null;
  temp_dir: string | null;
  ephemeral_host_json: string | null;
  status: LiveVoiceContextStatus;
  last_activity_at: string;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

export function liveVoiceContextsSchema(dialect: SqlDialect): string[] {
  const t = TEXT(dialect);
  const fk = dialect === "postgres"
    ? "REFERENCES webapp_users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE"
    : "REFERENCES webapp_users(id) ON DELETE CASCADE";
  return [
    `CREATE TABLE IF NOT EXISTS live_voice_contexts (
      id ${t} PRIMARY KEY,
      user_id ${t} NOT NULL ${fk},
      workspace_id ${t} NOT NULL,
      ephemeral_chat_id ${t},
      temp_dir ${t},
      ephemeral_host_json ${t},
      status ${t} NOT NULL CHECK (status IN ('active', 'retiring')),
      last_activity_at ${t} NOT NULL,
      expires_at ${t} NOT NULL,
      created_at ${t} NOT NULL,
      updated_at ${t} NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_live_voice_contexts_user_status
      ON live_voice_contexts(user_id, status, updated_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_live_voice_contexts_expires
      ON live_voice_contexts(status, expires_at)`,
    `CREATE INDEX IF NOT EXISTS idx_live_voice_contexts_chat
      ON live_voice_contexts(ephemeral_chat_id)`,
  ];
}

export function migrateLiveVoiceContextsSqlite(db: Database): void {
  for (const statement of liveVoiceContextsSchema("sqlite")) {
    db.run(statement);
  }
}

export async function migrateLiveVoiceContextsPostgres(tx: SqlExecutor): Promise<void> {
  for (const statement of liveVoiceContextsSchema("postgres")) {
    await tx.run(statement);
  }
}

function parseHostBinding(raw: string | null): ExecutionHostBinding | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as ExecutionHostBinding | null;
    return parsed && typeof parsed === "object" && parsed.host ? parsed : null;
  } catch {
    return null;
  }
}

function mapRow(row: PersistedLiveVoiceContextRow): StoredLiveVoiceContext {
  return {
    id: row.id,
    userId: row.user_id,
    workspaceId: row.workspace_id,
    ephemeralChatId: row.ephemeral_chat_id,
    tempDir: row.temp_dir,
    ephemeralHostBinding: parseHostBinding(row.ephemeral_host_json),
    status: row.status,
    lastActivityAt: row.last_activity_at,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function insertLiveVoiceContext(
  input: {
    id: string;
    userId: string;
    workspaceId: string;
    ephemeralChatId?: string | null;
    tempDir?: string | null;
    ephemeralHostBinding?: ExecutionHostBinding | null;
    status?: LiveVoiceContextStatus;
    lastActivityAt: string;
    expiresAt: string;
    createdAt?: string;
  },
  executor?: SqlExecutor,
): Promise<StoredLiveVoiceContext> {
  const now = input.createdAt ?? input.lastActivityAt;
  const status: LiveVoiceContextStatus = input.status ?? "active";
  const db = executor ?? getSqlExecutor();
  await db.run(
    `
      INSERT INTO live_voice_contexts (
        id, user_id, workspace_id, ephemeral_chat_id, temp_dir, ephemeral_host_json,
        status, last_activity_at, expires_at, created_at, updated_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)
    `,
    [
      input.id,
      input.userId,
      input.workspaceId,
      input.ephemeralChatId ?? null,
      input.tempDir ?? null,
      input.ephemeralHostBinding ? JSON.stringify(input.ephemeralHostBinding) : null,
      status,
      input.lastActivityAt,
      input.expiresAt,
      now,
    ],
  );
  return {
    id: input.id,
    userId: input.userId,
    workspaceId: input.workspaceId,
    ephemeralChatId: input.ephemeralChatId ?? null,
    tempDir: input.tempDir ?? null,
    ephemeralHostBinding: input.ephemeralHostBinding ?? null,
    status,
    lastActivityAt: input.lastActivityAt,
    expiresAt: input.expiresAt,
    createdAt: now,
    updatedAt: now,
  };
}

export async function attachLiveVoiceContextResources(
  id: string,
  input: {
    ephemeralChatId?: string | null;
    tempDir?: string | null;
    ephemeralHostBinding?: ExecutionHostBinding | null;
  },
  executor?: SqlExecutor,
): Promise<void> {
  const db = executor ?? getSqlExecutor();
  const now = new Date().toISOString();
  await db.run(
    `
      UPDATE live_voice_contexts
      SET ephemeral_chat_id = COALESCE($2, ephemeral_chat_id),
          temp_dir = COALESCE($3, temp_dir),
          ephemeral_host_json = COALESCE($4, ephemeral_host_json),
          updated_at = $5
      WHERE id = $1
    `,
    [
      id,
      input.ephemeralChatId ?? null,
      input.tempDir ?? null,
      input.ephemeralHostBinding ? JSON.stringify(input.ephemeralHostBinding) : null,
      now,
    ],
  );
}

export async function clearLiveVoiceContextResources(
  id: string,
  input: {
    clearChat?: boolean;
    clearTempDir?: boolean;
  },
  executor?: SqlExecutor,
): Promise<void> {
  const db = executor ?? getSqlExecutor();
  const sets: string[] = [];
  if (input.clearChat) sets.push("ephemeral_chat_id = NULL");
  if (input.clearTempDir) sets.push("temp_dir = NULL", "ephemeral_host_json = NULL");
  if (sets.length === 0) return;
  const now = new Date().toISOString();
  sets.push("updated_at = $2");
  await db.run(
    `UPDATE live_voice_contexts SET ${sets.join(", ")} WHERE id = $1`,
    [id, now],
  );
}

export async function getActiveLiveVoiceContextForUser(
  userId: string,
  executor?: SqlExecutor,
): Promise<StoredLiveVoiceContext | null> {
  const db = executor ?? getSqlExecutor();
  const row = await db.get<PersistedLiveVoiceContextRow>(
    `
      SELECT * FROM live_voice_contexts
      WHERE user_id = $1 AND status = 'active'
      ORDER BY updated_at DESC, created_at DESC
      LIMIT 1
    `,
    [userId],
  );
  return row ? mapRow(row) : null;
}

export async function getLiveVoiceContextById(
  id: string,
  executor?: SqlExecutor,
): Promise<StoredLiveVoiceContext | null> {
  const db = executor ?? getSqlExecutor();
  const row = await db.get<PersistedLiveVoiceContextRow>(
    "SELECT * FROM live_voice_contexts WHERE id = $1",
    [id],
  );
  return row ? mapRow(row) : null;
}

export async function getLiveVoiceContextByEphemeralChatId(
  chatId: string,
  executor?: SqlExecutor,
): Promise<StoredLiveVoiceContext | null> {
  const db = executor ?? getSqlExecutor();
  const row = await db.get<PersistedLiveVoiceContextRow>(
    "SELECT * FROM live_voice_contexts WHERE ephemeral_chat_id = $1 LIMIT 1",
    [chatId],
  );
  return row ? mapRow(row) : null;
}

export async function touchLiveVoiceContextActivity(
  id: string,
  lastActivityAt: string,
  expiresAt: string,
  executor?: SqlExecutor,
): Promise<void> {
  const db = executor ?? getSqlExecutor();
  await db.run(
    `
      UPDATE live_voice_contexts
      SET last_activity_at = $2,
          expires_at = $3,
          updated_at = $2
      WHERE id = $1 AND status = 'active'
    `,
    [id, lastActivityAt, expiresAt],
  );
}

export async function markLiveVoiceContextRetiring(
  id: string,
  executor?: SqlExecutor,
): Promise<void> {
  const db = executor ?? getSqlExecutor();
  const now = new Date().toISOString();
  await db.run(
    `
      UPDATE live_voice_contexts
      SET status = 'retiring',
          updated_at = $2
      WHERE id = $1
    `,
    [id, now],
  );
}

export async function listExpiredOrRetiringLiveVoiceContexts(
  nowIso: string,
  executor?: SqlExecutor,
): Promise<StoredLiveVoiceContext[]> {
  const db = executor ?? getSqlExecutor();
  const rows = await db.all<PersistedLiveVoiceContextRow>(
    `
      SELECT * FROM live_voice_contexts
      WHERE status = 'retiring' OR expires_at <= $1
      ORDER BY updated_at ASC
    `,
    [nowIso],
  );
  return rows.map(mapRow);
}

export async function listAllLiveVoiceContexts(
  executor?: SqlExecutor,
): Promise<StoredLiveVoiceContext[]> {
  const db = executor ?? getSqlExecutor();
  const rows = await db.all<PersistedLiveVoiceContextRow>(
    "SELECT * FROM live_voice_contexts ORDER BY updated_at ASC",
  );
  return rows.map(mapRow);
}

export async function deleteLiveVoiceContextRow(
  id: string,
  executor?: SqlExecutor,
): Promise<void> {
  const db = executor ?? getSqlExecutor();
  await db.run("DELETE FROM live_voice_contexts WHERE id = $1", [id]);
}

export async function listOrphanedLiveVoiceChatIds(
  executor?: SqlExecutor,
): Promise<Array<{ id: string; userId: string }>> {
  const db = executor ?? getSqlExecutor();
  const rows = await db.all<{ id: string; user_id: string }>(
    `
      SELECT c.id, c.user_id
      FROM chats c
      WHERE c.scope = 'live_voice'
        AND NOT EXISTS (
          SELECT 1 FROM live_voice_contexts lvc
          WHERE lvc.ephemeral_chat_id = c.id AND lvc.status = 'active'
        )
    `,
  );
  return rows.map((row) => ({ id: row.id, userId: row.user_id }));
}

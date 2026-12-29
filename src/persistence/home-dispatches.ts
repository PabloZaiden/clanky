import type { Database } from "bun:sqlite";
import type {
  HomeDispatchActionSummary,
  HomeDispatchDelegatedChat,
  HomeDispatchRecord,
  HomeDispatchStatus,
  HomeDispatchWorkspaceChoice,
  MessageAttachment,
} from "@/shared";
import { getSqlConnection, getSqlExecutor } from "./database";
import type { SqlExecutor } from "./sql-connection";
import { releaseAttachmentBlobRefsInTransaction } from "./attachment-blobs";

type SqlDialect = "sqlite" | "postgres";

const TEXT = (dialect: SqlDialect) => (dialect === "postgres" ? 'TEXT COLLATE "C"' : "TEXT");

export function homeDispatchesSchema(dialect: SqlDialect): string[] {
  const t = TEXT(dialect);
  const fk = dialect === "postgres"
    ? "REFERENCES webapp_users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE"
    : "REFERENCES webapp_users(id) ON DELETE CASCADE";
  return [
    `CREATE TABLE IF NOT EXISTS home_dispatches (
      id ${t} PRIMARY KEY,
      user_id ${t} NOT NULL ${fk},
      status ${t} NOT NULL CHECK (status IN ('routing', 'needs_workspace', 'completed', 'failed', 'cancelled')),
      prompt ${t} NOT NULL,
      attachments_json ${t} NOT NULL DEFAULT '[]',
      ephemeral_chat_id ${t},
      temp_dir ${t},
      origin_client_id ${t},
      delegated_chats_json ${t} NOT NULL DEFAULT '[]',
      actions_json ${t} NOT NULL DEFAULT '[]',
      workspace_choices_json ${t} NOT NULL DEFAULT '[]',
      fallback_to_quick_chat INTEGER NOT NULL DEFAULT 0 CHECK (fallback_to_quick_chat IN (0, 1)),
      error_message ${t},
      created_at ${t} NOT NULL,
      updated_at ${t} NOT NULL,
      completed_at ${t},
      dismissed_at ${t}
    )`,
    `CREATE INDEX IF NOT EXISTS idx_home_dispatches_user_active
      ON home_dispatches(user_id, dismissed_at, updated_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_home_dispatches_status
      ON home_dispatches(status, updated_at DESC)`,
  ];
}

export function migrateHomeDispatchesSqlite(db: Database): void {
  db.run("PRAGMA foreign_keys = OFF");
  try {
    db.transaction(() => {
      for (const statement of homeDispatchesSchema("sqlite")) {
        db.run(statement);
      }

      const blobSql = (db.query(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'attachment_blobs'",
      ).get() as { sql: string } | null)?.sql ?? "";
      if (blobSql && !blobSql.includes("home_dispatch")) {
        db.run(`
          CREATE TABLE attachment_blobs_v127 (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES webapp_users(id) ON DELETE CASCADE,
            scope_kind TEXT NOT NULL CHECK (scope_kind IN ('chat', 'automation', 'home_dispatch')),
            scope_id TEXT NOT NULL,
            filename TEXT NOT NULL,
            mime_type TEXT NOT NULL,
            size INTEGER NOT NULL CHECK (size >= 0),
            bytes_written INTEGER NOT NULL DEFAULT 0 CHECK (bytes_written >= 0),
            chunk_count INTEGER NOT NULL DEFAULT 0 CHECK (chunk_count >= 0),
            sha256 TEXT,
            state TEXT NOT NULL CHECK (state IN ('uploading', 'staged', 'attached')),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            expires_at TEXT
          );
          INSERT INTO attachment_blobs_v127
            SELECT id, user_id, scope_kind, scope_id, filename, mime_type,
                   size, bytes_written, chunk_count, sha256, state,
                   created_at, updated_at, expires_at
            FROM attachment_blobs;
          DROP TABLE attachment_blobs;
          ALTER TABLE attachment_blobs_v127 RENAME TO attachment_blobs;
          CREATE INDEX idx_attachment_blobs_user_scope
            ON attachment_blobs(user_id, scope_kind, scope_id, state);
          CREATE INDEX idx_attachment_blobs_expires
            ON attachment_blobs(expires_at) WHERE expires_at IS NOT NULL;
        `);
      }

      const refSql = (db.query(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'attachment_blob_refs'",
      ).get() as { sql: string } | null)?.sql ?? "";
      if (refSql && !refSql.includes("home_dispatch")) {
        db.run(`
          CREATE TABLE attachment_blob_refs_v127 (
            blob_id TEXT NOT NULL REFERENCES attachment_blobs(id) ON DELETE CASCADE,
            owner_kind TEXT NOT NULL CHECK (owner_kind IN ('chat', 'automation_run', 'home_dispatch')),
            owner_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY (blob_id, owner_kind, owner_id)
          );
          INSERT INTO attachment_blob_refs_v127
            SELECT blob_id, owner_kind, owner_id, created_at
            FROM attachment_blob_refs;
          DROP TABLE attachment_blob_refs;
          ALTER TABLE attachment_blob_refs_v127 RENAME TO attachment_blob_refs;
          CREATE INDEX idx_attachment_blob_refs_owner
            ON attachment_blob_refs(owner_kind, owner_id);
        `);
      }

      if (db.query("PRAGMA foreign_key_check").all().length) {
        throw new Error("Home dispatches migration violated foreign key constraints.");
      }
    }).immediate();
  } finally {
    db.run("PRAGMA foreign_keys = ON");
  }
}

export async function migrateHomeDispatchesPostgres(tx: SqlExecutor): Promise<void> {
  for (const statement of homeDispatchesSchema("postgres")) {
    await tx.run(statement);
  }
  await tx.run("ALTER TABLE attachment_blobs DROP CONSTRAINT IF EXISTS attachment_blobs_scope_kind_check");
  await tx.run(
    "ALTER TABLE attachment_blobs ADD CONSTRAINT attachment_blobs_scope_kind_check CHECK (scope_kind IN ('chat', 'automation', 'home_dispatch'))",
  );
  await tx.run("ALTER TABLE attachment_blob_refs DROP CONSTRAINT IF EXISTS attachment_blob_refs_owner_kind_check");
  await tx.run(
    "ALTER TABLE attachment_blob_refs ADD CONSTRAINT attachment_blob_refs_owner_kind_check CHECK (owner_kind IN ('chat', 'automation_run', 'home_dispatch'))",
  );
}

export interface PersistedHomeDispatchRow {
  id: string;
  user_id: string;
  status: HomeDispatchStatus;
  prompt: string;
  attachments_json: string;
  ephemeral_chat_id: string | null;
  temp_dir: string | null;
  origin_client_id: string | null;
  delegated_chats_json: string;
  actions_json: string;
  workspace_choices_json: string;
  fallback_to_quick_chat: number;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  dismissed_at: string | null;
}

export interface StoredHomeDispatch {
  record: HomeDispatchRecord;
  userId: string;
  ephemeralChatId: string | null;
  tempDir: string | null;
}

function parseJsonArray<T>(raw: string): T[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function mapRow(row: PersistedHomeDispatchRow): StoredHomeDispatch {
  return {
    userId: row.user_id,
    ephemeralChatId: row.ephemeral_chat_id,
    tempDir: row.temp_dir,
    record: {
      id: row.id,
      status: row.status,
      prompt: row.prompt,
      attachments: parseJsonArray<MessageAttachment>(row.attachments_json),
      originClientId: row.origin_client_id,
      delegatedChats: parseJsonArray<HomeDispatchDelegatedChat>(row.delegated_chats_json),
      actions: parseJsonArray<HomeDispatchActionSummary>(row.actions_json),
      workspaceChoices: parseJsonArray<HomeDispatchWorkspaceChoice>(row.workspace_choices_json),
      fallbackToQuickChat: row.fallback_to_quick_chat === 1,
      errorMessage: row.error_message,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      completedAt: row.completed_at,
      dismissedAt: row.dismissed_at,
    },
  };
}

export async function insertHomeDispatch(input: {
  id: string;
  userId: string;
  prompt: string;
  attachments: MessageAttachment[];
  originClientId: string | null;
  status?: HomeDispatchStatus;
  createdAt?: string;
}, executor?: SqlExecutor): Promise<StoredHomeDispatch> {
  const now = input.createdAt ?? new Date().toISOString();
  const status: HomeDispatchStatus = input.status ?? "routing";
  const db = executor ?? getSqlExecutor();
  await db.run(
    `
      INSERT INTO home_dispatches (
        id, user_id, status, prompt, attachments_json,
        ephemeral_chat_id, temp_dir, origin_client_id,
        delegated_chats_json, actions_json, workspace_choices_json,
        fallback_to_quick_chat, error_message,
        created_at, updated_at, completed_at, dismissed_at
      )
      VALUES ($1, $2, $3, $4, $5, NULL, NULL, $6, '[]', '[]', '[]', 0, NULL, $7, $7, NULL, NULL)
    `,
    [
      input.id,
      input.userId,
      status,
      input.prompt,
      JSON.stringify(input.attachments),
      input.originClientId,
      now,
    ],
  );
  return {
    userId: input.userId,
    ephemeralChatId: null,
    tempDir: null,
    record: {
      id: input.id,
      status,
      prompt: input.prompt,
      attachments: input.attachments,
      originClientId: input.originClientId,
      delegatedChats: [],
      actions: [],
      workspaceChoices: [],
      fallbackToQuickChat: false,
      errorMessage: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      dismissedAt: null,
    },
  };
}

export async function loadHomeDispatch(
  userId: string,
  id: string,
  executor?: SqlExecutor,
): Promise<StoredHomeDispatch | null> {
  const db = executor ?? getSqlExecutor();
  const row = await db.get<PersistedHomeDispatchRow>(
    "SELECT * FROM home_dispatches WHERE id = $1 AND user_id = $2",
    [id, userId],
  );
  return row ? mapRow(row) : null;
}

export async function loadHomeDispatchByEphemeralChatId(
  ephemeralChatId: string,
  executor?: SqlExecutor,
): Promise<StoredHomeDispatch | null> {
  const db = executor ?? getSqlExecutor();
  const row = await db.get<PersistedHomeDispatchRow>(
    "SELECT * FROM home_dispatches WHERE ephemeral_chat_id = $1 LIMIT 1",
    [ephemeralChatId],
  );
  return row ? mapRow(row) : null;
}

export async function listActiveHomeDispatches(
  userId: string,
  limit = 50,
  executor?: SqlExecutor,
): Promise<StoredHomeDispatch[]> {
  const db = executor ?? getSqlExecutor();
  const rows = await db.all<PersistedHomeDispatchRow>(
    `
      SELECT * FROM home_dispatches
      WHERE user_id = $1
        AND dismissed_at IS NULL
        AND status != 'cancelled'
      ORDER BY created_at DESC
      LIMIT $2
    `,
    [userId, limit],
  );
  return rows.map(mapRow);
}

export async function listRoutingHomeDispatches(
  executor?: SqlExecutor,
): Promise<StoredHomeDispatch[]> {
  const db = executor ?? getSqlExecutor();
  const rows = await db.all<PersistedHomeDispatchRow>(
    "SELECT * FROM home_dispatches WHERE status = 'routing' ORDER BY created_at ASC",
  );
  return rows.map(mapRow);
}

export interface UpdateHomeDispatchInput {
  status?: HomeDispatchStatus;
  ephemeralChatId?: string | null;
  tempDir?: string | null;
  delegatedChats?: HomeDispatchDelegatedChat[];
  actions?: HomeDispatchActionSummary[];
  workspaceChoices?: HomeDispatchWorkspaceChoice[];
  fallbackToQuickChat?: boolean;
  errorMessage?: string | null;
  completedAt?: string | null;
  dismissedAt?: string | null;
}

export async function updateHomeDispatch(
  userId: string,
  id: string,
  patch: UpdateHomeDispatchInput,
  executor?: SqlExecutor,
): Promise<StoredHomeDispatch | null> {
  const db = executor ?? getSqlExecutor();
  const current = await loadHomeDispatch(userId, id, db);
  if (!current) return null;

  const now = new Date().toISOString();
  const status = patch.status ?? current.record.status;
  const ephemeralChatId = patch.ephemeralChatId !== undefined ? patch.ephemeralChatId : current.ephemeralChatId;
  const tempDir = patch.tempDir !== undefined ? patch.tempDir : current.tempDir;
  const delegatedChats = patch.delegatedChats ?? current.record.delegatedChats;
  const actions = patch.actions ?? current.record.actions;
  const workspaceChoices = patch.workspaceChoices ?? current.record.workspaceChoices;
  const fallbackToQuickChat = patch.fallbackToQuickChat ?? current.record.fallbackToQuickChat;
  const errorMessage = patch.errorMessage !== undefined ? patch.errorMessage : current.record.errorMessage;
  const completedAt = patch.completedAt !== undefined ? patch.completedAt : current.record.completedAt;
  const dismissedAt = patch.dismissedAt !== undefined ? patch.dismissedAt : current.record.dismissedAt;

  await db.run(
    `
      UPDATE home_dispatches
      SET status = $1,
          ephemeral_chat_id = $2,
          temp_dir = $3,
          delegated_chats_json = $4,
          actions_json = $5,
          workspace_choices_json = $6,
          fallback_to_quick_chat = $7,
          error_message = $8,
          updated_at = $9,
          completed_at = $10,
          dismissed_at = $11
      WHERE id = $12 AND user_id = $13
    `,
    [
      status,
      ephemeralChatId,
      tempDir,
      JSON.stringify(delegatedChats),
      JSON.stringify(actions),
      JSON.stringify(workspaceChoices),
      fallbackToQuickChat ? 1 : 0,
      errorMessage,
      now,
      completedAt,
      dismissedAt,
      id,
      userId,
    ],
  );

  return {
    userId,
    ephemeralChatId,
    tempDir,
    record: {
      ...current.record,
      status,
      delegatedChats,
      actions,
      workspaceChoices,
      fallbackToQuickChat,
      errorMessage,
      updatedAt: now,
      completedAt,
      dismissedAt,
    },
  };
}

export async function deleteHomeDispatch(userId: string, id: string): Promise<boolean> {
  return getSqlConnection().transaction(async (tx) => {
    await releaseAttachmentBlobRefsInTransaction(tx, "home_dispatch", id);
    const result = await tx.run(
      "DELETE FROM home_dispatches WHERE id = $1 AND user_id = $2",
      [id, userId],
    );
    return result.changes > 0;
  });
}

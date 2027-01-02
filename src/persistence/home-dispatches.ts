import type { Database } from "bun:sqlite";
import {
  isSingleChatHomeDispatch,
  type HomeDispatchActionSummary,
  type HomeDispatchDelegatedChat,
  type HomeDispatchRecord,
  type HomeDispatchStatus,
  type HomeDispatchWorkspaceChoice,
  type MessageAttachment,
  type PersistedRemoteExecutionTarget,
} from "@/shared";
import type { ExecutionHostBinding } from "@/shared/execution-host";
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
      draft INTEGER NOT NULL DEFAULT 0 CHECK (draft IN (0, 1)),
      ephemeral_chat_id ${t},
      temp_dir ${t},
      ephemeral_host_json ${t},
      pending_remote_release_json ${t},
      origin_client_id ${t},
      delegated_chats_json ${t} NOT NULL DEFAULT '[]',
      actions_json ${t} NOT NULL DEFAULT '[]',
      workspace_choices_json ${t} NOT NULL DEFAULT '[]',
      fallback_to_quick_chat INTEGER NOT NULL DEFAULT 0 CHECK (fallback_to_quick_chat IN (0, 1)),
      is_transient_single_chat INTEGER NOT NULL DEFAULT 0 CHECK (is_transient_single_chat IN (0, 1)),
      error_message ${t},
      created_at ${t} NOT NULL,
      updated_at ${t} NOT NULL,
      completed_at ${t},
      dismissed_at ${t}
    )`,
    `CREATE INDEX IF NOT EXISTS idx_home_dispatches_user_active
      ON home_dispatches(user_id, dismissed_at, is_transient_single_chat, updated_at DESC)`,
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

export function migrateHomeDispatchPendingRemoteReleaseSqlite(db: Database): void {
  const table = db.query(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'home_dispatches'",
  ).get();
  if (!table) return;
  const columns = (db.query("PRAGMA table_info(home_dispatches)").all() as Array<{ name: string }>)
    .map((column) => column.name);
  if (!columns.includes("pending_remote_release_json")) {
    db.run("ALTER TABLE home_dispatches ADD COLUMN pending_remote_release_json TEXT");
  }
}

export async function migrateHomeDispatchPendingRemoteReleasePostgres(tx: SqlExecutor): Promise<void> {
  await tx.run(
    'ALTER TABLE home_dispatches ADD COLUMN IF NOT EXISTS pending_remote_release_json TEXT COLLATE "C"',
  );
}

export function migrateHomeDispatchDraftSqlite(db: Database): void {
  const table = db.query(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'home_dispatches'",
  ).get();
  if (!table) return;
  const columns = (db.query("PRAGMA table_info(home_dispatches)").all() as Array<{ name: string }>)
    .map((column) => column.name);
  if (!columns.includes("draft")) {
    db.run("ALTER TABLE home_dispatches ADD COLUMN draft INTEGER NOT NULL DEFAULT 0 CHECK (draft IN (0, 1))");
  }
}

export async function migrateHomeDispatchDraftPostgres(tx: SqlExecutor): Promise<void> {
  await tx.run(
    "ALTER TABLE home_dispatches ADD COLUMN IF NOT EXISTS draft INTEGER NOT NULL DEFAULT 0 CHECK (draft IN (0, 1))",
  );
}

export interface PersistedHomeDispatchRow {
  id: string;
  user_id: string;
  status: HomeDispatchStatus;
  prompt: string;
  attachments_json: string;
  draft: number;
  ephemeral_chat_id: string | null;
  temp_dir: string | null;
  ephemeral_host_json: string | null;
  pending_remote_release_json: string | null;
  origin_client_id: string | null;
  delegated_chats_json: string;
  actions_json: string;
  workspace_choices_json: string;
  fallback_to_quick_chat: number;
  is_transient_single_chat: number;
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
  ephemeralHostBinding: ExecutionHostBinding | null;
  pendingRemoteRelease: PersistedRemoteExecutionTarget | null;
}

function parseJsonArray<T>(raw: string): T[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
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

function parsePendingRemoteRelease(raw: string | null): PersistedRemoteExecutionTarget | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as PersistedRemoteExecutionTarget | null;
    if (
      !parsed
      || typeof parsed !== "object"
      || typeof parsed.chatId !== "string"
      || parsed.chatId.length === 0
      || typeof parsed.directory !== "string"
      || !parsed.binding
      || typeof parsed.binding !== "object"
      || typeof parsed.binding.nativeId !== "string"
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function mapRow(row: PersistedHomeDispatchRow): StoredHomeDispatch {
  return {
    userId: row.user_id,
    ephemeralChatId: row.ephemeral_chat_id,
    tempDir: row.temp_dir,
    ephemeralHostBinding: parseHostBinding(row.ephemeral_host_json),
    pendingRemoteRelease: parsePendingRemoteRelease(row.pending_remote_release_json),
    record: {
      id: row.id,
      status: row.status,
      prompt: row.prompt,
      attachments: parseJsonArray<MessageAttachment>(row.attachments_json),
      ...(row.draft === 1 ? { draft: true } : {}),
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
  draft?: boolean;
  originClientId: string | null;
  status?: HomeDispatchStatus;
  createdAt?: string;
  ephemeralChatId?: string | null;
  tempDir?: string | null;
  ephemeralHostBinding?: ExecutionHostBinding | null;
  pendingRemoteRelease?: PersistedRemoteExecutionTarget | null;
  completedAt?: string | null;
  dismissedAt?: string | null;
}, executor?: SqlExecutor): Promise<StoredHomeDispatch> {
  const now = input.createdAt ?? new Date().toISOString();
  const status: HomeDispatchStatus = input.status ?? "routing";
  const draft = input.draft === true;
  const ephemeralChatId = input.ephemeralChatId ?? null;
  const tempDir = input.tempDir ?? null;
  const ephemeralHostBinding = input.ephemeralHostBinding ?? null;
  const pendingRemoteRelease = input.pendingRemoteRelease ?? null;
  const completedAt = input.completedAt ?? null;
  const dismissedAt = input.dismissedAt ?? null;
  const db = executor ?? getSqlExecutor();
  await db.run(
    `
      INSERT INTO home_dispatches (
        id, user_id, status, prompt, attachments_json, draft,
        ephemeral_chat_id, temp_dir, ephemeral_host_json, pending_remote_release_json, origin_client_id,
        delegated_chats_json, actions_json, workspace_choices_json,
        fallback_to_quick_chat, is_transient_single_chat, error_message,
        created_at, updated_at, completed_at, dismissed_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, '[]', '[]', '[]', 0, 0, NULL, $12, $12, $13, $14)
    `,
    [
      input.id,
      input.userId,
      status,
      input.prompt,
      JSON.stringify(input.attachments),
      draft ? 1 : 0,
      ephemeralChatId,
      tempDir,
      ephemeralHostBinding ? JSON.stringify(ephemeralHostBinding) : null,
      pendingRemoteRelease ? JSON.stringify(pendingRemoteRelease) : null,
      input.originClientId,
      now,
      completedAt,
      dismissedAt,
    ],
  );
  return {
    userId: input.userId,
    ephemeralChatId,
    tempDir,
    ephemeralHostBinding,
    pendingRemoteRelease,
    record: {
      id: input.id,
      status,
      prompt: input.prompt,
      attachments: input.attachments,
      ...(draft ? { draft: true } : {}),
      originClientId: input.originClientId,
      delegatedChats: [],
      actions: [],
      workspaceChoices: [],
      fallbackToQuickChat: false,
      errorMessage: null,
      createdAt: now,
      updatedAt: now,
      completedAt,
      dismissedAt,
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
        AND is_transient_single_chat = 0
      ORDER BY created_at DESC
      LIMIT $2
    `,
    [userId, limit],
  );
  return rows.map(mapRow);
}

export async function listHomeDispatchesPendingCleanup(
  executor?: SqlExecutor,
): Promise<StoredHomeDispatch[]> {
  const db = executor ?? getSqlExecutor();
  const rows = await db.all<PersistedHomeDispatchRow>(
    `
      SELECT * FROM home_dispatches
      WHERE status = 'routing'
         OR ephemeral_chat_id IS NOT NULL
         OR temp_dir IS NOT NULL
         OR pending_remote_release_json IS NOT NULL
      ORDER BY created_at ASC
    `,
  );
  return rows.map(mapRow);
}

export async function listHomeDispatchChatIdsForUser(
  userId: string,
  executor?: SqlExecutor,
): Promise<string[]> {
  const db = executor ?? getSqlExecutor();
  const rows = await db.all<{ id: string }>(
    `
      SELECT id FROM chats
      WHERE user_id = $1
        AND scope = 'home_dispatch'
        AND deleted_at IS NULL
      ORDER BY created_at ASC
    `,
    [userId],
  );
  return rows.map((row) => row.id);
}

export interface UpdateHomeDispatchInput {
  status?: HomeDispatchStatus;
  ephemeralChatId?: string | null;
  tempDir?: string | null;
  ephemeralHostBinding?: ExecutionHostBinding | null;
  pendingRemoteRelease?: PersistedRemoteExecutionTarget | null;
  delegatedChats?: HomeDispatchDelegatedChat[];
  actions?: HomeDispatchActionSummary[];
  workspaceChoices?: HomeDispatchWorkspaceChoice[];
  fallbackToQuickChat?: boolean;
  errorMessage?: string | null;
  completedAt?: string | null;
  dismissedAt?: string | null;
}

export interface UpdateHomeDispatchOptions {
  unlessStatus?: HomeDispatchStatus;
}

export async function updateHomeDispatch(
  userId: string,
  id: string,
  patch: UpdateHomeDispatchInput,
  executor?: SqlExecutor,
  options?: UpdateHomeDispatchOptions,
): Promise<StoredHomeDispatch | null> {
  const db = executor ?? getSqlExecutor();
  const current = await loadHomeDispatch(userId, id, db);
  if (!current) return null;
  if (options?.unlessStatus && current.record.status === options.unlessStatus) {
    return null;
  }

  const now = new Date().toISOString();
  const status = patch.status ?? current.record.status;
  const ephemeralChatId = patch.ephemeralChatId !== undefined ? patch.ephemeralChatId : current.ephemeralChatId;
  const tempDir = patch.tempDir !== undefined ? patch.tempDir : current.tempDir;
  const ephemeralHostBinding = patch.ephemeralHostBinding !== undefined
    ? patch.ephemeralHostBinding
    : current.ephemeralHostBinding;
  const pendingRemoteRelease = patch.pendingRemoteRelease !== undefined
    ? patch.pendingRemoteRelease
    : current.pendingRemoteRelease;
  const delegatedChats = patch.delegatedChats ?? current.record.delegatedChats;
  const actions = patch.actions ?? current.record.actions;
  const workspaceChoices = patch.workspaceChoices ?? current.record.workspaceChoices;
  const fallbackToQuickChat = patch.fallbackToQuickChat ?? current.record.fallbackToQuickChat;
  const errorMessage = patch.errorMessage !== undefined ? patch.errorMessage : current.record.errorMessage;
  const completedAt = patch.completedAt !== undefined ? patch.completedAt : current.record.completedAt;
  const dismissedAt = patch.dismissedAt !== undefined ? patch.dismissedAt : current.record.dismissedAt;

  const nextRecord: HomeDispatchRecord = {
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
  };
  const isTransientSingleChat = isSingleChatHomeDispatch(nextRecord) ? 1 : 0;

  const whereClause = options?.unlessStatus
    ? "WHERE id = $15 AND user_id = $16 AND status != $17"
    : "WHERE id = $15 AND user_id = $16";
  const params = [
    status,
    ephemeralChatId,
    tempDir,
    ephemeralHostBinding ? JSON.stringify(ephemeralHostBinding) : null,
    pendingRemoteRelease ? JSON.stringify(pendingRemoteRelease) : null,
    JSON.stringify(delegatedChats),
    JSON.stringify(actions),
    JSON.stringify(workspaceChoices),
    fallbackToQuickChat ? 1 : 0,
    isTransientSingleChat,
    errorMessage,
    now,
    completedAt,
    dismissedAt,
    id,
    userId,
    ...(options?.unlessStatus ? [options.unlessStatus] : []),
  ];

  const result = await db.run(
    `
      UPDATE home_dispatches
      SET status = $1,
          ephemeral_chat_id = $2,
          temp_dir = $3,
          ephemeral_host_json = $4,
          pending_remote_release_json = $5,
          delegated_chats_json = $6,
          actions_json = $7,
          workspace_choices_json = $8,
          fallback_to_quick_chat = $9,
          is_transient_single_chat = $10,
          error_message = $11,
          updated_at = $12,
          completed_at = $13,
          dismissed_at = $14
      ${whereClause}
    `,
    params,
  );

  if (result.changes === 0) {
    return null;
  }

  return {
    userId,
    ephemeralChatId,
    tempDir,
    ephemeralHostBinding,
    pendingRemoteRelease,
    record: nextRecord,
  };
}

export async function claimHomeDispatchStatusTransition(
  userId: string,
  id: string,
  allowedStatuses: readonly HomeDispatchStatus[],
  nextStatus: HomeDispatchStatus,
  patch?: {
    errorMessage?: string | null;
    completedAt?: string | null;
    requireNoSideEffects?: boolean;
  },
): Promise<{
  outcome: "claimed";
  previousStatus: HomeDispatchStatus;
  dispatch: StoredHomeDispatch;
} | {
  outcome: "not_found" | "invalid_state" | "has_side_effects";
  current?: StoredHomeDispatch;
}> {
  return getSqlConnection().transaction(async (tx) => {
    const current = await loadHomeDispatch(userId, id, tx);
    if (!current || current.record.dismissedAt) return { outcome: "not_found" as const };
    if (!allowedStatuses.includes(current.record.status)) {
      return { outcome: "invalid_state" as const, current };
    }
    if (
      patch?.requireNoSideEffects
      && (current.record.delegatedChats.length > 0
        || current.record.actions.length > 0
        || current.record.workspaceChoices.length > 0)
    ) {
      return { outcome: "has_side_effects" as const, current };
    }
    const now = new Date().toISOString();
    const errorMessage = patch?.errorMessage !== undefined ? patch.errorMessage : current.record.errorMessage;
    const completedAt = patch?.completedAt !== undefined ? patch.completedAt : current.record.completedAt;
    const nextRecord: HomeDispatchRecord = {
      ...current.record,
      status: nextStatus,
      errorMessage,
      completedAt,
      updatedAt: now,
    };
    const isTransientSingleChat = isSingleChatHomeDispatch(nextRecord) ? 1 : 0;
    const result = await tx.run(
      `
        UPDATE home_dispatches
        SET status = $1,
            error_message = $2,
            completed_at = $3,
            is_transient_single_chat = $4,
            updated_at = $5
        WHERE id = $6 AND user_id = $7 AND status = $8 AND updated_at = $9
      `,
      [
        nextStatus,
        errorMessage,
        completedAt,
        isTransientSingleChat,
        now,
        id,
        userId,
        current.record.status,
        current.record.updatedAt,
      ],
    );
    if (result.changes === 0) {
      return { outcome: "invalid_state" as const, current };
    }
    return {
      outcome: "claimed" as const,
      previousStatus: current.record.status,
      dispatch: {
        ...current,
        record: nextRecord,
      },
    };
  });
}

export async function claimHomeDispatchChoice(
  userId: string,
  id: string,
  choiceId: string,
): Promise<{
  outcome: "claimed";
  dispatch: StoredHomeDispatch;
  choice: HomeDispatchWorkspaceChoice;
} | {
  outcome: "not_found" | "invalid_state" | "choice_not_found" | "choice_resolved" | "choice_in_progress";
}> {
  return getSqlConnection().transaction(async (tx) => {
    const current = await loadHomeDispatch(userId, id, tx);
    if (!current || current.record.dismissedAt) return { outcome: "not_found" as const };
    if (current.record.status !== "needs_workspace") {
      return { outcome: "invalid_state" as const };
    }
    const index = current.record.workspaceChoices.findIndex((entry) => entry.id === choiceId);
    if (index < 0) return { outcome: "choice_not_found" as const };
    const existing = current.record.workspaceChoices[index]!;
    if (existing.resolvedAt) return { outcome: "choice_resolved" as const };
    if (existing.resolvingAt) return { outcome: "choice_in_progress" as const };

    const now = new Date().toISOString();
    const claimedChoice: HomeDispatchWorkspaceChoice = {
      ...existing,
      resolvingAt: now,
    };
    const nextChoices = current.record.workspaceChoices.map((entry, idx) =>
      idx === index ? claimedChoice : entry,
    );
    const result = await tx.run(
      `
        UPDATE home_dispatches
        SET workspace_choices_json = $1,
            updated_at = $2
        WHERE id = $3 AND user_id = $4 AND status = 'needs_workspace' AND updated_at = $5
      `,
      [JSON.stringify(nextChoices), now, id, userId, current.record.updatedAt],
    );
    if (result.changes === 0) {
      return { outcome: "choice_in_progress" as const };
    }
    return {
      outcome: "claimed" as const,
      choice: claimedChoice,
      dispatch: {
        ...current,
        record: {
          ...current.record,
          workspaceChoices: nextChoices,
          updatedAt: now,
        },
      },
    };
  });
}

export async function clearHomeDispatchChoiceClaim(
  userId: string,
  id: string,
  choiceId: string,
): Promise<StoredHomeDispatch | null> {
  return getSqlConnection().transaction(async (tx) => {
    const current = await loadHomeDispatch(userId, id, tx);
    if (!current) return null;
    const nextChoices = current.record.workspaceChoices.map((entry) => {
      if (entry.id !== choiceId) return entry;
      const { resolvingAt: _ignored, ...rest } = entry;
      return rest;
    });
    return updateHomeDispatch(userId, id, { workspaceChoices: nextChoices }, tx);
  });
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

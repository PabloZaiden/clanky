import {
  chatNeedsAttention,
  type Chat,
  type ChatStreamControlState,
  type RecentExecutionHostChatModel,
  type RecentWorkspaceChatModel,
  type SideChatAttentionItem,
} from "@/shared";
import {
  createAgentSettings,
  HARNESS_ADAPTER_IDS,
  type HarnessAdapter,
} from "@/shared/settings";
import { createLogger } from "@pablozaiden/webapp/server";
import { DomainError } from "../../domain/domain-error";
import { getSqlConnection } from "../database";
import type { SqlExecutor, SqlParameter } from "../sql-connection";
import { parseStoredHarnessBinding } from "../harness-binding";
import { chatToRow, hasMessageContent, rowToChat, validateChatColumnNames } from "./helpers";
import { requireResourcePersistenceUserId, workspacePersistenceParameters } from "../ownership";
import {
  deleteUnattachedScopedAttachmentBlobs,
  releaseAttachmentBlobRefs,
} from "../attachment-blobs";
import { recordWorkspaceResourceCreation } from "../collaboration-creation";
import { collaborationCreatorProjection } from "../collaboration-authorship";
import { replaceChatTranscriptEntriesForUserInTransaction } from "./transcript";
import { chatTranscriptStore } from "../transcripts/chat-store";
import { saveChatAgentBundleInTransaction } from "../chat-agent-bundles";
import { ChatAgentBundleSchema } from "@/contracts/schemas/agent-profile";
import type { ChatAgentBundle } from "@/shared/agent-profile";
import {
  beginChatMetadataWrite,
  invalidateChatMetadata,
  readChatMetadata,
  readChatStreamControlState,
} from "./metadata-cache";

const log = createLogger("persistence:chats");
const STANDALONE_CHAT_CONDITION = "scope = 'workspace' AND deleted_at IS NULL";

export const chatMetadataColumns = (db: SqlExecutor) => [
  collaborationCreatorProjection("chat", db.dialect),
  "id",
  "name",
  "source_kind",
  "harness_adapter",
  "workspace_id",
  "scope",
  "parent_chat_id",
  "directory",
  "created_at",
  "updated_at",
  "deleted_at",
  "is_private",
  "is_live_voice_global",
  "model_provider_id",
  "model_model_id",
  "model_variant",
  "use_worktree",
  "use_selected_branch_for_worktree",
  "use_chat_name_as_branch",
  "start_with_plan",
  "planning_kickoff_message_id",
  "automation_context_json",
  "agent_profile_json",
  "auto_approve_permissions",
  "auto_continue_on_provider_limit",
  "skip_base_branch_sync",
  "base_branch",
  "mode",
  "status",
  "state_revision",
  "started_at",
  "completed_at",
  "last_activity_at",
  "last_status_changed_at",
  "session_id",
  "session_server_url",
  "session_binding_json",
  "harness_state_json",
  "usage_json",
  "error_message",
  "error_timestamp",
  "error_code",
  "worktree_original_branch",
  "worktree_working_branch",
  "worktree_working_branch_created",
  "worktree_path",
  "worktree_group_json",
  "pending_permission_requests",
  "queued_messages",
  "active_message_id",
  "interrupt_requested",
  "connection_status",
  "startup_stage",
  "execution_host_revision",
  "(SELECT execution_host.kind FROM execution_hosts execution_host WHERE execution_host.id = chats.execution_host_id AND execution_host.user_id = chats.user_id) AS execution_host_kind",
  "(SELECT execution_host.source_id FROM execution_hosts execution_host WHERE execution_host.id = chats.execution_host_id AND execution_host.user_id = chats.user_id) AS execution_host_source_id",
  "(SELECT execution_host.target_key FROM execution_hosts execution_host WHERE execution_host.id = chats.execution_host_id AND execution_host.user_id = chats.user_id) AS execution_host_target_key",
  "CASE WHEN EXISTS (SELECT 1 FROM chat_transcript_entries entry WHERE entry.chat_id = chats.id AND entry.user_id = chats.user_id AND entry.kind = 'message') THEN 1 ELSE 0 END AS has_messages",
  "CASE WHEN EXISTS (SELECT 1 FROM chat_transcript_entries entry WHERE entry.chat_id = chats.id AND entry.user_id = chats.user_id) THEN 1 ELSE 0 END AS has_transcript",
  "(SELECT MAX(entry.timestamp) FROM chat_transcript_entries entry WHERE entry.chat_id = chats.id AND entry.user_id = chats.user_id AND entry.kind = 'message' AND entry.message_role = 'user') AS last_user_message_at",
].join(", ");

export function createChatListSnapshot(chat: Chat): Chat {
  const hasMessages = chat.state.hasMessages ?? chat.state.messages.some(hasMessageContent);
  return {
    config: chat.config,
    state: {
      ...chat.state,
      messages: [],
      logs: [],
      toolCalls: [],
      hasMessages,
      hasTranscript: chat.state.hasTranscript ?? (hasMessages || chat.state.toolCalls.length > 0),
    },
  };
}

export async function saveChat(chat: Chat, options?: { agentBundle?: ChatAgentBundle }): Promise<void> {
  log.debug("Saving chat", { id: chat.config.id, name: chat.config.name, status: chat.state.status });
  const validatedBundle = options?.agentBundle ? ChatAgentBundleSchema.parse(options.agentBundle) : undefined;
  const db = getSqlConnection();
  const userId = await requireResourcePersistenceUserId("chat", chat.config.id, chat.config.workspaceId ?? null, db);
  const commitCache = beginChatMetadataWrite(db, userId, chat.config.id);
  const saved = await db.transaction(async (tx) => {
    const row = await chatToRow(chat, tx);
    const columns = Object.keys(row);
    validateChatColumnNames(columns);
    const placeholders = columns.map((_, index) => `$${index + 1}`).join(", ");
    const values = Object.values(row) as SqlParameter[];
    const updateColumns = columns.filter((column) => column !== "id" && column !== "state_revision");
    const updateClause = [
      ...updateColumns.map((column) => column === "planning_kickoff_message_id"
        ? `${column} = COALESCE(chats.${column}, excluded.${column})`
        : `${column} = excluded.${column}`),
      `last_status_changed_at = CASE WHEN chats.status <> excluded.status THEN $${values.length + 1} ELSE chats.last_status_changed_at END`,
      "state_revision = chats.state_revision + 1",
    ].join(", ");
    const exists = await tx.get("SELECT 1 FROM chats WHERE id = $1", [chat.config.id]);
    if (!exists && chat.config.parentChatId) {
      if (tx.dialect === "postgres") {
        const lockedParent = await tx.get<{ id: string }>(
          "SELECT id FROM chats WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL FOR UPDATE",
          [chat.config.parentChatId, userId],
        );
        if (!lockedParent) {
          throw new DomainError("parent_chat_not_found", "Parent chat not found.");
        }
      }
      const ancestors = await tx.all<{ id: string; deleted_at: string | null }>(`
        WITH RECURSIVE ancestors(id, parent_chat_id, deleted_at, depth) AS (
          SELECT id, parent_chat_id, deleted_at, 0
          FROM chats
          WHERE id = $1 AND user_id = $2
          UNION ALL
          SELECT c.id, c.parent_chat_id, c.deleted_at, a.depth + 1
          FROM chats c
          JOIN ancestors a ON c.id = a.parent_chat_id
          WHERE c.user_id = $2 AND a.parent_chat_id IS NOT NULL AND a.depth < 64
        )
        SELECT id, deleted_at FROM ancestors
      `, [chat.config.parentChatId, userId]);
      if (ancestors.length === 0 || ancestors.some((ancestor) => ancestor.deleted_at !== null)) {
        throw new DomainError("parent_chat_not_found", "Parent chat not found.");
      }
    }
    await tx.run(`
      INSERT INTO chats (${columns.join(", ")})
      VALUES (${placeholders})
      ON CONFLICT(id) DO UPDATE SET ${updateClause}
      WHERE chats.user_id = excluded.user_id AND chats.deleted_at IS NULL
    `, [...values, new Date().toISOString()]);
    if (!exists) await recordWorkspaceResourceCreation({ kind: "chat", id: chat.config.id,
      ownerUserId: userId, workspaceId: chat.config.workspaceId }, tx);
    if (!await tx.get("SELECT 1 FROM chats WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL",
      [chat.config.id, userId])) {
      throw new Error(`Chat ${chat.config.id} is unavailable`);
    }
    await replaceChatTranscriptEntriesForUserInTransaction(tx, chat, userId);
    if (validatedBundle) {
      await saveChatAgentBundleInTransaction(chat.config.id, userId, validatedBundle, tx);
    }
    const saved = await selectMetadata(chat.config.id, userId, tx);
    if (!saved) throw new Error(`Failed to save chat ${chat.config.id}`);
    return saved;
  });
  commitCache(saved);
  chat.config.creator = saved.config.creator;
  chat.state.revision = saved.state.revision;
  chat.state.lastStatusChangedAt = saved.state.lastStatusChangedAt;
}

export async function loadChat(chatId: string): Promise<Chat | null> {
  return getSqlConnection().transaction(async (tx) => {
    const userId = await requireResourcePersistenceUserId("chat", chatId, undefined, tx);
    const chat = await selectMetadata(chatId, userId, tx);
    if (!chat) return null;
    const transcript = await chatTranscriptStore.hydrateForUser(chatId, userId, tx);
    chat.state.messages = transcript.messages;
    chat.state.logs = transcript.logs;
    chat.state.toolCalls = transcript.toolCalls;
    return chat;
  });
}

export async function loadChatMetadata(chatId: string): Promise<Chat | null> {
  const db = getSqlConnection();
  const userId = await requireResourcePersistenceUserId("chat", chatId, undefined, db);
  return readChatMetadata(db, userId, chatId, () => selectMetadata(chatId, userId, db));
}

async function selectMetadata(chatId: string, userId: string, db: SqlExecutor): Promise<Chat | null> {
  const row = await db.get<Record<string, unknown>>(
    `SELECT ${chatMetadataColumns(db)} FROM chats WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`, [chatId, userId]);
  return row ? rowToChat(row) : null;
}

export async function loadChatStreamControlState(chatId: string): Promise<ChatStreamControlState | null> {
  const db = getSqlConnection();
  const userId = await requireResourcePersistenceUserId("chat", chatId, undefined, db);
  return readChatStreamControlState(
    db, userId, chatId, () => selectMetadata(chatId, userId, db),
  );
}

export async function deleteChat(chatId: string): Promise<boolean> {
  const userId = await requireResourcePersistenceUserId("chat", chatId);
  const db = getSqlConnection();
  const result = await db.run("DELETE FROM chats WHERE id = $1 AND user_id = $2", [chatId, userId]);
  invalidateChatMetadata(db, userId, chatId);
  if (result.changes > 0) {
    await releaseAttachmentBlobRefs("chat", chatId);
    await deleteUnattachedScopedAttachmentBlobs("chat", chatId);
  }
  return result.changes > 0;
}

export async function listChats(): Promise<Chat[]> {
  return listChatSummaries();
}

export async function listChatSummaries(): Promise<Chat[]> {
  const db = getSqlConnection();
  const rows = await db.all<Record<string, unknown>>(
    `SELECT ${chatMetadataColumns(db)} FROM chats WHERE ${STANDALONE_CHAT_CONDITION} AND user_id = $1 AND (CAST($2 AS TEXT) IS NULL OR workspace_id = $3) ORDER BY created_at DESC`,
    [await requireResourcePersistenceUserId("chat"), ...workspacePersistenceParameters()],
  );
  return rows.map((row) => createChatListSnapshot(rowToChat(row)));
}

export async function listChatsByWorkspace(workspaceId: string): Promise<Chat[]> {
  return listChatSummariesByWorkspace(workspaceId);
}

export async function workspaceHasRepositoryGroups(workspaceId: string, includeTrash: boolean): Promise<boolean> {
  return await getSqlConnection().get(`
    SELECT 1 FROM chats
    WHERE workspace_id = $1 AND user_id = $2 AND worktree_group_json IS NOT NULL AND ($3 = 1 OR deleted_at IS NULL)
    LIMIT 1
  `, [workspaceId, await requireResourcePersistenceUserId("chat", undefined, workspaceId), Number(includeTrash)]) !== null;
}

export async function listChatSummariesByWorkspace(workspaceId: string): Promise<Chat[]> {
  const db = getSqlConnection();
  const rows = await db.all<Record<string, unknown>>(
    `SELECT ${chatMetadataColumns(db)} FROM chats WHERE workspace_id = $1 AND ${STANDALONE_CHAT_CONDITION} AND user_id = $2 ORDER BY created_at DESC`,
    [workspaceId, await requireResourcePersistenceUserId("chat", undefined, workspaceId)],
  );
  return rows.map((row) => createChatListSnapshot(rowToChat(row)));
}

export async function listAllChatsByWorkspace(
  workspaceId: string,
  options: { includeTrashed?: boolean } = {},
): Promise<Chat[]> {
  const db = getSqlConnection();
  const rows = await db.all<Record<string, unknown>>(
    `SELECT ${chatMetadataColumns(db)} FROM chats
     WHERE workspace_id = $1 AND user_id = $2 ${options.includeTrashed ? "" : "AND deleted_at IS NULL"}
     ORDER BY created_at DESC`,
    [workspaceId, await requireResourcePersistenceUserId("chat", undefined, workspaceId)],
  );
  return rows.map((row) => createChatListSnapshot(rowToChat(row)));
}

export async function listChildChatSummaries(parentChatId: string): Promise<Chat[]> {
  const db = getSqlConnection();
  const rows = await db.all<Record<string, unknown>>(
    `SELECT ${chatMetadataColumns(db)} FROM chats
     WHERE parent_chat_id = $1 AND scope = 'subagent' AND deleted_at IS NULL
       AND user_id = $2 AND (CAST($3 AS TEXT) IS NULL OR workspace_id = $4)
     ORDER BY created_at DESC`,
    [parentChatId, await requireResourcePersistenceUserId("chat", parentChatId), ...workspacePersistenceParameters()],
  );
  return rows.map((row) => createChatListSnapshot(rowToChat(row)));
}

export async function listAuthorizedDescendantChatSummaries(parentChatId: string): Promise<Chat[]> {
  const db = getSqlConnection();
  const userId = await requireResourcePersistenceUserId("chat", parentChatId);
  const rows = await db.all<Record<string, unknown>>(
    `WITH RECURSIVE descendants(descendant_id, depth) AS (
       SELECT c.id, 1
       FROM chats c
       WHERE c.parent_chat_id = $1 AND c.user_id = $2 AND c.scope = 'subagent' AND c.deleted_at IS NULL
       UNION ALL
       SELECT c.id, d.depth + 1
       FROM chats c
       JOIN descendants d ON c.parent_chat_id = d.descendant_id
       WHERE c.user_id = $2 AND c.scope = 'subagent' AND c.deleted_at IS NULL AND d.depth < 64
     )
     SELECT ${chatMetadataColumns(db)}
     FROM chats
     JOIN descendants d ON chats.id = d.descendant_id
     WHERE chats.user_id = $2 AND (CAST($3 AS TEXT) IS NULL OR chats.workspace_id = $4)
     ORDER BY chats.created_at DESC`,
    [parentChatId, userId, ...workspacePersistenceParameters()],
  );
  return rows.map((row) => createChatListSnapshot(rowToChat(row)));
}

/**
 * Returns descendant subagent and side chats ordered deepest-first so cleanup
 * and deletion process nested children before their parents.
 */
export async function listDescendantChats(
  parentChatId: string,
  options: { includeTrashed?: boolean; trashedAt?: string } = {},
): Promise<Chat[]> {
  const db = getSqlConnection();
  const userId = await requireResourcePersistenceUserId("chat", parentChatId);
  const trashFilter = options.trashedAt !== undefined
    ? "AND c.deleted_at = $3"
    : options.includeTrashed
      ? ""
      : "AND c.deleted_at IS NULL";
  const values: SqlParameter[] = options.trashedAt !== undefined
    ? [parentChatId, userId, options.trashedAt]
    : [parentChatId, userId];
  const rows = await db.all<Record<string, unknown>>(
    `WITH RECURSIVE descendants(descendant_id, depth) AS (
       SELECT c.id, 1
       FROM chats c
       WHERE c.parent_chat_id = $1 AND c.user_id = $2 AND c.scope IN ('subagent', 'side_chat') ${trashFilter}
       UNION ALL
       SELECT c.id, d.depth + 1
       FROM chats c
       JOIN descendants d ON c.parent_chat_id = d.descendant_id
       WHERE c.user_id = $2 AND c.scope IN ('subagent', 'side_chat') ${trashFilter}
     )
     SELECT ${chatMetadataColumns(db)}, d.depth AS descendant_depth
     FROM chats
     JOIN descendants d ON chats.id = d.descendant_id
     WHERE chats.user_id = $2
     ORDER BY d.depth DESC, chats.created_at DESC`,
    values,
  );
  return rows.map((row) => createChatListSnapshot(rowToChat(row)));
}

export async function listSideChatsByParent(parentChatId: string): Promise<Chat[]> {
  const db = getSqlConnection();
  const rows = await db.all<Record<string, unknown>>(
    `SELECT ${chatMetadataColumns(db)}
     FROM chats
     WHERE parent_chat_id = $1 AND scope = 'side_chat' AND deleted_at IS NULL
       AND user_id = $2 AND (CAST($3 AS TEXT) IS NULL OR workspace_id = $4)
     ORDER BY COALESCE(last_activity_at, created_at) DESC, created_at DESC`,
    [parentChatId, await requireResourcePersistenceUserId("chat", parentChatId), ...workspacePersistenceParameters()],
  );
  return rows.map((row) => createChatListSnapshot(rowToChat(row)));
}

export async function listAttentionSideChats(): Promise<SideChatAttentionItem[]> {
  const db = getSqlConnection();
  const userId = await requireResourcePersistenceUserId("chat");
  const rows = await db.all<Record<string, unknown>>(
    `SELECT ${chatMetadataColumns(db)},
       (SELECT p.name FROM chats p WHERE p.id = chats.parent_chat_id AND p.user_id = chats.user_id) AS parent_chat_name,
       (SELECT p.workspace_id FROM chats p WHERE p.id = chats.parent_chat_id AND p.user_id = chats.user_id) AS parent_workspace_id,
       (SELECT p.is_private FROM chats p WHERE p.id = chats.parent_chat_id AND p.user_id = chats.user_id) AS parent_is_private
     FROM chats
     WHERE chats.scope = 'side_chat'
       AND chats.deleted_at IS NULL
       AND chats.user_id = $1
       AND (CAST($2 AS TEXT) IS NULL OR chats.workspace_id = $3)
       AND EXISTS (
         SELECT 1 FROM chats p
         WHERE p.id = chats.parent_chat_id AND p.user_id = chats.user_id AND p.deleted_at IS NULL
       )
     ORDER BY COALESCE(chats.last_activity_at, chats.created_at) DESC`,
    [userId, ...workspacePersistenceParameters()],
  );
  const items: SideChatAttentionItem[] = [];
  for (const row of rows) {
    const chat = createChatListSnapshot(rowToChat(row));
    if (!chat.config.parentChatId || !chatNeedsAttention(chat.state)) {
      continue;
    }
    items.push({
      chat,
      parentChatId: chat.config.parentChatId,
      parentChatName: typeof row["parent_chat_name"] === "string" ? row["parent_chat_name"] : "Chat",
      ...(typeof row["parent_workspace_id"] === "string" && row["parent_workspace_id"].length > 0
        ? { parentWorkspaceId: row["parent_workspace_id"] }
        : {}),
      ...(row["parent_is_private"] === 1 || row["parent_is_private"] === true
        ? { parentIsPrivate: true }
        : {}),
    });
  }
  return items;
}

export async function listAncestorChatIds(chatId: string): Promise<string[]> {
  const db = getSqlConnection();
  const userId = await requireResourcePersistenceUserId("chat", chatId);
  const rows = await db.all<{ parent_chat_id: string }>(`
    WITH RECURSIVE ancestors(id, parent_chat_id, depth) AS (
      SELECT id, parent_chat_id, 0
      FROM chats
      WHERE id = $1 AND user_id = $2
      UNION ALL
      SELECT c.id, c.parent_chat_id, a.depth + 1
      FROM chats c
      JOIN ancestors a ON c.id = a.parent_chat_id
      WHERE c.user_id = $2 AND a.parent_chat_id IS NOT NULL AND a.depth < 64
    )
    SELECT parent_chat_id FROM ancestors WHERE parent_chat_id IS NOT NULL ORDER BY depth ASC
  `, [chatId, userId]);
  return rows.map((row) => row.parent_chat_id);
}

export async function getWorkspaceChatNameStats(
  workspaceId: string,
  generatedNamePrefixes: readonly string[],
): Promise<{ standaloneChatCount: number; maxGeneratedSuffix: number }> {
  const db = getSqlConnection();
  // Match the exact prefix for the number of trailing digits, independent of SQL's character units.
  const prefixCases = generatedNamePrefixes.map((_, index) => `WHEN ${index + 1} THEN $${index + 3}`).join(" ");
  const row = await db.get<{ standalone_chat_count: number; max_generated_suffix: number }>(`
      WITH names AS (
        SELECT name, rtrim(name, '0123456789') AS prefix
        FROM chats
        WHERE workspace_id = $1 AND ${STANDALONE_CHAT_CONDITION} AND user_id = $2
      ), generated_names AS (
        SELECT CASE
          WHEN prefix = CASE length(name) - length(prefix) WHEN 0 THEN NULL ${prefixCases} END
          THEN CAST(substr(name, length(prefix) + 1) AS NUMERIC)
        END AS suffix
        FROM names
      )
      SELECT
        COUNT(*) AS standalone_chat_count,
        CAST(COALESCE(MAX(CASE
          WHEN suffix > 9223372036854775807 THEN 9223372036854775807
          ELSE CAST(suffix AS BIGINT)
        END), 0) AS DOUBLE PRECISION) AS max_generated_suffix
      FROM generated_names
    `, [
      workspaceId,
      await requireResourcePersistenceUserId("chat", undefined, workspaceId),
      ...generatedNamePrefixes,
    ]);

  return {
    standaloneChatCount: row?.standalone_chat_count ?? 0,
    maxGeneratedSuffix: row?.max_generated_suffix ?? 0,
  };
}

export async function chatExists(chatId: string): Promise<boolean> {
  return await getSqlConnection().get("SELECT 1 FROM chats WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL LIMIT 1",
    [chatId, await requireResourcePersistenceUserId("chat", chatId)]) !== null;
}

interface RecentChatModelRow {
  id: string;
  created_at: string;
  harness_adapter: string | null;
  session_binding_json: string | null;
  model_provider_id: string;
  model_model_id: string;
  model_variant: string | null;
}

function recentChatModelSql(
  source: "workspace" | "execution_host",
  options?: { adapter?: HarnessAdapter; limit?: number },
): string {
  const adapterClause = source === "workspace" && options?.adapter
    ? "\n      AND (chats.harness_adapter = $3 OR chats.harness_adapter IS NULL)"
    : "";
  const sourceClause = source === "workspace" ? `
      WHERE chats.workspace_id = $1
        AND chats.user_id = $2
        AND chats.source_kind = 'workspace'${adapterClause}` : `
      JOIN execution_hosts host
        ON host.id = chats.execution_host_id
       AND host.user_id = chats.user_id
      WHERE chats.user_id = $1
        AND chats.source_kind = 'execution_host'
        AND host.target_key = $2`;
  const limitClause = options?.limit !== undefined ? `\n    LIMIT ${options.limit}` : "";
  return `
    SELECT
      chats.id,
      chats.created_at,
      chats.harness_adapter,
      chats.session_binding_json,
      chats.model_provider_id,
      chats.model_model_id,
      chats.model_variant
    FROM chats${sourceClause}
      AND chats.scope = 'workspace'
      AND chats.model_provider_id IS NOT NULL
      AND chats.model_provider_id <> ''
      AND chats.model_model_id IS NOT NULL
      AND chats.model_model_id <> ''
    ORDER BY chats.created_at DESC, chats.id DESC${limitClause}
  `;
}

function resolveRecentRowAdapter(row: RecentChatModelRow): HarnessAdapter | null {
  if (row.harness_adapter && HARNESS_ADAPTER_IDS.includes(row.harness_adapter as HarnessAdapter)) {
    return row.harness_adapter as HarnessAdapter;
  }
  const bindingAdapter = parseStoredHarnessBinding(row.session_binding_json, row.id)?.adapter;
  if (bindingAdapter && HARNESS_ADAPTER_IDS.includes(bindingAdapter)) {
    return bindingAdapter;
  }
  return null;
}

function mapRecentChatModel(row: RecentChatModelRow): RecentWorkspaceChatModel {
  return {
    chatId: row.id,
    model: {
      providerID: row.model_provider_id,
      modelID: row.model_model_id,
      variant: row.model_variant ?? "",
    },
    createdAt: row.created_at,
  };
}

/**
 * Returns the model of the most recently created standalone workspace chat,
 * including chats currently in Trash (`deleted_at IS NOT NULL`).
 */
export async function getMostRecentWorkspaceChatModel(
  workspaceId: string,
  options?: { adapter?: HarnessAdapter; includeLegacyDefault?: boolean },
): Promise<RecentWorkspaceChatModel | null> {
  const db = getSqlConnection();
  const userId = await requireResourcePersistenceUserId("chat", undefined, workspaceId, db);
  if (!options?.adapter) {
    const row = await db.get<RecentChatModelRow>(
      recentChatModelSql("workspace", { limit: 1 }),
      [workspaceId, userId],
    );
    return row ? mapRecentChatModel(row) : null;
  }
  const rows = await db.all<RecentChatModelRow>(
    recentChatModelSql("workspace", { adapter: options.adapter }),
    [workspaceId, userId, options.adapter],
  );
  for (const row of rows) {
    const resolvedAdapter = resolveRecentRowAdapter(row);
    if (resolvedAdapter === options.adapter) {
      return mapRecentChatModel(row);
    }
    if (resolvedAdapter === null && options.includeLegacyDefault) {
      return mapRecentChatModel(row);
    }
  }
  return null;
}

/**
 * Returns the provider and model of the most recently created standalone direct
 * chat on an execution host, including chats currently in Trash.
 */
export async function getMostRecentExecutionHostChatModel(
  targetKey: string,
): Promise<RecentExecutionHostChatModel | null> {
  const db = getSqlConnection();
  const userId = await requireResourcePersistenceUserId("chat", undefined, null, db);
  const row = await db.get<RecentChatModelRow>(
    recentChatModelSql("execution_host", { limit: 1 }),
    [userId, targetKey],
  );

  if (!row || !row.harness_adapter || !HARNESS_ADAPTER_IDS.includes(row.harness_adapter as HarnessAdapter)) {
    return null;
  }
  const provider = createAgentSettings(row.harness_adapter as HarnessAdapter).provider;
  const { chatId, model, createdAt } = mapRecentChatModel(row);
  return { chatId, provider, model, createdAt };
}

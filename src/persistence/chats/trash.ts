/**
 * Owner-scoped chat Trash metadata and atomic lifecycle fences.
 */
import type { Chat, ChatWorktreeState } from "@/shared/chat";
import { CHAT_TRASH_RETENTION_MS } from "@/shared/chat";
import type { ChatTrashPage, ChatTrashQuery } from "@/contracts/schemas/chat-trash";
import { decodeChatTrashCursor, encodeChatTrashCursor } from "@/contracts/schemas/chat-trash";
import { getSqlConnection } from "../database";
import type { SqlExecutor } from "../sql-connection";
import { getPersistenceWorkspaceId, requireResourcePersistenceUserId } from "../ownership";
import {
  deleteUnattachedScopedAttachmentBlobs,
  releaseAttachmentBlobRefs,
} from "../attachment-blobs";
import { chatMetadataColumns } from "./crud";
import { rowToChat } from "./helpers";
import { closeOpenQuestions } from "@/shared/harness-questions";
import { getNamedToolKind } from "@/shared/tool-call-presentation";
import { syncQuestionMessagesInTransaction } from "./transcript";
import type { TranscriptChangeSet } from "@/shared/chat-transcript";
import { chatTranscriptStore } from "../transcripts/chat-store";
import { invalidateChatMetadata } from "./metadata-cache";
import { PersistenceError } from "../errors";
import { parseStoredHarnessBinding } from "../harness-binding";
import { parseStoredTokenUsage } from "../harness-usage";

const STANDALONE = "scope = 'workspace'";
const STANDALONE_OR_SUBAGENT = "scope IN ('workspace', 'subagent', 'side_chat')";

function trashScopeCondition(allowSubagent?: boolean): string {
  return allowSubagent ? STANDALONE_OR_SUBAGENT : STANDALONE;
}

const groupOwnerSql = (db: SqlExecutor) => db.dialect === "sqlite"
  ? "json_extract(worktree_group_json, '$.ownerChatId')"
  : "(CAST(worktree_group_json AS jsonb)->>'ownerChatId')";

export async function hasRepositoryGroupDependents(
  chatId: string,
  workspaceId: string,
  excludeIds?: ReadonlySet<string>,
): Promise<boolean> {
  const db = getSqlConnection();
  const rows = await db.all<{ id: string }>(`
    SELECT id FROM chats
    WHERE workspace_id = $1 AND user_id = $2 AND id <> $3
      AND ${groupOwnerSql(db)} = $3
  `, [workspaceId, await requireResourcePersistenceUserId("chat", chatId, workspaceId), chatId]);
  return rows.some((row) => !excludeIds?.has(row.id));
}

export interface TrashedChatDetails {
  chat: Chat;
  origin: string;
  isPrivate: boolean;
  deletedAt: string;
  expiresAt: string;
}

export async function loadTrashedChat(
  chatId: string,
  options: { allowSubagent?: boolean } = {},
): Promise<Chat | null> {
  return selectTrashedChat(
    getSqlConnection(),
    chatId,
    await requireResourcePersistenceUserId("chat", chatId),
    options,
  );
}

export async function loadTrashedChatDetails(chatId: string): Promise<TrashedChatDetails | null> {
  const db = getSqlConnection();
  const userId = await requireResourcePersistenceUserId("chat", chatId);
  const chat = await selectTrashedChat(db, chatId, userId);
  if (!chat?.config.deletedAt) return null;
  const privateExpression = "(CASE WHEN chat.is_private <> 0 OR COALESCE(workspace.is_private, 0) <> 0 THEN 1 ELSE 0 END)";
  const meta = await db.get<{ origin: string; isPrivate: number }>(`
    SELECT COALESCE(workspace.name, host.source_id, chat.directory) AS origin,
      ${privateExpression} AS "isPrivate"
    FROM chats chat
    LEFT JOIN workspaces workspace ON workspace.id = chat.workspace_id AND workspace.user_id = chat.user_id
    LEFT JOIN execution_hosts host ON host.id = chat.execution_host_id AND host.user_id = chat.user_id
    WHERE chat.id = $1 AND chat.user_id = $2 AND chat.deleted_at IS NOT NULL AND ${STANDALONE}
  `, [chatId, userId]);
  if (!meta) return null;
  const deletedAt = chat.config.deletedAt;
  return {
    chat,
    origin: meta.origin,
    isPrivate: Boolean(meta.isPrivate),
    deletedAt,
    expiresAt: new Date(Date.parse(deletedAt) + CHAT_TRASH_RETENTION_MS).toISOString(),
  };
}

async function selectTrashedChat(
  db: SqlExecutor,
  chatId: string,
  userId: string,
  options: { allowSubagent?: boolean } = {},
): Promise<Chat | null> {
  const row = await db.get<Record<string, unknown>>(`
    SELECT ${chatMetadataColumns(db)} FROM chats
    WHERE id = $1 AND user_id = $2 AND deleted_at IS NOT NULL AND ${trashScopeCondition(options.allowSubagent)}
  `, [chatId, userId]);
  return row ? rowToChat(row) : null;
}

export async function listChatTrash(options: ChatTrashQuery): Promise<ChatTrashPage> {
  const cursor = options.cursor ? decodeChatTrashCursor(options.cursor) : undefined;
  const values: (string | number)[] = [await requireResourcePersistenceUserId("chat")];
  const conditions = ["chat.user_id = $1", "chat.deleted_at IS NOT NULL", "chat.scope = 'workspace'"];
  const workspaceId = getPersistenceWorkspaceId();
  if (workspaceId) { conditions.push(`chat.workspace_id = $${values.push(workspaceId)}`); }
  if (cursor) {
    if (cursor.timestampBoundary) {
      conditions.push(`chat.deleted_at ${cursor.timestampBoundary === "inclusive" ? "<=" : "<"} $${values.push(cursor.deletedAt)}`);
    } else {
      conditions.push(`(chat.deleted_at, chat.id) < ($${values.push(cursor.deletedAt)}, $${values.push(cursor.id)})`);
    }
  }
  const privateExpression = "(CASE WHEN chat.is_private <> 0 OR COALESCE(workspace.is_private, 0) <> 0 THEN 1 ELSE 0 END)";
  if (options.includePrivate === "false") conditions.push(`${privateExpression} = 0`);
  values.push(options.limit + 1);
  const rows = await getSqlConnection().all<{
    id: string; name: string; workspaceId: string | null; origin: string;
    isPrivate: number; deletedAt: string;
  }>(`
    SELECT chat.id, chat.name, chat.workspace_id AS "workspaceId",
      COALESCE(workspace.name, host.source_id, chat.directory) AS origin,
      ${privateExpression} AS "isPrivate", chat.deleted_at AS "deletedAt"
    FROM chats chat
    LEFT JOIN workspaces workspace ON workspace.id = chat.workspace_id AND workspace.user_id = chat.user_id
    LEFT JOIN execution_hosts host ON host.id = chat.execution_host_id AND host.user_id = chat.user_id
    WHERE ${conditions.join(" AND ")}
    ORDER BY chat.deleted_at DESC, chat.id DESC LIMIT $${values.length}
  `, values);
  const hasMore = rows.length > options.limit;
  const items = rows.slice(0, options.limit).map((item) => ({
    ...item,
    isPrivate: Boolean(item.isPrivate),
    expiresAt: new Date(Date.parse(item.deletedAt) + CHAT_TRASH_RETENTION_MS).toISOString(),
  }));
  const last = items.at(-1);
  return {
    items,
    nextCursor: hasMore && last
      ? encodeChatTrashCursor({ deletedAt: last.deletedAt, id: last.id })
      : null,
  };
}

export async function markChatTrashed(
  chatId: string,
  checkpoint?: TranscriptChangeSet,
  options: { allowSubagent?: boolean; deletedAt?: string } = {},
): Promise<Chat | null> {
  const db = getSqlConnection();
  const userId = await requireResourcePersistenceUserId("chat", chatId);
  const result = await db.transaction(async (tx) => {
    const row = await tx.get<Record<string, unknown>>(`
      SELECT ${chatMetadataColumns(tx)} FROM chats
      WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL AND ${trashScopeCondition(options.allowSubagent)}
    `, [chatId, userId]);
    if (!row) return null;
    const chat = rowToChat(row);
    if (checkpoint) {
      await chatTranscriptStore.applyChangeSetInTransaction(tx, chatId, userId, checkpoint);
    }
    const now = options.deletedAt ?? new Date().toISOString();
    const questions = closeOpenQuestions(chat.state.harness?.questions, "cancelled", { includeQueued: true });
    await syncQuestionMessagesInTransaction(tx, chatId, userId, questions);
    const harness = chat.state.harness
      ? { ...chat.state.harness, questions, inputs: [], activeTurnAttachmentBytes: 0 }
      : undefined;
    await tx.run(`
      UPDATE chats SET deleted_at = $1, state_revision = state_revision + 1,
        status = CASE WHEN status IN ('starting', 'streaming', 'waiting', 'interrupting', 'reconnecting') THEN 'stopped' ELSE status END,
        connection_status = 'disconnected', startup_stage = NULL, active_message_id = NULL,
        interrupt_requested = 0, pending_permission_requests = '[]', queued_messages = '[]',
        harness_state_json = $2
      WHERE id = $3 AND user_id = $4 AND deleted_at IS NULL
    `, [now, harness ? JSON.stringify(harness) : null, chatId, userId]);
    return selectTrashedChat(tx, chatId, userId, options);
  });
  invalidateChatMetadata(db, userId, chatId);
  return result;
}

export async function restoreTrashedChat(
  chatId: string,
  deletedAt: string,
  options: { allowSubagent?: boolean } = {},
): Promise<boolean> {
  const db = getSqlConnection();
  const userId = await requireResourcePersistenceUserId("chat", chatId);
  const result = await db.run(`
    UPDATE chats SET deleted_at = NULL, state_revision = state_revision + 1
    WHERE id = $1 AND user_id = $2 AND deleted_at = $3 AND ${trashScopeCondition(options.allowSubagent)}
  `, [chatId, userId, deletedAt]);
  invalidateChatMetadata(db, userId, chatId);
  return result.changes > 0;
}

export async function deleteTrashedChat(
  chatId: string,
  deletedAt: string,
  options: { allowSubagent?: boolean } = {},
): Promise<boolean> {
  const db = getSqlConnection();
  const userId = await requireResourcePersistenceUserId("chat", chatId);
  const deleted = await db.transaction(async (tx) => {
    const match = `id = $1 AND user_id = $2 AND deleted_at = $3 AND ${trashScopeCondition(options.allowSubagent)}`;
    const params = [chatId, userId, deletedAt];
    const source = await tx.get<{ session_binding_json: string | null; usage_json: string | null }>(`
      SELECT session_binding_json, usage_json FROM chats WHERE ${match}${tx.dialect === "postgres" ? " FOR UPDATE" : ""}
    `, params);
    if (!source) return false;
    const adapter = parseStoredHarnessBinding(source.session_binding_json, chatId)?.adapter;
    const usage = parseStoredTokenUsage(source.usage_json, chatId);
    if (usage) delete usage.subscriptionLimits;
    try {
      await retainChatHistory(tx, chatId, userId, adapter ?? null, usage ? JSON.stringify(usage) : null);
    } catch (cause) {
      throw new PersistenceError("persistence_failed", "Could not retain chat history.", { cause });
    }
    const result = await tx.run(`DELETE FROM chats WHERE ${match}`, params);
    if (result.changes !== 1) throw new Error("The chat changed while retaining its history.");
    return true;
  });
  invalidateChatMetadata(db, userId, chatId);
  if (deleted) {
    await releaseAttachmentBlobRefs("chat", chatId);
    await deleteUnattachedScopedAttachmentBlobs("chat", chatId);
  }
  return deleted;
}

async function retainChatHistory(
  tx: SqlExecutor, chatId: string, userId: string, adapter: string | null, usage: string | null,
): Promise<void> {
  const header = await tx.run(`
    INSERT INTO retained_chats (
      user_id, chat_id, parent_chat_id, workspace_id, workspace_name, execution_host_id, name, source_kind, scope,
      is_private, created_at, deleted_at, last_status_changed_at, harness_adapter, model_provider_id, model_model_id, model_variant, usage_json
    )
    SELECT c.user_id, c.id, c.parent_chat_id, c.workspace_id, w.name, c.execution_host_id, c.name, c.source_kind, c.scope,
      CASE WHEN c.is_private <> 0 OR w.is_private <> 0 THEN 1 ELSE 0 END,
      c.created_at, c.deleted_at,
      CASE WHEN c.last_status_changed_at IS NOT NULL AND c.last_status_changed_at <> c.deleted_at THEN c.last_status_changed_at ELSE NULL END,
      COALESCE($3, c.harness_adapter), c.model_provider_id, c.model_model_id, c.model_variant, $4
    FROM chats c LEFT JOIN workspaces w ON w.id = c.workspace_id AND w.user_id = c.user_id
    WHERE c.id = $1 AND c.user_id = $2 AND c.deleted_at IS NOT NULL
  `, [chatId, userId, adapter, usage]);
  if (header.changes !== 1) throw new Error("Could not retain the deleted chat.");

  // Project inside the database: never load attachment bytes or tool bodies into the controller.
  const content = tx.dialect === "sqlite"
    ? "e.payload -> '$.content'"
    : "CAST(CAST(e.payload AS json) -> 'content' AS TEXT)";
  for (const child of [false, true]) {
    const source = child
      ? `subagent_transcript_entries e JOIN harness_subagents h
          ON h.id = e.subagent_id AND h.user_id = e.user_id WHERE h.chat_id = $1`
      : "chat_transcript_entries e WHERE e.chat_id = $1";
    await tx.run(`
      INSERT INTO retained_chat_entries (
        user_id, chat_id, subagent_id, entry_id, sequence, timestamp, kind,
        message_role, content_json, tool_name, tool_status
      )
      SELECT e.user_id, $1, ${child ? "e.subagent_id" : "''"}, e.entry_id, e.sequence, e.timestamp, e.kind,
        e.message_role, CASE WHEN e.kind = 'message' THEN ${content} END, e.tool_name, e.tool_status
      FROM ${source} AND e.user_id = $2 AND e.kind IN ('message', 'tool')
    `, [chatId, userId]);
  }
  // Group by the stored tool name; classification never needs the discarded arguments.
  let after: string | null = null;
  for (;;) {
    const names: { tool_name: string }[] = await tx.all(`
      SELECT DISTINCT tool_name FROM retained_chat_entries
      WHERE user_id = $1 AND chat_id = $2 AND kind = 'tool' AND tool_name IS NOT NULL
        ${after === null ? "" : "AND tool_name > $3"}
      ORDER BY tool_name LIMIT 100
    `, after === null ? [userId, chatId] : [userId, chatId, after]);
    if (!names.length) break;
    const values = [userId, chatId];
    const cases = names.map(({ tool_name }) =>
      `WHEN $${values.push(tool_name)} THEN $${values.push(getNamedToolKind(tool_name) ?? "unknown")}`);
    await tx.run(`
      UPDATE retained_chat_entries SET tool_category = CASE tool_name ${cases.join(" ")} ELSE tool_category END
      WHERE user_id = $1 AND chat_id = $2 AND kind = 'tool' AND tool_category IS NULL
    `, values);
    if (names.length < 100) break;
    after = names.at(-1)!.tool_name;
  }
}

export async function saveTrashedChatWorktree(
  chatId: string,
  worktree: ChatWorktreeState,
  options: { allowSubagent?: boolean } = {},
): Promise<boolean> {
  const db = getSqlConnection();
  const userId = await requireResourcePersistenceUserId("chat", chatId);
  const result = await db.run(`
    UPDATE chats SET worktree_original_branch = $1, worktree_working_branch = $2,
      worktree_working_branch_created = $3, worktree_path = $4, worktree_group_json = $5,
      state_revision = state_revision + 1
    WHERE id = $6 AND user_id = $7 AND deleted_at IS NOT NULL AND ${trashScopeCondition(options.allowSubagent)}
  `, [
    worktree.originalBranch ?? null,
    worktree.workingBranch ?? null,
    worktree.workingBranchCreatedByClanky ? 1 : 0,
    worktree.worktreePath ?? null,
    worktree.group ? JSON.stringify(worktree.group) : null,
    chatId,
    userId,
  ]);
  invalidateChatMetadata(db, userId, chatId);
  return result.changes > 0;
}

type TrashCleanupCandidate = { id: string; deletedAt: string; ownsGroup: number };

export async function listTrashCleanupCandidates(options: {
  cutoff: string;
  after?: TrashCleanupCandidate;
  workspaceId?: string;
}): Promise<TrashCleanupCandidate[]> {
  const db = getSqlConnection();
  const ownsGroup = `(CASE WHEN ${groupOwnerSql(db)} = id THEN 1 ELSE 0 END)`;
  const conditions = ["user_id = $1", "deleted_at <= $2", STANDALONE];
  const values: (string | number)[] = [await requireResourcePersistenceUserId("chat", undefined, options.workspaceId), options.cutoff];
  const scopeWorkspaceId = getPersistenceWorkspaceId();
  if (scopeWorkspaceId) { conditions.push(`workspace_id = $${values.push(scopeWorkspaceId)}`); }
  if (options.after) {
    conditions.push(`(${ownsGroup}, deleted_at, id) > ($${values.push(options.after.ownsGroup)}, $${values.push(options.after.deletedAt)}, $${values.push(options.after.id)})`);
  }
  if (options.workspaceId) {
    conditions.push(`workspace_id = $${values.push(options.workspaceId)}`);
  }
  return db.all<TrashCleanupCandidate>(`
    SELECT id, deleted_at AS "deletedAt", ${ownsGroup} AS "ownsGroup"
    FROM chats WHERE ${conditions.join(" AND ")}
    ORDER BY "ownsGroup", deleted_at, id LIMIT 30
  `, values);
}

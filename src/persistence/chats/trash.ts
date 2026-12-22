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
import { projectQuestionMessages } from "@/shared/question-transcript";
import { createTranscriptChangeSet } from "@/shared/chat-transcript";
import type { TranscriptChangeSet } from "@/shared/chat-transcript";
import { chatTranscriptStore } from "../transcripts/chat-store";
import { invalidateChatMetadata } from "./metadata-cache";

const STANDALONE = "scope = 'workspace'";
const STANDALONE_OR_SUBAGENT = "scope IN ('workspace', 'subagent')";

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
  const items = rows.slice(0, options.limit).map((row) => {
    const item = row;
    return {
      ...item,
      isPrivate: Boolean(item.isPrivate),
      expiresAt: new Date(Date.parse(item.deletedAt) + CHAT_TRASH_RETENTION_MS).toISOString(),
    };
  });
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
    if (questions?.some((question) => question.transcript)) {
      const transcript = await chatTranscriptStore.hydrateForUser(chatId, userId, tx);
      const updates = projectQuestionMessages(transcript.messages, questions);
      await chatTranscriptStore.applyChangeSetInTransaction(tx, chatId, userId, createTranscriptChangeSet(
        transcript,
        updates.map((message) => ({ id: message.id, kind: "message", timestamp: message.timestamp, payload: message })),
      ));
    }
    const harness = chat.state.harness
      ? { ...chat.state.harness, questions, inputs: [], activeTurnAttachmentBytes: 0 }
      : undefined;
    await tx.run(`
      UPDATE chats SET deleted_at = $1, state_revision = state_revision + 1,
        status = CASE WHEN status IN ('starting', 'streaming', 'waiting', 'interrupting', 'reconnecting') THEN 'stopped' ELSE status END,
        last_status_changed_at = CASE WHEN status IN ('starting', 'streaming', 'waiting', 'interrupting', 'reconnecting') THEN $1 ELSE last_status_changed_at END,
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
  const result = await db.run(`
    DELETE FROM chats WHERE id = $1 AND user_id = $2 AND deleted_at = $3 AND ${trashScopeCondition(options.allowSubagent)}
  `, [chatId, userId, deletedAt]);
  invalidateChatMetadata(db, userId, chatId);
  if (result.changes > 0) {
    await releaseAttachmentBlobRefs("chat", chatId);
    await deleteUnattachedScopedAttachmentBlobs("chat", chatId);
  }
  return result.changes > 0;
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

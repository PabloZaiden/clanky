import { z } from "zod";
import type { HarnessActivity, HarnessConversationBinding } from "@/shared/harness-control";
import type { Subagent, SubagentContext, SubagentList } from "@/shared/subagent";
import { SubagentSchema } from "@/contracts/schemas/subagent";
import { TRANSCRIPT_PAGE_SIZE } from "@/shared/chat-transcript";
import { DomainError } from "../domain/domain-error";
import { getSqlConnection } from "./database";
import type { SqlExecutor } from "./sql-connection";
import { requireResourcePersistenceUserId } from "./ownership";
import { subagentTranscriptStore } from "./transcripts/subagent-store";
import type { ConversationLogEntry, TranscriptEntryUpsert } from "@/shared";
import { isConversationLogEntry } from "./transcripts/codec";

interface SubagentRow { record_json: string }

function decode(row: SubagentRow): Subagent {
  try {
    return SubagentSchema.parse(JSON.parse(row.record_json));
  } catch (cause) {
    throw new DomainError("harness_event_gap", "A saved subagent record is invalid.", { cause });
  }
}

function sourceKey(context: SubagentContext, binding: HarnessConversationBinding, activityId: string): string {
  return JSON.stringify([context.kind, context.id, binding.adapter, binding.nativeId, binding.executionHost ?? null, activityId]);
}

export async function getSubagentForContext(context: SubagentContext, id: string): Promise<Subagent | null> {
  const userId = await requireResourcePersistenceUserId(context.kind, context.id);
  const row = await getSqlConnection().get<SubagentRow>(
    "SELECT record_json FROM harness_subagents WHERE id = $1 AND user_id = $2 AND chat_id = $3", [id, userId, context.id]);
  return row ? decode(row) : null;
}

export async function retainSubagent(context: SubagentContext, binding: HarnessConversationBinding, activity: HarnessActivity): Promise<{ record: Subagent; created: boolean }> {
  const db = getSqlConnection();
  const userId = await requireResourcePersistenceUserId(context.kind, context.id);
  if (binding.ownerId !== userId || binding.contextId !== context.id || activity.kind !== "subagent" || activity.ownership !== "owned") {
    throw new DomainError("harness_session_not_owned", "Subagent capture requires an owned parent and child.");
  }
  const key = sourceKey(context, binding, activity.id);
  return db.transaction(async (tx) => {
    const existing = await tx.get<SubagentRow>(
      "SELECT record_json FROM harness_subagents WHERE user_id = $1 AND source_key = $2", [userId, key]);
    if (existing) return { record: decode(existing), created: false };
    const parent = await tx.get<{ workspace_id: string | null }>(
      "SELECT workspace_id FROM chats WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL", [context.id, userId]);
    if (!parent) throw new DomainError("harness_session_not_found", "The subagent parent is unavailable.");
    const now = new Date().toISOString();
    const subagent: Subagent = {
      id: crypto.randomUUID(),
      chatId: context.id,
      workspaceId: parent.workspace_id,
      binding, activity, coverage: "partial", observation: "connected",
      createdAt: now, updatedAt: now,
    };
    await tx.run(`INSERT INTO harness_subagents (id, user_id, chat_id, source_key, record_json, created_at)
      VALUES ($1, $2, $3, $4, $5, $6)`, [subagent.id, userId, context.id, key, JSON.stringify(subagent), now]);
    await subagentTranscriptStore.replaceForUserInTransaction(tx, subagent.id, userId, { messages: [], toolCalls: [], logs: [] });
    return { record: subagent, created: true };
  });
}

export async function updateSubagent(subagent: Subagent, updates: Partial<Pick<Subagent, "activity" | "coverage" | "observation" | "error" | "unfinishedMessageIds" | "historyCheckpoint">>, db: SqlExecutor = getSqlConnection()): Promise<Subagent> {
  const userId = await requireResourcePersistenceUserId("subagent", subagent.id, undefined, db);
  const next = SubagentSchema.parse({ ...subagent, ...updates, updatedAt: new Date().toISOString() });
  const result = await db.run("UPDATE harness_subagents SET record_json = $1 WHERE id = $2 AND user_id = $3",
    [JSON.stringify(next), subagent.id, userId]);
  if (!result.changes) throw new DomainError("harness_session_not_found", "The saved subagent is unavailable.");
  return next;
}

export async function getSubagentLog(id: string, logId: string): Promise<ConversationLogEntry | null> {
  const userId = await requireResourcePersistenceUserId("subagent", id);
  const row = await getSqlConnection().get<{ payload: string }>(
    "SELECT payload FROM subagent_transcript_entries WHERE subagent_id = $1 AND user_id = $2 AND entry_id = $3",
    [id, userId, `log:${logId}`]);
  if (!row) return null;
  try {
    const value: unknown = JSON.parse(row.payload);
    if (!isConversationLogEntry(value)) throw new Error("Invalid transcript log");
    return value;
  } catch (cause) {
    throw new DomainError("harness_event_gap", "A saved subagent log is invalid.", { cause });
  }
}

export async function writeSubagentEntry(subagent: Subagent, entry: TranscriptEntryUpsert): Promise<void> {
  const db = getSqlConnection();
  await db.transaction(async (tx) => {
    const userId = await requireResourcePersistenceUserId("subagent", subagent.id, undefined, tx);
    const meta = await subagentTranscriptStore.getMetaForUser(subagent.id, userId, tx);
    if (!meta) throw new DomainError("harness_event_gap", "Subagent transcript metadata is unavailable.");
    const exists = await tx.get("SELECT 1 FROM subagent_transcript_entries WHERE subagent_id = $1 AND user_id = $2 AND entry_id = $3",
      [subagent.id, userId, `${entry.kind}:${entry.id}`]);
    await subagentTranscriptStore.applyChangeSetInTransaction(tx, subagent.id, userId, {
      upserts: [entry], deletes: [], entryCount: meta.entryCount + (exists ? 0 : 1),
    });
    await updateSubagent(subagent, { unfinishedMessageIds: subagent.unfinishedMessageIds }, tx);
  });
}

const ListCursorSchema = z.object({
  userId: z.string(), kind: z.literal("chat"), parentId: z.string(),
  createdAt: z.iso.datetime(), id: z.string().uuid(),
});

export async function listSubagents(context: SubagentContext, before?: string): Promise<SubagentList> {
  const userId = await requireResourcePersistenceUserId(context.kind, context.id);
  let cursor: z.infer<typeof ListCursorSchema> | undefined;
  if (before) {
    try {
      cursor = ListCursorSchema.parse(JSON.parse(Buffer.from(before, "base64url").toString("utf8")));
      if (cursor.userId !== userId || cursor.kind !== context.kind || cursor.parentId !== context.id) {
        throw new Error("Cursor scope mismatch");
      }
    } catch (cause) {
      throw new DomainError("transcript_cursor_invalid", "The subagent list cursor is invalid.", { cause });
    }
  }
  const rows = await getSqlConnection().all<SubagentRow>(
    `SELECT record_json FROM harness_subagents WHERE user_id = $1 AND chat_id = $2
      ${cursor ? "AND (created_at, id) < ($3, $4)" : ""}
      ORDER BY created_at DESC, id DESC LIMIT $${cursor ? 5 : 3}`,
    [userId, context.id, ...(cursor ? [cursor.createdAt, cursor.id] : []), TRANSCRIPT_PAGE_SIZE + 1]);
  const items = rows.slice(0, TRANSCRIPT_PAGE_SIZE).map(decode);
  const last = items.at(-1);
  return {
    items,
    ...(rows.length > TRANSCRIPT_PAGE_SIZE && last ? {
      nextCursor: Buffer.from(JSON.stringify({
        userId, kind: context.kind, parentId: context.id, createdAt: last.createdAt, id: last.id,
      })).toString("base64url"),
    } : {}),
  };
}

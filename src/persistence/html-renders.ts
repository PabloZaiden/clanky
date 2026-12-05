import { getSqlConnection } from "./database";
import { requireResourcePersistenceUserId } from "./ownership";
import { applyTranscriptChangeSetInTransaction, getTranscriptMetaForUser } from "./transcripts/sql-store";
import type { HtmlRenderReference } from "@/shared/html-render";
import type { ConversationLogEntry } from "@/shared/conversation";
import { DomainError } from "@/domain/domain-error";
import { invalidateChatMetadata } from "./chats/metadata-cache";

export interface HtmlAttachmentReference {
  messageId: string; attachmentId: string; filename: string; reference: string;
}

export async function listHtmlAttachmentReferences(chatId: string, filename?: string): Promise<HtmlAttachmentReference[]> {
  const userId = await requireResourcePersistenceUserId("chat", chatId);
  const db = getSqlConnection();
  const postgres = db.dialect === "postgres";
  const payload = postgres
    ? "(CASE WHEN pg_input_is_valid(entry.payload, 'jsonb') THEN CAST(entry.payload AS jsonb) END)"
    : "entry.payload";
  const text = (value: string, field: string) => postgres ? `${value}->>'${field}'` : `json_extract(${value}, '$.${field}')`;
  const attachments = postgres
    ? `jsonb_array_elements(CASE WHEN jsonb_typeof(${payload}->'attachments') = 'array'
        THEN ${payload}->'attachments' ELSE '[]'::jsonb END)`
    : "json_each(entry.payload, '$.attachments')";
  const rows = await db.all<Omit<HtmlAttachmentReference, "reference">>(`
    SELECT ${text(payload, "id")} AS "messageId",
      ${text("attachment.value", "id")} AS "attachmentId",
      ${text("attachment.value", "filename")} AS filename
    FROM chat_transcript_entries entry, ${attachments} attachment
    WHERE entry.chat_id = $1 AND entry.user_id = $2 AND entry.kind = 'message'
      AND (CAST($3 AS TEXT) IS NULL OR ${text("attachment.value", "filename")} = $3)
    ORDER BY entry.timestamp DESC, entry.sequence DESC
    LIMIT $4
  `, [chatId, userId, filename ?? null, filename ? 2 : 20]);
  return rows.map((row) => ({ ...row, reference: `attachment:${row.messageId}/${row.attachmentId}` }));
}

export async function saveHtmlRender(reference: HtmlRenderReference, html: string): Promise<ConversationLogEntry> {
  const db = getSqlConnection();
  const userId = await requireResourcePersistenceUserId("chat", reference.chatId);
  const timestamp = new Date().toISOString();
  const log: ConversationLogEntry = {
    id: `html-render-${reference.id}`, level: "agent", message: reference.title,
    timestamp, details: { logKind: "html-render", htmlRender: reference },
  };
  await db.transaction(async (tx) => {
    const inserted = await tx.run(`
      INSERT INTO html_renders (id, chat_id, user_id, title, height, html, created_at)
      SELECT $1, id, user_id, $2, $3, $4, $5 FROM chats WHERE id = $6 AND user_id = $7
    `, [reference.id, reference.title, reference.height, html, timestamp, reference.chatId, userId]);
    if (inserted.changes !== 1) throw new DomainError("html_chat_unavailable", "The originating chat is unavailable.");
    const meta = await getTranscriptMetaForUser("chat", reference.chatId, userId, tx);
    await applyTranscriptChangeSetInTransaction(tx, "chat", reference.chatId, userId, {
      upserts: [{ id: log.id, kind: "log", timestamp, payload: log }],
      deletes: [], entryCount: (meta?.entryCount ?? 0) + 1,
    });
  });
  invalidateChatMetadata(db, userId, reference.chatId);
  return log;
}

export async function readHtmlRender(chatId: string, artifactId: string): Promise<string | null> {
  const row = await getSqlConnection().get<{ html: string }>("SELECT html FROM html_renders WHERE id = $1 AND chat_id = $2 AND user_id = $3",
    [artifactId, chatId, await requireResourcePersistenceUserId("chat", chatId)]);
  return row?.html ?? null;
}

/**
 * Literal chronological conversation pages, without runtime or tool payloads.
 */
import type { ConversationMessage, Page, ResourceReadOptions } from "@/contracts/schemas/resource-read";
import type { PersistedMessage } from "@/shared";
import { MESSAGE_ATTACHMENT_MAX_PROMPT_BYTES } from "@/shared/message-attachments";
import { requireExecutionOwnerUserId } from "../context/user-context";
import { DomainError } from "../domain/domain-error";
import { getSqlConnection } from "../persistence/database";
import type { SqlExecutor } from "../persistence/sql-connection";
import { getConversationMessageWindowForUser, getConversationMessageIdsForUser, getConversationAdmissionsForUser, getTranscriptMetaForUser } from "../persistence/transcripts/sql-store";
import type { TranscriptResource } from "../persistence/transcripts/types";
import { decodeReadCursor, encodeReadCursor, fitReadText, readBytes, readRevision } from "../client-sdk/collaboration/resource-read";

function conversationPart(message: PersistedMessage, offset: number, admission: string | undefined): ConversationMessage {
  return {
    id: message.id, role: message.role, timestamp: message.timestamp,
    content: message.content.slice(offset), offset, complete: true,
    ...(message.role === "user" && admission && admission !== "delivered"
      ? { delivery: admission === "unknown" ? "unconfirmed" : admission }
      : message.question && message.role === "user" && message.question.status !== "answered"
        ? { delivery: message.question.status } : {}),
    ...(message.attachments?.length ? { attachments: message.attachments.length } : {}),
  };
}

type ConversationPageInput = {
  resource: TranscriptResource; id: string; scope: string; options: ResourceReadOptions;
};

export function readConversationPage(input: ConversationPageInput): Promise<Page<ConversationMessage> | null> {
  return getSqlConnection().transaction((tx) => readConversationPageInTransaction(input, tx));
}

async function readConversationPageInTransaction(input: ConversationPageInput, tx: SqlExecutor): Promise<Page<ConversationMessage> | null> {
  const userId = requireExecutionOwnerUserId();
  const meta = await getTranscriptMetaForUser(input.resource, input.id, userId, tx);
  if (!meta) return null;
  const admissions = await getConversationAdmissionsForUser(input.resource, input.id, userId, tx);
  const delivery = new Map(admissions.flatMap((entry) => [
    [entry.inputId, entry.status] as const,
    ...(entry.nativeMessageId ? [[entry.nativeMessageId, entry.status] as const] : []),
  ]));
  const ids = await getConversationMessageIdsForUser(input.resource, input.id, userId, tx);
  const membership = readRevision([ids, admissions]);
  const limit = input.options.limit ?? 20;
  let window: PersistedMessage[] | undefined;
  let windowPosition = 0;
  const messageAt = async (position: number) => {
    if (!window) {
      windowPosition = position;
      window = await getConversationMessageWindowForUser({
        resource: input.resource, resourceId: input.id, userId, position, limit: limit + 1,
      }, tx);
    }
    return window[position - windowPosition];
  };
  const revision = async (position: number, offset: number): Promise<string> => {
    if (position > ids.length) throw new DomainError("read_cursor_invalid", "Invalid conversation position.");
    if (!offset) return membership;
    const message = await messageAt(position);
    if (!message) throw new DomainError("read_cursor_invalid", "Invalid conversation position.");
    return readRevision([membership, message]);
  };
  const cursor = decodeReadCursor({
    ...input.options,
    scope: input.options.range === "latest" ? readRevision([input.scope, "latest", limit]) : input.scope,
    // Validate shape and scope before loading the message for an offset cursor.
    revision: (value) => value.revision,
  });
  if (input.options.cursor && cursor.revision !== await revision(cursor.position, cursor.offset)) {
    throw new DomainError("read_cursor_stale", "The source changed. Restart this read without a cursor.");
  }
  const start = input.options.range === "latest" ? Math.max(0, ids.length - limit) : 0;
  const items: ConversationMessage[] = [];
  let position = input.options.cursor ? cursor.position : start, offset = cursor.offset;
  // Cap pages at the internal JSON transport reader limit (~82 MiB) so oversized conversations
  // return a resumable cursor instead of failing inside withResourceRepresentation.
  const maxBytes = input.options.maxBytes !== undefined
    ? Math.min(input.options.maxBytes, MESSAGE_ATTACHMENT_MAX_PROMPT_BYTES)
    : MESSAGE_ATTACHMENT_MAX_PROMPT_BYTES;
  const context = input.options.range === "latest"
    ? { range: "latest", omittedEarlierMessages: start } : undefined;
  const page = async (more: boolean): Promise<Page<ConversationMessage>> => ({
    items,
    nextCursor: more ? encodeReadCursor({ ...cursor, position, offset, revision: await revision(position, offset) }) : null,
    ...(context ? { context } : {}),
  });
  while (items.length < limit) {
    const message = await messageAt(position);
    if (!message) {
      return page(false);
    }
    if (offset > message.content.length || offset && /[\uD800-\uDBFF]/u.test(message.content[offset - 1]!)) {
      throw new DomainError("read_cursor_invalid", "Invalid conversation offset.");
    }
    const part = conversationPart(message, offset, delivery.get(message.id));
    const text = part.content;
    let cachedMessageRevision: string | undefined;
    const messageRevision = (): string => (cachedMessageRevision ??= readRevision([membership, message]));
    items.push(part);
    const next = (): string => encodeReadCursor({ ...cursor,
      position: part.complete ? position + 1 : position,
      offset: part.complete ? 0 : offset + part.content.length,
      revision: part.complete ? membership : messageRevision(),
    });
    if (readBytes({ items, nextCursor: next(), ...(context ? { context } : {}) }) > maxBytes) {
      const fitted = fitReadText(text, (chunk) => {
        part.content = chunk;
        part.complete = chunk.length === text.length;
        return readBytes({ items, nextCursor: next(), ...(context ? { context } : {}) }) <= maxBytes;
      });
      if (!fitted.length) {
        items.pop();
        if (!items.length) throw new DomainError("read_budget_too_small", "Increase maxBytes for this message.");
        return page(true);
      }
      part.content = fitted;
      part.complete = false;
      offset += fitted.length;
      return page(true);
    }
    position++;
    offset = 0;
  }
  return page(await messageAt(position) !== undefined);
}

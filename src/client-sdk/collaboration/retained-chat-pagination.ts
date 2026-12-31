/**
 * Stateless bounded retained-chat pagination across independently authorized origins.
 */
import {
  decodeRetainedChatsCursor,
  decodeRetainedChatSearchCursor,
  encodeRetainedChatsCursor,
  encodeRetainedChatSearchCursor,
  type RetainedChatSearchPage,
  type RetainedChatsPage,
  type RetainedChatsQuery,
} from "@/contracts/schemas/retained-chats";
import { decodeCollaborationResourceReference } from "@/shared/collaboration-reference";
import { DomainError } from "../../domain/domain-error";

function position(id: string): { origin: string; id: string } {
  const reference = decodeCollaborationResourceReference(id);
  if (reference && reference.resourceKind !== "retained-chat") {
    throw new DomainError("invalid_retained_chat_cursor", "A retained chats cursor must identify a retained chat.");
  }
  return { origin: reference?.connectionId ?? "", id: reference?.resourceId ?? id };
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function retainedChatsCursorForSource(cursor: string, connectionId = ""): string {
  const value = decodeRetainedChatsCursor(cursor);
  const source = position(value.id);
  if (source.origin === connectionId) return encodeRetainedChatsCursor({ ...value, id: source.id });
  return encodeRetainedChatsCursor({
    sort: value.sort,
    timestamp: value.timestamp,
    id: source.id,
    timestampBoundary: connectionId < source.origin ? "inclusive" : "exclusive",
  });
}

export function mergeRetainedChatsPages(
  pages: RetainedChatsPage[],
  limit: number,
  sort: RetainedChatsQuery["sort"],
): RetainedChatsPage {
  const timestampFor = (item: RetainedChatsPage["items"][number]) =>
    sort === "createdAt" ? item.createdAt : item.deletedAt;
  const sorted = pages.flatMap((page) => page.items).sort((left, right) => {
    const a = position(left.id), b = position(right.id);
    return compare(timestampFor(right), timestampFor(left))
      || compare(b.origin, a.origin)
      || compare(b.id, a.id);
  });
  const items = sorted.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor: last && (sorted.length > limit || pages.some((page) => page.nextCursor !== null))
      ? encodeRetainedChatsCursor({ sort, timestamp: timestampFor(last), id: last.id })
      : null,
  };
}

export function retainedChatSearchCursorForSource(cursor: string, connectionId = ""): string {
  const value = decodeRetainedChatSearchCursor(cursor);
  const source = position(value.chatId);
  if (source.origin === connectionId) return encodeRetainedChatSearchCursor({ ...value, chatId: source.id });
  return encodeRetainedChatSearchCursor({
    timestamp: value.timestamp,
    chatId: source.id,
    matchKind: value.matchKind,
    subagentId: value.subagentId,
    entryId: value.entryId,
    timestampBoundary: connectionId < source.origin ? "inclusive" : "exclusive",
  });
}

export function mergeRetainedChatSearchPages(
  pages: RetainedChatSearchPage[],
  limit: number,
): RetainedChatSearchPage {
  const sorted = pages.flatMap((page) => page.items).sort((left, right) => {
    const a = position(left.chatId), b = position(right.chatId);
    return compare(right.timestamp, left.timestamp)
      || compare(b.origin, a.origin)
      || compare(b.id, a.id)
      || compare(right.matchKind, left.matchKind)
      || compare(right.subagentId ?? "", left.subagentId ?? "")
      || compare(right.entryId ?? "", left.entryId ?? "");
  });
  const items = sorted.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor: last && (sorted.length > limit || pages.some((page) => page.nextCursor !== null))
      ? encodeRetainedChatSearchCursor({
        timestamp: last.timestamp,
        chatId: last.chatId,
        matchKind: last.matchKind,
        subagentId: last.subagentId ?? "",
        entryId: last.entryId ?? "",
      })
      : null,
  };
}

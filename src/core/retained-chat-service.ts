/**
 * Read-only orchestration for account-retained chat history after Trash purge.
 */
import type {
  RetainedChatDetail,
  RetainedChatDetailQuery,
  RetainedChatEntriesPage,
  RetainedChatEntriesQuery,
  RetainedChatSearchPage,
  RetainedChatSearchQuery,
  RetainedChatsPage,
  RetainedChatsQuery,
  RetainedChatTurnsPage,
  RetainedChatTurnsQuery,
} from "@/contracts/schemas/retained-chats";
import { DomainError } from "../domain/domain-error";
import {
  getRetainedChatDetail,
  listRetainedChatEntries,
  listRetainedChats,
  listRetainedChatTurns,
  searchRetainedChats,
} from "../persistence/retained-chats";

function assertTimeRange(from?: string, until?: string): void {
  if (from && until && Date.parse(from) >= Date.parse(until)) {
    throw new DomainError("invalid_retained_chat_query", "'from' must be earlier than 'until'.");
  }
}

export const retainedChatService = {
  list(query: RetainedChatsQuery): Promise<RetainedChatsPage> {
    assertTimeRange(query.from, query.until);
    return listRetainedChats(query);
  },
  getDetail(chatId: string, query: RetainedChatDetailQuery): Promise<RetainedChatDetail | null> {
    return getRetainedChatDetail(chatId, query);
  },
  listEntries(chatId: string, query: RetainedChatEntriesQuery): Promise<RetainedChatEntriesPage | null> {
    if (
      query.fromSequence !== undefined
      && query.toSequence !== undefined
      && query.fromSequence > query.toSequence
    ) {
      throw new DomainError("invalid_retained_chat_query", "'fromSequence' must not exceed 'toSequence'.");
    }
    return listRetainedChatEntries(chatId, query);
  },
  listTurns(chatId: string, query: RetainedChatTurnsQuery): Promise<RetainedChatTurnsPage | null> {
    return listRetainedChatTurns(chatId, query);
  },
  search(query: RetainedChatSearchQuery): Promise<RetainedChatSearchPage> {
    assertTimeRange(query.from, query.until);
    return searchRetainedChats(query);
  },
};

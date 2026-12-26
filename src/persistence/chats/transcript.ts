import type { SqlExecutor } from "../sql-connection";
import type {
  Chat,
  ChatState,
  ChatTranscriptStorageEntry,
  PersistedMessage,
  ToolCallRecord,
} from "@/shared";
import type { HarnessQuestionRequest } from "@/shared/harness-questions";
import { projectQuestionMessages } from "@/shared/question-transcript";
import { createTranscriptChangeSet } from "@/shared/chat-transcript";
import type { TranscriptMeta, TranscriptStorageCursor, TranscriptStoragePage } from "../transcripts/types";
import { getSqlConnection } from "../database";
import { requireResourcePersistenceUserId } from "../ownership";
import { chatTranscriptStore } from "../transcripts/chat-store";

export function getChatTranscriptMeta(chatId: string): Promise<TranscriptMeta | null> {
  return chatTranscriptStore.getMeta(chatId);
}

export async function syncQuestionMessagesInTransaction(
  tx: SqlExecutor,
  chatId: string,
  userId: string,
  questions: HarnessQuestionRequest[] | undefined,
): Promise<void> {
  if (!questions?.some((question) => question.transcript)) return;
  const transcript = await chatTranscriptStore.hydrateForUser(chatId, userId, tx);
  const updates = projectQuestionMessages(transcript.messages, questions);
  await chatTranscriptStore.applyChangeSetInTransaction(tx, chatId, userId, createTranscriptChangeSet(
    transcript,
    updates.map((message) => ({ id: message.id, kind: "message", timestamp: message.timestamp, payload: message })),
  ));
}

export async function hasSingleChatUserMessage(chatId: string): Promise<boolean> {
  return (await getSqlConnection().all(`
    SELECT 1
    FROM chat_transcript_entries
    WHERE user_id = $1 AND chat_id = $2 AND kind = 'message' AND message_role = 'user'
    LIMIT 2
  `, [await requireResourcePersistenceUserId("chat", chatId), chatId])).length === 1;
}

export function replaceChatTranscriptEntriesForUserInTransaction(
  db: SqlExecutor,
  chat: Chat,
  userId: string,
): Promise<void> {
  return chatTranscriptStore.replaceForUserInTransaction(
    db,
    chat.config.id,
    userId,
    chat.state,
  );
}
export function replaceChatTranscriptEntriesForUser(chat: Chat, userId: string): Promise<void> {
  return chatTranscriptStore.replaceForUser(
    chat.config.id,
    userId,
    chat.state,
  );
}

export function replaceChatTranscriptEntries(chat: Chat): Promise<void> {
  return chatTranscriptStore.replace(chat.config.id, chat.state);
}

export async function syncChatTranscriptEntriesInTransaction(
  db: SqlExecutor,
  chatId: string,
  previousState: ChatState,
  nextState: ChatState,
): Promise<void> {
  return chatTranscriptStore.syncInTransaction(
    db,
    chatId,
    await requireResourcePersistenceUserId("chat", chatId, undefined, db),
    previousState,
    nextState,
  );
}

export function syncChatTranscriptEntries(
  chatId: string,
  previousState: ChatState,
  nextState: ChatState,
): Promise<void> {
  return chatTranscriptStore.sync(chatId, previousState, nextState);
}

export function listChatTranscriptEntries(
  chatId: string,
  includeToolPayload = false,
): Promise<ChatTranscriptStorageEntry[]> {
  return chatTranscriptStore.list(chatId, includeToolPayload);
}

export function listChatTranscriptEntriesPage(
  chatId: string,
  options: { full?: boolean; before?: string } = {},
) {
  return chatTranscriptStore.listPage(chatId, options);
}

export async function listChatTranscriptEntriesAfter(
  chatId: string,
  options: {
    after?: TranscriptStorageCursor;
    limit: number;
    includeToolPayload?: boolean;
    fileAttachmentsOnly?: boolean;
  },
): Promise<TranscriptStoragePage> {
  return chatTranscriptStore.listEntriesAfterForUser(
    chatId,
    await requireResourcePersistenceUserId("chat", chatId),
    options,
  );
}

export function getChatToolCallFromTranscript(
  chatId: string,
  toolCallId: string,
): Promise<ToolCallRecord | null> {
  return chatTranscriptStore.getToolCall(chatId, toolCallId);
}

export async function getChatMessageFromTranscript(
  chatId: string,
  messageId: string,
): Promise<PersistedMessage | null> {
  return chatTranscriptStore.getMessageForUser(
    chatId,
    await requireResourcePersistenceUserId("chat", chatId),
    messageId,
  );
}

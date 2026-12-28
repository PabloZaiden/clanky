import type {
  Chat,
  ComposerAttachment,
  MessageAttachment,
  ModelConfig,
} from "@/shared";
import {
  getClientSession,
  getClientStorageScope,
  subscribeClientSession,
} from "@/platform/web/client-session";
import type { ConversationComposerPendingSubmission } from "../components/conversation-composer/types";
import type { ChatSendMessageHandler } from "../components/chat-details/types";
import { apiRequest } from "./api-client";
import { getClankyClientId } from "./clanky-client-id";
import { clearStoredConversationComposerDraft } from "./conversation-composer-drafts";
import {
  stripComposerAttachmentPreviewUrls,
  uploadComposerAttachments,
  type AttachmentUploadProgress,
} from "./image-attachments";
import { isAbortError } from "./request-lifecycle";

export interface ChatMessageSubmissionSnapshot {
  readonly pendingSubmission: ConversationComposerPendingSubmission | null;
  readonly uploadProgress: AttachmentUploadProgress | null;
  readonly completedSubmissionId: number;
}

export interface MountedChatComposerCallbacks {
  onChatSnapshot: (chat: Chat) => void;
  refreshChat: () => Promise<void>;
  markChatStarting: () => void;
  isActive: () => boolean;
}

export interface StartChatMessageSubmissionOptions {
  chatId: string;
  message: string | null;
  model: ModelConfig | null;
  attachments: readonly ComposerAttachment[];
  isActive: boolean;
  sendMessage?: ChatSendMessageHandler;
  onUnmountedChatSnapshot?: (chat: Chat) => void;
  onBackgroundFailure?: (error: string) => void;
}

interface ActiveOrFailedSubmission {
  status: "submitting" | "failed";
  message: string;
  attachments: ComposerAttachment[];
  uploadProgress: AttachmentUploadProgress | null;
  error: string | null;
  controller: AbortController | null;
}

interface ChatSubmissionRecord {
  scope: string;
  chatId: string;
  entry: ActiveOrFailedSubmission | null;
  completedSubmissionId: number;
  snapshot: ChatMessageSubmissionSnapshot;
  listeners: Set<() => void>;
  mountedAdapters: Set<MountedChatComposerCallbacks>;
}

const EMPTY_SNAPSHOT: ChatMessageSubmissionSnapshot = {
  pendingSubmission: null,
  uploadProgress: null,
  completedSubmissionId: 0,
};

const records = new Map<string, ChatSubmissionRecord>();
let sessionSubscriptionInitialized = false;
let lastObservedScope = "";

function recordKey(scope: string, chatId: string): string {
  return `${scope}\0${chatId}`;
}

function createSnapshot(record: ChatSubmissionRecord): ChatMessageSubmissionSnapshot {
  if (!record.entry && record.completedSubmissionId === 0) {
    return EMPTY_SNAPSHOT;
  }
  return {
    pendingSubmission: record.entry
      ? {
          status: record.entry.status,
          message: record.entry.message,
          attachments: record.entry.attachments,
          error: record.entry.error,
        }
      : null,
    uploadProgress: record.entry?.uploadProgress ?? null,
    completedSubmissionId: record.completedSubmissionId,
  };
}

function notifyRecord(record: ChatSubmissionRecord): void {
  record.snapshot = createSnapshot(record);
  for (const listener of record.listeners) {
    listener();
  }
}

function pruneIfIdle(key: string, record: ChatSubmissionRecord): void {
  if (!record.entry && record.listeners.size === 0 && record.mountedAdapters.size === 0) {
    records.delete(key);
  }
}

function abortAndClearRecordsForMismatch(currentScope: string, clearAll: boolean): void {
  for (const [key, record] of Array.from(records.entries())) {
    if (!clearAll && record.scope === currentScope) {
      continue;
    }
    const controller = record.entry?.controller;
    record.entry = null;
    if (controller && !controller.signal.aborted) {
      controller.abort();
    }
    notifyRecord(record);
    pruneIfIdle(key, record);
  }
}

function ensureSessionSubscription(): void {
  if (sessionSubscriptionInitialized) {
    return;
  }
  sessionSubscriptionInitialized = true;
  lastObservedScope = getClientStorageScope();
  subscribeClientSession(() => {
    const session = getClientSession();
    const currentScope = getClientStorageScope();
    const loggedOut = session.enabled && !session.authenticated;
    if (loggedOut || currentScope !== lastObservedScope) {
      lastObservedScope = currentScope;
      abortAndClearRecordsForMismatch(currentScope, loggedOut);
    }
  });
}

function getOrCreateRecord(scope: string, chatId: string): { key: string; record: ChatSubmissionRecord } {
  ensureSessionSubscription();
  const key = recordKey(scope, chatId);
  let record = records.get(key);
  if (!record) {
    record = {
      scope,
      chatId,
      entry: null,
      completedSubmissionId: 0,
      snapshot: EMPTY_SNAPSHOT,
      listeners: new Set(),
      mountedAdapters: new Set(),
    };
    records.set(key, record);
  }
  return { key, record };
}

function deliverChatSnapshot(
  record: ChatSubmissionRecord,
  chat: Chat,
  onUnmountedChatSnapshot?: (chat: Chat) => void,
): void {
  if (record.mountedAdapters.size > 0) {
    for (const adapter of record.mountedAdapters) {
      adapter.onChatSnapshot(chat);
    }
    return;
  }
  onUnmountedChatSnapshot?.(chat);
}

export function getChatMessageSubmissionSnapshot(chatId: string): ChatMessageSubmissionSnapshot {
  ensureSessionSubscription();
  const key = recordKey(getClientStorageScope(), chatId);
  return records.get(key)?.snapshot ?? EMPTY_SNAPSHOT;
}

export function subscribeChatMessageSubmission(
  chatId: string,
  listener: () => void,
): () => void {
  const scope = getClientStorageScope();
  const { key, record } = getOrCreateRecord(scope, chatId);
  record.listeners.add(listener);
  return () => {
    record.listeners.delete(listener);
    pruneIfIdle(key, record);
  };
}

export function registerMountedChatComposer(
  chatId: string,
  callbacks: MountedChatComposerCallbacks,
): () => void {
  const scope = getClientStorageScope();
  const { key, record } = getOrCreateRecord(scope, chatId);
  record.mountedAdapters.add(callbacks);
  return () => {
    record.mountedAdapters.delete(callbacks);
    pruneIfIdle(key, record);
  };
}

export function cancelChatMessageSubmission(chatId: string): void {
  const key = recordKey(getClientStorageScope(), chatId);
  const record = records.get(key);
  const controller = record?.entry?.status === "submitting" ? record.entry.controller : null;
  if (controller && !controller.signal.aborted) {
    controller.abort();
  }
}

export function clearFailedChatMessageSubmission(chatId: string): void {
  const key = recordKey(getClientStorageScope(), chatId);
  const record = records.get(key);
  if (!record || record.entry?.status !== "failed") {
    return;
  }
  record.entry = null;
  notifyRecord(record);
  pruneIfIdle(key, record);
}

export function discardChatMessageSubmission(chatId: string): void {
  const key = recordKey(getClientStorageScope(), chatId);
  const record = records.get(key);
  if (!record) {
    return;
  }
  const controller = record.entry?.controller;
  record.entry = null;
  if (controller && !controller.signal.aborted) {
    controller.abort();
  }
  notifyRecord(record);
  pruneIfIdle(key, record);
}

export async function startChatMessageSubmission({
  chatId,
  message,
  model,
  attachments,
  isActive,
  sendMessage,
  onUnmountedChatSnapshot,
  onBackgroundFailure,
}: StartChatMessageSubmissionOptions): Promise<boolean | void> {
  const scope = getClientStorageScope();
  const { key, record } = getOrCreateRecord(scope, chatId);
  if (record.entry?.status === "submitting") {
    return false;
  }

  const controller = new AbortController();
  const storedAttachments = stripComposerAttachmentPreviewUrls(attachments);
  const entry: ActiveOrFailedSubmission = {
    status: "submitting",
    message: message ?? "",
    attachments: storedAttachments,
    uploadProgress: null,
    error: null,
    controller,
  };
  record.entry = entry;
  notifyRecord(record);

  const isStillCurrent = (): boolean => (
    record.entry === entry && scope === getClientStorageScope()
  );

  try {
    if (model) {
      const updatedChat = await apiRequest<Chat>(`/api/chats/${chatId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model }),
        action: "Update chat model",
        fallbackMessage: "Failed to update chat model",
      });
      if (scope === getClientStorageScope()) {
        deliverChatSnapshot(record, updatedChat, onUnmountedChatSnapshot);
      }
    }

    if (!message && attachments.length === 0) {
      if (isStillCurrent()) {
        record.entry = null;
        record.completedSubmissionId += 1;
        notifyRecord(record);
        pruneIfIdle(key, record);
      }
      return;
    }

    let uploadedAttachments: MessageAttachment[] = [];
    if (attachments.length > 0) {
      try {
        uploadedAttachments = await uploadComposerAttachments(
          `/api/chats/${encodeURIComponent(chatId)}`,
          attachments,
          {
            signal: controller.signal,
            onProgress: (progress) => {
              if (!controller.signal.aborted && isStillCurrent()) {
                entry.uploadProgress = progress;
                notifyRecord(record);
              }
            },
          },
        );
      } catch (error) {
        if (controller.signal.aborted || isAbortError(error)) {
          if (record.entry === entry) {
            record.entry = null;
            notifyRecord(record);
            pruneIfIdle(key, record);
          }
          return false;
        }
        throw error;
      } finally {
        if (isStillCurrent() && entry.uploadProgress !== null) {
          entry.uploadProgress = null;
          notifyRecord(record);
        }
      }
    }

    if (controller.signal.aborted || !isStillCurrent()) {
      if (record.entry === entry) {
        record.entry = null;
        notifyRecord(record);
        pruneIfIdle(key, record);
      }
      return false;
    }

    if (sendMessage) {
      const nextChat = await sendMessage({
        message: message ?? undefined,
        attachments: uploadedAttachments,
      });
      if (scope === getClientStorageScope()) {
        clearStoredConversationComposerDraft(`chat:${chatId}`);
        deliverChatSnapshot(record, nextChat, onUnmountedChatSnapshot);
      }
    } else {
      const data = await apiRequest<{ chat?: Chat }>(`/api/chats/${chatId}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message,
          attachments: uploadedAttachments,
          clientId: getClankyClientId(),
        }),
        action: "Send chat message",
        fallbackMessage: "Failed to send chat message",
      });
      if (scope === getClientStorageScope()) {
        clearStoredConversationComposerDraft(`chat:${chatId}`);
        if (data.chat) {
          deliverChatSnapshot(record, data.chat, onUnmountedChatSnapshot);
        } else if (record.mountedAdapters.size > 0) {
          for (const adapter of record.mountedAdapters) {
            if (adapter.isActive()) {
              void adapter.refreshChat();
            } else {
              adapter.markChatStarting();
            }
          }
        } else if (!isActive) {
          // Realtime updates synchronize the chat list when no detail view is mounted.
        }
      }
    }

    if (record.entry === entry) {
      record.entry = null;
      record.completedSubmissionId += 1;
      notifyRecord(record);
      pruneIfIdle(key, record);
    }
    return;
  } catch (error) {
    if (controller.signal.aborted || isAbortError(error)) {
      if (record.entry === entry) {
        record.entry = null;
        notifyRecord(record);
        pruneIfIdle(key, record);
      }
      return false;
    }

    const errorMessage = error instanceof Error ? error.message : String(error);
    if (isStillCurrent()) {
      if (message !== null || attachments.length > 0) {
        entry.status = "failed";
        entry.uploadProgress = null;
        entry.controller = null;
        entry.error = errorMessage;
        notifyRecord(record);
      } else {
        record.entry = null;
        notifyRecord(record);
        pruneIfIdle(key, record);
      }
      if (record.mountedAdapters.size === 0) {
        onBackgroundFailure?.(errorMessage);
      }
    }
    throw error;
  }
}

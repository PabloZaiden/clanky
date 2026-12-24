import { clientScopedStorageKey, getClientStorageScope } from "@/platform/web/client-session";
import { getDemoStorage } from "@/client-sdk/demo/storage";
import {
  isBlobMessageAttachment,
  type MessageAttachment,
} from "@/shared/message-attachments";
import { createLogger } from "@pablozaiden/webapp/web";
import { decodeCollaborationResourceReference } from "../shared/collaboration-reference";
import type { Chat } from "@/shared/chat";
import { isQuestionOpen } from "@/shared/harness-questions";

const log = createLogger("conversationComposerDrafts");

const CONVERSATION_COMPOSER_DRAFT_STORAGE_PREFIX = "clanky.conversationComposerDraft.v1.";
const CONVERSATION_COMPOSER_DRAFT_VERSION = 1 as const;
const CONVERSATION_COMPOSER_DRAFT_DEBOUNCE_MS = 400;

type DraftTimeoutHandle = number | ReturnType<typeof setTimeout>;
type DraftSetTimeout = (callback: () => void, delay: number) => DraftTimeoutHandle;
type DraftClearTimeout = (timeoutId: DraftTimeoutHandle) => void;

export interface StoredConversationComposerDraftData {
  message: string;
  attachments: MessageAttachment[];
}

export interface ConversationComposerDraftInput {
  message: string;
  attachments?: readonly MessageAttachment[];
}

interface StoredConversationComposerDraft {
  version: typeof CONVERSATION_COMPOSER_DRAFT_VERSION;
  message: string;
  attachments?: MessageAttachment[];
}

export interface ConversationComposerDraftStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface ConversationComposerDraftDependencies {
  storage?: ConversationComposerDraftStorageLike;
}

export interface ConversationComposerDraftPersistenceDependencies
  extends ConversationComposerDraftDependencies {
  setTimeout?: DraftSetTimeout;
  clearTimeout?: DraftClearTimeout;
}

export interface ConversationComposerDraftPersistence {
  schedule(draft: string | ConversationComposerDraftInput): void;
  flush(): void;
  clear(): void;
  cancel(): void;
}

function normalizeDraftInput(
  input: string | ConversationComposerDraftInput,
): StoredConversationComposerDraftData {
  if (typeof input === "string") {
    return { message: input, attachments: [] };
  }
  return {
    message: input.message,
    attachments: input.attachments ? [...input.attachments] : [],
  };
}

function resolveStorage(): Storage | null {
  if (typeof window === "undefined") {
    return null;
  }

  try {
    return getDemoStorage() ?? window.localStorage;
  } catch (error) {
    log.warn("Conversation composer draft storage is unavailable", {
      error: String(error),
    });
    return null;
  }
}

function getStorageKey(conversationId: string): string {
  return clientScopedStorageKey(`${CONVERSATION_COMPOSER_DRAFT_STORAGE_PREFIX}${encodeURIComponent(conversationId)}`);
}

const ANSWER_PREFIX = "answer-";

export function answerDraftId(chatId: string, requestId: string, index: number): string {
  // Keep the chat reference after the first colon for the shared-chat storage policy.
  return `${ANSWER_PREFIX}${encodeURIComponent(requestId)}-${index}:${chatId}`;
}

export function reconcileAnswerDrafts(chats: readonly Chat[]): void {
  if (!chats.length) return;
  const storage = resolveStorage();
  if (!storage) return;
  const prefix = CONVERSATION_COMPOSER_DRAFT_STORAGE_PREFIX + ANSWER_PREFIX;
  const saved = new Map<string, string[]>();
  try {
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key?.startsWith(prefix)) continue;
      const suffix = key.slice(key.indexOf(encodeURIComponent(":")));
      const keys = saved.get(suffix) ?? [];
      keys.push(key);
      saved.set(suffix, keys);
    }
  } catch (error) {
    log.warn("Failed to enumerate answer drafts", { error: String(error) });
    return;
  }
  if (!saved.size) return;
  for (const { config, state } of chats) {
    const keys = saved.get(clientScopedStorageKey(encodeURIComponent(`:${config.id}`)));
    if (!keys || state.harness?.integrity === "invalid") continue;
    const open = new Set<string>();
    for (const request of state.harness?.questions ?? []) {
      if (request.secretIdentifier !== undefined || !isQuestionOpen(request)) continue;
      request.questions.forEach((_, index) => open.add(getStorageKey(answerDraftId(config.id, request.requestId, index))));
    }
    for (const key of keys) {
      if (!open.has(key)) removeStoredDraft(storage, key);
    }
  }
}

function isSharedConversation(conversationId: string): boolean {
  // Composer keys prefix the resource reference with "chat:".
  return !!decodeCollaborationResourceReference(conversationId.slice(conversationId.indexOf(":") + 1));
}

function isStoredMessageAttachment(value: unknown): value is MessageAttachment {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate["id"] !== "string"
    || typeof candidate["filename"] !== "string"
    || typeof candidate["mimeType"] !== "string"
    || typeof candidate["size"] !== "number"
    || !Number.isFinite(candidate["size"])
    || candidate["size"] < 0
  ) {
    return false;
  }
  const hasBlobId = typeof candidate["blobId"] === "string" && candidate["blobId"].length > 0;
  const hasData = typeof candidate["data"] === "string";
  return hasBlobId !== hasData;
}

function isStoredConversationComposerDraft(
  value: unknown,
): value is StoredConversationComposerDraft {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  if (
    candidate["version"] !== CONVERSATION_COMPOSER_DRAFT_VERSION
    || typeof candidate["message"] !== "string"
  ) {
    return false;
  }
  if (candidate["attachments"] !== undefined) {
    if (
      !Array.isArray(candidate["attachments"])
      || !candidate["attachments"].every((attachment) => isStoredMessageAttachment(attachment))
    ) {
      return false;
    }
  }
  return true;
}

function removeStoredDraft(
  storage: ConversationComposerDraftStorageLike,
  storageKey: string,
): void {
  try {
    storage.removeItem(storageKey);
  } catch (error) {
    log.warn("Failed to clear conversation composer draft", {
      storageKey,
      error: String(error),
    });
  }
}

export function getStoredConversationComposerDraft(
  conversationId: string,
  dependencies: ConversationComposerDraftDependencies = {},
): StoredConversationComposerDraftData | null {
  if (!conversationId.trim()) {
    return null;
  }
  if (isSharedConversation(conversationId)) {
    clearStoredConversationComposerDraft(conversationId, dependencies);
    return null;
  }

  const storage = dependencies.storage ?? resolveStorage();
  if (!storage) {
    return null;
  }

  const storageKey = getStorageKey(conversationId);
  let raw: string | null;
  try {
    raw = storage.getItem(storageKey);
  } catch (error) {
    log.warn("Failed to read conversation composer draft", {
      storageKey,
      error: String(error),
    });
    return null;
  }

  if (!raw) {
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isStoredConversationComposerDraft(parsed)) {
      log.warn("Removing invalid conversation composer draft", {
        storageKey,
      });
      removeStoredDraft(storage, storageKey);
      return null;
    }

    const attachments = parsed.attachments ?? [];
    if (!parsed.message.trim() && attachments.length === 0) {
      removeStoredDraft(storage, storageKey);
      return null;
    }

    return {
      message: parsed.message,
      attachments,
    };
  } catch (error) {
    log.warn("Removing invalid conversation composer draft", {
      storageKey,
      error: String(error),
    });
    removeStoredDraft(storage, storageKey);
    return null;
  }
}

export function saveStoredConversationComposerDraft(
  conversationId: string,
  input: string | ConversationComposerDraftInput,
  dependencies: ConversationComposerDraftDependencies = {},
): void {
  if (!conversationId.trim()) {
    return;
  }
  if (isSharedConversation(conversationId)) {
    clearStoredConversationComposerDraft(conversationId, dependencies);
    return;
  }

  const storage = dependencies.storage ?? resolveStorage();
  if (!storage) {
    return;
  }

  const normalized = normalizeDraftInput(input);
  const storageKey = getStorageKey(conversationId);
  if (!normalized.message.trim() && normalized.attachments.length === 0) {
    removeStoredDraft(storage, storageKey);
    return;
  }

  const draft: StoredConversationComposerDraft = {
    version: CONVERSATION_COMPOSER_DRAFT_VERSION,
    message: normalized.message,
    ...(normalized.attachments.length > 0 ? { attachments: normalized.attachments } : {}),
  };

  try {
    storage.setItem(storageKey, JSON.stringify(draft));
  } catch (error) {
    // If inline base64 payloads exceed storage quota, fall back to preserving blob metadata and text.
    const blobOnlyAttachments = normalized.attachments.filter((attachment) => (
      isBlobMessageAttachment(attachment)
    ));
    if (
      blobOnlyAttachments.length !== normalized.attachments.length
      && (normalized.message.trim().length > 0 || blobOnlyAttachments.length > 0)
    ) {
      try {
        const fallbackDraft: StoredConversationComposerDraft = {
          version: CONVERSATION_COMPOSER_DRAFT_VERSION,
          message: normalized.message,
          ...(blobOnlyAttachments.length > 0 ? { attachments: blobOnlyAttachments } : {}),
        };
        storage.setItem(storageKey, JSON.stringify(fallbackDraft));
        return;
      } catch {
        // Fall through to warning below.
      }
    }
    log.warn("Failed to persist conversation composer draft", {
      storageKey,
      error: String(error),
    });
  }
}

export function clearStoredConversationComposerDraft(
  conversationId: string,
  dependencies: ConversationComposerDraftDependencies = {},
): void {
  if (!conversationId.trim()) {
    return;
  }

  const storage = dependencies.storage ?? resolveStorage();
  if (!storage) {
    return;
  }

  removeStoredDraft(storage, getStorageKey(conversationId));
}

export function createConversationComposerDraftPersistence(
  conversationId: string,
  dependencies: ConversationComposerDraftPersistenceDependencies = {},
): ConversationComposerDraftPersistence {
  const scheduleTimeout = dependencies.setTimeout ?? globalThis.setTimeout;
  const clearTimeout = dependencies.clearTimeout ?? globalThis.clearTimeout;
  const scope = getClientStorageScope();
  let latestDraft: StoredConversationComposerDraftData = { message: "", attachments: [] };
  let timeoutHandle: DraftTimeoutHandle | null = null;
  let dirty = false;

  function cancelScheduledWrite(): void {
    if (timeoutHandle === null) {
      return;
    }
    clearTimeout(timeoutHandle);
    timeoutHandle = null;
  }

  function flush(): void {
    cancelScheduledWrite();
    if (scope !== getClientStorageScope()) return;
    if (!dirty) {
      return;
    }

    dirty = false;
    saveStoredConversationComposerDraft(conversationId, latestDraft, dependencies);
  }

  return {
    schedule(draft: string | ConversationComposerDraftInput): void {
      latestDraft = normalizeDraftInput(draft);
      dirty = true;
      cancelScheduledWrite();
      timeoutHandle = scheduleTimeout(() => {
        timeoutHandle = null;
        flush();
      }, CONVERSATION_COMPOSER_DRAFT_DEBOUNCE_MS);
    },
    flush,
    clear(): void {
      cancelScheduledWrite();
      dirty = false;
      latestDraft = { message: "", attachments: [] };
      clearStoredConversationComposerDraft(conversationId, dependencies);
    },
    cancel: cancelScheduledWrite,
  };
}

import { clientScopedStorageKey, getClientStorageScope } from "@/platform/web/client-session";
import { getDemoStorage } from "@/client-sdk/demo/storage";
import {
  isBlobMessageAttachment,
  type MessageAttachment,
} from "@/shared/message-attachments";
import { createLogger } from "@pablozaiden/webapp/web";
import { decodeCollaborationResourceReference } from "../shared/collaboration-reference";
import type { Chat, ModelConfig } from "@/shared/chat";
import { isQuestionOpen } from "@/shared/harness-questions";

const log = createLogger("conversationComposerDrafts");

const CONVERSATION_COMPOSER_DRAFT_STORAGE_PREFIX = "clanky.conversationComposerDraft.v1.";
const SIDE_CHAT_SUBMISSIONS_STORAGE_PREFIX = "clanky.sideChatSubmissions.v1.";
const CONVERSATION_COMPOSER_DRAFT_VERSION = 1 as const;
const CONVERSATION_COMPOSER_DRAFT_DEBOUNCE_MS = 400;

export interface StoredSideChatSubmissionData {
  id: string;
  message: string;
  model?: ModelConfig;
  attachments: MessageAttachment[];
  error?: string;
}

interface StoredSideChatSubmissions {
  version: typeof CONVERSATION_COMPOSER_DRAFT_VERSION;
  items: StoredSideChatSubmissionData[];
}

export interface StoredConversationComposerDraftData {
  message: string;
  attachments: MessageAttachment[];
  pendingSubmissionId?: string;
}

export interface ConversationComposerDraftInput {
  message: string;
  attachments?: readonly MessageAttachment[];
  pendingSubmissionId?: string;
}

interface StoredConversationComposerDraft {
  version: typeof CONVERSATION_COMPOSER_DRAFT_VERSION;
  message: string;
  attachments?: MessageAttachment[];
  pendingSubmissionId?: string;
}

export interface ConversationComposerDraftPersistence {
  schedule(draft: string | ConversationComposerDraftInput): void;
  markPendingSubmission(submissionId: string, draft: string | ConversationComposerDraftInput): void;
  flush(): void;
  clear(): void;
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
    ...(input.pendingSubmissionId ? { pendingSubmissionId: input.pendingSubmissionId } : {}),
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

function getSideChatSubmissionsStorageKey(conversationId: string): string {
  return clientScopedStorageKey(`${SIDE_CHAT_SUBMISSIONS_STORAGE_PREFIX}${encodeURIComponent(conversationId)}`);
}

function isStoredModelConfig(value: unknown): value is ModelConfig {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate["providerID"] === "string"
    && candidate["providerID"].length > 0
    && typeof candidate["modelID"] === "string"
    && candidate["modelID"].length > 0
    && (candidate["variant"] === undefined || typeof candidate["variant"] === "string")
  );
}

function isStoredSideChatSubmissionData(value: unknown): value is StoredSideChatSubmissionData {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate["id"] === "string"
    && candidate["id"].length > 0
    && typeof candidate["message"] === "string"
    && Array.isArray(candidate["attachments"])
    && candidate["attachments"].every((attachment) => isStoredMessageAttachment(attachment))
    && (candidate["model"] === undefined || isStoredModelConfig(candidate["model"]))
    && (candidate["error"] === undefined || typeof candidate["error"] === "string")
  );
}

export function getStoredSideChatSubmissions(
  conversationId: string,
): StoredSideChatSubmissionData[] {
  if (!conversationId.trim() || isSharedConversation(conversationId)) {
    return [];
  }
  const storage = resolveStorage();
  if (!storage) {
    return [];
  }
  const storageKey = getSideChatSubmissionsStorageKey(conversationId);
  let raw: string | null;
  try {
    raw = storage.getItem(storageKey);
  } catch (error) {
    log.warn("Failed to read stored side chat submissions", { storageKey, error: String(error) });
    return [];
  }
  if (!raw) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      !parsed
      || typeof parsed !== "object"
      || (parsed as Record<string, unknown>)["version"] !== CONVERSATION_COMPOSER_DRAFT_VERSION
      || !Array.isArray((parsed as Record<string, unknown>)["items"])
    ) {
      removeStoredDraft(storage, storageKey);
      return [];
    }
    const items = (parsed as StoredSideChatSubmissions).items.filter(
      (item) => isStoredSideChatSubmissionData(item) && (item.message.trim().length > 0 || item.attachments.length > 0),
    );
    if (items.length === 0) {
      removeStoredDraft(storage, storageKey);
    }
    return items;
  } catch (error) {
    log.warn("Removing invalid stored side chat submissions", { storageKey, error: String(error) });
    removeStoredDraft(storage, storageKey);
    return [];
  }
}

export function saveStoredSideChatSubmissions(
  conversationId: string,
  entries: readonly StoredSideChatSubmissionData[],
): void {
  if (!conversationId.trim() || isSharedConversation(conversationId)) {
    return;
  }
  const storage = resolveStorage();
  if (!storage) {
    return;
  }
  const storageKey = getSideChatSubmissionsStorageKey(conversationId);
  const validEntries = entries.filter(
    (item) => item.message.trim().length > 0 || item.attachments.length > 0,
  );
  if (validEntries.length === 0) {
    removeStoredDraft(storage, storageKey);
    return;
  }
  const payload: StoredSideChatSubmissions = {
    version: CONVERSATION_COMPOSER_DRAFT_VERSION,
    items: validEntries,
  };
  try {
    storage.setItem(storageKey, JSON.stringify(payload));
  } catch (error) {
    const blobOnlyItems = validEntries
      .map((item) => ({
        ...item,
        attachments: item.attachments.filter((attachment) => isBlobMessageAttachment(attachment)),
      }))
      .filter((item) => item.message.trim().length > 0 || item.attachments.length > 0);
    if (blobOnlyItems.length > 0) {
      try {
        storage.setItem(storageKey, JSON.stringify({
          version: CONVERSATION_COMPOSER_DRAFT_VERSION,
          items: blobOnlyItems,
        } satisfies StoredSideChatSubmissions));
        return;
      } catch {
        // Fall through to warning below.
      }
    }
    log.warn("Failed to persist side chat submissions", { storageKey, error: String(error) });
  }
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
  if (
    candidate["pendingSubmissionId"] !== undefined
    && (typeof candidate["pendingSubmissionId"] !== "string" || candidate["pendingSubmissionId"].length === 0)
  ) {
    return false;
  }
  return true;
}

function removeStoredDraft(storage: Storage, storageKey: string): void {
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
): StoredConversationComposerDraftData | null {
  if (!conversationId.trim()) {
    return null;
  }
  if (isSharedConversation(conversationId)) {
    clearStoredConversationComposerDraft(conversationId);
    return null;
  }

  const storage = resolveStorage();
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
      ...(parsed.pendingSubmissionId ? { pendingSubmissionId: parsed.pendingSubmissionId } : {}),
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
): void {
  if (!conversationId.trim()) {
    return;
  }
  if (isSharedConversation(conversationId)) {
    clearStoredConversationComposerDraft(conversationId);
    return;
  }

  const storage = resolveStorage();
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
    ...(normalized.pendingSubmissionId ? { pendingSubmissionId: normalized.pendingSubmissionId } : {}),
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
          ...(normalized.pendingSubmissionId ? { pendingSubmissionId: normalized.pendingSubmissionId } : {}),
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

export function clearStoredConversationComposerDraft(conversationId: string): void {
  if (!conversationId.trim()) {
    return;
  }

  const storage = resolveStorage();
  if (!storage) {
    return;
  }

  removeStoredDraft(storage, getStorageKey(conversationId));
}

export function clearStoredConversationComposerDraftIfPendingSubmission(
  conversationId: string,
  submissionId: string,
): boolean {
  if (!conversationId.trim() || !submissionId) {
    return false;
  }
  const stored = getStoredConversationComposerDraft(conversationId);
  if (stored?.pendingSubmissionId !== submissionId) {
    return false;
  }
  clearStoredConversationComposerDraft(conversationId);
  return true;
}

export function createConversationComposerDraftPersistence(
  conversationId: string,
): ConversationComposerDraftPersistence {
  const scope = getClientStorageScope();
  let latestDraft: StoredConversationComposerDraftData = { message: "", attachments: [] };
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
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
    saveStoredConversationComposerDraft(conversationId, latestDraft);
  }

  return {
    schedule(draft: string | ConversationComposerDraftInput): void {
      latestDraft = normalizeDraftInput(draft);
      dirty = true;
      cancelScheduledWrite();
      timeoutHandle = setTimeout(() => {
        timeoutHandle = null;
        flush();
      }, CONVERSATION_COMPOSER_DRAFT_DEBOUNCE_MS);
    },
    markPendingSubmission(submissionId: string, draft: string | ConversationComposerDraftInput): void {
      cancelScheduledWrite();
      dirty = false;
      if (scope !== getClientStorageScope()) return;
      latestDraft = {
        ...normalizeDraftInput(draft),
        pendingSubmissionId: submissionId,
      };
      saveStoredConversationComposerDraft(conversationId, latestDraft);
    },
    flush,
    clear(): void {
      cancelScheduledWrite();
      dirty = false;
      latestDraft = { message: "", attachments: [] };
      clearStoredConversationComposerDraft(conversationId);
    },
  };
}

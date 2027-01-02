import {
  hasAcceptedChatSubmission,
  type Chat,
  type ChatSnapshot,
  type ComposerAttachment,
  type MessageAttachment,
  type ModelConfig,
  type PersistedMessage,
} from "@/shared";
import {
  getClientSession,
  getClientStorageScope,
  subscribeClientSession,
} from "@/platform/web/client-session";
import { clankyClientRuntime } from "@/platform/web/runtime";
import type { ConversationComposerPendingSubmission } from "../components/conversation-composer/types";
import type { ChatSendMessageHandler } from "../components/chat-details/types";
import { apiRequest } from "./api-client";
import { getClankyClientId } from "./clanky-client-id";
import {
  clearStoredConversationComposerDraftIfPendingSubmission,
  getStoredConversationComposerDraft,
  saveStoredConversationComposerDraft,
} from "./conversation-composer-drafts";
import {
  stripComposerAttachmentPreviewUrls,
  uploadComposerAttachments,
  type AttachmentUploadProgress,
} from "./image-attachments";
import {
  isAbortError,
  isTransientTransportError,
  SNAPSHOT_REQUEST_TIMEOUT_MS,
} from "./request-lifecycle";

export interface ChatMessageSubmissionSnapshot {
  readonly pendingSubmission: ConversationComposerPendingSubmission | null;
  readonly uploadProgress: AttachmentUploadProgress | null;
  readonly completedSubmissionId: number;
  readonly acceptedSubmissionId: string | null;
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
  submissionId?: string;
  draft?: boolean;
  isActive: boolean;
  sendMessage?: ChatSendMessageHandler;
  onUnmountedChatSnapshot?: (chat: Chat) => void;
  onBackgroundFailure?: (error: string) => void;
}

export interface ChatMessageSubmissionDeletionHandle {
  discard: () => void;
  restore: () => void;
}

interface ActiveOrFailedSubmission {
  scope: string;
  status: "submitting" | "failed";
  message: string;
  attachments: ComposerAttachment[];
  submissionId: string | null;
  uploadProgress: AttachmentUploadProgress | null;
  error: string | null;
  controller: AbortController | null;
  messageRequestStarted?: boolean;
  reconciled?: boolean;
  wakeReconcile?: () => void;
  resolveReconcile?: () => void;
}

interface ChatSubmissionRecord {
  chatId: string;
  entry: ActiveOrFailedSubmission | null;
  completedSubmissionId: number;
  acceptedSubmissionId: string | null;
  version: number;
  pendingDeletions: number;
  snapshot: ChatMessageSubmissionSnapshot;
  listeners: Set<() => void>;
  mountedAdapters: Set<MountedChatComposerCallbacks>;
}

const EMPTY_SNAPSHOT: ChatMessageSubmissionSnapshot = {
  pendingSubmission: null,
  uploadProgress: null,
  completedSubmissionId: 0,
  acceptedSubmissionId: null,
};

const RECONCILE_TRANSIENT_BACKOFF_MS = [350, 800] as const;
const RECONCILE_CONFIRM_DELAY_MS = 250;
const RECONCILE_STARTING_POLL_MS = 500;
const RECONCILE_STARTING_MAX_MS = 120_000;

const records = new Map<string, ChatSubmissionRecord>();
let lastObservedScope = "";

function getSubmissionSessionScope(): string {
  const runtime = clankyClientRuntime.getSnapshot();
  const session = getClientSession();
  const ready = runtime.ready && (!session.enabled || (session.ready && session.authenticated));
  if (!ready) {
    return "";
  }
  const scope = session.enabled ? getClientStorageScope() : runtime.scope;
  return `${runtime.generation}:${session.generation}:${scope}`;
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
          submissionId: record.entry.submissionId,
        }
      : null,
    uploadProgress: record.entry?.uploadProgress ?? null,
    completedSubmissionId: record.completedSubmissionId,
    acceptedSubmissionId: record.acceptedSubmissionId,
  };
}

function notifyRecord(record: ChatSubmissionRecord): void {
  record.snapshot = createSnapshot(record);
  for (const listener of record.listeners) {
    listener();
  }
}

function pruneIfIdle(chatId: string, record: ChatSubmissionRecord): void {
  if (
    !record.entry
    && record.pendingDeletions === 0
    && record.listeners.size === 0
    && record.mountedAdapters.size === 0
  ) {
    records.delete(chatId);
  }
}

function abortAndClearRecordsForMismatch(currentScope: string): void {
  for (const [chatId, record] of Array.from(records.entries())) {
    let changed = false;
    if (record.entry && (currentScope === "" || record.entry.scope !== currentScope)) {
      const controller = record.entry.controller;
      record.entry = null;
      record.version += 1;
      if (controller && !controller.signal.aborted) {
        controller.abort();
      }
      changed = true;
    } else if (record.pendingDeletions > 0) {
      record.version += 1;
    }
    if (record.completedSubmissionId !== 0 || record.acceptedSubmissionId !== null) {
      record.completedSubmissionId = 0;
      record.acceptedSubmissionId = null;
      changed = true;
    }
    if (changed) {
      notifyRecord(record);
    }
    pruneIfIdle(chatId, record);
  }
}

function syncSubmissionSessionScope(): void {
  const currentScope = getSubmissionSessionScope();
  if (currentScope === lastObservedScope) {
    return;
  }
  lastObservedScope = currentScope;
  abortAndClearRecordsForMismatch(currentScope);
}

clankyClientRuntime.subscribe(syncSubmissionSessionScope);
subscribeClientSession(syncSubmissionSessionScope);
lastObservedScope = getSubmissionSessionScope();

function getOrCreateRecord(chatId: string): ChatSubmissionRecord {
  let record = records.get(chatId);
  if (!record) {
    record = {
      chatId,
      entry: null,
      completedSubmissionId: 0,
      acceptedSubmissionId: null,
      version: 0,
      pendingDeletions: 0,
      snapshot: EMPTY_SNAPSHOT,
      listeners: new Set(),
      mountedAdapters: new Set(),
    };
    records.set(chatId, record);
  }
  return record;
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
  const currentScope = getSubmissionSessionScope();
  if (!currentScope) {
    return EMPTY_SNAPSHOT;
  }
  const record = records.get(chatId);
  if (!record) {
    return EMPTY_SNAPSHOT;
  }
  if (record.entry && record.entry.scope !== currentScope) {
    return EMPTY_SNAPSHOT;
  }
  return record.snapshot;
}

export function subscribeChatMessageSubmission(
  chatId: string,
  listener: () => void,
): () => void {
  const record = getOrCreateRecord(chatId);
  record.listeners.add(listener);
  return () => {
    record.listeners.delete(listener);
    pruneIfIdle(chatId, record);
  };
}

export function registerMountedChatComposer(
  chatId: string,
  callbacks: MountedChatComposerCallbacks,
): () => void {
  const record = getOrCreateRecord(chatId);
  record.mountedAdapters.add(callbacks);
  return () => {
    record.mountedAdapters.delete(callbacks);
    pruneIfIdle(chatId, record);
  };
}

export function cancelChatMessageSubmission(chatId: string): void {
  const record = records.get(chatId);
  const controller = record?.entry?.status === "submitting" ? record.entry.controller : null;
  if (controller && !controller.signal.aborted) {
    controller.abort();
  }
}

export function clearFailedChatMessageSubmission(chatId: string): void {
  const record = records.get(chatId);
  if (!record) {
    return;
  }
  record.version += 1;
  if (record.entry?.status !== "failed") {
    return;
  }
  record.entry = null;
  notifyRecord(record);
  pruneIfIdle(chatId, record);
}

export function discardChatMessageSubmission(chatId: string): void {
  const record = records.get(chatId);
  if (!record) {
    return;
  }
  const controller = record.entry?.controller;
  record.entry = null;
  record.version += 1;
  if (controller && !controller.signal.aborted) {
    controller.abort();
  }
  notifyRecord(record);
  pruneIfIdle(chatId, record);
}

export function reconcileChatMessageSubmission(
  chatId: string,
  chat: Pick<Chat, "state">,
  transcriptMessages?: readonly Pick<PersistedMessage, "role" | "submissionIds">[],
): boolean {
  syncSubmissionSessionScope();
  const currentScope = getSubmissionSessionScope();
  if (!currentScope) {
    return false;
  }

  const record = records.get(chatId);
  if (
    record?.entry
    && record.entry.scope === currentScope
    && record.entry.submissionId
    && hasAcceptedChatSubmission(chat, record.entry.submissionId, transcriptMessages)
  ) {
    const acceptedId = record.entry.submissionId;
    const entry = record.entry;
    entry.reconciled = true;
    const controller = entry.controller;
    clearStoredConversationComposerDraftIfPendingSubmission(`chat:${chatId}`, acceptedId);
    record.entry = null;
    record.acceptedSubmissionId = acceptedId;
    record.version += 1;
    record.completedSubmissionId += 1;
    entry.wakeReconcile?.();
    entry.resolveReconcile?.();
    // Only abort pre-send work (model update / attachment upload). Once the message
    // request has started, let it complete cleanly so federated/delegated servers are
    // not cancelled mid-flight while the composer clears and unlocks immediately.
    if (!entry.messageRequestStarted && controller && !controller.signal.aborted) {
      controller.abort();
    }
    notifyRecord(record);
    pruneIfIdle(chatId, record);
    return true;
  }

  const draftId = `chat:${chatId}`;
  const stored = getStoredConversationComposerDraft(draftId);
  if (
    stored?.pendingSubmissionId
    && hasAcceptedChatSubmission(chat, stored.pendingSubmissionId, transcriptMessages)
  ) {
    const acceptedId = stored.pendingSubmissionId;
    clearStoredConversationComposerDraftIfPendingSubmission(draftId, acceptedId);
    const activeRecord = records.get(chatId);
    if (activeRecord) {
      activeRecord.acceptedSubmissionId = acceptedId;
      activeRecord.version += 1;
      activeRecord.completedSubmissionId += 1;
      notifyRecord(activeRecord);
      pruneIfIdle(chatId, activeRecord);
    }
    return true;
  }

  return false;
}

function isHiddenOrOffline(): boolean {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    return true;
  }
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return true;
  }
  return false;
}

function waitForForegroundAndOnline(
  entry: ActiveOrFailedSubmission,
  signal: AbortSignal,
): Promise<void> {
  if (!isHiddenOrOffline() || signal.aborted || entry.reconciled) {
    return Promise.resolve();
  }
  if (typeof document === "undefined" || typeof window === "undefined") {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const finish = (): void => {
      document.removeEventListener("visibilitychange", onUpdate);
      window.removeEventListener("online", onUpdate);
      window.removeEventListener("focus", onUpdate);
      signal.removeEventListener("abort", finish);
      if (entry.wakeReconcile === finish) {
        entry.wakeReconcile = undefined;
      }
      resolve();
    };
    const onUpdate = (): void => {
      if (!isHiddenOrOffline() || signal.aborted || entry.reconciled) {
        finish();
      }
    };
    entry.wakeReconcile = finish;
    document.addEventListener("visibilitychange", onUpdate);
    window.addEventListener("online", onUpdate);
    window.addEventListener("focus", onUpdate);
    signal.addEventListener("abort", finish, { once: true });
    onUpdate();
  });
}

function waitInterruptibleDelay(
  ms: number,
  entry: ActiveOrFailedSubmission,
  signal: AbortSignal,
): Promise<void> {
  if (ms <= 0 || signal.aborted || entry.reconciled) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      if (entry.wakeReconcile === finish) {
        entry.wakeReconcile = undefined;
      }
      resolve();
    };
    const timer = setTimeout(finish, ms);
    entry.wakeReconcile = finish;
    signal.addEventListener("abort", finish, { once: true });
  });
}

async function probeAcceptedSubmission(
  chatId: string,
  submissionId: string,
  entry: ActiveOrFailedSubmission,
  signal: AbortSignal,
  isStillCurrent: () => boolean,
): Promise<{ accepted: true; snapshot: ChatSnapshot } | { accepted: false }> {
  let cleanMissCount = 0;
  let transientAttempt = 0;
  let startingObservedAt: number | null = null;

  while (isStillCurrent() && !entry.reconciled) {
    await waitForForegroundAndOnline(entry, signal);
    if (!isStillCurrent() || entry.reconciled) {
      return { accepted: false };
    }

    const probeController = new AbortController();
    const onCallerAbort = () => probeController.abort(signal.reason);
    const onReconcile = () => probeController.abort(new DOMException("Submission reconciled.", "AbortError"));
    const timeoutHandle = setTimeout(() => {
      probeController.abort(new DOMException("The request timed out.", "TimeoutError"));
    }, SNAPSHOT_REQUEST_TIMEOUT_MS);
    entry.wakeReconcile = onReconcile;
    signal.addEventListener("abort", onCallerAbort, { once: true });

    try {
      const snapshot = await apiRequest<ChatSnapshot>(
        `/api/chats/${encodeURIComponent(chatId)}/snapshot`,
        {
          signal: probeController.signal,
          action: "Verify chat message delivery",
          fallbackMessage: "Failed to verify chat message delivery",
        },
      );
      if (!isStillCurrent() || entry.reconciled) {
        return { accepted: false };
      }
      if (hasAcceptedChatSubmission(snapshot, submissionId, snapshot.transcript.messages)) {
        return { accepted: true, snapshot };
      }
      if (snapshot.state.status === "starting") {
        // Server dispatch is still preparing/connecting and has neither admitted nor failed yet.
        startingObservedAt ??= Date.now();
        if (Date.now() - startingObservedAt < RECONCILE_STARTING_MAX_MS) {
          cleanMissCount = 0;
          await waitInterruptibleDelay(RECONCILE_STARTING_POLL_MS, entry, signal);
          continue;
        }
      }
      cleanMissCount += 1;
      if (cleanMissCount >= 2) {
        return { accepted: false };
      }
      await waitInterruptibleDelay(RECONCILE_CONFIRM_DELAY_MS, entry, signal);
    } catch (probeError) {
      if (!isStillCurrent() || entry.reconciled) {
        return { accepted: false };
      }
      if (!isTransientTransportError(probeError, signal)) {
        return { accepted: false };
      }
      if (isHiddenOrOffline()) {
        // App went back to background or lost connectivity while probing; wait again.
        continue;
      }
      const backoffMs = RECONCILE_TRANSIENT_BACKOFF_MS[transientAttempt];
      if (backoffMs === undefined) {
        return { accepted: false };
      }
      transientAttempt += 1;
      await waitInterruptibleDelay(backoffMs, entry, signal);
    } finally {
      clearTimeout(timeoutHandle);
      if (entry.wakeReconcile === onReconcile) {
        entry.wakeReconcile = undefined;
      }
      signal.removeEventListener("abort", onCallerAbort);
    }
  }

  return { accepted: false };
}

export function prepareChatMessageSubmissionDeletion(
  chatId: string,
): ChatMessageSubmissionDeletionHandle {
  syncSubmissionSessionScope();
  const scope = getSubmissionSessionScope();
  const record = records.get(chatId);
  if (!scope || !record || !record.entry || record.entry.scope !== scope) {
    return {
      discard: () => {
        discardChatMessageSubmission(chatId);
      },
      restore: () => {},
    };
  }

  const backup = {
    scope,
    message: record.entry.message,
    attachments: record.entry.attachments,
    submissionId: record.entry.submissionId,
    error: record.entry.status === "failed" ? record.entry.error : null,
  };
  const controller = record.entry.controller;
  record.pendingDeletions += 1;
  record.entry = null;
  record.version += 1;
  const suspendedVersion = record.version;
  if (controller && !controller.signal.aborted) {
    controller.abort();
  }
  notifyRecord(record);

  let settled = false;
  return {
    discard: () => {
      if (settled) {
        return;
      }
      settled = true;
      record.pendingDeletions = Math.max(0, record.pendingDeletions - 1);
      if (scope === getSubmissionSessionScope() && records.get(chatId) === record) {
        discardChatMessageSubmission(chatId);
      } else {
        pruneIfIdle(chatId, record);
      }
    },
    restore: () => {
      if (settled) {
        return;
      }
      settled = true;
      record.pendingDeletions = Math.max(0, record.pendingDeletions - 1);
      if (
        scope === getSubmissionSessionScope()
        && records.get(chatId) === record
        && record.entry === null
        && record.version === suspendedVersion
      ) {
        record.entry = {
          scope,
          status: "failed",
          message: backup.message,
          attachments: backup.attachments,
          submissionId: backup.submissionId,
          uploadProgress: null,
          error: backup.error,
          controller: null,
        };
        record.version += 1;
        notifyRecord(record);
        return;
      }
      pruneIfIdle(chatId, record);
    },
  };
}

const RECONCILED_SENTINEL = Symbol("reconciled");

function raceWithReconciliation<T>(
  requestPromise: Promise<T>,
  reconciledPromise: Promise<typeof RECONCILED_SENTINEL>,
): Promise<T | typeof RECONCILED_SENTINEL> {
  // Attach a no-op rejection handler so late failures after reconciliation never become unhandled.
  void requestPromise.catch(() => {});
  return Promise.race([requestPromise, reconciledPromise]);
}

export async function startChatMessageSubmission({
  chatId,
  message,
  model,
  attachments,
  submissionId: providedSubmissionId,
  draft = false,
  isActive,
  sendMessage,
  onUnmountedChatSnapshot,
  onBackgroundFailure,
}: StartChatMessageSubmissionOptions): Promise<boolean | void> {
  syncSubmissionSessionScope();
  const scope = getSubmissionSessionScope();
  if (!scope) {
    return false;
  }
  const record = getOrCreateRecord(chatId);
  if (record.entry?.status === "submitting") {
    return false;
  }

  const hasPayload = Boolean(message) || attachments.length > 0;
  const submissionId = hasPayload ? (providedSubmissionId ?? crypto.randomUUID()) : null;
  const controller = new AbortController();
  const storedAttachments = stripComposerAttachmentPreviewUrls(attachments);
  let resolveReconcile!: () => void;
  const reconciledPromise = new Promise<typeof RECONCILED_SENTINEL>((resolve) => {
    resolveReconcile = () => resolve(RECONCILED_SENTINEL);
  });
  const entry: ActiveOrFailedSubmission = {
    scope,
    status: "submitting",
    message: message ?? "",
    attachments: storedAttachments,
    submissionId,
    uploadProgress: null,
    error: null,
    controller,
    messageRequestStarted: false,
    resolveReconcile,
  };
  record.entry = entry;
  record.version += 1;
  notifyRecord(record);

  const isStillCurrent = (): boolean => (
    !controller.signal.aborted
    && record.entry === entry
    && scope === getSubmissionSessionScope()
  );

  const clearIfEntryStillActive = (): void => {
    if (record.entry === entry) {
      record.entry = null;
      record.version += 1;
      notifyRecord(record);
      pruneIfIdle(chatId, record);
    }
  };

  let messageRequestStarted = false;

  try {
    if (model) {
      const updatedChat = await apiRequest<Chat>(`/api/chats/${chatId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model }),
        signal: controller.signal,
        action: "Update chat model",
        fallbackMessage: "Failed to update chat model",
      });
      if (!isStillCurrent()) {
        clearIfEntryStillActive();
        return false;
      }
      deliverChatSnapshot(record, updatedChat, onUnmountedChatSnapshot);
    }

    if (!hasPayload) {
      if (!isStillCurrent()) {
        clearIfEntryStillActive();
        return false;
      }
      record.entry = null;
      record.acceptedSubmissionId = null;
      record.version += 1;
      record.completedSubmissionId += 1;
      notifyRecord(record);
      pruneIfIdle(chatId, record);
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
              if (isStillCurrent()) {
                entry.uploadProgress = progress;
                notifyRecord(record);
              }
            },
          },
        );
      } catch (error) {
        if (controller.signal.aborted || isAbortError(error)) {
          clearIfEntryStillActive();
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

    if (!isStillCurrent()) {
      clearIfEntryStillActive();
      return false;
    }

    if (submissionId) {
      saveStoredConversationComposerDraft(`chat:${chatId}`, {
        message: message ?? "",
        attachments: uploadedAttachments,
        pendingSubmissionId: submissionId,
      });
    }

    messageRequestStarted = true;
    entry.messageRequestStarted = true;
    if (sendMessage) {
      const nextChat = await raceWithReconciliation(
        sendMessage({
          message: message ?? undefined,
          attachments: uploadedAttachments,
          ...(submissionId ? { submissionId } : {}),
          ...(draft ? { draft: true } : {}),
        }),
        reconciledPromise,
      );
      if (nextChat === RECONCILED_SENTINEL || entry.reconciled) {
        return;
      }
      if (!isStillCurrent()) {
        clearIfEntryStillActive();
        return false;
      }
      if (submissionId) {
        clearStoredConversationComposerDraftIfPendingSubmission(`chat:${chatId}`, submissionId);
      }
      deliverChatSnapshot(record, nextChat, onUnmountedChatSnapshot);
    } else {
      const data = await raceWithReconciliation(
        apiRequest<{ chat?: Chat }>(`/api/chats/${chatId}/messages`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            message,
            attachments: uploadedAttachments,
            clientId: getClankyClientId(),
            ...(submissionId ? { submissionId } : {}),
            ...(draft ? { draft: true } : {}),
          }),
          signal: controller.signal,
          action: draft ? "Save draft message" : "Send chat message",
          fallbackMessage: draft ? "Failed to save draft message" : "Failed to send chat message",
        }),
        reconciledPromise,
      );
      if (data === RECONCILED_SENTINEL || entry.reconciled) {
        return;
      }
      if (!isStillCurrent()) {
        clearIfEntryStillActive();
        return false;
      }
      if (submissionId) {
        clearStoredConversationComposerDraftIfPendingSubmission(`chat:${chatId}`, submissionId);
      }
      if (data.chat) {
        deliverChatSnapshot(record, data.chat, onUnmountedChatSnapshot);
      } else if (record.mountedAdapters.size > 0) {
        for (const adapter of record.mountedAdapters) {
          if (draft || adapter.isActive()) {
            void adapter.refreshChat();
          } else {
            adapter.markChatStarting();
          }
        }
      } else if (!isActive) {
        // Realtime updates synchronize the chat list when no detail view is mounted.
      }
    }

    if (entry.reconciled) {
      return;
    }
    if (!isStillCurrent()) {
      clearIfEntryStillActive();
      return false;
    }
    record.entry = null;
    record.acceptedSubmissionId = submissionId;
    record.version += 1;
    record.completedSubmissionId += 1;
    notifyRecord(record);
    pruneIfIdle(chatId, record);
    return;
  } catch (error) {
    if (entry.reconciled) {
      return;
    }
    if (controller.signal.aborted) {
      clearIfEntryStillActive();
      return false;
    }

    if (
      messageRequestStarted
      && !sendMessage
      && submissionId
      && isTransientTransportError(error, controller.signal)
      && isStillCurrent()
    ) {
      const probe = await probeAcceptedSubmission(
        chatId,
        submissionId,
        entry,
        controller.signal,
        isStillCurrent,
      );
      if (entry.reconciled) {
        return;
      }
      if (!isStillCurrent()) {
        clearIfEntryStillActive();
        return false;
      }
      if (probe.accepted) {
        clearStoredConversationComposerDraftIfPendingSubmission(`chat:${chatId}`, submissionId);
        const snapshotChat: Chat = {
          config: probe.snapshot.config,
          state: {
            ...probe.snapshot.state,
            messages: [],
            logs: [],
            toolCalls: [],
          },
        };
        deliverChatSnapshot(record, snapshotChat, onUnmountedChatSnapshot);
        for (const adapter of record.mountedAdapters) {
          void adapter.refreshChat();
        }
        record.entry = null;
        record.acceptedSubmissionId = submissionId;
        record.version += 1;
        record.completedSubmissionId += 1;
        notifyRecord(record);
        pruneIfIdle(chatId, record);
        return;
      }
    }

    if (!messageRequestStarted && isAbortError(error)) {
      clearIfEntryStillActive();
      return false;
    }

    if (!isStillCurrent()) {
      clearIfEntryStillActive();
      return false;
    }

    const normalizedError = isAbortError(error)
      ? new Error("Failed to send chat message", { cause: error })
      : error;
    const errorMessage = normalizedError instanceof Error ? normalizedError.message : String(normalizedError);
    if (message !== null || attachments.length > 0) {
      entry.status = "failed";
      entry.uploadProgress = null;
      entry.controller = null;
      entry.error = errorMessage;
      record.version += 1;
      notifyRecord(record);
    } else {
      record.entry = null;
      record.version += 1;
      notifyRecord(record);
      pruneIfIdle(chatId, record);
    }
    if (record.mountedAdapters.size === 0) {
      onBackgroundFailure?.(errorMessage);
    }
    throw normalizedError;
  }
}

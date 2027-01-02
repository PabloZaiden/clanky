import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import {
  getMessageAttachmentKind,
  isBlobMessageAttachment,
  isInlineMessageAttachment,
  isRestoredComposerAttachment,
  type ComposerAttachment,
  type MessageAttachment,
} from "@/shared";
import type { ImageAttachmentControlHandle } from "../ImageAttachmentControl";
import {
  isModelEnabled,
  makeModelKey,
  parseModelKey,
} from "../ModelSelector";
import { getLayoutViewportHeight, isVisualViewportReduced, useVisualViewport } from "@pablozaiden/webapp/web";
import { useAvailableModels } from "../../hooks/useAvailableModels";
import { useDraftFlush } from "../../hooks/useDraftFlush";
import {
  createRestoredComposerAttachments,
  hydrateComposerAttachments,
  loadChatAttachmentBlobPreview,
  MAX_RESTORED_PREVIEW_CONCURRENCY,
  MAX_RESTORED_PREVIEW_IMAGE_BYTES,
  MAX_RESTORED_PREVIEW_TOTAL_BYTES,
  MESSAGE_ATTACHMENT_LIMIT,
  stripComposerAttachmentPreviewUrls,
} from "../../lib/image-attachments";
import {
  createConversationComposerDraftPersistence,
  getStoredConversationComposerDraft,
  getStoredSideChatSubmissions,
  saveStoredSideChatSubmissions,
  type StoredSideChatSubmissionData,
} from "../../lib/conversation-composer-drafts";
import { isAbortError } from "../../lib/request-lifecycle";
import type {
  ConversationComposerDraft,
  ConversationComposerProps,
} from "./types";
import type { ModelConfig } from "@/shared";

export interface SideChatSubmissionRecord {
  id: string;
  message: string;
  model: ModelConfig | null;
  attachments: ComposerAttachment[];
  status: "pending" | "failed";
  error: string | null;
}

const sideChatSubmissionStore = new Map<string, SideChatSubmissionRecord[]>();
const sideChatSubmissionListeners = new Map<string, Set<() => void>>();

function notifySideChatSubmissionListeners(draftId: string): void {
  const listeners = sideChatSubmissionListeners.get(draftId);
  if (!listeners) {
    return;
  }
  for (const listener of listeners) {
    listener();
  }
}

function toStoredSideChatSubmission(record: SideChatSubmissionRecord): StoredSideChatSubmissionData | null {
  const persistedAttachments = extractPersistableAttachments(record.attachments);
  if (record.message.trim().length === 0 && persistedAttachments.length === 0) {
    return null;
  }
  return {
    id: record.id,
    message: record.message,
    ...(record.model ? { model: record.model } : {}),
    attachments: persistedAttachments,
    ...(record.error ? { error: record.error } : {}),
  };
}

function syncSideChatSubmissionsToStorage(draftId: string, records: readonly SideChatSubmissionRecord[]): void {
  const stored = records
    .map(toStoredSideChatSubmission)
    .filter((entry): entry is StoredSideChatSubmissionData => entry !== null);
  saveStoredSideChatSubmissions(draftId, stored);
}

function loadSideChatSubmissions(draftId: string): SideChatSubmissionRecord[] {
  const inMemory = sideChatSubmissionStore.get(draftId);
  if (inMemory) {
    return inMemory;
  }
  const stored = getStoredSideChatSubmissions(draftId);
  if (stored.length === 0) {
    return [];
  }
  const hydrated: SideChatSubmissionRecord[] = stored.map((entry) => ({
    id: entry.id,
    message: entry.message,
    model: entry.model ?? null,
    attachments: createRestoredComposerAttachments(entry.attachments, { createPreviews: false }),
    status: "failed",
    error: entry.error ?? "Failed to send to side chat",
  }));
  sideChatSubmissionStore.set(draftId, hydrated);
  return hydrated;
}

function updateSideChatSubmissions(
  draftId: string,
  updater: (current: SideChatSubmissionRecord[]) => SideChatSubmissionRecord[],
): void {
  const next = updater(loadSideChatSubmissions(draftId));
  if (next.length === 0) {
    sideChatSubmissionStore.delete(draftId);
  } else {
    sideChatSubmissionStore.set(draftId, next);
  }
  syncSideChatSubmissionsToStorage(draftId, next);
  notifySideChatSubmissionListeners(draftId);
}

function subscribeSideChatSubmissions(draftId: string, listener: () => void): () => void {
  let listeners = sideChatSubmissionListeners.get(draftId);
  if (!listeners) {
    listeners = new Set();
    sideChatSubmissionListeners.set(draftId, listeners);
  }
  listeners.add(listener);
  return () => {
    const active = sideChatSubmissionListeners.get(draftId);
    if (!active) {
      return;
    }
    active.delete(listener);
    if (active.size === 0) {
      sideChatSubmissionListeners.delete(draftId);
    }
  };
}

function extractPersistableAttachments(
  items: readonly ComposerAttachment[],
): MessageAttachment[] {
  return items
    .filter(isRestoredComposerAttachment)
    .map((item) => item.existingAttachment);
}

interface PendingBlobPreviewItem {
  id: string;
  blobId: string;
  size: number;
  maxBytes: number;
}

export function useConversationComposer({
  draftId,
  currentModel,
  modelWorkspaceId,
  modelAdapter,
  modelCatalogKey,
  loadModels,
  modelEnabled = true,
  attachmentPreviewChatId,
  active,
  externallyBusy = false,
  disabled = false,
  pendingSubmission = null,
  completedSubmissionId = 0,
  acceptedSubmissionId = null,
  onDraftChange,
  voice,
  onSubmit,
  onCreateDraft,
  onSubmitAsSideChat,
  onInterrupt,
}: ConversationComposerProps) {
  const draftIdRef = useRef(draftId);
  draftIdRef.current = draftId;
  const [sideChatSubmissions, setSideChatSubmissions] = useState<SideChatSubmissionRecord[]>(
    () => loadSideChatSubmissions(draftId),
  );
  useEffect(() => {
    setSideChatSubmissions(loadSideChatSubmissions(draftId));
    return subscribeSideChatSubmissions(draftId, () => {
      setSideChatSubmissions(loadSideChatSubmissions(draftId));
    });
  }, [draftId]);

  const draftPersistence = useMemo(
    () => createConversationComposerDraftPersistence(draftId),
    [draftId],
  );
  const [initialState] = useState(() => {
    if (pendingSubmission) {
      return {
        message: pendingSubmission.message,
        attachments: stripComposerAttachmentPreviewUrls(pendingSubmission.attachments),
        submissionError: pendingSubmission.status === "failed" ? pendingSubmission.error : null,
        pendingSubmissionId: pendingSubmission.submissionId,
      };
    }
    const stored = getStoredConversationComposerDraft(draftId);
    return {
      message: stored?.message ?? "",
      attachments: createRestoredComposerAttachments(stored?.attachments ?? [], { createPreviews: false }),
      submissionError: null,
      pendingSubmissionId: stored?.pendingSubmissionId ?? null,
    };
  });
  const [message, setMessageState] = useState(initialState.message);
  const [selectedModel, setSelectedModel] = useState("");
  const [attachments, setAttachmentsState] = useState<ComposerAttachment[]>(
    initialState.attachments,
  );
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [submissionError, setSubmissionError] = useState<string | null>(initialState.submissionError);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const mountedRef = useRef(true);
  const lastCompletedSubmissionIdRef = useRef(completedSubmissionId);
  const pendingSubmissionIdRef = useRef<string | null>(initialState.pendingSubmissionId);
  const attachmentControlRef = useRef<ImageAttachmentControlHandle>(null);
  const composerFormRef = useRef<HTMLFormElement>(null);
  const composerTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const messageRef = useRef(message);
  const attachmentsRef = useRef(attachments);
  const isBusyRef = useRef(false);
  const previewAbortControllerRef = useRef<AbortController | null>(null);
  const previewAttemptedIdsRef = useRef<Set<string>>(new Set());
  const previewPendingQueueRef = useRef<PendingBlobPreviewItem[]>([]);
  const previewActiveCountRef = useRef(0);
  const previewInFlightBytesRef = useRef(0);
  const revokedHydratedPreviewUrlsRef = useRef<Set<string>>(new Set());
  const visualViewport = useVisualViewport(true);
  const layoutHeight = getLayoutViewportHeight();
  const isKeyboardVisible = isVisualViewportReduced(visualViewport, layoutHeight);
  const { models, modelsLoading } = useAvailableModels({
    workspaceId: modelEnabled ? (modelCatalogKey ?? modelWorkspaceId) : undefined,
    adapter: modelAdapter,
    request: loadModels,
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (pendingSubmission?.status === "failed" && pendingSubmission.error) {
      setSubmissionError(pendingSubmission.error);
    }
  }, [pendingSubmission?.status, pendingSubmission?.error]);

  useEffect(() => {
    if (completedSubmissionId === lastCompletedSubmissionIdRef.current) {
      return;
    }
    lastCompletedSubmissionIdRef.current = completedSubmissionId;
    if (
      acceptedSubmissionId !== null
      && pendingSubmissionIdRef.current !== acceptedSubmissionId
    ) {
      return;
    }
    pendingSubmissionIdRef.current = null;
    draftPersistence.clear();
    messageRef.current = "";
    attachmentsRef.current = [];
    setMessageState("");
    if (!active) {
      setSelectedModel("");
    }
    setAttachmentsState([]);
    setAttachmentError(null);
    setSubmissionError(null);
  }, [acceptedSubmissionId, active, completedSubmissionId, draftPersistence]);

  const setMessage = useCallback((nextMessage: string): void => {
    const hadPendingSubmission = pendingSubmissionIdRef.current !== null;
    pendingSubmissionIdRef.current = null;
    messageRef.current = nextMessage;
    setMessageState(nextMessage);
    setSubmissionError(null);
    onDraftChange?.();
    draftPersistence.schedule({
      message: nextMessage,
      attachments: extractPersistableAttachments(attachmentsRef.current),
    });
    if (hadPendingSubmission) {
      draftPersistence.flush();
    }
  }, [draftPersistence, onDraftChange]);

  const setAttachments = useCallback((
    update: ComposerAttachment[] | ((current: ComposerAttachment[]) => ComposerAttachment[]),
  ): void => {
    const hadPendingSubmission = pendingSubmissionIdRef.current !== null;
    pendingSubmissionIdRef.current = null;
    onDraftChange?.();
    setAttachmentsState((current) => {
      const next = typeof update === "function" ? update(current) : update;
      attachmentsRef.current = next;
      draftPersistence.schedule({
        message: messageRef.current,
        attachments: extractPersistableAttachments(next),
      });
      if (hadPendingSubmission) {
        draftPersistence.flush();
      }
      return next;
    });
  }, [draftPersistence, onDraftChange]);

  messageRef.current = message;
  attachmentsRef.current = attachments;
  const isVoiceActive = voice.status !== "idle";
  isBusyRef.current = isSubmitting || externallyBusy || disabled || isVoiceActive;

  const hasDraft = useCallback((): boolean => (
    messageRef.current.trim().length > 0 || attachmentsRef.current.length > 0
  ), []);

  const isBusy = useCallback((): boolean => isBusyRef.current, []);

  const restoreDraft = useCallback((draft: ConversationComposerDraft): void => {
    pendingSubmissionIdRef.current = null;
    onDraftChange?.();
    messageRef.current = draft.message;
    attachmentsRef.current = draft.attachments;
    setMessageState(draft.message);
    draftPersistence.schedule({
      message: draft.message,
      attachments: extractPersistableAttachments(draft.attachments),
    });
    draftPersistence.flush();
    setAttachmentsState(draft.attachments);
    setAttachmentError(null);
    setSubmissionError(null);
    requestAnimationFrame(() => {
      const textarea = composerTextareaRef.current;
      if (!textarea) {
        return;
      }
      textarea.focus();
      const end = textarea.value.length;
      textarea.setSelectionRange(end, end);
    });
  }, [draftPersistence, onDraftChange]);

  const updateAttachmentPreview = useCallback((attachmentId: string, previewUrl: string): boolean => {
    if (!attachmentsRef.current.some((attachment) => attachment.id === attachmentId)) {
      return false;
    }
    setAttachmentsState((current) => {
      if (!current.some((attachment) => attachment.id === attachmentId)) {
        return current;
      }
      const next = current.map((attachment) => (
        attachment.id === attachmentId
          ? { ...attachment, previewUrl }
          : attachment
      ));
      attachmentsRef.current = next;
      return next;
    });
    return true;
  }, []);

  // Allocate initial local and inline image preview URLs only after commit so
  // abandoned concurrent renders never leak object URLs.
  useEffect(() => {
    const revokedUrls = revokedHydratedPreviewUrlsRef.current;
    const current: ComposerAttachment[] = attachmentsRef.current.map((attachment) => {
      if (attachment.previewUrl && revokedUrls.has(attachment.previewUrl)) {
        const { previewUrl: _revoked, ...rest } = attachment;
        return rest;
      }
      return attachment;
    });
    const needsPreview = current.some((attachment) => {
      if (attachment.previewUrl) {
        return false;
      }
      if (isRestoredComposerAttachment(attachment)) {
        return (
          getMessageAttachmentKind(attachment.existingAttachment) === "image"
          && isInlineMessageAttachment(attachment.existingAttachment)
        );
      }
      return getMessageAttachmentKind(attachment) === "image";
    });
    if (!needsPreview) {
      return;
    }

    let cancelled = false;
    const hydrated = hydrateComposerAttachments(current);
    const createdUrls = new Map<string, string>();
    for (let index = 0; index < current.length; index += 1) {
      const before = current[index]!;
      const after = hydrated[index]!;
      if (!before.previewUrl && after.previewUrl) {
        createdUrls.set(before.id, after.previewUrl);
      }
    }
    if (createdUrls.size === 0) {
      return;
    }

    setAttachmentsState((latest) => {
      if (cancelled) {
        return latest;
      }
      let changed = false;
      const next = latest.map((attachment) => {
        const previewUrl = createdUrls.get(attachment.id);
        const hasLivePreview = Boolean(
          attachment.previewUrl && !revokedUrls.has(attachment.previewUrl),
        );
        if (!previewUrl || hasLivePreview) {
          return attachment;
        }
        changed = true;
        return { ...attachment, previewUrl };
      });
      if (!changed) {
        return latest;
      }
      attachmentsRef.current = next;
      return next;
    });

    return () => {
      cancelled = true;
      for (const url of createdUrls.values()) {
        revokedUrls.add(url);
        URL.revokeObjectURL(url);
      }
    };
  }, []);

  useEffect(() => {
    previewAbortControllerRef.current?.abort();
    const controller = new AbortController();
    previewAbortControllerRef.current = controller;
    previewAttemptedIdsRef.current.clear();
    previewPendingQueueRef.current = [];
    previewActiveCountRef.current = 0;
    previewInFlightBytesRef.current = 0;
    return () => {
      controller.abort();
      if (previewAbortControllerRef.current === controller) {
        previewAbortControllerRef.current = null;
      }
      previewPendingQueueRef.current = [];
      previewActiveCountRef.current = 0;
      previewInFlightBytesRef.current = 0;
    };
  }, [attachmentPreviewChatId]);

  useEffect(() => {
    if (!attachmentPreviewChatId) {
      return;
    }
    const controller = previewAbortControllerRef.current;
    if (!controller || controller.signal.aborted) {
      return;
    }

    let currentPreviewBytes = 0;
    let reservedInlineBytes = 0;
    for (const attachment of attachments) {
      if (
        isRestoredComposerAttachment(attachment)
        && getMessageAttachmentKind(attachment.existingAttachment) === "image"
      ) {
        if (attachment.previewUrl) {
          currentPreviewBytes += attachment.size;
        } else if (
          isInlineMessageAttachment(attachment.existingAttachment)
          && attachment.size <= MAX_RESTORED_PREVIEW_IMAGE_BYTES
          && currentPreviewBytes + reservedInlineBytes + attachment.size <= MAX_RESTORED_PREVIEW_TOTAL_BYTES
        ) {
          reservedInlineBytes += attachment.size;
        }
      }
    }

    let reservedBytes = currentPreviewBytes + reservedInlineBytes + previewInFlightBytesRef.current;
    for (const attachment of attachments) {
      if (
        !isRestoredComposerAttachment(attachment)
        || attachment.previewUrl
        || previewAttemptedIdsRef.current.has(attachment.id)
      ) {
        continue;
      }
      const original = attachment.existingAttachment;
      if (getMessageAttachmentKind(original) !== "image" || !isBlobMessageAttachment(original)) {
        continue;
      }
      previewAttemptedIdsRef.current.add(attachment.id);
      const remainingBytes = MAX_RESTORED_PREVIEW_TOTAL_BYTES - reservedBytes;
      if (
        original.size > MAX_RESTORED_PREVIEW_IMAGE_BYTES
        || original.size > remainingBytes
      ) {
        continue;
      }
      reservedBytes += original.size;
      previewInFlightBytesRef.current += original.size;
      previewPendingQueueRef.current.push({
        id: attachment.id,
        blobId: original.blobId,
        size: original.size,
        maxBytes: Math.min(MAX_RESTORED_PREVIEW_IMAGE_BYTES, remainingBytes),
      });
    }

    const pumpQueue = (): void => {
      while (
        !controller.signal.aborted
        && previewActiveCountRef.current < MAX_RESTORED_PREVIEW_CONCURRENCY
        && previewPendingQueueRef.current.length > 0
      ) {
        const item = previewPendingQueueRef.current.shift()!;
        previewActiveCountRef.current += 1;
        void loadChatAttachmentBlobPreview(attachmentPreviewChatId, item.blobId, {
          signal: controller.signal,
          maxBytes: item.maxBytes,
        })
          .then((previewUrl) => {
            if (!previewUrl) {
              return;
            }
            if (controller.signal.aborted) {
              URL.revokeObjectURL(previewUrl);
              return;
            }
            const applied = updateAttachmentPreview(item.id, previewUrl);
            if (!applied) {
              URL.revokeObjectURL(previewUrl);
            }
          })
          .catch(() => {
            // Keep the attachment card with its fallback badge if preview loading fails or is aborted.
          })
          .finally(() => {
            previewActiveCountRef.current = Math.max(0, previewActiveCountRef.current - 1);
            previewInFlightBytesRef.current = Math.max(0, previewInFlightBytesRef.current - item.size);
            if (!controller.signal.aborted) {
              pumpQueue();
            }
          });
      }
    };

    pumpQueue();
  }, [attachmentPreviewChatId, attachments, updateAttachmentPreview]);

  useDraftFlush(draftPersistence.flush);

  useEffect(() => {
    setSelectedModel("");
  }, [currentModel.modelID, currentModel.providerID, currentModel.variant]);

  const currentModelKey = makeModelKey(
    currentModel.providerID,
    currentModel.modelID,
    currentModel.variant,
  );
  const parsedModel = selectedModel ? parseModelKey(selectedModel) : null;
  const selectedModelEnabled = !selectedModel || isModelEnabled(models, parsedModel);
  const hasModelChange = modelEnabled
    && selectedModel.length > 0
    && selectedModel !== currentModelKey;

  async function submitMessage(mode: "send" | "draft" = "send"): Promise<void> {
    if (isSubmitting || externallyBusy || disabled) {
      return;
    }
    const handler = mode === "draft" ? onCreateDraft : onSubmit;
    if (!handler) {
      return;
    }

    const trimmedMessage = messageRef.current.trim();
    const currentAttachments = attachmentsRef.current;
    const hasContent = trimmedMessage.length > 0 || currentAttachments.length > 0;
    if ((active || mode === "draft") && !hasContent) {
      return;
    }
    const shouldApplyModel = !active && hasModelChange;
    if (!hasContent && !shouldApplyModel) {
      return;
    }
    if (shouldApplyModel && !selectedModelEnabled) {
      return;
    }

    const submissionId = hasContent
      ? (pendingSubmissionIdRef.current ?? crypto.randomUUID())
      : undefined;
    if (submissionId) {
      pendingSubmissionIdRef.current = submissionId;
      draftPersistence.markPendingSubmission(submissionId, {
        message: messageRef.current,
        attachments: extractPersistableAttachments(currentAttachments),
      });
    }

    setIsSubmitting(true);
    setSubmissionError(null);
    onDraftChange?.();
    try {
      const succeeded = await handler({
        message: trimmedMessage.length > 0 ? trimmedMessage : null,
        model: shouldApplyModel ? parsedModel : null,
        attachments: currentAttachments,
        ...(submissionId ? { submissionId } : {}),
      });
      if (!mountedRef.current || succeeded === false) {
        return;
      }
      if (submissionId && pendingSubmissionIdRef.current !== submissionId) {
        return;
      }
      pendingSubmissionIdRef.current = null;
      draftPersistence.clear();
      messageRef.current = "";
      attachmentsRef.current = [];
      setMessageState("");
      if (!active) {
        setSelectedModel("");
      }
      setAttachmentsState([]);
      setAttachmentError(null);
    } catch (error) {
      if (mountedRef.current && !isAbortError(error)) {
        setSubmissionError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (mountedRef.current) {
        setIsSubmitting(false);
      }
    }
  }

  const submitMessageRef = useRef(submitMessage);
  submitMessageRef.current = submitMessage;
  const submitAsSideChatRef = useRef(submitAsSideChat);
  submitAsSideChatRef.current = submitAsSideChat;

  const { registerDraft, cancel: cancelVoice } = voice;
  useEffect(() => registerDraft((text, action) => {
    const current = messageRef.current;
    const separator = current.endsWith("\n\n") ? "" : current.endsWith("\n") ? "\n" : "\n\n";
    setMessage(current.trim() ? `${current}${separator}${text}` : text);
    if (action === "send") {
      void submitMessageRef.current("send");
    } else if (action === "create_draft") {
      void submitMessageRef.current("draft");
    } else if (action === "send_as_side_chat") {
      submitAsSideChatRef.current({ fromVoice: true });
    }
  }), [setMessage, registerDraft]);

  useEffect(() => cancelVoice, [cancelVoice, draftId]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    await submitMessage("send");
  }

  async function handleCreateDraft(): Promise<void> {
    await submitMessage("draft");
  }

  function dispatchRetainedSideChatSubmission(
    record: SideChatSubmissionRecord,
    options?: { allowAutoRestore?: boolean },
  ): void {
    if (!onSubmitAsSideChat) {
      return;
    }
    const targetDraftId = draftId;
    const trimmedMessage = record.message.trim();

    void Promise.resolve(onSubmitAsSideChat({
      message: trimmedMessage.length > 0 ? trimmedMessage : null,
      model: record.model,
      attachments: record.attachments,
      submissionId: record.id,
    })).then((succeeded) => {
      if (succeeded !== false) {
        updateSideChatSubmissions(targetDraftId, (current) => (
          current.filter((entry) => entry.id !== record.id)
        ));
        return;
      }
      if (options?.allowAutoRestore && mountedRef.current && draftIdRef.current === targetDraftId && !hasDraft()) {
        updateSideChatSubmissions(targetDraftId, (current) => (
          current.filter((entry) => entry.id !== record.id)
        ));
        restoreDraft({
          message: record.message,
          attachments: record.attachments,
        });
        return;
      }
      updateSideChatSubmissions(targetDraftId, (current) => (
        current.map((entry) => (
          entry.id === record.id
            ? { ...entry, status: "failed", error: "Failed to send to side chat" }
            : entry
        ))
      ));
    }).catch((error) => {
      if (isAbortError(error)) {
        updateSideChatSubmissions(targetDraftId, (current) => (
          current.map((entry) => (
            entry.id === record.id
              ? { ...entry, status: "failed", error: "Request was canceled" }
              : entry
          ))
        ));
        return;
      }
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (options?.allowAutoRestore && mountedRef.current && draftIdRef.current === targetDraftId && !hasDraft()) {
        updateSideChatSubmissions(targetDraftId, (current) => (
          current.filter((entry) => entry.id !== record.id)
        ));
        restoreDraft({
          message: record.message,
          attachments: record.attachments,
        });
        setSubmissionError(errorMessage);
        return;
      }
      updateSideChatSubmissions(targetDraftId, (current) => (
        current.map((entry) => (
          entry.id === record.id
            ? { ...entry, status: "failed", error: errorMessage }
            : entry
        ))
      ));
    });
  }

  function submitAsSideChat(options?: { fromVoice?: boolean }): void {
    if (!onSubmitAsSideChat || isSubmitting || externallyBusy || disabled || (!options?.fromVoice && isVoiceActive)) {
      return;
    }

    const rawMessage = messageRef.current;
    const trimmedMessage = rawMessage.trim();
    const currentAttachments = attachmentsRef.current;
    if (trimmedMessage.length === 0 && currentAttachments.length === 0) {
      return;
    }
    const nextModel = hasModelChange && selectedModelEnabled ? parsedModel : null;

    // Retain the Side chat payload independently before clearing the main draft so
    // a newer draft is never overwritten if upload or creation fails.
    const record: SideChatSubmissionRecord = {
      id: crypto.randomUUID(),
      message: rawMessage,
      model: nextModel,
      attachments: stripComposerAttachmentPreviewUrls(currentAttachments),
      status: "pending",
      error: null,
    };
    updateSideChatSubmissions(draftId, (current) => [...current, record]);

    pendingSubmissionIdRef.current = null;
    draftPersistence.clear();
    messageRef.current = "";
    attachmentsRef.current = [];
    setMessageState("");
    if (!active) {
      setSelectedModel("");
    }
    setAttachmentsState([]);
    setAttachmentError(null);
    setSubmissionError(null);
    onDraftChange?.();

    dispatchRetainedSideChatSubmission(record, { allowAutoRestore: true });
  }

  function handleRetryFailedSideChatSubmission(id: string): void {
    if (!onSubmitAsSideChat || disabled) {
      return;
    }
    const target = loadSideChatSubmissions(draftId).find((entry) => entry.id === id);
    if (!target || target.status === "pending") {
      return;
    }
    const retrying: SideChatSubmissionRecord = {
      ...target,
      status: "pending",
      error: null,
    };
    updateSideChatSubmissions(draftId, (current) => (
      current.map((entry) => (entry.id === id ? retrying : entry))
    ));
    dispatchRetainedSideChatSubmission(retrying, { allowAutoRestore: false });
  }

  function handleRestoreFailedSideChatSubmission(id: string): void {
    if (hasDraft()) {
      return;
    }
    const target = loadSideChatSubmissions(draftId).find((entry) => entry.id === id);
    if (!target || target.status === "pending") {
      return;
    }
    updateSideChatSubmissions(draftId, (current) => (
      current.filter((entry) => entry.id !== id)
    ));
    restoreDraft({
      message: target.message,
      attachments: target.attachments,
    });
  }

  function handleDismissFailedSideChatSubmission(id: string): void {
    updateSideChatSubmissions(draftId, (current) => (
      current.filter((entry) => entry.id !== id)
    ));
  }

  function handleSubmitAsSideChat(): void {
    submitAsSideChat();
  }

  async function handleInterrupt(): Promise<void> {
    if (!active || isSubmitting || externallyBusy || disabled) {
      return;
    }

    setIsSubmitting(true);
    setSubmissionError(null);
    try {
      await onInterrupt();
    } catch (error) {
      if (!isAbortError(error)) {
        setSubmissionError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      setIsSubmitting(false);
    }
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>): void {
    attachmentControlRef.current?.handlePaste(event);
  }

  function handleComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.altKey && !event.ctrlKey && !event.metaKey && event.key === "Enter" && onSubmitAsSideChat && hasContent && !controlsDisabled) {
      event.preventDefault();
      handleSubmitAsSideChat();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      composerFormRef.current?.requestSubmit();
    }
  }

  const composerInstanceId = useId();
  const hasContent = message.trim().length > 0 || attachments.length > 0;
  const composerBusy = isSubmitting || externallyBusy;
  const controlsDisabled = composerBusy || disabled;

  function handleRemoveAttachment(attachmentId: string): void {
    setAttachments((current) => (
      current.filter((attachment) => attachment.id !== attachmentId)
    ));
    setAttachmentError(null);
  }

  return {
    models,
    modelsLoading,
    currentModelKey,
    selectedModel,
    selectedModelEnabled,
    setSelectedModel,
    message,
    setMessage,
    attachments,
    setAttachments,
    attachmentError,
    setAttachmentError,
    submissionError,
    isComposerBusy: composerBusy,
    attachmentControlRef,
    composerFormRef,
    composerTextareaRef,
    isKeyboardVisible,
    viewportHeight: visualViewport?.height ?? layoutHeight,
    hasModelChange,
    messageInputId: `${composerInstanceId}-message`,
    hasContent,
    controlsDisabled,
    attachmentLimitReached: attachments.length >= MESSAGE_ATTACHMENT_LIMIT,
    failedSideChatSubmissions: sideChatSubmissions.filter((entry) => entry.status === "failed"),
    handleRetryFailedSideChatSubmission,
    handleRestoreFailedSideChatSubmission,
    handleDismissFailedSideChatSubmission,
    handleSubmit,
    handleCreateDraft,
    handleSubmitAsSideChat,
    handleInterrupt,
    handlePaste,
    handleComposerKeyDown,
    handleRemoveAttachment,
    hasDraft,
    isBusy,
    restoreDraft,
  };
}

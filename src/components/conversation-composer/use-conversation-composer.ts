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
} from "../../lib/conversation-composer-drafts";
import { isAbortError } from "../../lib/request-lifecycle";
import type {
  ConversationComposerDraft,
  ConversationComposerProps,
} from "./types";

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
  onSubmitAsSideChat,
  onInterrupt,
}: ConversationComposerProps) {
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
  const [selectedTemplate, setSelectedTemplate] = useState("");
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
    setSelectedTemplate("");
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
    setSelectedTemplate("");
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

  async function submitMessage(): Promise<void> {
    if (isSubmitting || externallyBusy || disabled) {
      return;
    }

    const trimmedMessage = messageRef.current.trim();
    const currentAttachments = attachmentsRef.current;
    const hasContent = trimmedMessage.length > 0 || currentAttachments.length > 0;
    if (active && !hasContent) {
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
      const succeeded = await onSubmit({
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
      setSelectedTemplate("");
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
      void submitMessageRef.current();
    } else if (action === "send_as_side_chat") {
      submitAsSideChatRef.current({ fromVoice: true });
    }
  }), [setMessage, registerDraft]);

  useEffect(() => cancelVoice, [cancelVoice, draftId]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    await submitMessage();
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

    pendingSubmissionIdRef.current = null;
    draftPersistence.clear();
    messageRef.current = "";
    attachmentsRef.current = [];
    setMessageState("");
    setSelectedTemplate("");
    if (!active) {
      setSelectedModel("");
    }
    setAttachmentsState([]);
    setAttachmentError(null);
    setSubmissionError(null);
    onDraftChange?.();

    void Promise.resolve(onSubmitAsSideChat({
      message: trimmedMessage.length > 0 ? trimmedMessage : null,
      model: nextModel,
      attachments: currentAttachments,
    })).then((succeeded) => {
      if (succeeded === false && mountedRef.current && !hasDraft()) {
        restoreDraft({
          message: rawMessage,
          attachments: currentAttachments,
        });
      }
    }).catch((error) => {
      if (!mountedRef.current || isAbortError(error)) {
        return;
      }
      if (!hasDraft()) {
        restoreDraft({
          message: rawMessage,
          attachments: currentAttachments,
        });
      }
      setSubmissionError(error instanceof Error ? error.message : String(error));
    });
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
    selectedTemplate,
    setSelectedTemplate,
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
    handleSubmit,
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

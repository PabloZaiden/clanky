import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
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
  isRestoredComposerAttachment,
  type ComposerAttachment,
  type MessageAttachment,
  type ModelConfig,
} from "@/shared";
import type { ImageAttachmentControlHandle } from "../ImageAttachmentControl";
import {
  isModelEnabled,
  makeModelKey,
  parseModelKey,
} from "../ModelSelector";
import { isVisualViewportReduced, useVisualViewport } from "@pablozaiden/webapp/web";
import { useComposerSizing } from "../common";
import { useAvailableModels } from "../../hooks/useAvailableModels";
import {
  createRestoredComposerAttachments,
  loadChatAttachmentBlobPreview,
  MAX_RESTORED_PREVIEW_CONCURRENCY,
  MAX_RESTORED_PREVIEW_IMAGE_BYTES,
  MAX_RESTORED_PREVIEW_TOTAL_BYTES,
  MESSAGE_ATTACHMENT_LIMIT,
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
  modelEnabled = true,
  attachmentsEnabled = true,
  attachmentPreviewChatId,
  active,
  externallyBusy = false,
  disabled = false,
  requireMessage = false,
  requireMessageForAttachments = false,
  voice,
  onSubmit,
  onInterrupt,
}: ConversationComposerProps) {
  const draftPersistence = useMemo(
    () => createConversationComposerDraftPersistence(draftId),
    [draftId],
  );
  const [initialDraft] = useState(() => getStoredConversationComposerDraft(draftId));
  const [message, setMessageState] = useState(
    () => initialDraft?.message ?? "",
  );
  const [selectedTemplate, setSelectedTemplate] = useState("");
  const [selectedModel, setSelectedModel] = useState("");
  const [attachments, setAttachmentsState] = useState<ComposerAttachment[]>(
    () => createRestoredComposerAttachments(initialDraft?.attachments ?? []),
  );
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [submissionError, setSubmissionError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const attachmentControlRef = useRef<ImageAttachmentControlHandle>(null);
  const composerFormRef = useRef<HTMLFormElement>(null);
  const composerTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const previousDraftIdRef = useRef(draftId);
  const messageRef = useRef(message);
  const attachmentsRef = useRef(attachments);
  const isBusyRef = useRef(false);
  const previewAbortControllerRef = useRef<AbortController | null>(null);
  const previewAttemptedIdsRef = useRef<Set<string>>(new Set());
  const previewPendingQueueRef = useRef<PendingBlobPreviewItem[]>([]);
  const previewActiveCountRef = useRef(0);
  const previewInFlightBytesRef = useRef(0);
  const visualViewport = useVisualViewport(true);
  const isKeyboardVisible = isVisualViewportReduced(
    visualViewport,
    typeof window === "undefined" ? 0 : window.innerHeight,
  );
  const { models, modelsLoading } = useAvailableModels({
    workspaceId: modelEnabled ? modelWorkspaceId : undefined,
  });

  const setMessage = useCallback((nextMessage: string): void => {
    messageRef.current = nextMessage;
    setMessageState(nextMessage);
    setSubmissionError(null);
    draftPersistence.schedule({
      message: nextMessage,
      attachments: extractPersistableAttachments(attachmentsRef.current),
    });
  }, [draftPersistence]);

  const setAttachments = useCallback((
    update: ComposerAttachment[] | ((current: ComposerAttachment[]) => ComposerAttachment[]),
  ): void => {
    setAttachmentsState((current) => {
      const next = typeof update === "function" ? update(current) : update;
      attachmentsRef.current = next;
      draftPersistence.schedule({
        message: messageRef.current,
        attachments: extractPersistableAttachments(next),
      });
      return next;
    });
  }, [draftPersistence]);

  messageRef.current = message;
  attachmentsRef.current = attachments;
  const isVoiceActive = Boolean(voice && voice.status !== "idle");
  isBusyRef.current = isSubmitting || externallyBusy || disabled || isVoiceActive;

  const hasDraft = useCallback((): boolean => (
    messageRef.current.trim().length > 0 || attachmentsRef.current.length > 0
  ), []);

  const isBusy = useCallback((): boolean => isBusyRef.current, []);

  const restoreDraft = useCallback((draft: ConversationComposerDraft): void => {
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
  }, [draftPersistence]);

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

  useLayoutEffect(() => {
    if (previousDraftIdRef.current === draftId) {
      return;
    }
    previousDraftIdRef.current = draftId;
    const stored = getStoredConversationComposerDraft(draftId);
    const nextMessage = stored?.message ?? "";
    const nextAttachments = createRestoredComposerAttachments(stored?.attachments ?? []);
    messageRef.current = nextMessage;
    attachmentsRef.current = nextAttachments;
    setMessageState(nextMessage);
    setSelectedTemplate("");
    setSelectedModel("");
    setAttachmentsState(nextAttachments);
    setAttachmentError(null);
    setSubmissionError(null);
  }, [draftId]);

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
    for (const attachment of attachments) {
      if (
        isRestoredComposerAttachment(attachment)
        && getMessageAttachmentKind(attachment.existingAttachment) === "image"
        && attachment.previewUrl
      ) {
        currentPreviewBytes += attachment.size;
      }
    }

    let reservedBytes = currentPreviewBytes + previewInFlightBytesRef.current;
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

  useEffect(() => {
    function flushOnPageHide(): void {
      draftPersistence.flush();
    }

    function flushWhenHidden(): void {
      if (document.visibilityState === "hidden") {
        draftPersistence.flush();
      }
    }

    window.addEventListener("pagehide", flushOnPageHide);
    document.addEventListener("visibilitychange", flushWhenHidden);

    return () => {
      window.removeEventListener("pagehide", flushOnPageHide);
      document.removeEventListener("visibilitychange", flushWhenHidden);
      draftPersistence.flush();
      draftPersistence.cancel();
    };
  }, [draftPersistence]);

  useEffect(() => {
    setSelectedModel("");
  }, [currentModel.modelID, currentModel.providerID, currentModel.variant]);

  const currentModelKey = makeModelKey(
    currentModel.providerID,
    currentModel.modelID,
    currentModel.variant,
  );
  const selectedModelEnabled = selectedModel
    ? isModelEnabled(models, selectedModel)
    : true;
  const hasModelChange = modelEnabled
    && selectedModel.length > 0
    && selectedModel !== currentModelKey;

  const submitMessage = useCallback(async (
    messageOverride?: string,
  ): Promise<void> => {
    if (isSubmitting || externallyBusy || disabled) {
      return;
    }

    const trimmedMessage = (messageOverride ?? messageRef.current).trim();
    const currentAttachments = attachmentsRef.current;
    const hasContent = trimmedMessage.length > 0 || currentAttachments.length > 0;
    if (active && !hasContent) {
      return;
    }
    if (!hasContent && !hasModelChange) {
      return;
    }
    if (
      requireMessageForAttachments
      && currentAttachments.length > 0
      && trimmedMessage.length === 0
    ) {
      setSubmissionError("Enter a message to send attachments.");
      return;
    }
    if (requireMessage && trimmedMessage.length === 0) {
      setSubmissionError("Enter a message.");
      return;
    }
    if (hasModelChange && !selectedModelEnabled) {
      return;
    }

    let nextModel: ModelConfig | null = null;
    if (hasModelChange) {
      const parsedModel = parseModelKey(selectedModel);
      if (!parsedModel) {
        setSubmissionError("Failed to parse the selected model.");
        return;
      }
      nextModel = parsedModel;
    }

    setIsSubmitting(true);
    setSubmissionError(null);
    try {
      const succeeded = await onSubmit({
        message: trimmedMessage.length > 0 ? trimmedMessage : null,
        model: nextModel,
        attachments: attachmentsEnabled && currentAttachments.length > 0
          ? currentAttachments
          : [],
      });
      if (succeeded === false) {
        return;
      }
      draftPersistence.clear();
      messageRef.current = "";
      attachmentsRef.current = [];
      setMessageState("");
      setSelectedTemplate("");
      setSelectedModel("");
      setAttachmentsState([]);
      setAttachmentError(null);
    } catch (error) {
      if (!isAbortError(error)) {
        setSubmissionError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      setIsSubmitting(false);
    }
  }, [
    active,
    attachmentsEnabled,
    disabled,
    draftPersistence,
    externallyBusy,
    hasModelChange,
    isSubmitting,
    onSubmit,
    requireMessage,
    requireMessageForAttachments,
    selectedModel,
    selectedModelEnabled,
  ]);

  useEffect(() => {
    if (!voice) {
      return;
    }
    return voice.registerDraft(
      (transcript: string) => {
        setMessage(transcript);
      },
      () => (
        messageRef.current.trim()
        || (attachmentsRef.current.length > 0 ? "attachment" : "")
      ),
      submitMessage,
    );
  }, [setMessage, submitMessage, voice]);

  useEffect(() => {
    return () => {
      voice?.cancel();
    };
  }, [voice?.cancel]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    await submitMessage();
  }

  async function handleInterrupt(): Promise<void> {
    if (!active || !onInterrupt || isSubmitting || externallyBusy || disabled) {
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
    if (attachmentsEnabled) {
      attachmentControlRef.current?.handlePaste(event);
    }
  }

  function handleComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      composerFormRef.current?.requestSubmit();
    }
  }

  const {
    composerRef,
    composerRows,
    composerMinHeightClass,
    composerPaddingClass,
  } = useComposerSizing(message);
  const composerInstanceId = useId();
  const hasContent = message.trim().length > 0 || attachments.length > 0;
  const hasAttachmentWithoutMessage = requireMessageForAttachments
    && attachments.length > 0
    && message.trim().length === 0;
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
    composerRef,
    composerRows,
    composerMinHeightClass,
    composerPaddingClass,
    modelSelectId: `${composerInstanceId}-model`,
    messageInputId: `${composerInstanceId}-message`,
    hasContent,
    hasAttachmentWithoutMessage,
    controlsDisabled,
    attachmentLimitReached: attachments.length >= MESSAGE_ATTACHMENT_LIMIT,
    handleSubmit,
    handleInterrupt,
    handlePaste,
    handleComposerKeyDown,
    handleRemoveAttachment,
    hasDraft,
    isBusy,
    restoreDraft,
  };
}

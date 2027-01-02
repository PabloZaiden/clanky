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
import { FocusPreservingButton } from "@pablozaiden/webapp/web";
import {
  formatAttachmentSize,
  MESSAGE_ATTACHMENT_LIMIT,
  type Chat,
  type ComposerAttachment,
  type HarnessAdapter,
  type ModelConfig,
  type Workspace,
} from "@/shared";
import { useMultiProviderWorkspaceModels } from "../../hooks/useMultiProviderWorkspaceModels";
import { revokeComposerAttachments, type AttachmentUploadProgress } from "../../lib/image-attachments";
import { isEffectivelyPrivate, PRIVATE_SIDEBAR_BADGE, shouldObscurePrivateItem } from "../../lib/private-items";
import { useVoiceAudioOwner } from "../../lib/voice-audio-ownership";
import {
  ImageAttachmentControl,
  ImageAttachmentPreviewList,
  type ImageAttachmentControlHandle,
} from "../ImageAttachmentControl";
import { Button, MicrophoneIcon, PaperclipIcon } from "../common";
import { ActionIcon, ArrowUpIcon } from "../common/Icons";
import {
  EffortRingGauge,
  EffortSlider,
  formatEffortLabel,
  getEffortVisualMeta,
} from "../effort-control";
import {
  discoverModelVariants,
  findProviderGroupModel,
  getAvailableScopedModelKey,
  getModelEffortOptions,
  makeScopedBaseModelKey,
  makeScopedModelKey,
  parseScopedModelKey,
  type ProviderModelSelection,
} from "../ModelSelector";
import { ComposerModelSelector } from "../conversation-composer/composer-model-selector";
import { ComposerSendButton } from "../conversation-composer/composer-send-button";
import { useComposerLayout } from "../conversation-composer/use-composer-layout";
import { useConversationVoice } from "../conversation-composer/use-conversation-voice";
import { VoiceListeningPanel } from "../conversation-composer/voice-listening-panel";
import "../conversation-composer/composer.css";

export type HomeComposerTarget =
  | { kind: "auto" }
  | { kind: "workspace"; workspace: Workspace };

interface HomeComposerProps {
  message: string;
  onMessageChange: (message: string) => void;
  target: HomeComposerTarget | null;
  selectedModelKey: string;
  onSelectedModelKeyChange: (modelKey: string) => void;
  quickChatSelection?: ProviderModelSelection | null;
  workspaceChats?: readonly Chat[];
  quickChatConfigured: boolean;
  hasWritableWorkspaces: boolean;
  showPrivateItems?: boolean;
  onOpenWorkspacePicker: () => void;
  onAttachmentsChange?: (hasAttachments: boolean) => void;
  onSubmitAuto: (options: {
    prompt: string;
    attachments: ComposerAttachment[];
    onUploadProgress: (progress: AttachmentUploadProgress) => void;
  }) => Promise<void>;
  onSubmitWorkspace: (options: {
    workspace: Workspace;
    adapter: HarnessAdapter;
    model: ModelConfig;
    prompt: string;
    attachments: ComposerAttachment[];
    draft?: boolean;
  }) => Promise<void>;
}

function formatUploadProgress(progress: AttachmentUploadProgress): string {
  const percent = progress.totalBytes > 0
    ? Math.min(100, Math.round((progress.bytesUploaded / progress.totalBytes) * 100))
    : 100;
  const target = progress.fileCount > 1
    ? `${progress.filename} (${progress.fileIndex + 1}/${progress.fileCount})`
    : progress.filename;
  return `Uploading ${target} · ${percent}% (${formatAttachmentSize(progress.bytesUploaded)} / ${formatAttachmentSize(progress.totalBytes)})`;
}

function appendVoiceTranscript(current: string, transcript: string): string {
  const cleaned = transcript.trim();
  if (!cleaned) return current;
  if (!current.trim()) return cleaned;
  return /\s$/.test(current) ? `${current}${cleaned}` : `${current} ${cleaned}`;
}

export function HomeComposer({
  message,
  onMessageChange,
  target,
  selectedModelKey,
  onSelectedModelKeyChange,
  quickChatSelection = null,
  workspaceChats,
  quickChatConfigured,
  hasWritableWorkspaces,
  showPrivateItems = false,
  onOpenWorkspacePicker,
  onAttachmentsChange,
  onSubmitAuto,
  onSubmitWorkspace,
}: HomeComposerProps) {
  const inputId = useId();
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [submissionError, setSubmissionError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<AttachmentUploadProgress | null>(null);
  const [effortTrayOpen, setEffortTrayOpen] = useState(false);
  const [discoveredVariants, setDiscoveredVariants] = useState<Record<string, string[]>>({});
  const attachmentControlRef = useRef<ImageAttachmentControlHandle | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const messageRef = useRef(message);
  messageRef.current = message;
  const attachmentsRef = useRef<ComposerAttachment[]>(attachments);
  attachmentsRef.current = attachments;

  const { composer: voice } = useConversationVoice();
  const showVoicePanel = voice.status !== "idle";
  const audioOwner = useVoiceAudioOwner();
  const { surfaceRef, measureRef } = useComposerLayout(textareaRef, message, !showVoicePanel);

  const selectedWorkspace = target?.kind === "workspace" ? target.workspace : null;
  const selectedWorkspaceId = selectedWorkspace?.id ?? null;

  const workspaceModels = useMultiProviderWorkspaceModels({
    workspace: selectedWorkspace,
    chats: workspaceChats,
    includeRecent: true,
  });
  const {
    providerGroups,
    loading: modelsLoading,
    allSettled: modelsSettled,
    error: modelsError,
    recentSelections,
    refreshAll: refreshWorkspaceModels,
  } = workspaceModels;

  const handleDiscoveredVariants = useCallback((baseKey: string, variants: string[]) => {
    setDiscoveredVariants((current) => ({ ...current, [baseKey]: variants }));
  }, []);

  const handleRetryModels = useCallback(() => {
    setSubmissionError(null);
    setDiscoveredVariants({});
    refreshWorkspaceModels();
  }, [refreshWorkspaceModels]);

  useEffect(() => {
    setDiscoveredVariants({});
    setEffortTrayOpen(false);
    setSubmissionError(null);
  }, [selectedWorkspaceId]);

  const manualSelection = useMemo(
    () => parseScopedModelKey(selectedModelKey),
    [selectedModelKey],
  );

  const resolvedManualKey = useMemo(() => {
    if (!selectedWorkspace || !manualSelection || providerGroups.length === 0) return "";
    return getAvailableScopedModelKey(providerGroups, manualSelection, discoveredVariants);
  }, [discoveredVariants, manualSelection, providerGroups, selectedWorkspace]);

  const activeModelKey = useMemo(() => {
    if (!selectedWorkspace || providerGroups.length === 0) return "";
    if (resolvedManualKey) return resolvedManualKey;
    for (const recent of recentSelections) {
      const recentKey = getAvailableScopedModelKey(providerGroups, recent, discoveredVariants);
      if (recentKey) return recentKey;
    }
    const quickChatKey = quickChatSelection
      ? getAvailableScopedModelKey(providerGroups, quickChatSelection, discoveredVariants)
      : "";
    if (quickChatKey) return quickChatKey;
    return getAvailableScopedModelKey(providerGroups, null, discoveredVariants);
  }, [
    discoveredVariants,
    providerGroups,
    quickChatSelection,
    recentSelections,
    resolvedManualKey,
    selectedWorkspace,
  ]);

  const activeSelection = useMemo(() => parseScopedModelKey(activeModelKey), [activeModelKey]);
  const activeBaseModelKey = activeSelection
    ? makeScopedBaseModelKey(
        activeSelection.adapter,
        activeSelection.model.providerID,
        activeSelection.model.modelID,
      )
    : null;
  const activeModelInfo = useMemo(
    () => findProviderGroupModel(providerGroups, activeSelection)?.model,
    [activeSelection, providerGroups],
  );

  // Lazily populate variants for the active model if its provider didn't return them upfront.
  useEffect(() => {
    if (
      !selectedWorkspace
      || !activeSelection
      || !activeBaseModelKey
      || !activeModelInfo?.connected
    ) {
      return;
    }
    const knownVariants = discoveredVariants[activeBaseModelKey] ?? activeModelInfo.variants;
    if (knownVariants && knownVariants.length > 0) {
      return;
    }
    const controller = new AbortController();
    void discoverModelVariants(
      selectedWorkspace.id,
      activeSelection.model.modelID,
      controller.signal,
      activeSelection.adapter,
    )
      .then((data) => {
        if (controller.signal.aborted) return;
        handleDiscoveredVariants(
          activeBaseModelKey,
          data.variants && data.variants.length > 0 ? data.variants : [""],
        );
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          handleDiscoveredVariants(activeBaseModelKey, [""]);
        }
      });
    return () => controller.abort();
  }, [
    activeBaseModelKey,
    activeModelInfo,
    activeSelection,
    discoveredVariants,
    handleDiscoveredVariants,
    selectedWorkspace,
  ]);

  const effortOptions = useMemo(() => {
    if (!selectedWorkspace || modelsLoading || !activeModelInfo) return [];
    const baseVariants = (activeBaseModelKey ? discoveredVariants[activeBaseModelKey] : undefined)
      ?? activeModelInfo.variants;
    const mergedVariants = activeSelection?.model.variant
      && baseVariants
      && baseVariants.length > 0
      && !baseVariants.includes(activeSelection.model.variant)
      ? [...baseVariants, activeSelection.model.variant]
      : baseVariants;
    return getModelEffortOptions(mergedVariants);
  }, [
    activeBaseModelKey,
    activeModelInfo,
    activeSelection?.model.variant,
    discoveredVariants,
    modelsLoading,
    selectedWorkspace,
  ]);

  const currentEffort = activeSelection?.model.variant ?? "";
  const canEditEffort = effortOptions.length >= 2;
  const effortMeta = useMemo(
    () => getEffortVisualMeta(effortOptions, currentEffort),
    [currentEffort, effortOptions],
  );

  useEffect(() => {
    onAttachmentsChange?.(attachments.length > 0);
  }, [attachments.length, onAttachmentsChange]);

  useEffect(() => {
    return () => {
      revokeComposerAttachments(attachmentsRef.current);
    };
  }, []);

  const hasContent = message.trim().length > 0 || attachments.length > 0;
  const attachmentLimitReached = attachments.length >= MESSAGE_ATTACHMENT_LIMIT;
  const controlsDisabled = submitting || (!quickChatConfigured && !hasWritableWorkspaces);
  const canDictate = voice.available && !audioOwner && !controlsDisabled;
  const effortLocked = controlsDisabled || !activeModelInfo?.connected;
  const selectionSettled = Boolean(resolvedManualKey) || modelsSettled;
  const workspaceModelReady = Boolean(
    !modelsLoading && selectionSettled && activeSelection && activeModelInfo?.connected,
  );
  const noConnectedModelsError = Boolean(
    selectedWorkspace && modelsSettled && !modelsError && !activeModelInfo?.connected,
  );
  const sendDisabled = submitting
    || target === null
    || (target.kind === "workspace" && !workspaceModelReady);
  const canCreateDraft = target?.kind === "workspace" && !sendDisabled;

  useEffect(() => {
    if (!canEditEffort || showVoicePanel || effortLocked) {
      setEffortTrayOpen(false);
    }
  }, [canEditEffort, effortLocked, showVoicePanel]);

  const handleRemoveAttachment = useCallback((attachmentId: string) => {
    setAttachments((current) => {
      const removed = current.filter((item) => item.id === attachmentId);
      if (removed.length > 0) revokeComposerAttachments(removed);
      return current.filter((item) => item.id !== attachmentId);
    });
  }, []);

  const handlePaste = useCallback((event: ClipboardEvent<HTMLTextAreaElement>) => {
    attachmentControlRef.current?.handlePaste(event);
  }, []);

  const submitCurrent = useCallback(async (promptOverride?: string, options?: { draft?: boolean }) => {
    const promptToSend = (promptOverride ?? messageRef.current).trim();
    const attachmentsToSend = attachmentsRef.current;
    const draft = options?.draft === true;
    if (submitting || (promptToSend.length === 0 && attachmentsToSend.length === 0)) return;
    if (!target) {
      setSubmissionError("Choose a workspace to send this message.");
      onOpenWorkspacePicker();
      return;
    }

    if (draft && target.kind !== "workspace") {
      return;
    }

    if (target.kind === "workspace") {
      if (modelsLoading || !selectionSettled) return;
      if (!activeSelection || !activeModelInfo?.connected) {
        setSubmissionError(modelsError ?? "No connected models are available.");
        return;
      }
    }

    setEffortTrayOpen(false);
    setSubmitting(true);
    setSubmissionError(null);
    setUploadProgress(null);

    try {
      if (target.kind === "auto") {
        await onSubmitAuto({
          prompt: promptToSend,
          attachments: attachmentsToSend,
          onUploadProgress: setUploadProgress,
        });
        revokeComposerAttachments(attachmentsToSend);
      } else {
        await onSubmitWorkspace({
          workspace: target.workspace,
          adapter: activeSelection!.adapter,
          model: {
            providerID: activeSelection!.model.providerID,
            modelID: activeSelection!.model.modelID,
            variant: activeSelection!.model.variant,
          },
          prompt: promptToSend,
          attachments: attachmentsToSend,
          ...(draft ? { draft: true } : {}),
        });
      }
      attachmentsRef.current = [];
      setAttachments([]);
      setAttachmentError(null);
    } catch (error) {
      setSubmissionError(
        error instanceof Error && error.message
          ? error.message
          : draft
            ? "Failed to create draft."
            : "Failed to send message.",
      );
    } finally {
      setSubmitting(false);
      setUploadProgress(null);
    }
  }, [
    activeModelInfo?.connected,
    activeSelection,
    modelsError,
    modelsLoading,
    onOpenWorkspacePicker,
    onSubmitAuto,
    onSubmitWorkspace,
    selectionSettled,
    submitting,
    target,
  ]);

  const submitCurrentRef = useRef(submitCurrent);
  submitCurrentRef.current = submitCurrent;

  const { registerDraft } = voice;
  useEffect(() => registerDraft((transcript, action) => {
    const nextMessage = appendVoiceTranscript(messageRef.current, transcript);
    messageRef.current = nextMessage;
    onMessageChange(nextMessage);
    setSubmissionError(null);
    if (action === "send") {
      void submitCurrentRef.current(nextMessage);
      return;
    }
    if (action === "create_draft") {
      void submitCurrentRef.current(nextMessage, { draft: true });
      return;
    }
    requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }));
  }), [onMessageChange, registerDraft]);

  const handleSubmit = useCallback((event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submitCurrent();
  }, [submitCurrent]);

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submitCurrent();
    }
  }, [submitCurrent]);

  const targetPrivateHidden = target?.kind === "workspace"
    && shouldObscurePrivateItem(isEffectivelyPrivate(target.workspace), showPrivateItems);
  const workspaceLabel = target?.kind === "workspace"
    ? (targetPrivateHidden ? PRIVATE_SIDEBAR_BADGE : target.workspace.name)
    : target?.kind === "auto"
      ? "Auto"
      : "Choose workspace";
  const feedbackError = attachmentError
    ?? submissionError
    ?? modelsError
    ?? (noConnectedModelsError ? "No connected models are available." : null);
  const canRetryModels = Boolean(
    selectedWorkspace
    && !modelsLoading
    && (modelsError || noConnectedModelsError)
    && !attachmentError,
  );

  return (
    <div ref={surfaceRef} className="clanky-home-composer w-full">
      <ImageAttachmentControl
        ref={attachmentControlRef}
        attachments={attachments}
        onChange={setAttachments}
        disabled={controlsDisabled}
        showPreviewList={false}
        showErrorText={false}
        onErrorChange={setAttachmentError}
      />
      {showVoicePanel ? (
        <VoiceListeningPanel
          voice={voice}
          sendDisabled={controlsDisabled || sendDisabled}
          onCreateDraft={canCreateDraft && !controlsDisabled ? voice.stopAndCreateDraft : undefined}
        />
      ) : (
        <form onSubmit={handleSubmit}>
          <div className="clanky-composer-dock !p-0">
            <label htmlFor={inputId} className="sr-only">Message</label>
            {(uploadProgress || feedbackError) ? (
              <div className="clanky-composer-feedback">
                {uploadProgress ? (
                  <p className="text-xs text-[var(--wapp-muted)]" aria-live="polite">
                    {formatUploadProgress(uploadProgress)}
                  </p>
                ) : null}
                {feedbackError ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <p role="alert" className="text-xs text-[var(--wapp-danger)]">
                      {feedbackError}
                    </p>
                    {canRetryModels ? (
                      <Button
                        type="button"
                        size="sm"
                        disabled={modelsLoading || submitting}
                        onClick={handleRetryModels}
                      >
                        Retry
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}
            <div className="clanky-composer-box">
              <ImageAttachmentPreviewList
                strip
                attachments={attachments}
                onRemoveAttachment={handleRemoveAttachment}
                disabled={controlsDisabled}
              />
              <div className="clanky-composer-editor">
                <textarea
                  ref={textareaRef}
                  id={inputId}
                  placeholder="Message"
                  value={message}
                  onChange={(event) => {
                    onMessageChange(event.target.value);
                    if (submissionError) setSubmissionError(null);
                  }}
                  onKeyDown={handleKeyDown}
                  onPaste={handlePaste}
                  disabled={controlsDisabled}
                  rows={2}
                />
                <textarea ref={measureRef} readOnly aria-hidden="true" tabIndex={-1} />
              </div>
              {canEditEffort && effortTrayOpen ? (
                <div className="clanky-composer-effort-tray">
                  <EffortSlider
                    options={effortOptions}
                    value={currentEffort}
                    disabled={effortLocked}
                    ariaLabel="Reasoning effort"
                    onChange={(nextEffort) => {
                      if (!activeSelection) return;
                      onSelectedModelKeyChange(
                        makeScopedModelKey(
                          activeSelection.adapter,
                          activeSelection.model.providerID,
                          activeSelection.model.modelID,
                          nextEffort,
                        ),
                      );
                    }}
                  />
                </div>
              ) : null}
              <div className="clanky-composer-actions">
                <button
                  type="button"
                  aria-label="Attach"
                  title={attachmentLimitReached ? "Attachment limit reached" : "Attach"}
                  disabled={controlsDisabled || attachmentLimitReached}
                  onClick={() => attachmentControlRef.current?.openFilePicker()}
                >
                  <PaperclipIcon size="h-5 w-5" />
                </button>
                <button
                  type="button"
                  className="clanky-composer-workspace"
                  aria-label={`Workspace: ${workspaceLabel}`}
                  title={workspaceLabel}
                  aria-haspopup="dialog"
                  disabled={submitting || (!hasWritableWorkspaces && !quickChatConfigured)}
                  onClick={onOpenWorkspacePicker}
                >
                  <span>{workspaceLabel}</span>
                  <ActionIcon name="down" size="size-[15px]" />
                </button>
                {selectedWorkspace ? (
                  <ComposerModelSelector
                    key={selectedWorkspace.id}
                    currentModelKey=""
                    showCurrentModelOption={false}
                    value={activeModelKey}
                    onChange={onSelectedModelKeyChange}
                    providerGroups={providerGroups}
                    discoveredVariants={discoveredVariants}
                    onDiscoveredVariants={handleDiscoveredVariants}
                    loading={modelsLoading}
                    disabled={controlsDisabled}
                    error={modelsError}
                    onRetry={handleRetryModels}
                  />
                ) : null}
                {canEditEffort ? (
                  <button
                    type="button"
                    className="clanky-composer-effort-btn clanky-effort-gauge-btn"
                    data-tone={effortMeta.tone}
                    aria-label={`Effort: ${formatEffortLabel(currentEffort)}`}
                    title={`Effort: ${formatEffortLabel(currentEffort)}`}
                    aria-expanded={effortTrayOpen}
                    disabled={effortLocked}
                    onClick={() => setEffortTrayOpen((open) => !open)}
                  >
                    <EffortRingGauge options={effortOptions} value={currentEffort} size={28} />
                  </button>
                ) : null}
                <span className="flex-1" />
                {voice.available ? (
                  <FocusPreservingButton
                    type="button"
                    aria-label="Dictate"
                    title="Dictate"
                    disabled={!canDictate}
                    onClick={() => void voice.start()}
                  >
                    <MicrophoneIcon size="h-5 w-5" />
                  </FocusPreservingButton>
                ) : null}
                <ComposerSendButton
                  disabled={sendDisabled}
                  empty={!hasContent}
                  label="Send"
                  onStartVoice={canDictate ? voice.start : undefined}
                  onCreateDraft={hasContent && canCreateDraft ? () => void submitCurrent(undefined, { draft: true }) : undefined}
                >
                  <ArrowUpIcon size="h-5 w-5" />
                </ComposerSendButton>
              </div>
            </div>
          </div>
        </form>
      )}
    </div>
  );
}

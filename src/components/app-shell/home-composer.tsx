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
  type ComposerAttachment,
  type HarnessAdapter,
  type ModelConfig,
  type RecentWorkspaceChatModel,
  type Workspace,
} from "@/shared";
import type { ModelInfo } from "@/contracts";
import { apiRequest } from "../../lib/api-client";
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
  getAvailableModelKey,
  getDefaultModelVariant,
  getModelEffortOptions,
  makeBaseModelKey,
  makeModelKey,
  parseModelKey,
} from "../ModelSelector";
import { ComposerModelSelector } from "../conversation-composer/composer-model-selector";
import { useComposerLayout } from "../conversation-composer/use-composer-layout";
import { useConversationVoice } from "../conversation-composer/use-conversation-voice";
import { VoiceListeningPanel } from "../conversation-composer/voice-listening-panel";
import { isCreatedAfter } from "./shell-types";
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
  workspaceAdapter?: HarnessAdapter;
  quickChatModel?: ModelConfig | null;
  latestWorkspaceChat?: RecentWorkspaceChatModel | null;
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
  }) => Promise<void>;
}

interface WorkspaceModelsState {
  scopeKey: string | null;
  models: ModelInfo[];
  recent: RecentWorkspaceChatModel | null;
  loading: boolean;
  error: string | null;
}

const EMPTY_MODELS: ModelInfo[] = [];

function resolvePreferredWorkspaceModelKey(
  models: readonly ModelInfo[],
  preferred: ModelConfig | null | undefined,
  discoveredVariants: Record<string, string[]>,
): string {
  if (!preferred) return "";
  const match = models.find(
    (entry) => entry.connected
      && entry.providerID === preferred.providerID
      && entry.modelID === preferred.modelID,
  );
  if (!match) return "";
  const baseKey = makeBaseModelKey(match.providerID, match.modelID);
  const knownVariants = discoveredVariants[baseKey] ?? match.variants;
  if (knownVariants && knownVariants.length > 0) {
    const nextVariant = knownVariants.includes(preferred.variant)
      ? preferred.variant
      : getDefaultModelVariant({ variants: knownVariants });
    return makeModelKey(match.providerID, match.modelID, nextVariant);
  }
  return makeModelKey(match.providerID, match.modelID, preferred.variant);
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
  workspaceAdapter,
  quickChatModel = null,
  latestWorkspaceChat = null,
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
  const [modelsReloadToken, setModelsReloadToken] = useState(0);
  const [modelsState, setModelsState] = useState<WorkspaceModelsState>({
    scopeKey: null,
    models: [],
    recent: null,
    loading: false,
    error: null,
  });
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
  const resolvedAdapter = selectedWorkspace
    ? (workspaceAdapter ?? selectedWorkspace.serverSettings.agent.adapter)
    : undefined;
  const workspaceScopeKey = selectedWorkspaceId && resolvedAdapter
    ? `${selectedWorkspaceId}:${resolvedAdapter}`
    : null;

  const handleDiscoveredVariants = useCallback((baseKey: string, variants: string[]) => {
    setDiscoveredVariants((current) => ({ ...current, [baseKey]: variants }));
  }, []);

  const handleRetryModels = useCallback(() => {
    setSubmissionError(null);
    setDiscoveredVariants({});
    setModelsReloadToken((token) => token + 1);
  }, []);

  useEffect(() => {
    setDiscoveredVariants({});
    setEffortTrayOpen(false);
    setSubmissionError(null);
  }, [workspaceScopeKey]);

  useEffect(() => {
    if (!selectedWorkspaceId || !resolvedAdapter || !workspaceScopeKey) {
      setModelsState({
        scopeKey: null,
        models: [],
        recent: null,
        loading: false,
        error: null,
      });
      return;
    }

    const controller = new AbortController();
    const params = new URLSearchParams({
      workspaceId: selectedWorkspaceId,
      adapter: resolvedAdapter,
    });
    const query = params.toString();

    setModelsState({
      scopeKey: workspaceScopeKey,
      models: [],
      recent: null,
      loading: true,
      error: null,
    });

    void Promise.all([
      apiRequest<ModelInfo[]>(`/api/models?${query}`, {
        signal: controller.signal,
        action: "Load workspace models",
        fallbackMessage: "Failed to load workspace models",
      }),
      apiRequest<{ recent: RecentWorkspaceChatModel | null }>(`/api/models/recent?${query}`, {
        signal: controller.signal,
        action: "Load recent workspace model",
        fallbackMessage: "Failed to load recent workspace model",
      }).catch(() => ({ recent: null })),
    ])
      .then(([models, recentResult]) => {
        if (controller.signal.aborted) return;
        setModelsState({
          scopeKey: workspaceScopeKey,
          models,
          recent: recentResult.recent,
          loading: false,
          error: null,
        });
      })
      .catch((error) => {
        if (controller.signal.aborted || (error instanceof DOMException && error.name === "AbortError")) {
          return;
        }
        setModelsState({
          scopeKey: workspaceScopeKey,
          models: [],
          recent: null,
          loading: false,
          error: error instanceof Error && error.message ? error.message : String(error),
        });
      });

    return () => controller.abort();
  }, [modelsReloadToken, resolvedAdapter, selectedWorkspaceId, workspaceScopeKey]);

  const modelsScopeMatches = Boolean(workspaceScopeKey && modelsState.scopeKey === workspaceScopeKey);
  const models = modelsScopeMatches ? modelsState.models : EMPTY_MODELS;
  const modelsLoading = Boolean(workspaceScopeKey) && (!modelsScopeMatches || modelsState.loading);
  const modelsError = modelsScopeMatches ? modelsState.error : null;
  const serverRecent = modelsScopeMatches ? modelsState.recent : null;

  const recentWorkspaceModel = useMemo(() => {
    if (!selectedWorkspace) return null;
    if (
      latestWorkspaceChat
      && (
        !serverRecent
        || latestWorkspaceChat.chatId === serverRecent.chatId
        || isCreatedAfter(
          { createdAt: latestWorkspaceChat.createdAt, id: latestWorkspaceChat.chatId },
          { createdAt: serverRecent.createdAt, id: serverRecent.chatId },
        )
      )
    ) {
      return latestWorkspaceChat.model;
    }
    return serverRecent?.model ?? null;
  }, [latestWorkspaceChat, selectedWorkspace, serverRecent]);

  const activeModelKey = useMemo(() => {
    if (!selectedWorkspace || modelsLoading || models.length === 0) return "";
    return resolvePreferredWorkspaceModelKey(models, parseModelKey(selectedModelKey), discoveredVariants)
      || resolvePreferredWorkspaceModelKey(models, quickChatModel, discoveredVariants)
      || resolvePreferredWorkspaceModelKey(models, recentWorkspaceModel, discoveredVariants)
      || getAvailableModelKey(models);
  }, [
    discoveredVariants,
    models,
    modelsLoading,
    quickChatModel,
    recentWorkspaceModel,
    selectedModelKey,
    selectedWorkspace,
  ]);

  const activeParsedModel = useMemo(() => parseModelKey(activeModelKey), [activeModelKey]);
  const activeBaseModelKey = activeParsedModel
    ? makeBaseModelKey(activeParsedModel.providerID, activeParsedModel.modelID)
    : null;
  const activeModelInfo = useMemo(
    () => activeParsedModel
      ? models.find(
          (entry) => entry.providerID === activeParsedModel.providerID
            && entry.modelID === activeParsedModel.modelID,
        )
      : undefined,
    [activeParsedModel, models],
  );

  // Lazily populate variants for the active model if its provider didn't return them upfront.
  useEffect(() => {
    if (
      !selectedWorkspace
      || !resolvedAdapter
      || !activeParsedModel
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
      activeParsedModel.modelID,
      controller.signal,
      resolvedAdapter,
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
    activeParsedModel,
    discoveredVariants,
    handleDiscoveredVariants,
    resolvedAdapter,
    selectedWorkspace,
  ]);

  const effortOptions = useMemo(() => {
    if (!selectedWorkspace || modelsLoading || !activeModelInfo) return [];
    const baseVariants = (activeBaseModelKey ? discoveredVariants[activeBaseModelKey] : undefined)
      ?? activeModelInfo.variants;
    const mergedVariants = activeParsedModel?.variant
      && baseVariants
      && baseVariants.length > 0
      && !baseVariants.includes(activeParsedModel.variant)
      ? [...baseVariants, activeParsedModel.variant]
      : baseVariants;
    return getModelEffortOptions(mergedVariants);
  }, [
    activeBaseModelKey,
    activeModelInfo,
    activeParsedModel?.variant,
    discoveredVariants,
    modelsLoading,
    selectedWorkspace,
  ]);

  const currentEffort = activeParsedModel?.variant ?? "";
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
  const workspaceModelReady = Boolean(!modelsLoading && activeParsedModel && activeModelInfo?.connected);
  const noConnectedModelsError = Boolean(
    selectedWorkspace && !modelsLoading && !modelsError && !activeModelInfo?.connected,
  );
  const canSend = hasContent
    && !submitting
    && target !== null
    && (target.kind === "auto" || workspaceModelReady);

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

  const submitCurrent = useCallback(async (promptOverride?: string) => {
    const promptToSend = (promptOverride ?? messageRef.current).trim();
    const attachmentsToSend = attachmentsRef.current;
    if (submitting || (promptToSend.length === 0 && attachmentsToSend.length === 0)) return;
    if (!target) {
      setSubmissionError("Choose a workspace to send this message.");
      onOpenWorkspacePicker();
      return;
    }

    if (target.kind === "workspace") {
      if (modelsLoading) return;
      if (!activeParsedModel || !activeModelInfo?.connected || !resolvedAdapter) {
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
          adapter: resolvedAdapter!,
          model: {
            providerID: activeParsedModel!.providerID,
            modelID: activeParsedModel!.modelID,
            variant: activeParsedModel!.variant,
          },
          prompt: promptToSend,
          attachments: attachmentsToSend,
        });
      }
      attachmentsRef.current = [];
      setAttachments([]);
      setAttachmentError(null);
    } catch (error) {
      setSubmissionError(
        error instanceof Error && error.message ? error.message : "Failed to send message.",
      );
    } finally {
      setSubmitting(false);
      setUploadProgress(null);
    }
  }, [
    activeModelInfo?.connected,
    activeParsedModel,
    modelsError,
    modelsLoading,
    onOpenWorkspacePicker,
    onSubmitAuto,
    onSubmitWorkspace,
    resolvedAdapter,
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
          sendDisabled={controlsDisabled || target === null || (target.kind === "workspace" && !workspaceModelReady)}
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
                      if (!activeParsedModel) return;
                      onSelectedModelKeyChange(
                        makeModelKey(
                          activeParsedModel.providerID,
                          activeParsedModel.modelID,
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
                    key={workspaceScopeKey ?? selectedWorkspace.id}
                    workspaceId={selectedWorkspace.id}
                    adapter={resolvedAdapter}
                    currentModelKey=""
                    showCurrentModelOption={false}
                    value={activeModelKey}
                    onChange={onSelectedModelKeyChange}
                    models={models}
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
                <button
                  type="submit"
                  className="clanky-composer-send"
                  aria-label="Send"
                  title="Send"
                  disabled={!canSend}
                >
                  <ArrowUpIcon size="h-5 w-5" />
                </button>
              </div>
            </div>
          </div>
        </form>
      )}
    </div>
  );
}

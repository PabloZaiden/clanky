import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ForwardedRef,
} from "react";
import { FocusPreservingButton } from "@pablozaiden/webapp/web";
import { useVoiceAudioOwner } from "../../lib/voice-audio-ownership";
import {
  ImageAttachmentControl,
  ImageAttachmentPreviewList,
} from "../ImageAttachmentControl";
import { ConversationTemplateSelector } from "../conversation-template-selector";
import {
  MicrophoneIcon,
  PaperclipIcon,
} from "../common";
import { ArrowUpIcon } from "../common/Icons";
import {
  EffortRingGauge,
  EffortSlider,
  formatEffortLabel,
  getEffortVisualMeta,
} from "../effort-control";
import {
  discoverModelVariants,
  getModelEffortOptions,
  makeBaseModelKey,
  makeModelKey,
  parseModelKey,
} from "../ModelSelector";
import { VoiceListeningPanel } from "./voice-listening-panel";
import { ComposerSendButton } from "./composer-send-button";
import { ComposerModelSelector } from "./composer-model-selector";
import { useConversationComposer } from "./use-conversation-composer";
import { useComposerLayout } from "./use-composer-layout";
import type {
  ConversationComposerHandle,
  ConversationComposerProps,
} from "./types";
import "./composer.css";

function ThinkingSpinner({ className = "border-blue-500" }: { className?: string }) {
  return (
    <span
      className={`inline-block h-4 w-4 animate-spin rounded-full border-2 ${className} border-t-transparent`}
      aria-hidden="true"
    />
  );
}

function ConversationComposerInner(
  props: ConversationComposerProps,
  ref: ForwardedRef<ConversationComposerHandle>,
) {
  const {
    active,
    modelEnabled = true,
    modelWorkspaceId,
    modelAdapter,
    modelCatalogKey,
    status,
    questionAnswerInputFocused = false,
    voice,
  } = props;
  const state = useConversationComposer(props);
  const {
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
    isComposerBusy,
    attachmentControlRef,
    composerFormRef,
    composerTextareaRef,
    isKeyboardVisible,
    viewportHeight,
    hasModelChange,
    messageInputId,
    hasContent,
    controlsDisabled,
    attachmentLimitReached,
    failedSideChatSubmissions,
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
  } = state;

  useImperativeHandle(ref, () => ({
    hasDraft,
    isBusy,
    restoreDraft,
  }), [hasDraft, isBusy, restoreDraft]);
  const showVoicePanel = voice.status !== "idle";
  const hideForQuestionAnswer = questionAnswerInputFocused && isKeyboardVisible;
  const { surfaceRef, measureRef } = useComposerLayout(
    composerTextareaRef, message, !showVoicePanel && !hideForQuestionAnswer,
  );
  const audioOwner = useVoiceAudioOwner();
  const canDictate = voice.available && !audioOwner && !controlsDisabled;
  const sendLabel = active ? "Queue message" : "Send";
  const sendDisabled = controlsDisabled
    || (!active && selectedModel.length > 0 && !selectedModelEnabled);
  const voicePanelWasVisibleRef = useRef(false);
  const [effortTrayOpen, setEffortTrayOpen] = useState(false);
  const [discoveredVariants, setDiscoveredVariants] = useState<Record<string, string[]>>({});
  const handleDiscoveredVariants = useCallback((baseKey: string, variants: string[]) => {
    setDiscoveredVariants((current) => ({ ...current, [baseKey]: variants }));
  }, []);

  useEffect(() => {
    setDiscoveredVariants({});
    setEffortTrayOpen(false);
  }, [modelAdapter, modelCatalogKey, modelWorkspaceId]);

  const activeModelKey = selectedModel || currentModelKey;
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
    if (!modelEnabled || !modelWorkspaceId || !activeParsedModel || !activeBaseModelKey || !activeModelInfo?.connected) {
      return;
    }
    const knownVariants = discoveredVariants[activeBaseModelKey] ?? activeModelInfo.variants;
    if (knownVariants && knownVariants.length > 0) {
      return;
    }
    const controller = new AbortController();
    void discoverModelVariants(modelWorkspaceId, activeParsedModel.modelID, controller.signal, modelAdapter)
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
    modelAdapter,
    modelEnabled,
    modelWorkspaceId,
  ]);

  const effortOptions = useMemo(() => {
    if (!modelEnabled || modelsLoading || !activeModelInfo) return [];
    const baseVariants = (activeBaseModelKey ? discoveredVariants[activeBaseModelKey] : undefined)
      ?? activeModelInfo.variants;
    const mergedVariants = activeParsedModel?.variant
      && baseVariants
      && baseVariants.length > 0
      && !baseVariants.includes(activeParsedModel.variant)
      ? [...baseVariants, activeParsedModel.variant]
      : baseVariants;
    return getModelEffortOptions(mergedVariants);
  }, [activeBaseModelKey, activeModelInfo, activeParsedModel?.variant, discoveredVariants, modelEnabled, modelsLoading]);

  const currentEffort = activeParsedModel?.variant ?? "";
  const canEditEffort = effortOptions.length >= 2;
  const effortMeta = useMemo(
    () => getEffortVisualMeta(effortOptions, currentEffort),
    [currentEffort, effortOptions],
  );
  const effortLocked = controlsDisabled || !activeModelInfo?.connected;

  useEffect(() => {
    if (!canEditEffort || showVoicePanel || effortLocked) {
      setEffortTrayOpen(false);
    }
  }, [canEditEffort, effortLocked, showVoicePanel]);

  useEffect(() => {
    if (voicePanelWasVisibleRef.current && !showVoicePanel) {
      const field = composerTextareaRef.current;
      field?.focus({ preventScroll: true });
      field?.setSelectionRange(field.value.length, field.value.length);
    }
    voicePanelWasVisibleRef.current = showVoicePanel;
  }, [composerTextareaRef, showVoicePanel]);

  return (
    <div
      ref={surfaceRef}
      hidden={hideForQuestionAnswer}
      aria-hidden={hideForQuestionAnswer || undefined}
      className="clanky-conversation-composer-surface"
      data-clanky-composer
      data-keyboard={isKeyboardVisible || undefined}
      data-compact={viewportHeight < 390 || undefined}
      data-short={viewportHeight < 235 || undefined}
    >
      {/* Keep preview URLs alive while dictation replaces the editor. */}
      <ImageAttachmentControl
        ref={attachmentControlRef}
        attachments={attachments}
        onChange={setAttachments}
        disabled={controlsDisabled || showVoicePanel}
        showPreviewList={false}
        showErrorText={false}
        onErrorChange={setAttachmentError}
      />
      {showVoicePanel ? (
        <VoiceListeningPanel
          voice={voice}
          sendLabel={sendLabel}
          sendDisabled={sendDisabled}
          onCreateDraft={props.onCreateDraft ? voice.stopAndCreateDraft : undefined}
          onSendAsSideChat={props.onSubmitAsSideChat ? voice.stopAndSendAsSideChat : undefined}
        />
      ) : (
        <form
          ref={composerFormRef}
          onSubmit={(event) => {
            setEffortTrayOpen(false);
            void handleSubmit(event);
          }}
        >
          <div className="clanky-composer-dock">
            <label htmlFor={messageInputId} className="sr-only">Message</label>
            <div className="clanky-composer-feedback">
              {status && (
                <div
                  className="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400"
                  aria-live="polite"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <ThinkingSpinner />
                    <span className="truncate">{status.label}</span>
                  </div>
                  {status.onCancel && (
                    <button
                      type="button"
                      onClick={status.onCancel}
                      className="shrink-0 underline decoration-dotted underline-offset-2 hover:text-slate-800 dark:hover:text-slate-200"
                    >
                      Cancel
                    </button>
                  )}
                </div>
              )}
              {(attachmentError || submissionError) && (
                <p role="alert" className="text-xs text-red-600 dark:text-red-400">
                  {attachmentError ?? submissionError}
                </p>
              )}
              {failedSideChatSubmissions.map((entry) => {
                const previewText = entry.message.replace(/\s+/g, " ").trim()
                  || `${entry.attachments.length} attachment${entry.attachments.length === 1 ? "" : "s"}`;
                return (
                  <div
                    key={entry.id}
                    role="alert"
                    data-clanky-failed-side-chat={entry.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 text-xs text-red-700 dark:text-red-300"
                  >
                    <span className="min-w-0 flex-1 truncate">
                      Side chat failed: {previewText}
                      {entry.error ? ` — ${entry.error}` : ""}
                    </span>
                    <div className="flex shrink-0 items-center gap-2">
                      {props.onSubmitAsSideChat && (
                        <button
                          type="button"
                          onClick={() => handleRetryFailedSideChatSubmission(entry.id)}
                          disabled={controlsDisabled}
                          className="font-medium underline underline-offset-2 hover:opacity-80 disabled:opacity-50"
                        >
                          Retry
                        </button>
                      )}
                      {!hasContent && (
                        <button
                          type="button"
                          onClick={() => handleRestoreFailedSideChatSubmission(entry.id)}
                          disabled={controlsDisabled}
                          className="underline underline-offset-2 hover:opacity-80 disabled:opacity-50"
                        >
                          Restore
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => handleDismissFailedSideChatSubmission(entry.id)}
                        className="underline underline-offset-2 hover:opacity-80"
                      >
                        Dismiss
                      </button>
                    </div>
                  </div>
                );
              })}
              {modelEnabled && selectedModel && !selectedModelEnabled && (
                <p role="alert" className="text-xs text-red-600 dark:text-red-400">
                  The selected model's provider is not connected. Please select a different model.
                </p>
              )}
            </div>
            <div className="clanky-composer-box">
              <ImageAttachmentPreviewList
                strip
                attachments={attachments}
                onRemoveAttachment={handleRemoveAttachment}
                disabled={controlsDisabled}
              />
              <div className="clanky-composer-editor">
                <textarea
                  ref={composerTextareaRef}
                  id={messageInputId}
                  placeholder="Message"
                  value={message}
                  onChange={(event) => setMessage(event.target.value)}
                  onKeyDown={handleComposerKeyDown}
                  onPaste={handlePaste}
                  disabled={controlsDisabled}
                  rows={2}
                />
                <textarea ref={measureRef} readOnly aria-hidden="true" tabIndex={-1} />
              </div>
              {canEditEffort && effortTrayOpen && (
                <div className="clanky-composer-effort-tray">
                  <EffortSlider
                    options={effortOptions}
                    value={currentEffort}
                    disabled={effortLocked}
                    ariaLabel="Reasoning effort"
                    onChange={(nextEffort) => {
                      if (!activeParsedModel) return;
                      const nextKey = makeModelKey(
                        activeParsedModel.providerID,
                        activeParsedModel.modelID,
                        nextEffort,
                      );
                      setSelectedModel(nextKey === currentModelKey ? "" : nextKey);
                    }}
                  />
                </div>
              )}
              <div className="clanky-composer-actions">
                <button type="button" aria-label="Attach" title={attachmentLimitReached ? "Attachment limit reached" : "Attach"}
                  disabled={controlsDisabled || attachmentLimitReached}
                  onClick={() => attachmentControlRef.current?.openFilePicker()}>
                  <PaperclipIcon size="h-5 w-5" />
                </button>
                <ConversationTemplateSelector
                  onPromptChange={(prompt) => {
                    setMessage(prompt);
                    const field = composerTextareaRef.current;
                    // The sheet keeps the editor inert until the choice closes it.
                    requestAnimationFrame(() => field?.focus({ preventScroll: true }));
                  }}
                  currentPrompt={message}
                  disabled={controlsDisabled}
                />
                {modelEnabled && (
                  <ComposerModelSelector
                    key={`${modelCatalogKey ?? modelWorkspaceId ?? ""}:${modelAdapter ?? ""}`}
                    workspaceId={modelWorkspaceId}
                    adapter={modelAdapter}
                    value={selectedModel}
                    onChange={setSelectedModel}
                    models={models}
                    discoveredVariants={discoveredVariants}
                    onDiscoveredVariants={handleDiscoveredVariants}
                    loading={modelsLoading}
                    disabled={controlsDisabled}
                    currentModelKey={currentModelKey}
                  />
                )}
                {canEditEffort && (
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
                )}
                <div className="flex-1" />
                <button type="button" aria-label="Dictate" title="Dictate" disabled={!canDictate}
                  onClick={() => void voice.start()}>
                  <MicrophoneIcon size="h-5 w-5" />
                </button>
                {active && !hasContent ? (
                  <FocusPreservingButton
                    type="button"
                    onClick={() => void handleInterrupt()}
                    disabled={controlsDisabled}
                    aria-busy={isComposerBusy || undefined}
                    aria-label="Interrupt"
                    title="Interrupt"
                  >
                    <span className="clanky-composer-submit" aria-hidden="true">
                      {isComposerBusy ? <ThinkingSpinner className="border-current" /> : (
                        <svg width="20" height="20" viewBox="0 0 20 20">
                          <rect x="4" y="4" width="12" height="12" rx="2" fill="currentColor" />
                        </svg>
                      )}
                    </span>
                  </FocusPreservingButton>
                ) : (
                  <ComposerSendButton
                    disabled={sendDisabled}
                    label={sendLabel}
                    empty={!hasContent && !hasModelChange}
                    onStartVoice={canDictate && !active ? voice.start : undefined}
                    onCreateDraft={props.onCreateDraft && hasContent ? handleCreateDraft : undefined}
                    onSendAsSideChat={props.onSubmitAsSideChat && hasContent ? handleSubmitAsSideChat : undefined}
                  >
                    {isComposerBusy ? (
                      <ThinkingSpinner className="border-current" />
                    ) : (
                      <ArrowUpIcon size="h-5 w-5" />
                    )}
                  </ComposerSendButton>
                )}
              </div>
            </div>
          </div>
        </form>
      )}
    </div>
  );
}

export const ConversationComposer = forwardRef<
  ConversationComposerHandle,
  ConversationComposerProps
>(ConversationComposerInner);

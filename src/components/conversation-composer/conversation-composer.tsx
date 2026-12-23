import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type ForwardedRef } from "react";
import { FocusPreservingButton, Modal } from "@pablozaiden/webapp/web";
import { useLiveVoiceBusy } from "../../lib/voice-audio-ownership";
import { getModelDisplayName, ModelSelector } from "../ModelSelector";
import {
  ImageAttachmentControl,
  ImageAttachmentPreviewList,
} from "../ImageAttachmentControl";
import { ConversationTemplateSelector } from "../conversation-template-selector";
import {
  Button,
  MicrophoneIcon,
  PaperclipIcon,
  SlidersIcon,
} from "../common";
import { ArrowUpIcon } from "../common/Icons";
import { VoiceListeningPanel } from "./voice-listening-panel";
import { ComposerSendButton } from "./composer-send-button";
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
    attachmentsEnabled = true,
    modelEnabled = true,
    modelWorkspaceId,
    notice,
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
    selectedTemplate,
    setSelectedTemplate,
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
    modelSelectId,
    messageInputId,
    hasContent,
    hasAttachmentWithoutMessage,
    controlsDisabled,
    attachmentLimitReached,
    handleSubmit,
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
  const showVoicePanel = Boolean(voice && voice.status !== "idle");
  const hideForQuestionAnswer = questionAnswerInputFocused && isKeyboardVisible;
  const { surfaceRef, measureRef } = useComposerLayout(
    composerTextareaRef, message, !showVoicePanel && !hideForQuestionAnswer,
  );
  const [showModel, setShowModel] = useState(false);
  const currentModel = getModelDisplayName(models, currentModelKey);
  const modelLabel = selectedModel ? getModelDisplayName(models, selectedModel) : currentModel;
  const liveVoiceBusy = useLiveVoiceBusy();
  const canDictate = voice?.available && !liveVoiceBusy && !controlsDisabled && !hasContent;
  const voicePanelWasVisibleRef = useRef(false);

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
      {showVoicePanel && voice ? (
        <VoiceListeningPanel voice={voice} />
      ) : (
        <form
          ref={composerFormRef}
          onSubmit={(event) => {
            void handleSubmit(event);
          }}
        >
          <div className="clanky-composer-dock">
            <label htmlFor={messageInputId} className="sr-only">Message</label>
            {attachmentsEnabled && (
              <ImageAttachmentControl
                ref={attachmentControlRef}
                attachments={attachments}
                onChange={setAttachments}
                disabled={controlsDisabled}
                iconOnly
                showTrigger={false}
                showPreviewList={false}
                showErrorText={false}
                onErrorChange={setAttachmentError}
              />
            )}
            <div className="clanky-composer-feedback">
              {notice && (
                <div className="flex items-center justify-between gap-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-100">
                  <span>{notice.message}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => void notice.onAction()}
                  >
                    {notice.actionLabel}
                  </Button>
                </div>
              )}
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
              <div className="clanky-composer-actions">
                {attachmentsEnabled && (
                  <button type="button" aria-label="Attach" title={attachmentLimitReached ? "Attachment limit reached" : "Attach"}
                    disabled={controlsDisabled || attachmentLimitReached}
                    onClick={() => attachmentControlRef.current?.openFilePicker()}>
                    <PaperclipIcon size="h-5 w-5" />
                  </button>
                )}
                <ConversationTemplateSelector
                  selectedTemplate={selectedTemplate}
                  onChange={setSelectedTemplate}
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
                  <>
                    <button type="button" className="clanky-composer-model" aria-label="Model" title={modelLabel}
                      aria-haspopup="dialog" disabled={controlsDisabled} onClick={() => setShowModel(true)}>
                      <SlidersIcon size="h-5 w-5" />
                      <span>{modelLabel}</span>
                      <svg width="15" height="15" aria-hidden="true" viewBox="0 0 24 24" fill="none"
                        stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                        <path d="m6 9 6 6 6-6" />
                      </svg>
                    </button>
                    <Modal isOpen={showModel} onClose={() => setShowModel(false)} title="Model" className="clanky-chat-sheet">
                      <div className="mb-3 flex justify-between gap-2">
                        <span>Current model</span>
                        <span className="text-right text-[var(--wapp-muted)]">{currentModel}</span>
                      </div>
                      <ModelSelector
                        id={modelSelectId}
                        ariaLabel="Model"
                        value={selectedModel}
                        onChange={setSelectedModel}
                        models={models}
                        loading={modelsLoading}
                        disabled={controlsDisabled || active}
                        showDisconnected
                        currentModelKey={currentModelKey}
                        variantDiscovery={modelWorkspaceId ? { workspaceId: modelWorkspaceId } : undefined}
                        placeholder={currentModel}
                        loadingText="Loading..."
                        emptyText="No models available"
                        className="clanky-composer-field clanky-composer-select block w-full rounded-md px-3 py-2 disabled:opacity-60"
                      />
                    </Modal>
                  </>
                )}
                <div className="flex-1" />
                {voice && (
                  <button type="button" aria-label="Dictate" title="Dictate" disabled={!canDictate}
                    onClick={() => void voice.start()}>
                    <MicrophoneIcon size="h-5 w-5" />
                  </button>
                )}
                {active && !hasContent && props.onInterrupt ? (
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
                    disabled={
                      controlsDisabled
                      || hasAttachmentWithoutMessage
                      || (!active && selectedModel.length > 0 && !selectedModelEnabled)
                    }
                    label={active ? "Queue message" : "Send"}
                    empty={!hasContent && !hasModelChange}
                    onStartVoice={canDictate && !active ? voice.start : undefined}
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

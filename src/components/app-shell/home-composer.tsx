import {
  useCallback,
  useEffect,
  useId,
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
  type Workspace,
} from "@/shared";
import { revokeComposerAttachments, type AttachmentUploadProgress } from "../../lib/image-attachments";
import { isEffectivelyPrivate, PRIVATE_SIDEBAR_BADGE, shouldObscurePrivateItem } from "../../lib/private-items";
import { useVoiceAudioOwner } from "../../lib/voice-audio-ownership";
import {
  ImageAttachmentControl,
  ImageAttachmentPreviewList,
  type ImageAttachmentControlHandle,
} from "../ImageAttachmentControl";
import { MicrophoneIcon, PaperclipIcon } from "../common";
import { ActionIcon, ArrowUpIcon } from "../common/Icons";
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
    prompt: string;
    attachments: ComposerAttachment[];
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
  const canSend = hasContent && !submitting && target !== null;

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
    onOpenWorkspacePicker,
    onSubmitAuto,
    onSubmitWorkspace,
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

  return (
    <div ref={surfaceRef} className="w-full">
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
          sendDisabled={controlsDisabled || target === null}
        />
      ) : (
        <form onSubmit={handleSubmit}>
          <div className="clanky-composer-dock !p-0">
            <label htmlFor={inputId} className="sr-only">Message</label>
            {(uploadProgress || attachmentError || submissionError) ? (
              <div className="clanky-composer-feedback">
                {uploadProgress ? (
                  <p className="text-xs text-[var(--wapp-muted)]" aria-live="polite">
                    {formatUploadProgress(uploadProgress)}
                  </p>
                ) : null}
                {(attachmentError || submissionError) ? (
                  <p role="alert" className="text-xs text-[var(--wapp-danger)]">
                    {attachmentError ?? submissionError}
                  </p>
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
                  className="clanky-composer-model"
                  aria-label={`Workspace: ${workspaceLabel}`}
                  title={workspaceLabel}
                  aria-haspopup="dialog"
                  disabled={submitting || (!hasWritableWorkspaces && !quickChatConfigured)}
                  onClick={onOpenWorkspacePicker}
                >
                  <span>{workspaceLabel}</span>
                  <ActionIcon name="down" size="size-[15px]" />
                </button>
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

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
import { ArrowUpIcon } from "../common/Icons";
import { useComposerLayout } from "../conversation-composer/use-composer-layout";
import { useConversationVoice } from "../conversation-composer/use-conversation-voice";
import { VoiceListeningPanel } from "../conversation-composer/voice-listening-panel";
import "../conversation-composer/composer.css";

export type HomeComposerTarget =
  | { kind: "auto" }
  | { kind: "workspace"; workspace: Workspace };

interface HomeComposerProps {
  target: HomeComposerTarget | null;
  quickChatConfigured: boolean;
  hasWritableWorkspaces: boolean;
  showPrivateItems?: boolean;
  onOpenWorkspacePicker: () => void;
  onDraftChange?: (hasDraft: boolean) => void;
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

function WorkspaceChevronIcon() {
  return (
    <svg
      className="h-3.5 w-3.5 shrink-0 opacity-70"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      aria-hidden="true"
    >
      <path d="M4.5 6.5 8 10l3.5-3.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function HomeComposer({
  target,
  quickChatConfigured,
  hasWritableWorkspaces,
  showPrivateItems = false,
  onOpenWorkspacePicker,
  onDraftChange,
  onSubmitAuto,
  onSubmitWorkspace,
}: HomeComposerProps) {
  const inputId = useId();
  const [message, setMessage] = useState("");
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [submissionError, setSubmissionError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<AttachmentUploadProgress | null>(null);
  const attachmentControlRef = useRef<ImageAttachmentControlHandle | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const attachmentsRef = useRef<ComposerAttachment[]>(attachments);
  attachmentsRef.current = attachments;

  const { composer: voice } = useConversationVoice();
  const showVoicePanel = voice.status !== "idle";
  const audioOwner = useVoiceAudioOwner();
  const { surfaceRef, measureRef } = useComposerLayout(textareaRef, message, !showVoicePanel);

  useEffect(() => {
    const unregister = voice.registerDraft((transcript) => {
      setMessage((current) => appendVoiceTranscript(current, transcript));
      setSubmissionError(null);
      requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }));
    });
    return unregister;
  }, [voice]);

  useEffect(() => {
    onDraftChange?.(message.trim().length > 0 || attachments.length > 0);
  }, [attachments.length, message, onDraftChange]);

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

  const submitCurrent = useCallback(async () => {
    if (submitting || !hasContent) return;
    if (!target) {
      setSubmissionError("Choose a workspace to send this message.");
      onOpenWorkspacePicker();
      return;
    }

    const promptToSend = message.trim();
    const attachmentsToSend = attachments;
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
      setMessage("");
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
    attachments,
    hasContent,
    message,
    onOpenWorkspacePicker,
    onSubmitAuto,
    onSubmitWorkspace,
    submitting,
    target,
  ]);

  const handleSubmit = useCallback((event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submitCurrent();
  }, [submitCurrent]);

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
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
  const workspaceNeedsSelection = target === null;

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
        <VoiceListeningPanel voice={voice} />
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
                    setMessage(event.target.value);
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
                  className={`!w-auto !max-w-[220px] !px-2.5 !rounded-full gap-1.5 text-xs font-medium ${
                    workspaceNeedsSelection
                      ? "!text-[var(--wapp-accent)] !bg-[color-mix(in_srgb,var(--wapp-accent)_12%,transparent)]"
                      : "!bg-[color-mix(in_srgb,var(--wapp-text)_6%,transparent)]"
                  }`}
                  aria-label={`Workspace: ${workspaceLabel}`}
                  disabled={submitting || (!hasWritableWorkspaces && !quickChatConfigured)}
                  onClick={onOpenWorkspacePicker}
                >
                  <span className="truncate">{workspaceLabel}</span>
                  <WorkspaceChevronIcon />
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

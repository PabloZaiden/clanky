import {
  useMemo,
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type ClipboardEvent,
  type ForwardedRef,
} from "react";
import { FocusPreservingButton, Modal } from "@pablozaiden/webapp/web";
import type { ComposerAttachment } from "@/shared/message-attachments";
import {
  formatAttachmentSize,
  getMessageAttachmentExtension,
  getMessageAttachmentKind,
  MESSAGE_ATTACHMENT_LIMIT,
  MESSAGE_IMAGE_ACCEPT,
} from "@/shared/message-attachments";
import {
  createComposerAttachments,
  getClipboardAttachmentFiles,
  revokeComposerAttachments,
} from "../lib/image-attachments";
import { readClipboardContent } from "../utils";
import { ClipboardPasteIcon, CloseIcon, PaperclipIcon } from "./common";
import { ImageViewerModal } from "./ImageViewerModal";

interface ImageAttachmentControlProps {
  attachments: ComposerAttachment[];
  onChange: (attachments: ComposerAttachment[]) => void;
  disabled?: boolean;
  compact?: boolean;
  hint?: string;
  /** When true, render only a small icon button with no text or hint */
  iconOnly?: boolean;
  /** When false, suppress the attachment preview list. */
  showPreviewList?: boolean;
  /** When false, suppress the inline error text. */
  showErrorText?: boolean;
  /** Optional callback fired whenever the current error text changes. */
  onErrorChange?: (error: string | null) => void;
  /** When false, keep the input/ref mounted without rendering a visible picker button. */
  showTrigger?: boolean;
  /** When true, render a clipboard paste button beside the file picker. */
  showClipboardTrigger?: boolean;
  /** Receives ordinary clipboard text when no file is present. */
  onClipboardText?: (text: string) => void;
  imagesOnly?: boolean;
  otherAttachments?: ComposerAttachment[];
  onProcessingChange?: (processing: boolean) => void;
}

export interface ImageAttachmentControlHandle {
  handlePaste: (event: ClipboardEvent<HTMLInputElement | HTMLTextAreaElement>) => void;
  openFilePicker: () => void;
}

interface ImageAttachmentPreviewListProps {
  attachments: ComposerAttachment[];
  onRemoveAttachment: (attachmentId: string) => void;
  disabled?: boolean;
  strip?: boolean;
}

type PreviewableComposerAttachment = ComposerAttachment & { previewUrl: string };

function isPreviewableImage(
  attachment: ComposerAttachment,
): attachment is PreviewableComposerAttachment {
  return getMessageAttachmentKind(attachment) === "image" && typeof attachment.previewUrl === "string";
}

function FilePreview({ attachment }: { attachment: ComposerAttachment }) {
  const [text, setText] = useState("");
  const [error, setError] = useState(false);
  useEffect(() => {
    const file = attachment.file;
    if (!file || !file.type.startsWith("text/")) return;
    let active = true;
    const preview = file.slice(0, 64 * 1024);
    void preview.text().then((content) => {
      if (active) setText(preview.size < file.size ? `${content}…` : content);
    }).catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, [attachment.file]);
  return (
    <>
      <p>{attachment.filename}</p>
      <p className="text-sm text-[var(--wapp-muted)]">{formatAttachmentSize(attachment.size)}</p>
      {error && <p role="alert">Could not read the file preview.</p>}
      {text && <pre className="mt-3 whitespace-pre-wrap break-words">{text}</pre>}
    </>
  );
}

export function ImageAttachmentPreviewList({
  attachments,
  onRemoveAttachment,
  disabled = false,
  strip = false,
}: ImageAttachmentPreviewListProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedAttachment = attachments.find((attachment) => attachment.id === selectedId);
  const selectedImage = useMemo(() => selectedAttachment && isPreviewableImage(selectedAttachment) ? {
    src: selectedAttachment.previewUrl,
    alt: selectedAttachment.filename,
    title: selectedAttachment.filename,
    description: formatAttachmentSize(selectedAttachment.size),
  } : null, [selectedAttachment]);

  if (attachments.length === 0) {
    return null;
  }

  return (
    <>
      <div className={strip ? "clanky-composer-strip" : "flex flex-wrap gap-2"}>
        {attachments.map((attachment) => {
          const imageAttachment = isPreviewableImage(attachment) ? attachment : null;
          if (strip) {
            return (
              <div key={attachment.id}>
                <button type="button" onClick={() => setSelectedId(attachment.id)}
                  aria-label={`Preview ${attachment.filename}`} title={attachment.filename}>
                  {imageAttachment
                    ? <img src={imageAttachment.previewUrl} alt="" />
                    : <PaperclipIcon />}
                  <span className="truncate">{attachment.filename}</span>
                </button>
                <FocusPreservingButton type="button" onClick={() => onRemoveAttachment(attachment.id)}
                  disabled={disabled} aria-label={`Remove ${attachment.filename}`}>
                  <CloseIcon />
                </FocusPreservingButton>
              </div>
            );
          }
          const extension = getMessageAttachmentExtension(attachment.filename)
            .replace(".", "")
            .toUpperCase();
          return (
            <div
              key={attachment.id}
              className="group relative flex items-center gap-2 rounded-md border border-gray-200 bg-gray-50 px-2 py-2 dark:border-gray-700 dark:bg-neutral-800"
            >
              {imageAttachment ? (
                <button
                  type="button"
                  onClick={() => setSelectedId(imageAttachment.id)}
                  className="flex min-w-0 items-center gap-2 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gray-400 dark:focus-visible:ring-gray-500"
                  aria-label={`View ${attachment.filename}`}
                >
                  <img
                    src={attachment.previewUrl}
                    alt={attachment.filename}
                    className="h-10 w-10 rounded object-cover"
                  />
                  <div className="min-w-0">
                    <p className="max-w-32 truncate text-xs text-gray-700 dark:text-gray-200">
                      {attachment.filename}
                    </p>
                    <p className="text-[11px] text-gray-500 dark:text-gray-400">
                      {formatAttachmentSize(attachment.size)}
                    </p>
                  </div>
                </button>
              ) : (
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    aria-hidden="true"
                    className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded bg-gray-200 text-[10px] font-semibold text-gray-600 dark:bg-neutral-700 dark:text-gray-300"
                  >
                    {extension || "FILE"}
                  </span>
                  <div className="min-w-0">
                    <p
                      className="max-w-32 truncate text-xs text-gray-700 dark:text-gray-200"
                      title={attachment.filename}
                    >
                      {attachment.filename}
                    </p>
                    <p className="text-[11px] text-gray-500 dark:text-gray-400">
                      {formatAttachmentSize(attachment.size)}
                    </p>
                  </div>
                </div>
              )}
              <button
                type="button"
                onClick={() => onRemoveAttachment(attachment.id)}
                disabled={disabled}
                className="rounded p-1 text-(--wapp-primary) hover:text-red-600 dark:hover:text-red-400 disabled:opacity-50"
                aria-label={`Remove ${attachment.filename}`}
              >
                <CloseIcon />
              </button>
            </div>
          );
        })}
      </div>

      <ImageViewerModal
        image={selectedImage}
        onClose={() => setSelectedId(null)}
      />
      {strip && (
        <Modal title="Attachment" isOpen={!!selectedAttachment && !selectedImage}
          onClose={() => setSelectedId(null)} className="clanky-chat-sheet">
          {selectedAttachment && <FilePreview key={selectedAttachment.id} attachment={selectedAttachment} />}
        </Modal>
      )}
    </>
  );
}

function ImageAttachmentControlInner({
  attachments,
  onChange,
  disabled = false,
  compact = false,
  hint,
  iconOnly = false,
  showPreviewList = true,
  showErrorText = true,
  onErrorChange,
  showTrigger = true,
  showClipboardTrigger = false,
  onClipboardText,
  imagesOnly = false,
  otherAttachments = [],
  onProcessingChange,
}: ImageAttachmentControlProps, ref: ForwardedRef<ImageAttachmentControlHandle>) {
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const attachmentsRef = useRef<ComposerAttachment[]>(attachments);
  const clipboardReadInProgressRef = useRef(false);
  const pendingFileReadsRef = useRef(0);
  const mountedRef = useRef(true);
  const otherAttachmentsRef = useRef(otherAttachments);
  otherAttachmentsRef.current = otherAttachments;
  const [error, setError] = useState<string | null>(null);
  const [isReadingClipboard, setIsReadingClipboard] = useState(false);

  useEffect(() => {
    const previous = attachmentsRef.current;
    attachmentsRef.current = attachments;

    // Revoke object URLs for attachments whose preview URL is no longer referenced.
    const currentPreviewUrls = new Set(
      attachments
        .map((attachment) => attachment.previewUrl)
        .filter((previewUrl): previewUrl is string => typeof previewUrl === "string"),
    );
    for (const prev of previous) {
      if (prev.previewUrl && !currentPreviewUrls.has(prev.previewUrl)) {
        URL.revokeObjectURL(prev.previewUrl);
      }
    }
  }, [attachments]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      revokeComposerAttachments(attachmentsRef.current);
    };
  }, []);

  useEffect(() => {
    onErrorChange?.(error ? error.replace(/^Error:\s*/, "") : null);
  }, [error, onErrorChange]);

  const addFiles = useCallback(async (files: File[]) => {
    if (disabled || files.length === 0) {
      return;
    }
    setError(null);
    pendingFileReadsRef.current += 1;
    onProcessingChange?.(true);

    try {
      if (imagesOnly && files.some((file) => getMessageAttachmentKind({ filename: file.name, mimeType: file.type }) !== "image")) {
        throw new Error("Paste a PNG, JPEG, WebP or GIF image.");
      }
      const nextAttachments = await createComposerAttachments(
        files,
        [...otherAttachmentsRef.current, ...attachmentsRef.current],
      );
      if (!mountedRef.current) {
        revokeComposerAttachments(nextAttachments);
        return;
      }
      const updated = [...attachmentsRef.current, ...nextAttachments];
      const combined = [...otherAttachmentsRef.current, ...updated];
      if (combined.length > MESSAGE_ATTACHMENT_LIMIT) {
        revokeComposerAttachments(nextAttachments);
        throw new Error(`Attachments cannot exceed ${MESSAGE_ATTACHMENT_LIMIT} files.`);
      }
      attachmentsRef.current = updated;
      onChange(updated);
    } catch (attachmentError) {
      if (mountedRef.current) setError(String(attachmentError));
    } finally {
      pendingFileReadsRef.current -= 1;
      if (mountedRef.current) onProcessingChange?.(pendingFileReadsRef.current > 0);
      if (inputRef.current) {
        inputRef.current.value = "";
      }
    }
  }, [disabled, imagesOnly, onChange, onProcessingChange]);

  async function handleFilesSelected(fileList: FileList | null) {
    if (!fileList || fileList.length === 0) {
      return;
    }

    await addFiles(Array.from(fileList));
  }

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      const files = getClipboardAttachmentFiles(event.clipboardData?.items);
      if (files.length === 0 || disabled) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      void addFiles(files);
    },
    [addFiles, disabled],
  );

  const handleClipboardPaste = useCallback(async () => {
    if (
      disabled
      || attachmentsRef.current.length >= MESSAGE_ATTACHMENT_LIMIT
      || clipboardReadInProgressRef.current
    ) {
      return;
    }

    clipboardReadInProgressRef.current = true;
    setIsReadingClipboard(true);
    setError(null);

    try {
      const clipboardContent = await readClipboardContent();
      if (clipboardContent.attachmentFiles.length > 0) {
        await addFiles(clipboardContent.attachmentFiles);
      } else if (clipboardContent.text !== null && clipboardContent.text.length > 0) {
        onClipboardText?.(clipboardContent.text);
      }
    } catch (clipboardError) {
      setError(String(clipboardError));
    } finally {
      clipboardReadInProgressRef.current = false;
      setIsReadingClipboard(false);
    }
  }, [addFiles, disabled, onClipboardText]);

  const openFilePicker = useCallback(() => {
    if (disabled || attachmentsRef.current.length >= MESSAGE_ATTACHMENT_LIMIT) {
      return;
    }
    inputRef.current?.click();
  }, [disabled]);

  useImperativeHandle(ref, () => ({ handlePaste, openFilePicker }), [handlePaste, openFilePicker]);

  function handleRemoveAttachment(attachmentId: string) {
    const nextAttachments = attachments.filter((attachment) => attachment.id !== attachmentId);
    const removedAttachment = attachments.find((attachment) => attachment.id === attachmentId);
    if (removedAttachment) {
      if (removedAttachment.previewUrl) {
        URL.revokeObjectURL(removedAttachment.previewUrl);
      }
    }
    onChange(nextAttachments);
    setError(null);
  }

  const buttonLabel = attachments.length > 0
    ? `Add attachment (${attachments.length}/${MESSAGE_ATTACHMENT_LIMIT})`
    : "Add attachment";
  const clipboardButtonLabel = isReadingClipboard
    ? "Pasting from clipboard..."
    : "Paste from clipboard";
  const errorText = error ? error.replace(/^Error:\s*/, "") : null;

  return (
    <div className={iconOnly && attachments.length === 0 && !error ? "" : "space-y-2"}>
      <div className="flex items-center gap-2">
        <input
          ref={inputRef}
          id={inputId}
          type="file"
          accept={imagesOnly ? MESSAGE_IMAGE_ACCEPT : undefined}
          multiple
          className="hidden"
          disabled={disabled}
          onChange={(event) => void handleFilesSelected(event.target.files)}
        />
        {showTrigger && iconOnly ? (
          <button
            type="button"
            onClick={openFilePicker}
            disabled={disabled || attachments.length >= MESSAGE_ATTACHMENT_LIMIT}
            className="inline-flex items-center justify-center h-9 w-9 rounded-md border border-gray-300 dark:border-gray-600 bg-white dark:bg-neutral-700 text-gray-700 dark:text-gray-200 hover:border-gray-400 dark:hover:border-gray-500 disabled:cursor-not-allowed disabled:opacity-50 flex-shrink-0"
            aria-label={buttonLabel}
            title={buttonLabel}
          >
            <PaperclipIcon className="text-(--wapp-primary)" size="size-5" />
          </button>
        ) : showTrigger ? (
          <>
            <button
              type="button"
              onClick={openFilePicker}
              disabled={disabled || attachments.length >= MESSAGE_ATTACHMENT_LIMIT}
              className={`inline-flex items-center gap-1 rounded-md border border-gray-300 dark:border-gray-600 bg-white dark:bg-neutral-700 px-2.5 py-1.5 text-xs text-gray-700 dark:text-gray-200 hover:border-gray-400 dark:hover:border-gray-500 disabled:cursor-not-allowed disabled:opacity-50 ${compact ? "" : "text-sm"}`}
            >
              <PaperclipIcon className="text-(--wapp-primary)" />
              <span>{buttonLabel}</span>
            </button>
            {hint && (
              <span className="text-xs text-gray-500 dark:text-gray-400">
                {hint}
              </span>
            )}
          </>
        ) : null}
        {showClipboardTrigger && (
          <button
            type="button"
            onClick={() => void handleClipboardPaste()}
            disabled={
              disabled
              || isReadingClipboard
              || attachments.length >= MESSAGE_ATTACHMENT_LIMIT
            }
            className={iconOnly
              ? "inline-flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-md border border-gray-300 bg-white text-gray-700 hover:border-gray-400 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600 dark:bg-neutral-700 dark:text-gray-200 dark:hover:border-gray-500"
              : `inline-flex items-center gap-1 rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-xs text-gray-700 hover:border-gray-400 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600 dark:bg-neutral-700 dark:text-gray-200 dark:hover:border-gray-500 ${compact ? "" : "text-sm"}`}
            aria-label={clipboardButtonLabel}
            title={clipboardButtonLabel}
            aria-busy={isReadingClipboard}
          >
            <ClipboardPasteIcon className="text-(--wapp-primary)" />
            {!iconOnly && <span>{clipboardButtonLabel}</span>}
          </button>
        )}
      </div>

      {showErrorText && errorText && (
        <p className="text-xs text-red-600 dark:text-red-400">
          {errorText}
        </p>
      )}

      {showPreviewList && (
        <ImageAttachmentPreviewList
          attachments={attachments}
          onRemoveAttachment={handleRemoveAttachment}
          disabled={disabled}
        />
      )}
    </div>
  );
}

export const ImageAttachmentControl = forwardRef(ImageAttachmentControlInner);
ImageAttachmentControl.displayName = "ImageAttachmentControl";

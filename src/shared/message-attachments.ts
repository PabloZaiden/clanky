/**
 * Shared message attachment types and limits.
 *
 * Images are sent inline; other files are materialized on the execution host.
 * User uploads stream as raw binary chunks stored in database blob chunks and
 * referenced by `blobId`; legacy persisted messages, provider-generated images,
 * and programmatic inline callers continue to work with Base64 `data`.
 */

export const MESSAGE_ATTACHMENT_LIMIT = 20;
/**
 * Maximum JSON body size for internal RPC and collaboration requests carrying
 * inline payloads or prompt metadata. User file uploads stream raw binary
 * chunks and are not bound by this JSON limit.
 */
export const MESSAGE_ATTACHMENT_MAX_PROMPT_BYTES =
  Math.ceil(60 * 1024 * 1024 * 4 / 3) + 2 * 1024 * 1024;

/** Explicit image MIME allowlist — excludes image/svg+xml to avoid script injection risks. */
export const MESSAGE_IMAGE_ALLOWED_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

export type MessageAttachmentKind = "image" | "file";

export interface MessageAttachmentBase {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
}

export interface InlineMessageAttachment extends MessageAttachmentBase {
  data: string;
  blobId?: never;
}

export interface BlobMessageAttachment extends MessageAttachmentBase {
  blobId: string;
  data?: never;
}

export type MessageAttachment = InlineMessageAttachment | BlobMessageAttachment;

export function isInlineMessageAttachment(
  attachment: MessageAttachment,
): attachment is InlineMessageAttachment {
  return typeof (attachment as { data?: unknown }).data === "string";
}

export function isBlobMessageAttachment(
  attachment: MessageAttachment,
): attachment is BlobMessageAttachment {
  return typeof (attachment as { blobId?: unknown }).blobId === "string";
}

export interface AttachmentContext {
  kind: "chat";
  id: string;
}

export interface AttachmentFileReference {
  attachmentIndex: number;
  path: string;
}

export interface PreparedAttachmentFiles {
  files: AttachmentFileReference[];
  directory?: string;
}

export function getBase64DecodedByteLength(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

export function isValidAttachmentBase64(data: string): boolean {
  if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
    return false;
  }
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  if (data.endsWith("==")) {
    return (alphabet.indexOf(data.at(-3)!) & 15) === 0;
  }
  if (data.endsWith("=")) {
    return (alphabet.indexOf(data.at(-2)!) & 3) === 0;
  }
  return true;
}

export function getMessageAttachmentByteLength(
  attachments: readonly (Pick<MessageAttachmentBase, "size"> & { data?: string })[],
): number {
  return attachments.reduce(
    (total, attachment) =>
      total + (typeof attachment.data === "string"
        ? getBase64DecodedByteLength(attachment.data)
        : attachment.size),
    0,
  );
}

export function formatAttachmentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${Math.max(1, Math.round(kib))} KB`;
  const mib = kib / 1024;
  if (mib < 1024) return `${mib >= 100 ? Math.round(mib) : Number(mib.toFixed(1))} MB`;
  const gib = mib / 1024;
  return `${Number(gib.toFixed(2))} GB`;
}

export interface LocalComposerAttachment extends MessageAttachmentBase {
  /** Native File handle streamed in binary chunks on submit. */
  file: File;
  existingAttachment?: never;
  /** Object URL used only for image previews; revoked when the attachment is removed. */
  previewUrl?: string;
}

export interface RestoredComposerAttachment extends MessageAttachmentBase {
  file?: never;
  /** Previously uploaded or inline attachment preserved without re-uploading. */
  existingAttachment: MessageAttachment;
  /** Object URL used only for image previews; revoked when the attachment is removed. */
  previewUrl?: string;
}

export type ComposerAttachment = LocalComposerAttachment | RestoredComposerAttachment;

export function isRestoredComposerAttachment(
  attachment: ComposerAttachment,
): attachment is RestoredComposerAttachment {
  return attachment.existingAttachment !== undefined;
}

export const MESSAGE_IMAGE_ACCEPT = MESSAGE_IMAGE_ALLOWED_MIME_TYPES.join(",");

function normalizeMimeType(mimeType: string): string {
  return mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

export function getMessageAttachmentExtension(filename: string): string {
  const lastDot = filename.lastIndexOf(".");
  return lastDot >= 0 ? filename.slice(lastDot).toLowerCase() : "";
}

export function getMessageAttachmentKind(
  attachment: Pick<MessageAttachment, "filename" | "mimeType">,
): MessageAttachmentKind {
  const mimeType = normalizeMimeType(attachment.mimeType);
  if ((MESSAGE_IMAGE_ALLOWED_MIME_TYPES as readonly string[]).includes(mimeType)) {
    return "image";
  }
  return "file";
}

export function getCanonicalMessageAttachmentMimeType(
  attachment: Pick<MessageAttachment, "filename" | "mimeType">,
): string {
  return normalizeMimeType(attachment.mimeType) || "application/octet-stream";
}

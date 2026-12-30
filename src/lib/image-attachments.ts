import type {
  BlobMessageAttachment,
  ComposerAttachment,
  LocalComposerAttachment,
  MessageAttachment,
  RestoredComposerAttachment,
} from "@/shared/message-attachments";
import {
  getCanonicalMessageAttachmentMimeType,
  getMessageAttachmentKind,
  isInlineMessageAttachment,
  isRestoredComposerAttachment,
  MESSAGE_ATTACHMENT_LIMIT,
} from "@/shared/message-attachments";
import {
  FILE_UPLOAD_CHUNK_SIZE_BYTES,
  retryFileUploadChunk,
  uploadFileInChunks,
} from "@/shared/file-upload";
import { apiRequest } from "./api-client";

export interface AttachmentUploadProgress {
  fileIndex: number;
  fileCount: number;
  filename: string;
  bytesUploaded: number;
  totalBytes: number;
}

export function getClipboardAttachmentFiles(
  items: ArrayLike<DataTransferItem> | null | undefined,
): File[] {
  if (!items) {
    return [];
  }

  const files: File[] = [];
  for (const item of Array.from(items)) {
    if (item.kind !== "file") {
      continue;
    }

    const file = item.getAsFile();
    if (file !== null) {
      files.push(file);
    }
  }

  return files;
}

export async function createComposerAttachments(
  files: File[],
  existingAttachments: readonly unknown[] = [],
): Promise<ComposerAttachment[]> {
  if (existingAttachments.length + files.length > MESSAGE_ATTACHMENT_LIMIT) {
    throw new Error(`You can attach up to ${MESSAGE_ATTACHMENT_LIMIT} files at a time.`);
  }

  const nextAttachments: ComposerAttachment[] = [];
  try {
    for (const file of files) {
      const metadata = { filename: file.name, mimeType: file.type };
      const kind = getMessageAttachmentKind(metadata);
      const attachment: ComposerAttachment = {
        id: crypto.randomUUID(),
        filename: file.name,
        mimeType: getCanonicalMessageAttachmentMimeType(metadata),
        size: file.size,
        file,
        ...(kind === "image" ? { previewUrl: URL.createObjectURL(file) } : {}),
      };
      nextAttachments.push(attachment);
    }

    return nextAttachments;
  } catch (error) {
    revokeComposerAttachments(nextAttachments);
    throw error;
  }
}

export function revokeComposerAttachments(attachments: ComposerAttachment[]): void {
  attachments.forEach((attachment) => {
    if (attachment.previewUrl) {
      URL.revokeObjectURL(attachment.previewUrl);
    }
  });
}

export function stripComposerAttachmentPreviewUrls(
  attachments: readonly ComposerAttachment[],
): ComposerAttachment[] {
  return attachments.map((attachment) => {
    if (isRestoredComposerAttachment(attachment)) {
      const { previewUrl: _removed, ...rest } = attachment;
      return rest;
    }
    const { previewUrl: _removed, ...rest } = attachment;
    return rest;
  });
}

export function hydrateComposerAttachments(
  attachments: readonly ComposerAttachment[],
): ComposerAttachment[] {
  let inlinePreviewBytes = 0;
  for (const attachment of attachments) {
    if (
      isRestoredComposerAttachment(attachment)
      && getMessageAttachmentKind(attachment.existingAttachment) === "image"
      && isInlineMessageAttachment(attachment.existingAttachment)
      && attachment.previewUrl
    ) {
      inlinePreviewBytes += attachment.size;
    }
  }
  return attachments.map((attachment) => {
    if (attachment.previewUrl) {
      return attachment;
    }
    if (isRestoredComposerAttachment(attachment)) {
      const original = attachment.existingAttachment;
      const kind = getMessageAttachmentKind(original);
      if (
        kind === "image"
        && isInlineMessageAttachment(original)
        && original.size <= MAX_RESTORED_PREVIEW_IMAGE_BYTES
        && inlinePreviewBytes + original.size <= MAX_RESTORED_PREVIEW_TOTAL_BYTES
      ) {
        const previewUrl = createInlineImagePreviewUrl(original.data, original.mimeType);
        if (previewUrl) {
          inlinePreviewBytes += original.size;
          return { ...attachment, previewUrl };
        }
      }
      return attachment;
    }
    const kind = getMessageAttachmentKind(attachment);
    return {
      ...attachment,
      ...(kind === "image" ? { previewUrl: URL.createObjectURL(attachment.file) } : {}),
    };
  });
}

function createInlineImagePreviewUrl(data: string, mimeType: string): string | undefined {
  try {
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return URL.createObjectURL(new Blob([bytes], { type: mimeType }));
  } catch {
    return undefined;
  }
}

export const MAX_RESTORED_PREVIEW_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_RESTORED_PREVIEW_TOTAL_BYTES = 15 * 1024 * 1024;
export const MAX_RESTORED_PREVIEW_CONCURRENCY = 2;

export function createRestoredComposerAttachments(
  attachments: readonly MessageAttachment[],
  options?: { createPreviews?: boolean },
): RestoredComposerAttachment[] {
  const createPreviews = options?.createPreviews ?? true;
  let inlinePreviewBytes = 0;
  return attachments.map((attachment) => {
    const kind = getMessageAttachmentKind(attachment);
    let previewUrl: string | undefined;
    if (
      createPreviews
      && kind === "image"
      && isInlineMessageAttachment(attachment)
      && attachment.size <= MAX_RESTORED_PREVIEW_IMAGE_BYTES
      && inlinePreviewBytes + attachment.size <= MAX_RESTORED_PREVIEW_TOTAL_BYTES
    ) {
      previewUrl = createInlineImagePreviewUrl(attachment.data, attachment.mimeType);
      if (previewUrl) {
        inlinePreviewBytes += attachment.size;
      }
    }
    return {
      id: crypto.randomUUID(),
      filename: attachment.filename,
      mimeType: attachment.mimeType,
      size: attachment.size,
      existingAttachment: attachment,
      ...(previewUrl ? { previewUrl } : {}),
    };
  });
}

export async function loadChatAttachmentBlobPreview(
  chatId: string,
  blobId: string,
  options?: {
    signal?: AbortSignal;
    maxBytes?: number;
  },
): Promise<string | null> {
  const maxBytes = options?.maxBytes ?? MAX_RESTORED_PREVIEW_IMAGE_BYTES;
  const blob = await apiRequest(
    `/api/chats/${encodeURIComponent(chatId)}/attachments/blobs/${encodeURIComponent(blobId)}`,
    {
      responseType: "blob",
      signal: options?.signal,
      action: "Load attachment preview",
      fallbackMessage: "Failed to load attachment preview",
    },
  );
  if (blob.size > maxBytes) {
    return null;
  }
  return URL.createObjectURL(blob);
}

async function cancelStagedUpload(basePath: string, uploadId: string): Promise<void> {
  try {
    await apiRequest(`${basePath}/attachments/upload/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uploadId }),
      action: "Cancel attachment upload",
      fallbackMessage: "Failed to cancel attachment upload",
    });
  } catch {
    // Best-effort cleanup; abandoned staged uploads also expire automatically.
  }
}

export async function uploadComposerAttachments(
  basePath: string,
  attachments: readonly ComposerAttachment[],
  options?: {
    signal?: AbortSignal;
    onProgress?: (progress: AttachmentUploadProgress) => void;
  },
): Promise<MessageAttachment[]> {
  if (attachments.length === 0) {
    return [];
  }

  const localAttachments = attachments.filter(
    (attachment): attachment is LocalComposerAttachment => !isRestoredComposerAttachment(attachment),
  );
  const totalBytes = localAttachments.reduce((sum, attachment) => sum + attachment.size, 0);
  const uploaded: MessageAttachment[] = [];
  const stagedIds: string[] = [];
  let completedBytes = 0;
  let localFileIndex = 0;

  try {
    for (const attachment of attachments) {
      if (isRestoredComposerAttachment(attachment)) {
        uploaded.push(attachment.existingAttachment);
        continue;
      }

      const fileIndex = localFileIndex;
      localFileIndex += 1;
      options?.signal?.throwIfAborted();
      options?.onProgress?.({
        fileIndex,
        fileCount: localAttachments.length,
        filename: attachment.filename,
        bytesUploaded: completedBytes,
        totalBytes,
      });

      const created = await apiRequest<{
        uploadId: string;
        chunkSize?: number;
      }>(`${basePath}/attachments/upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          size: attachment.size,
        }),
        signal: options?.signal,
        action: "Create attachment upload",
        fallbackMessage: `Failed to start upload for ${attachment.filename}`,
      });
      const uploadId = created.uploadId;
      stagedIds.push(uploadId);

      const chunkSizeBytes = created.chunkSize ?? FILE_UPLOAD_CHUNK_SIZE_BYTES;
      await uploadFileInChunks(
        attachment.size,
        (offset, endOffset) => attachment.file.slice(offset, endOffset),
        (offset, chunk) => retryFileUploadChunk(async () => {
          const params = new URLSearchParams({
            uploadId,
            offset: String(offset),
          });
          const chunkResult = await apiRequest<{
            uploadId: string;
            receivedBytes: number;
            complete: boolean;
          }>(`${basePath}/attachments/upload/chunk?${params.toString()}`, {
            method: "POST",
            headers: { "Content-Type": "application/octet-stream" },
            body: chunk,
            signal: options?.signal,
            action: "Upload attachment chunk",
            fallbackMessage: `Failed to upload ${attachment.filename}`,
          });
          return {
            bytesWritten: chunkResult.receivedBytes - offset,
            nextOffset: chunkResult.receivedBytes,
          };
        }, { signal: options?.signal }),
        {
          chunkSizeBytes,
          signal: options?.signal,
          onProgress: (fileProgress) => {
            options?.onProgress?.({
              fileIndex,
              fileCount: localAttachments.length,
              filename: attachment.filename,
              bytesUploaded: completedBytes + fileProgress.bytesUploaded,
              totalBytes,
            });
          },
        },
      );

      const finalized = await apiRequest<{
        attachment: BlobMessageAttachment;
      }>(`${basePath}/attachments/upload/complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uploadId }),
        signal: options?.signal,
        action: "Finalize attachment upload",
        fallbackMessage: `Failed to finalize ${attachment.filename}`,
      });

      completedBytes += attachment.size;
      uploaded.push(finalized.attachment);
    }

    return uploaded;
  } catch (error) {
    const idsToCancel = new Set(stagedIds);
    await Promise.all(
      Array.from(idsToCancel, (uploadId) => cancelStagedUpload(basePath, uploadId)),
    );
    throw error;
  }
}

export { MESSAGE_ATTACHMENT_LIMIT };

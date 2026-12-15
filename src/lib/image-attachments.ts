import type {
  BlobMessageAttachment,
  ComposerAttachment,
} from "@/shared/message-attachments";
import {
  getCanonicalMessageAttachmentMimeType,
  getMessageAttachmentKind,
  MESSAGE_ATTACHMENT_LIMIT,
  MESSAGE_IMAGE_ALLOWED_MIME_TYPES,
  MESSAGE_IMAGE_ACCEPT,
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
): Promise<BlobMessageAttachment[]> {
  if (attachments.length === 0) {
    return [];
  }

  const totalBytes = attachments.reduce((sum, attachment) => sum + attachment.size, 0);
  const uploaded: BlobMessageAttachment[] = [];
  const stagedIds: string[] = [];
  let activeUploadId: string | null = null;
  let completedBytes = 0;

  try {
    for (const [fileIndex, attachment] of attachments.entries()) {
      options?.signal?.throwIfAborted();
      options?.onProgress?.({
        fileIndex,
        fileCount: attachments.length,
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
      activeUploadId = uploadId;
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
              fileCount: attachments.length,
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

      activeUploadId = null;
      completedBytes += attachment.size;
      uploaded.push(finalized.attachment);
    }

    return uploaded;
  } catch (error) {
    const idsToCancel = new Set(stagedIds);
    if (activeUploadId) {
      idsToCancel.add(activeUploadId);
    }
    await Promise.all(
      Array.from(idsToCancel, (uploadId) => cancelStagedUpload(basePath, uploadId)),
    );
    throw error;
  }
}

export {
  MESSAGE_ATTACHMENT_LIMIT,
  MESSAGE_IMAGE_ACCEPT,
  MESSAGE_IMAGE_ALLOWED_MIME_TYPES,
};

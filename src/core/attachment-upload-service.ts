/**
 * Coordinates chunked binary attachment uploads, claim verification,
 * streaming writes to execution hosts, and bounded inline image reads.
 */

import {
  getCanonicalMessageAttachmentMimeType,
  getMessageAttachmentKind,
  isBlobMessageAttachment,
  isInlineMessageAttachment,
  isValidAttachmentBase64,
  type BlobMessageAttachment,
  type InlineMessageAttachment,
  type MessageAttachment,
} from "@/shared/message-attachments";
import { FILE_UPLOAD_CHUNK_SIZE_BYTES } from "@/shared/file-upload";
import { DomainError } from "@/domain/domain-error";
import { createLogger } from "@pablozaiden/webapp/server";
import { requireExecutionOwnerUserId } from "../context/user-context";
import {
  requirePersistenceUserId,
  requireResourcePersistenceUserId,
} from "../persistence/ownership";
import {
  appendAttachmentBlobChunk,
  cancelAttachmentBlobUpload,
  claimStagedAttachmentBlobs,
  claimStagedAttachmentBlobsInTransaction,
  cleanupExpiredAttachmentBlobs,
  completeAttachmentBlobUpload,
  createAttachmentBlobUpload,
  getAttachmentBlobChunk,
  getAttachmentBlobForUser,
  hasAttachmentBlobRef,
  openAttachmentBlobStream,
  readAttachmentBlobBytes,
  releaseAttachmentBlobRefs,
  revertClaimedAttachmentBlobs,
  shareAttachedAttachmentBlobs,
  type AttachmentBlobOwnerKind,
  type AttachmentBlobRecord,
  type AttachmentBlobScopeKind,
} from "../persistence/attachment-blobs";
import type { SqlExecutor } from "../persistence/sql-connection";
import type { CommandExecutor } from "./command-executor";

const log = createLogger("core:attachment-upload-service");

const UPLOAD_SESSION_TTL_MS = 2 * 60 * 60 * 1000;
export const STAGED_ATTACHMENT_BLOB_TTL_MS = 24 * 60 * 60 * 1000;
/** Upper bound on a single HTTP upload chunk request (2x default chunk size). */
export const ATTACHMENT_UPLOAD_MAX_CHUNK_BYTES = FILE_UPLOAD_CHUNK_SIZE_BYTES * 2;

export interface AttachmentUploadTarget {
  scopeKind: AttachmentBlobScopeKind;
  scopeId: string;
}

export interface CreateAttachmentUploadResult {
  uploadId: string;
  chunkSizeBytes: number;
  bytesWritten: number;
  size: number;
}

export interface CompletedAttachmentUploadResult {
  blobId: string;
  filename: string;
  mimeType: string;
  size: number;
}

function futureIso(ms: number): string {
  return new Date(Date.now() + ms).toISOString();
}

async function readStreamBytes(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new DomainError(
          "invalid_upload_state",
          `Upload chunk exceeds the maximum single-chunk size of ${maxBytes} bytes.`,
        );
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (parts.length === 1) return parts[0]!;
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    combined.set(part, offset);
    offset += part.byteLength;
  }
  return combined;
}

function resolveUploadScopeUserId(
  scopeKind: AttachmentBlobScopeKind,
  scopeId: string,
): Promise<string> | string {
  if (scopeKind === "home_dispatch") {
    return requirePersistenceUserId();
  }
  return requireResourcePersistenceUserId(scopeKind, scopeId);
}

export class AttachmentUploadService {
  async createUpload(
    target: AttachmentUploadTarget,
    input: { filename: string; mimeType: string; size: number },
  ): Promise<CreateAttachmentUploadResult> {
    const userId = await resolveUploadScopeUserId(target.scopeKind, target.scopeId);
    const filename = input.filename.trim();
    const mimeType = getCanonicalMessageAttachmentMimeType({
      filename,
      mimeType: input.mimeType,
    });
    if (!filename) {
      throw new DomainError("invalid_upload_state", "Attachment filename is required.");
    }
    if (!Number.isSafeInteger(input.size) || input.size < 0) {
      throw new DomainError("invalid_upload_state", "Attachment size must be a non-negative integer.");
    }
    if (getMessageAttachmentKind({ filename, mimeType }) === "image" && input.size === 0) {
      throw new DomainError("invalid_upload_state", "Image attachments must not be empty.");
    }

    void cleanupExpiredAttachmentBlobs().catch((error) => {
      log.warn("Failed to clean up expired attachment uploads", { error: String(error) });
    });

    const uploadId = crypto.randomUUID();
    const blob = await createAttachmentBlobUpload({
      id: uploadId,
      userId,
      scopeKind: target.scopeKind,
      scopeId: target.scopeId,
      filename,
      mimeType,
      size: input.size,
      expiresAt: futureIso(UPLOAD_SESSION_TTL_MS),
    });

    return {
      uploadId: blob.id,
      chunkSizeBytes: FILE_UPLOAD_CHUNK_SIZE_BYTES,
      bytesWritten: blob.bytesWritten,
      size: blob.size,
    };
  }

  async uploadChunk(
    target: AttachmentUploadTarget,
    uploadId: string,
    offset: number,
    stream: ReadableStream<Uint8Array>,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ bytesWritten: number; nextOffset: number }> {
    const userId = await resolveUploadScopeUserId(target.scopeKind, target.scopeId);
    const data = await readStreamBytes(stream, ATTACHMENT_UPLOAD_MAX_CHUNK_BYTES, options.signal);
    return appendAttachmentBlobChunk({
      blobId: uploadId,
      userId,
      scopeKind: target.scopeKind,
      scopeId: target.scopeId,
      offset,
      data,
      expiresAt: futureIso(UPLOAD_SESSION_TTL_MS),
    });
  }

  async completeUpload(
    target: AttachmentUploadTarget,
    uploadId: string,
  ): Promise<CompletedAttachmentUploadResult> {
    const userId = await resolveUploadScopeUserId(target.scopeKind, target.scopeId);
    const blob = await completeAttachmentBlobUpload({
      blobId: uploadId,
      userId,
      scopeKind: target.scopeKind,
      scopeId: target.scopeId,
      expiresAt: futureIso(STAGED_ATTACHMENT_BLOB_TTL_MS),
    });
    return {
      blobId: blob.id,
      filename: blob.filename,
      mimeType: blob.mimeType,
      size: blob.size,
    };
  }

  async cancelUpload(target: AttachmentUploadTarget, uploadId: string): Promise<boolean> {
    const userId = await resolveUploadScopeUserId(target.scopeKind, target.scopeId);
    return cancelAttachmentBlobUpload({
      blobId: uploadId,
      userId,
      scopeKind: target.scopeKind,
      scopeId: target.scopeId,
    });
  }

  private normalizeClaimedAttachments(
    attachments: readonly MessageAttachment[],
    claimed: ReadonlyMap<string, AttachmentBlobRecord>,
  ): MessageAttachment[] {
    return attachments.map((attachment) => {
      if (!isBlobMessageAttachment(attachment)) return attachment;
      const blob = claimed.get(attachment.blobId);
      if (!blob) {
        throw new DomainError("attachment_data_invalid", "Uploaded attachment could not be claimed.");
      }
      if (getMessageAttachmentKind(blob) === "image" && blob.size === 0) {
        throw new DomainError("attachment_data_invalid", "Image attachments must not be empty.");
      }
      const normalized: BlobMessageAttachment = {
        id: attachment.id,
        filename: blob.filename,
        mimeType: blob.mimeType,
        size: blob.size,
        blobId: blob.id,
      };
      return normalized;
    });
  }

  async claimMessageAttachments(input: {
    scopeKind: AttachmentBlobScopeKind;
    scopeId: string;
    ownerKind: AttachmentBlobOwnerKind;
    ownerId: string;
    attachments: readonly MessageAttachment[];
  }): Promise<MessageAttachment[]> {
    const result = await this.claimMessageAttachmentsWithOutcome(input);
    return result.attachments;
  }

  async claimMessageAttachmentsWithOutcome(input: {
    scopeKind: AttachmentBlobScopeKind;
    scopeId: string;
    ownerKind: AttachmentBlobOwnerKind;
    ownerId: string;
    attachments: readonly MessageAttachment[];
  }): Promise<{ attachments: MessageAttachment[]; newlyClaimedBlobIds: string[] }> {
    const blobAttachments = input.attachments.filter(isBlobMessageAttachment);
    if (blobAttachments.length === 0) {
      return { attachments: [...input.attachments], newlyClaimedBlobIds: [] };
    }

    const userId = await resolveUploadScopeUserId(input.scopeKind, input.scopeId);
    const { claimed, newlyClaimedIds } = await claimStagedAttachmentBlobs({
      userId,
      scopeKind: input.scopeKind,
      scopeId: input.scopeId,
      ownerKind: input.ownerKind,
      ownerId: input.ownerId,
      blobIds: blobAttachments.map((attachment) => attachment.blobId),
    });

    return {
      attachments: this.normalizeClaimedAttachments(input.attachments, claimed),
      newlyClaimedBlobIds: newlyClaimedIds,
    };
  }

  async claimMessageAttachmentsInTransaction(
    tx: SqlExecutor,
    input: {
      userId: string;
      scopeKind: AttachmentBlobScopeKind;
      scopeId: string;
      stagingWorkspaceId?: string;
      ownerKind: AttachmentBlobOwnerKind;
      ownerId: string;
      attachments: readonly MessageAttachment[];
    },
  ): Promise<MessageAttachment[]> {
    const blobAttachments = input.attachments.filter(isBlobMessageAttachment);
    if (blobAttachments.length === 0) {
      return [...input.attachments];
    }
    const { claimed } = await claimStagedAttachmentBlobsInTransaction(tx, {
      userId: input.userId,
      scopeKind: input.scopeKind,
      scopeId: input.scopeId,
      stagingWorkspaceId: input.stagingWorkspaceId,
      ownerKind: input.ownerKind,
      ownerId: input.ownerId,
      blobIds: blobAttachments.map((attachment) => attachment.blobId),
    });
    return this.normalizeClaimedAttachments(input.attachments, claimed);
  }

  async revertClaimedAttachments(
    ownerKind: AttachmentBlobOwnerKind,
    ownerId: string,
    blobIds: readonly string[],
  ): Promise<void> {
    if (blobIds.length === 0) return;
    const userId = ownerKind === "home_dispatch"
      ? requirePersistenceUserId()
      : await requireResourcePersistenceUserId(
          ownerKind === "chat" ? "chat" : "automation-run",
          ownerId,
        );
    await revertClaimedAttachmentBlobs({
      userId,
      ownerKind,
      ownerId,
      blobIds,
      expiresAt: futureIso(STAGED_ATTACHMENT_BLOB_TTL_MS),
    });
  }

  async shareAttachments(input: {
    fromOwnerKind: AttachmentBlobOwnerKind;
    fromOwnerId: string;
    toOwnerKind: AttachmentBlobOwnerKind;
    toOwnerId: string;
    attachments: readonly MessageAttachment[];
  }): Promise<void> {
    const blobIds = input.attachments
      .filter(isBlobMessageAttachment)
      .map((attachment) => attachment.blobId);
    if (blobIds.length === 0) return;
    const userId = requireExecutionOwnerUserId();
    await shareAttachedAttachmentBlobs({
      userId,
      fromOwnerKind: input.fromOwnerKind,
      fromOwnerId: input.fromOwnerId,
      toOwnerKind: input.toOwnerKind,
      toOwnerId: input.toOwnerId,
      blobIds,
    });
  }

  async releaseOwnerAttachments(
    ownerKind: AttachmentBlobOwnerKind,
    ownerId: string,
    attachments?: readonly MessageAttachment[],
  ): Promise<void> {
    const blobIds = attachments
      ? attachments.filter(isBlobMessageAttachment).map((attachment) => attachment.blobId)
      : undefined;
    if (blobIds && blobIds.length === 0) return;
    await releaseAttachmentBlobRefs(ownerKind, ownerId, blobIds);
  }

  async getBlob(
    blobId: string,
    userId: string = requireExecutionOwnerUserId(),
  ): Promise<AttachmentBlobRecord | null> {
    return getAttachmentBlobForUser(blobId, userId);
  }

  async getScopedAttachmentBlob(
    target: AttachmentUploadTarget,
    blobId: string,
  ): Promise<BlobMessageAttachment | null> {
    const userId = await resolveUploadScopeUserId(target.scopeKind, target.scopeId);
    const blob = await getAttachmentBlobForUser(blobId, userId);
    if (!blob || blob.state === "uploading" || blob.bytesWritten !== blob.size) {
      return null;
    }
    const matchesScope = blob.scopeKind === target.scopeKind && blob.scopeId === target.scopeId;
    const matchesOwner = !matchesScope
      && target.scopeKind === "chat"
      && await hasAttachmentBlobRef({ blobId: blob.id, ownerKind: "chat", ownerId: target.scopeId });
    if (!matchesScope && !matchesOwner) {
      return null;
    }
    return {
      id: blob.id,
      blobId: blob.id,
      filename: blob.filename,
      mimeType: blob.mimeType,
      size: blob.size,
    };
  }

  async openBlobStream(
    blobId: string,
    userId: string = requireExecutionOwnerUserId(),
  ): Promise<{ blob: AttachmentBlobRecord; stream: ReadableStream<Uint8Array<ArrayBuffer>> } | null> {
    return openAttachmentBlobStream(blobId, userId);
  }

  async readBlobBytes(
    blobId: string,
    options: { userId?: string; maxBytes?: number } = {},
  ): Promise<{ blob: AttachmentBlobRecord; bytes: Uint8Array<ArrayBuffer> } | null> {
    const userId = options.userId ?? requireExecutionOwnerUserId();
    return readAttachmentBlobBytes(blobId, userId, { maxBytes: options.maxBytes });
  }

  /**
   * Resolves blob-backed inline image attachments into Base64 for provider
   * prompt submission. Non-image files (such as videos) are never loaded here.
   */
  async resolveInlineImageAttachments(
    attachments: readonly MessageAttachment[],
    userId: string = requireExecutionOwnerUserId(),
  ): Promise<MessageAttachment[]> {
    const resolved: MessageAttachment[] = [];
    for (const attachment of attachments) {
      if (getMessageAttachmentKind(attachment) !== "image" || isInlineMessageAttachment(attachment)) {
        resolved.push(attachment);
        continue;
      }
      const loaded = await readAttachmentBlobBytes(attachment.blobId, userId);
      if (!loaded || loaded.bytes.byteLength !== attachment.size) {
        throw new DomainError("attachment_data_invalid", "An attached image could not be loaded.");
      }
      const inline: InlineMessageAttachment = {
        id: attachment.id,
        filename: attachment.filename,
        mimeType: attachment.mimeType,
        size: attachment.size,
        data: Buffer.from(loaded.bytes).toString("base64"),
      };
      resolved.push(inline);
    }
    return resolved;
  }

  /**
   * Streams an attachment (inline Base64 or database blob chunks) directly to a
   * destination path on a local or Mesh CommandExecutor using O(chunk) memory.
   */
  async writeAttachmentToExecutor(
    executor: CommandExecutor,
    path: string,
    attachment: MessageAttachment,
    options: { signal?: AbortSignal; userId?: string } = {},
  ): Promise<void> {
    if (!executor.writeFileStream) {
      throw new DomainError("attachment_write_failed", "Streamed file writing is unavailable on the execution host.");
    }

    if (isInlineMessageAttachment(attachment)) {
      if (!isValidAttachmentBase64(attachment.data)) {
        throw new DomainError("attachment_data_invalid", "A saved attachment is invalid.");
      }
      const bytes = Buffer.from(attachment.data, "base64");
      if (bytes.byteLength !== attachment.size) {
        throw new DomainError("attachment_data_invalid", "A saved attachment is incomplete.");
      }
      const result = await executor.writeFileStream(
        path,
        new Blob([Uint8Array.from(bytes)]).stream(),
        { signal: options.signal },
      );
      if (!result.success || result.bytesWritten !== attachment.size) {
        throw new DomainError("attachment_write_failed", "The attachment could not be copied completely.", {
          cause: result.error,
        });
      }
      return;
    }

    const userId = options.userId ?? requireExecutionOwnerUserId();
    const blob = await getAttachmentBlobForUser(attachment.blobId, userId);
    if (!blob || blob.state === "uploading" || blob.bytesWritten !== blob.size || blob.size !== attachment.size) {
      throw new DomainError("attachment_data_invalid", "A saved attachment is incomplete or unavailable.");
    }

    if (blob.size === 0) {
      const result = await executor.writeFileStream(
        path,
        new Blob([]).stream(),
        { signal: options.signal, append: true, expectedOffset: 0, maxBytes: 0 },
      );
      if (!result.success || result.bytesWritten !== 0) {
        throw new DomainError("attachment_write_failed", "The empty attachment could not be written.", {
          cause: result.error,
        });
      }
      return;
    }

    let offset = 0;
    for (let index = 0; index < blob.chunkCount; index += 1) {
      options.signal?.throwIfAborted();
      const chunk = await getAttachmentBlobChunk(blob.id, index);
      if (!chunk || offset + chunk.byteLength > blob.size) {
        throw new DomainError("attachment_data_invalid", "A saved attachment chunk is missing or corrupt.");
      }
      const result = await executor.writeFileStream(
        path,
        new Blob([Uint8Array.from(chunk)]).stream(),
        {
          signal: options.signal,
          append: true,
          expectedOffset: offset,
          maxBytes: chunk.byteLength,
        },
      );
      if (!result.success || result.bytesWritten !== chunk.byteLength) {
        throw new DomainError("attachment_write_failed", "The attachment could not be copied completely.", {
          cause: result.error,
        });
      }
      offset += chunk.byteLength;
    }

    if (offset !== attachment.size) {
      throw new DomainError("attachment_data_invalid", "A saved attachment is incomplete.");
    }
  }
}

export const attachmentUploadService = new AttachmentUploadService();

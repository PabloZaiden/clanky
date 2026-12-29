/**
 * Chunked binary storage for conversation and automation attachments.
 *
 * Raw binary chunks are stored in <= 2 MiB rows so SQLite, PostgreSQL TOAST,
 * and offline SQLite->PostgreSQL imports stream arbitrarily large files
 * without Base64 inflation or single-row size ceilings.
 */

import { DomainError } from "@/domain/domain-error";
import { getSqlConnection, getSqlExecutor } from "./database";
import type { SqlExecutor } from "./sql-connection";

export const ATTACHMENT_BLOB_STORAGE_CHUNK_SIZE_BYTES = 2 * 1024 * 1024;

export type AttachmentBlobScopeKind = "chat" | "automation" | "home_dispatch";
export type AttachmentBlobOwnerKind = "chat" | "automation_run" | "home_dispatch";
export type AttachmentBlobState = "uploading" | "staged" | "attached";

// A context-only automation has no catalog ID in storage until its first run.
const WORKSPACE_UPLOAD_PREFIX = "workspace:";

export function workspaceAutomationUploadScope(workspaceId: string): string {
  return WORKSPACE_UPLOAD_PREFIX + workspaceId;
}

export interface AttachmentBlobRecord {
  id: string;
  userId: string;
  scopeKind: AttachmentBlobScopeKind;
  scopeId: string;
  filename: string;
  mimeType: string;
  size: number;
  bytesWritten: number;
  chunkCount: number;
  sha256: string | null;
  state: AttachmentBlobState;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
}

interface AttachmentBlobRow {
  id: string;
  user_id: string;
  scope_kind: AttachmentBlobScopeKind;
  scope_id: string;
  filename: string;
  mime_type: string;
  size: number;
  bytes_written: number;
  chunk_count: number;
  sha256: string | null;
  state: AttachmentBlobState;
  created_at: string;
  updated_at: string;
  expires_at: string | null;
}

function mapBlobRow(row: AttachmentBlobRow): AttachmentBlobRecord {
  return {
    id: row.id,
    userId: row.user_id,
    scopeKind: row.scope_kind,
    scopeId: row.scope_id,
    filename: row.filename,
    mimeType: row.mime_type,
    size: Number(row.size),
    bytesWritten: Number(row.bytes_written),
    chunkCount: Number(row.chunk_count),
    sha256: row.sha256,
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  };
}

export async function createAttachmentBlobUpload(input: {
  id: string;
  userId: string;
  scopeKind: AttachmentBlobScopeKind;
  scopeId: string;
  filename: string;
  mimeType: string;
  size: number;
  expiresAt: string;
}): Promise<AttachmentBlobRecord> {
  const now = new Date().toISOString();
  await getSqlExecutor().run(
    `
      INSERT INTO attachment_blobs (
        id, user_id, scope_kind, scope_id, filename, mime_type,
        size, bytes_written, chunk_count, sha256, state,
        created_at, updated_at, expires_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, 0, 0, NULL, 'uploading', $8, $8, $9)
    `,
    [
      input.id,
      input.userId,
      input.scopeKind,
      input.scopeId,
      input.filename,
      input.mimeType,
      input.size,
      now,
      input.expiresAt,
    ],
  );
  return {
    id: input.id,
    userId: input.userId,
    scopeKind: input.scopeKind,
    scopeId: input.scopeId,
    filename: input.filename,
    mimeType: input.mimeType,
    size: input.size,
    bytesWritten: 0,
    chunkCount: 0,
    sha256: null,
    state: "uploading",
    createdAt: now,
    updatedAt: now,
    expiresAt: input.expiresAt,
  };
}

export async function getAttachmentBlobForUser(
  blobId: string,
  userId: string,
  executor: SqlExecutor = getSqlExecutor(),
): Promise<AttachmentBlobRecord | null> {
  const row = await executor.get<AttachmentBlobRow>(
    `
      SELECT id, user_id, scope_kind, scope_id, filename, mime_type,
             size, bytes_written, chunk_count, sha256, state,
             created_at, updated_at, expires_at
      FROM attachment_blobs
      WHERE id = $1 AND user_id = $2
    `,
    [blobId, userId],
  );
  return row ? mapBlobRow(row) : null;
}

export async function hasAttachmentBlobRef(input: {
  blobId: string;
  ownerKind: AttachmentBlobOwnerKind;
  ownerId: string;
}, executor: SqlExecutor = getSqlExecutor()): Promise<boolean> {
  const row = await executor.get<{ blob_id: string }>(
    `
      SELECT blob_id
      FROM attachment_blob_refs
      WHERE blob_id = $1 AND owner_kind = $2 AND owner_id = $3
    `,
    [input.blobId, input.ownerKind, input.ownerId],
  );
  return row !== null;
}

export async function appendAttachmentBlobChunk(input: {
  blobId: string;
  userId: string;
  scopeKind: AttachmentBlobScopeKind;
  scopeId: string;
  offset: number;
  data: Uint8Array;
  expiresAt: string;
}): Promise<{ bytesWritten: number; nextOffset: number }> {
  const byteLength = input.data.byteLength;
  if (byteLength <= 0) {
    throw new DomainError("invalid_upload_state", "Upload chunk must not be empty.");
  }

  return getSqlConnection().transaction(async (tx) => {
    const blob = await getAttachmentBlobForUser(input.blobId, input.userId, tx);
    if (!blob) {
      throw new DomainError("upload_session_not_found", "Upload session not found.");
    }
    if (blob.scopeKind !== input.scopeKind || blob.scopeId !== input.scopeId) {
      throw new DomainError("upload_session_target_mismatch", "Upload session does not belong to this resource.");
    }
    if (blob.state !== "uploading") {
      throw new DomainError("invalid_upload_state", "Upload session is no longer accepting chunks.");
    }
    const nextOffset = input.offset + byteLength;
    if (nextOffset > blob.size) {
      throw new DomainError("invalid_upload_state", "Upload chunk exceeds declared attachment size.");
    }
    const offsetMismatch = () => new DomainError(
      "invalid_upload_state",
      `Upload chunk offset ${input.offset} does not match expected offset ${blob.bytesWritten}.`,
    );
    if (input.offset < blob.bytesWritten) {
      if (nextOffset > blob.bytesWritten) {
        throw offsetMismatch();
      }
      const existingChunks = await tx.all<{ byte_offset: number; data: Uint8Array }>(
        `
          SELECT byte_offset, data
          FROM attachment_blob_chunks
          WHERE blob_id = $1 AND byte_offset >= $2 AND byte_offset < $3
          ORDER BY chunk_index ASC
        `,
        [
          input.blobId,
          Math.max(0, input.offset - ATTACHMENT_BLOB_STORAGE_CHUNK_SIZE_BYTES),
          nextOffset,
        ],
      );
      let matchedOffset = input.offset;
      for (const chunk of existingChunks) {
        const chunkStart = Number(chunk.byte_offset);
        const chunkBytes = new Uint8Array(chunk.data);
        const chunkEnd = chunkStart + chunkBytes.byteLength;
        if (chunkEnd <= matchedOffset) continue;
        if (chunkStart > matchedOffset) break;
        const overlapEnd = Math.min(nextOffset, chunkEnd);
        const srcStart = matchedOffset - chunkStart;
        const dstStart = matchedOffset - input.offset;
        const overlapLength = overlapEnd - matchedOffset;
        for (let i = 0; i < overlapLength; i += 1) {
          if (chunkBytes[srcStart + i] !== input.data[dstStart + i]) {
            throw new DomainError(
              "invalid_upload_state",
              `Upload chunk replay at offset ${input.offset} does not match committed bytes.`,
            );
          }
        }
        matchedOffset = overlapEnd;
        if (matchedOffset === nextOffset) break;
      }
      if (matchedOffset !== nextOffset) {
        throw offsetMismatch();
      }
      await tx.run(
        `
          UPDATE attachment_blobs
          SET updated_at = $1, expires_at = $2
          WHERE id = $3 AND user_id = $4 AND state = 'uploading'
        `,
        [new Date().toISOString(), input.expiresAt, input.blobId, input.userId],
      );
      return { bytesWritten: byteLength, nextOffset };
    }
    if (input.offset !== blob.bytesWritten) {
      throw offsetMismatch();
    }

    let nextChunkIndex = blob.chunkCount;
    let sliceOffset = 0;
    while (sliceOffset < byteLength) {
      const sliceEnd = Math.min(byteLength, sliceOffset + ATTACHMENT_BLOB_STORAGE_CHUNK_SIZE_BYTES);
      const chunkBytes = input.data.subarray(sliceOffset, sliceEnd);
      await tx.run(
        `
          INSERT INTO attachment_blob_chunks (blob_id, chunk_index, byte_offset, data)
          VALUES ($1, $2, $3, $4)
        `,
        [input.blobId, nextChunkIndex, input.offset + sliceOffset, chunkBytes],
      );
      nextChunkIndex += 1;
      sliceOffset = sliceEnd;
    }

    const updated = await tx.run(
      `
        UPDATE attachment_blobs
        SET bytes_written = $1, chunk_count = $2, updated_at = $3, expires_at = $4
        WHERE id = $5 AND user_id = $6 AND state = 'uploading' AND bytes_written = $7
      `,
      [
        nextOffset,
        nextChunkIndex,
        new Date().toISOString(),
        input.expiresAt,
        input.blobId,
        input.userId,
        blob.bytesWritten,
      ],
    );
    if (updated.changes !== 1) {
      throw new DomainError("invalid_upload_state", "Upload session state changed concurrently.");
    }

    return { bytesWritten: byteLength, nextOffset };
  });
}

export async function completeAttachmentBlobUpload(input: {
  blobId: string;
  userId: string;
  scopeKind: AttachmentBlobScopeKind;
  scopeId: string;
  expiresAt: string;
}): Promise<AttachmentBlobRecord> {
  const existing = await getAttachmentBlobForUser(input.blobId, input.userId);
  if (!existing) {
    throw new DomainError("upload_session_not_found", "Upload session not found.");
  }
  if (existing.scopeKind !== input.scopeKind || existing.scopeId !== input.scopeId) {
    throw new DomainError("upload_session_target_mismatch", "Upload session does not belong to this resource.");
  }
  if (existing.state !== "uploading") {
    throw new DomainError("invalid_upload_state", "Upload session is not open for completion.");
  }
  if (existing.bytesWritten !== existing.size) {
    throw new DomainError(
      "invalid_upload_state",
      `Upload is incomplete (${existing.bytesWritten} of ${existing.size} bytes written).`,
    );
  }

  const hasher = new Bun.CryptoHasher("sha256");
  let verifiedBytes = 0;
  for (let index = 0; index < existing.chunkCount; index += 1) {
    const chunk = await getAttachmentBlobChunk(input.blobId, index);
    if (!chunk) {
      throw new DomainError("attachment_data_invalid", "Uploaded attachment chunk is missing.");
    }
    verifiedBytes += chunk.byteLength;
    hasher.update(chunk);
  }
  if (verifiedBytes !== existing.size) {
    throw new DomainError("attachment_data_invalid", "Uploaded attachment byte length does not match declared size.");
  }
  const sha256 = hasher.digest("hex");
  const updatedAt = new Date().toISOString();

  const updated = await getSqlExecutor().run(
    `
      UPDATE attachment_blobs
      SET state = 'staged', sha256 = $1, updated_at = $2, expires_at = $3
      WHERE id = $4 AND user_id = $5 AND state = 'uploading' AND bytes_written = $6
    `,
    [sha256, updatedAt, input.expiresAt, input.blobId, input.userId, existing.size],
  );
  if (updated.changes !== 1) {
    throw new DomainError("invalid_upload_state", "Upload session state changed before completion.");
  }

  return {
    ...existing,
    sha256,
    state: "staged",
    updatedAt,
    expiresAt: input.expiresAt,
  };
}

export async function cancelAttachmentBlobUpload(input: {
  blobId: string;
  userId: string;
  scopeKind: AttachmentBlobScopeKind;
  scopeId: string;
}): Promise<boolean> {
  const existing = await getAttachmentBlobForUser(input.blobId, input.userId);
  if (!existing) {
    return false;
  }
  if (existing.scopeKind !== input.scopeKind || existing.scopeId !== input.scopeId) {
    throw new DomainError("upload_session_target_mismatch", "Upload session does not belong to this resource.");
  }
  if (existing.state === "attached") {
    throw new DomainError("invalid_upload_state", "Attached uploads cannot be cancelled.");
  }
  const deleted = await getSqlExecutor().run(
    `
      DELETE FROM attachment_blobs
      WHERE id = $1 AND user_id = $2 AND state IN ('uploading', 'staged')
    `,
    [input.blobId, input.userId],
  );
  return deleted.changes > 0;
}

export interface ClaimAttachmentBlobsResult {
  claimed: Map<string, AttachmentBlobRecord>;
  newlyClaimedIds: string[];
}

export async function claimStagedAttachmentBlobsInTransaction(
  tx: SqlExecutor,
  input: {
    userId: string;
    scopeKind: AttachmentBlobScopeKind;
    scopeId: string;
    stagingWorkspaceId?: string;
    ownerKind: AttachmentBlobOwnerKind;
    ownerId: string;
    blobIds: readonly string[];
  },
): Promise<ClaimAttachmentBlobsResult> {
  const uniqueIds = [...new Set(input.blobIds)];
  const claimed = new Map<string, AttachmentBlobRecord>();
  const newlyClaimedIds: string[] = [];
  if (uniqueIds.length === 0) {
    return { claimed, newlyClaimedIds };
  }

  const now = new Date().toISOString();
  for (const blobId of uniqueIds) {
    const blob = await getAttachmentBlobForUser(blobId, input.userId, tx);
    if (!blob) {
      throw new DomainError("attachment_data_invalid", "Uploaded attachment was not found or expired.");
    }
    if (blob.state === "attached" && blob.bytesWritten === blob.size) {
      if (await hasAttachmentBlobRef({ blobId, ownerKind: input.ownerKind, ownerId: input.ownerId }, tx)) {
        claimed.set(blobId, blob);
        continue;
      }
      if (input.ownerKind === "automation_run" && input.scopeKind === "automation"
        && blob.scopeKind === "automation" && blob.scopeId === input.scopeId) {
        const shared = await tx.run(`
          INSERT INTO attachment_blob_refs (blob_id, owner_kind, owner_id, created_at)
          SELECT $1, 'automation_run', $2, $3
          WHERE EXISTS (
            SELECT 1 FROM attachment_blob_refs ref
            JOIN automation_runs r ON r.id = ref.owner_id
            WHERE ref.blob_id = $1 AND ref.owner_kind = 'automation_run'
              AND r.user_id = $4 AND r.automation_id = $5 AND r.trace_json IS NOT NULL
          )
        `, [blobId, input.ownerId, now, input.userId, input.scopeId]);
        if (shared.changes) {
          claimed.set(blobId, blob);
          continue;
        }
      }
      throw new DomainError("attachment_data_invalid", "Uploaded attachment has already been claimed.");
    }
    const workspaceUpload = input.stagingWorkspaceId && input.scopeKind === "automation"
      && blob.scopeId === workspaceAutomationUploadScope(input.stagingWorkspaceId);
    if (blob.scopeKind !== input.scopeKind || (blob.scopeId !== input.scopeId && !workspaceUpload)) {
      throw new DomainError("attachment_data_invalid", "Uploaded attachment does not belong to this resource.");
    }
    if (blob.state !== "staged" || blob.bytesWritten !== blob.size) {
      throw new DomainError("attachment_data_invalid", "Uploaded attachment is not ready to attach.");
    }

    const updated = await tx.run(
      `
        UPDATE attachment_blobs
        SET state = 'attached', expires_at = NULL, updated_at = $1, scope_id = $4
        WHERE id = $2 AND user_id = $3 AND state = 'staged'
      `,
      [now, blobId, input.userId, input.scopeId],
    );
    if (updated.changes !== 1) {
      throw new DomainError("attachment_data_invalid", "Uploaded attachment has already been claimed.");
    }
    await tx.run(
      `
        INSERT INTO attachment_blob_refs (blob_id, owner_kind, owner_id, created_at)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT(blob_id, owner_kind, owner_id) DO NOTHING
      `,
      [blobId, input.ownerKind, input.ownerId, now],
    );
    newlyClaimedIds.push(blobId);
    claimed.set(blobId, {
      ...blob,
      scopeId: input.scopeId,
      state: "attached",
      expiresAt: null,
      updatedAt: now,
    });
  }

  return { claimed, newlyClaimedIds };
}

export async function claimStagedAttachmentBlobs(input: {
  userId: string;
  scopeKind: AttachmentBlobScopeKind;
  scopeId: string;
  ownerKind: AttachmentBlobOwnerKind;
  ownerId: string;
  blobIds: readonly string[];
}): Promise<ClaimAttachmentBlobsResult> {
  if (input.blobIds.length === 0) {
    return { claimed: new Map(), newlyClaimedIds: [] };
  }
  return getSqlConnection().transaction((tx) => claimStagedAttachmentBlobsInTransaction(tx, input));
}

export async function revertClaimedAttachmentBlobsInTransaction(
  tx: SqlExecutor,
  input: {
    userId: string;
    ownerKind: AttachmentBlobOwnerKind;
    ownerId: string;
    blobIds: readonly string[];
    expiresAt: string;
  },
): Promise<void> {
  const uniqueIds = [...new Set(input.blobIds)];
  if (uniqueIds.length === 0) return;
  const now = new Date().toISOString();
  for (const blobId of uniqueIds) {
    await tx.run(
      `
        DELETE FROM attachment_blob_refs
        WHERE blob_id = $1 AND owner_kind = $2 AND owner_id = $3
      `,
      [blobId, input.ownerKind, input.ownerId],
    );
    await tx.run(
      `
        UPDATE attachment_blobs
        SET state = 'staged', expires_at = $1, updated_at = $2
        WHERE id = $3
          AND user_id = $4
          AND state = 'attached'
          AND NOT EXISTS (
            SELECT 1 FROM attachment_blob_refs WHERE blob_id = $3
          )
      `,
      [input.expiresAt, now, blobId, input.userId],
    );
  }
}

export async function revertClaimedAttachmentBlobs(input: {
  userId: string;
  ownerKind: AttachmentBlobOwnerKind;
  ownerId: string;
  blobIds: readonly string[];
  expiresAt: string;
}): Promise<void> {
  if (input.blobIds.length === 0) return;
  return getSqlConnection().transaction((tx) => revertClaimedAttachmentBlobsInTransaction(tx, input));
}

export async function shareAttachedAttachmentBlobs(input: {
  userId: string;
  fromOwnerKind: AttachmentBlobOwnerKind;
  fromOwnerId: string;
  toOwnerKind: AttachmentBlobOwnerKind;
  toOwnerId: string;
  blobIds: readonly string[];
}): Promise<void> {
  const uniqueIds = [...new Set(input.blobIds)];
  if (uniqueIds.length === 0) return;
  const now = new Date().toISOString();
  await getSqlConnection().transaction(async (tx) => {
    for (const blobId of uniqueIds) {
      const existing = await tx.get<{ id: string }>(
        `
          SELECT b.id
          FROM attachment_blobs b
          INNER JOIN attachment_blob_refs r ON r.blob_id = b.id
          WHERE b.id = $1
            AND b.user_id = $2
            AND b.state = 'attached'
            AND r.owner_kind = $3
            AND r.owner_id = $4
        `,
        [blobId, input.userId, input.fromOwnerKind, input.fromOwnerId],
      );
      if (!existing) {
        throw new DomainError("attachment_data_invalid", "Attachment blob is no longer available.");
      }
      await tx.run(
        `
          INSERT INTO attachment_blob_refs (blob_id, owner_kind, owner_id, created_at)
          VALUES ($1, $2, $3, $4)
          ON CONFLICT(blob_id, owner_kind, owner_id) DO NOTHING
        `,
        [blobId, input.toOwnerKind, input.toOwnerId, now],
      );
    }
  });
}

export async function releaseAttachmentBlobRefs(
  ownerKind: AttachmentBlobOwnerKind,
  ownerId: string,
  blobIds?: readonly string[],
): Promise<void> {
  return getSqlConnection().transaction((tx) => releaseAttachmentBlobRefsInTransaction(tx, ownerKind, ownerId, blobIds));
}

export async function releaseAttachmentBlobRefsInTransaction(
  tx: SqlExecutor,
  ownerKind: AttachmentBlobOwnerKind,
  ownerId: string,
  blobIds?: readonly string[],
): Promise<void> {
  let candidateIds: string[];
  if (blobIds !== undefined) {
    candidateIds = [...new Set(blobIds)];
    for (const blobId of candidateIds) {
      await tx.run(`
        DELETE FROM attachment_blob_refs
        WHERE blob_id = $1 AND owner_kind = $2 AND owner_id = $3
      `, [blobId, ownerKind, ownerId]);
    }
  } else {
    const rows = await tx.all<{ blob_id: string }>(`
      DELETE FROM attachment_blob_refs
      WHERE owner_kind = $1 AND owner_id = $2
      RETURNING blob_id
    `, [ownerKind, ownerId]);
    candidateIds = rows.map((row) => row.blob_id);
  }

  for (const blobId of candidateIds) {
    await tx.run(`
      DELETE FROM attachment_blobs
      WHERE id = $1
        AND state = 'attached'
        AND NOT EXISTS (
          SELECT 1 FROM attachment_blob_refs WHERE blob_id = $1
        )
    `, [blobId]);
  }
}

export async function deleteUnattachedScopedAttachmentBlobs(
  scopeKind: AttachmentBlobScopeKind,
  scopeId: string,
): Promise<void> {
  await getSqlExecutor().run(
    `
      DELETE FROM attachment_blobs
      WHERE scope_kind = $1 AND scope_id = $2 AND state IN ('uploading', 'staged')
    `,
    [scopeKind, scopeId],
  );
}

export async function cleanupExpiredAttachmentBlobs(
  nowIso: string = new Date().toISOString(),
): Promise<void> {
  return getSqlConnection().transaction(async (tx) => {
    await tx.run(
      `
        DELETE FROM attachment_blobs
        WHERE state IN ('uploading', 'staged')
          AND expires_at IS NOT NULL
          AND expires_at <= $1
      `,
      [nowIso],
    );
    await pruneOrphanedAttachmentBlobsInExecutor(tx);
  });
}

export async function pruneOrphanedAttachmentBlobsInExecutor(
  executor: Pick<ReturnType<typeof getSqlExecutor>, "run">,
): Promise<void> {
  await executor.run(`
    DELETE FROM attachment_blob_refs
    WHERE (owner_kind = 'chat' AND NOT EXISTS (SELECT 1 FROM chats WHERE chats.id = attachment_blob_refs.owner_id))
       OR (owner_kind = 'automation_run' AND NOT EXISTS (SELECT 1 FROM automation_runs WHERE automation_runs.id = attachment_blob_refs.owner_id))
       OR (owner_kind = 'home_dispatch' AND NOT EXISTS (SELECT 1 FROM home_dispatches WHERE home_dispatches.id = attachment_blob_refs.owner_id))
  `);
  await executor.run(`
    DELETE FROM attachment_blobs
    WHERE state IN ('uploading', 'staged')
      AND ((scope_kind = 'chat' AND NOT EXISTS (SELECT 1 FROM chats WHERE chats.id = attachment_blobs.scope_id))
        OR (scope_kind = 'automation'
          AND NOT EXISTS (SELECT 1 FROM automations WHERE automations.id = attachment_blobs.scope_id)
          AND NOT EXISTS (SELECT 1 FROM workspaces WHERE workspaces.user_id = attachment_blobs.user_id
            AND '${WORKSPACE_UPLOAD_PREFIX}' || workspaces.id = attachment_blobs.scope_id)))
  `);
  await executor.run(`
    DELETE FROM attachment_blobs
    WHERE state = 'attached'
      AND NOT EXISTS (
        SELECT 1 FROM attachment_blob_refs WHERE attachment_blob_refs.blob_id = attachment_blobs.id
      )
  `);
}

export async function getAttachmentBlobChunk(
  blobId: string,
  chunkIndex: number,
): Promise<Uint8Array | null> {
  const row = await getSqlExecutor().get<{ data: Uint8Array }>(
    `
      SELECT data
      FROM attachment_blob_chunks
      WHERE blob_id = $1 AND chunk_index = $2
    `,
    [blobId, chunkIndex],
  );
  return row ? new Uint8Array(row.data) : null;
}

export async function openAttachmentBlobStream(
  blobId: string,
  userId: string,
): Promise<{ blob: AttachmentBlobRecord; stream: ReadableStream<Uint8Array<ArrayBuffer>> } | null> {
  const blob = await getAttachmentBlobForUser(blobId, userId);
  if (!blob || blob.state === "uploading" || blob.bytesWritten !== blob.size) {
    return null;
  }

  let nextChunkIndex = 0;
  let totalRead = 0;
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      if (nextChunkIndex >= blob.chunkCount) {
        if (totalRead !== blob.size) {
          controller.error(
            new DomainError("attachment_data_invalid", "The saved attachment is incomplete."),
          );
          return;
        }
        controller.close();
        return;
      }
      const chunk = await getAttachmentBlobChunk(blob.id, nextChunkIndex);
      if (!chunk) {
        controller.error(
          new DomainError("attachment_data_invalid", "The saved attachment is missing a chunk."),
        );
        return;
      }
      nextChunkIndex += 1;
      totalRead += chunk.byteLength;
      if (totalRead > blob.size) {
        controller.error(
          new DomainError("attachment_data_invalid", "The saved attachment exceeds its recorded size."),
        );
        return;
      }
      controller.enqueue(Uint8Array.from(chunk));
    },
  });

  return { blob, stream };
}

export async function readAttachmentBlobBytes(
  blobId: string,
  userId: string,
  options: { maxBytes?: number } = {},
): Promise<{ blob: AttachmentBlobRecord; bytes: Uint8Array<ArrayBuffer> } | null> {
  const blob = await getAttachmentBlobForUser(blobId, userId);
  if (!blob || blob.state === "uploading" || blob.bytesWritten !== blob.size) {
    return null;
  }
  if (options.maxBytes !== undefined && blob.size > options.maxBytes) {
    throw new DomainError(
      "attachment_data_invalid",
      `Attachment '${blob.filename}' exceeds the maximum allowed inline read size of ${options.maxBytes} bytes.`,
    );
  }
  const output = new Uint8Array(blob.size);
  let offset = 0;
  for (let index = 0; index < blob.chunkCount; index += 1) {
    const chunk = await getAttachmentBlobChunk(blob.id, index);
    if (!chunk || offset + chunk.byteLength > blob.size) {
      throw new DomainError("attachment_data_invalid", "The saved attachment is incomplete.");
    }
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (offset !== blob.size) {
    throw new DomainError("attachment_data_invalid", "The saved attachment is incomplete.");
  }
  return { blob, bytes: output };
}

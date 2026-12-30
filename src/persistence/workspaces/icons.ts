/**
 * Private workspace icon storage.
 */

import type {
  WorkspaceIconMetadata,
  WorkspaceIconMimeType,
} from "@/shared/workspace";
import { getSqlConnection, getSqlExecutor } from "../database";
import { requireResourcePersistenceUserId } from "../ownership";

export interface StoredWorkspaceIcon extends WorkspaceIconMetadata {
  content: Uint8Array;
}

export async function getWorkspaceIcon(
  workspaceId: string,
): Promise<StoredWorkspaceIcon | null> {
  const row = await getSqlExecutor().get<{
    mime_type: WorkspaceIconMimeType;
    content: Uint8Array;
    updated_at: string;
  }>(`
    SELECT mime_type, content, updated_at
    FROM workspace_icons
    WHERE workspace_id = $1 AND user_id = $2
  `, [workspaceId, await requireResourcePersistenceUserId("workspace", workspaceId, workspaceId)]);

  if (!row) {
    return null;
  }
  return {
    mimeType: row.mime_type,
    content: new Uint8Array(row.content),
    updatedAt: row.updated_at,
  };
}

export async function saveWorkspaceIcon(
  workspaceId: string,
  mimeType: WorkspaceIconMimeType,
  content: Uint8Array,
): Promise<WorkspaceIconMetadata> {
  const userId = await requireResourcePersistenceUserId("workspace", workspaceId, workspaceId);
  return getSqlConnection().transaction(async (tx) => {
    if (tx.dialect === "postgres") {
      await tx.get<{ id: string }>(`
        SELECT id
        FROM workspaces
        WHERE id = $1 AND user_id = $2
        FOR UPDATE
      `, [workspaceId, userId]);
    }
    const existing = await tx.get<{ updated_at: string }>(`
      SELECT updated_at
      FROM workspace_icons
      WHERE workspace_id = $1 AND user_id = $2
    `, [workspaceId, userId]);
    const existingMs = existing ? Date.parse(existing.updated_at) : Number.NaN;
    const nowMs = Date.now();
    const updatedAt = Number.isFinite(existingMs) && nowMs <= existingMs
      ? new Date(existingMs + 1).toISOString()
      : new Date(nowMs).toISOString();
    await tx.run(`
      INSERT INTO workspace_icons (workspace_id, user_id, mime_type, content, updated_at)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT(workspace_id) DO UPDATE SET
        user_id = excluded.user_id,
        mime_type = excluded.mime_type,
        content = excluded.content,
        updated_at = excluded.updated_at
    `, [
      workspaceId,
      userId,
      mimeType,
      content,
      updatedAt,
    ]);
    return { mimeType, updatedAt };
  });
}

export async function deleteWorkspaceIcon(workspaceId: string): Promise<void> {
  await getSqlExecutor().run(`
    DELETE FROM workspace_icons
    WHERE workspace_id = $1 AND user_id = $2
  `, [workspaceId, await requireResourcePersistenceUserId("workspace", workspaceId, workspaceId)]);
}

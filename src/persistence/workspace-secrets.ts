/**
 * Shared SQL persistence for workspace-scoped saved secrets.
 */

import type {
  ResolvedWorkspaceSecret,
  WorkspaceSecretMetadata,
  WorkspaceSecretValue,
} from "@/shared/workspace-secrets";
import { getSqlConnection } from "./database";
import type { SqlExecutor } from "./sql-connection";

export interface StoredWorkspaceSecret {
  id: string;
  workspaceId: string;
  userId: string;
  name: string;
  value: string;
  createdAt: string;
  updatedAt: string;
}

interface WorkspaceSecretRow {
  id: string;
  workspace_id: string;
  user_id: string;
  name: string;
  value: string;
  created_at: string;
  updated_at: string;
}

interface WorkspaceSecretMetadataRow {
  id: string;
  workspace_id: string;
  name: string;
  created_at: string;
  updated_at: string;
}

function rowToStored(row: WorkspaceSecretRow): StoredWorkspaceSecret {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    userId: row.user_id,
    name: row.name,
    value: row.value,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function projectWorkspaceSecretMetadata(
  stored: Pick<StoredWorkspaceSecret, "id" | "workspaceId" | "name" | "createdAt" | "updatedAt">,
): WorkspaceSecretMetadata {
  return {
    id: stored.id,
    workspaceId: stored.workspaceId,
    name: stored.name,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
  };
}

export function projectWorkspaceSecretValue(
  stored: Pick<StoredWorkspaceSecret, "name" | "value">,
): WorkspaceSecretValue {
  return {
    name: stored.name,
    value: stored.value,
  };
}

export async function listWorkspaceSecretsMetadata(
  userId: string,
  workspaceId: string,
  db: SqlExecutor = getSqlConnection(),
): Promise<WorkspaceSecretMetadata[]> {
  const rows = await db.all<WorkspaceSecretMetadataRow>(
    `SELECT id, workspace_id, name, created_at, updated_at
     FROM workspace_secrets
     WHERE user_id = $1 AND workspace_id = $2
     ORDER BY name ASC, id ASC`,
    [userId, workspaceId],
  );
  return rows.map((row) => ({
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

export async function listWorkspaceSecretNames(
  userId: string,
  workspaceId: string,
  db: SqlExecutor = getSqlConnection(),
): Promise<string[]> {
  const rows = await db.all<{ name: string }>(
    `SELECT name
     FROM workspace_secrets
     WHERE user_id = $1 AND workspace_id = $2
     ORDER BY name ASC, id ASC`,
    [userId, workspaceId],
  );
  return rows.map((row) => row.name);
}

export async function getWorkspaceSecretById(
  userId: string,
  workspaceId: string,
  secretId: string,
  db: SqlExecutor = getSqlConnection(),
): Promise<StoredWorkspaceSecret | null> {
  const row = await db.get<WorkspaceSecretRow>(
    `SELECT id, workspace_id, user_id, name, value, created_at, updated_at
     FROM workspace_secrets
     WHERE id = $1 AND workspace_id = $2 AND user_id = $3`,
    [secretId, workspaceId, userId],
  );
  return row ? rowToStored(row) : null;
}

export async function getWorkspaceSecretByName(
  userId: string,
  workspaceId: string,
  name: string,
  db: SqlExecutor = getSqlConnection(),
): Promise<ResolvedWorkspaceSecret | null> {
  const row = await db.get<{ name: string; value: string; updated_at: string }>(
    `SELECT name, value, updated_at
     FROM workspace_secrets
     WHERE user_id = $1 AND workspace_id = $2 AND name = $3`,
    [userId, workspaceId, name],
  );
  if (!row) return null;
  return {
    name: row.name,
    value: row.value,
    updatedAt: row.updated_at,
  };
}

export async function createWorkspaceSecret(
  record: StoredWorkspaceSecret,
  db: SqlExecutor = getSqlConnection(),
): Promise<StoredWorkspaceSecret> {
  const row = await db.get<WorkspaceSecretRow>(
    `INSERT INTO workspace_secrets (
      id, workspace_id, user_id, name, value, created_at, updated_at
    ) VALUES (
      $1, $2, $3, $4, $5, $6, $7
    ) RETURNING id, workspace_id, user_id, name, value, created_at, updated_at`,
    [
      record.id,
      record.workspaceId,
      record.userId,
      record.name,
      record.value,
      record.createdAt,
      record.updatedAt,
    ],
  );
  if (!row) throw new Error("Failed to insert workspace secret.");
  return rowToStored(row);
}

export async function updateWorkspaceSecret(params: {
  userId: string;
  workspaceId: string;
  secretId: string;
  name?: string;
  value?: string;
  updatedAt: string;
}, db: SqlExecutor = getSqlConnection()): Promise<StoredWorkspaceSecret | null> {
  const assignments: string[] = [];
  const values: string[] = [];
  if (params.name !== undefined) {
    values.push(params.name);
    assignments.push(`name = $${values.length}`);
  }
  if (params.value !== undefined) {
    values.push(params.value);
    assignments.push(`value = $${values.length}`);
  }
  values.push(params.updatedAt);
  assignments.push(`updated_at = $${values.length}`);
  values.push(params.secretId, params.workspaceId, params.userId);
  const idIndex = values.length - 2;
  const workspaceIndex = values.length - 1;
  const userIndex = values.length;
  const row = await db.get<WorkspaceSecretRow>(
    `UPDATE workspace_secrets
     SET ${assignments.join(", ")}
     WHERE id = $${idIndex} AND workspace_id = $${workspaceIndex} AND user_id = $${userIndex}
     RETURNING id, workspace_id, user_id, name, value, created_at, updated_at`,
    values,
  );
  return row ? rowToStored(row) : null;
}

export async function deleteWorkspaceSecret(
  userId: string,
  workspaceId: string,
  secretId: string,
  db: SqlExecutor = getSqlConnection(),
): Promise<boolean> {
  const result = await db.run(
    `DELETE FROM workspace_secrets
     WHERE id = $1 AND workspace_id = $2 AND user_id = $3`,
    [secretId, workspaceId, userId],
  );
  return result.changes > 0;
}

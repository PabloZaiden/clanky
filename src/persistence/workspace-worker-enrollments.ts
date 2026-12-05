/**
 * Persistence for temporary, workspace-exclusive Mesh worker reservations.
 */

import { getSqlConnection, getSqlExecutor } from "./database";
import type { SqlExecutor, SqlParameter } from "./sql-connection";
import {
  createMeshEnrollmentToken,
  deleteMeshEnrollmentToken,
  type MeshEnrollmentTokenSummary,
} from "./mesh-enrollment-tokens";

export const WORKSPACE_WORKER_ENROLLMENT_STATUSES = [
  "pending",
  "connected",
  "claimed",
  "attached",
  "cancelled",
  "expired",
  "failed",
] as const;
export type WorkspaceWorkerEnrollmentStatus =
  (typeof WORKSPACE_WORKER_ENROLLMENT_STATUSES)[number];

export interface WorkspaceWorkerEnrollment {
  id: string;
  userId: string;
  tokenId: string;
  name: string;
  status: WorkspaceWorkerEnrollmentStatus;
  workerNodeId: string | null;
  workspaceId: string | null;
  claimedBy: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  expiresAt: string;
  connectedAt: string | null;
  attachedAt: string | null;
  updatedAt: string;
}

export interface CreatedWorkspaceWorkerEnrollment {
  enrollment: WorkspaceWorkerEnrollment;
  token: string;
  tokenSummary: MeshEnrollmentTokenSummary;
}

interface WorkspaceWorkerEnrollmentRow {
  id: string;
  user_id: string;
  token_id: string;
  name: string;
  status: string;
  worker_node_id: string | null;
  workspace_id: string | null;
  claimed_by: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  expires_at: string;
  connected_at: string | null;
  attached_at: string | null;
  updated_at: string;
}

function mapRow(row: WorkspaceWorkerEnrollmentRow): WorkspaceWorkerEnrollment {
  return {
    id: row.id,
    userId: row.user_id,
    tokenId: row.token_id,
    name: row.name,
    status: row.status as WorkspaceWorkerEnrollmentStatus,
    workerNodeId: row.worker_node_id,
    workspaceId: row.workspace_id,
    claimedBy: row.claimed_by,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    connectedAt: row.connected_at,
    attachedAt: row.attached_at,
    updatedAt: row.updated_at,
  };
}

async function getByWhere(
  where: string,
  values: string[],
  executor: SqlExecutor = getSqlExecutor(),
): Promise<WorkspaceWorkerEnrollment | null> {
  const row = await executor.get<WorkspaceWorkerEnrollmentRow>(`
    SELECT id, user_id, token_id, name, status, worker_node_id,
           workspace_id, claimed_by, error_code, error_message,
           created_at, expires_at, connected_at, attached_at, updated_at
    FROM workspace_worker_enrollments
    WHERE ${where}
    LIMIT 1
  `, values);
  return row ? mapRow(row) : null;
}

export async function createWorkspaceWorkerEnrollment(input: {
  userId: string;
  name: string;
  ttlSeconds: number;
  controller: {
    nodeId: string;
    fingerprint: string;
  };
  token?: string;
  expiresAt?: string;
  relay?: { relayUrl: string; relayFingerprint: string };
}): Promise<CreatedWorkspaceWorkerEnrollment> {
  return getSqlConnection().transaction(async (transaction) => {
    const id = crypto.randomUUID();
    const created = await createMeshEnrollmentToken(
      input.userId,
      input.name,
      input.ttlSeconds,
      input.controller,
      {
        purpose: "workspace-worker",
        workspaceWorkerEnrollmentId: id,
        ...(input.token ? { token: input.token } : {}),
        ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
        ...(input.relay ? { relay: input.relay } : {}),
      },
      transaction,
    );
    const now = new Date().toISOString();
    const row = await transaction.get<WorkspaceWorkerEnrollmentRow>(`
      INSERT INTO workspace_worker_enrollments (
        id, user_id, token_id, name, status, created_at, expires_at, updated_at
      ) VALUES ($1, $2, $3, $4, 'pending', $5, $6, $5)
      RETURNING *
    `, [id, input.userId, created.enrollment.id, input.name, now, created.enrollment.expiresAt],
    );
    if (!row) throw new Error("Failed to save workspace worker enrollment");
    return {
      enrollment: mapRow(row),
      token: created.token,
      tokenSummary: created.enrollment,
    };
  });
}

export async function getWorkspaceWorkerEnrollment(
  userId: string,
  enrollmentId: string,
  executor: SqlExecutor = getSqlExecutor(),
): Promise<WorkspaceWorkerEnrollment | null> {
  return getByWhere("id = $1 AND user_id = $2", [enrollmentId, userId], executor);
}

export async function getWorkspaceWorkerEnrollmentByWorkspace(
  userId: string,
  workspaceId: string,
): Promise<WorkspaceWorkerEnrollment | null> {
  return getByWhere("workspace_id = $1 AND user_id = $2", [workspaceId, userId]);
}

export async function listWorkspaceWorkerEnrollments(
  userId: string,
): Promise<WorkspaceWorkerEnrollment[]> {
  const rows = await getSqlExecutor().all<WorkspaceWorkerEnrollmentRow>(`
    SELECT id, user_id, token_id, name, status, worker_node_id,
           workspace_id, claimed_by, error_code, error_message,
           created_at, expires_at, connected_at, attached_at, updated_at
    FROM workspace_worker_enrollments
    WHERE user_id = $1
    ORDER BY created_at DESC
  `, [userId]);
  return rows.map(mapRow);
}

async function updateEnrollmentAndDeleteToken(
  statement: string,
  parameters: readonly SqlParameter[],
  error: string,
): Promise<WorkspaceWorkerEnrollment> {
  return getSqlConnection().transaction(async (transaction) => {
    const row = await transaction.get<WorkspaceWorkerEnrollmentRow>(statement, parameters);
    if (!row) throw new Error(error);
    await deleteMeshEnrollmentToken(row.token_id, row.user_id, transaction);
    return mapRow(row);
  });
}

export async function markWorkspaceWorkerConnected(input: {
  userId: string;
  enrollmentId: string;
  workerNodeId: string;
}): Promise<WorkspaceWorkerEnrollment> {
  const now = new Date().toISOString();
  return updateEnrollmentAndDeleteToken(`
    UPDATE workspace_worker_enrollments
    SET status = 'connected', worker_node_id = $1, connected_at = $2,
        error_code = NULL, error_message = NULL, updated_at = $2
    WHERE id = $3 AND user_id = $4 AND status IN ('pending', 'connected')
      AND expires_at > $2
    RETURNING *
  `, [input.workerNodeId, now, input.enrollmentId, input.userId],
    `Workspace worker enrollment is not available: ${input.enrollmentId}`,
  );
}

export async function claimWorkspaceWorkerEnrollment(input: {
  userId: string;
  enrollmentId: string;
  claimedBy: string;
  workspaceId?: string;
  previousClaimedBy?: string;
}): Promise<WorkspaceWorkerEnrollment> {
  const now = new Date().toISOString();
  return updateEnrollmentAndDeleteToken(`
    UPDATE workspace_worker_enrollments
    SET status = 'claimed', claimed_by = $1,
        workspace_id = COALESCE($2, workspace_id), updated_at = $3
    WHERE id = $4 AND user_id = $5
      AND (
        (status = 'connected' AND expires_at > $3)
        OR (status = 'claimed' AND claimed_by IN ($1, $6))
      )
    RETURNING *
  `, [input.claimedBy, input.workspaceId ?? null, now, input.enrollmentId, input.userId,
    input.previousClaimedBy ?? input.claimedBy],
    `Workspace worker enrollment cannot be claimed: ${input.enrollmentId}`,
  );
}

export async function releaseWorkspaceWorkerProvisioningClaim(input: {
  userId: string;
  enrollmentId: string;
  claimedBy: string;
}): Promise<boolean> {
  const now = new Date().toISOString();
  const result = await getSqlExecutor().run(`
    UPDATE workspace_worker_enrollments
    SET status = 'connected', claimed_by = NULL, workspace_id = NULL,
        error_code = NULL, error_message = NULL, updated_at = $1
    WHERE id = $2 AND user_id = $3 AND status = 'claimed'
      AND claimed_by = $4 AND workspace_id IS NULL
  `, [now, input.enrollmentId, input.userId, input.claimedBy]);
  return result.changes > 0;
}

export async function attachWorkspaceWorkerEnrollment(input: {
  userId: string;
  enrollmentId: string;
  workspaceId: string;
  claimedBy: string;
}): Promise<WorkspaceWorkerEnrollment> {
  const now = new Date().toISOString();
  return updateEnrollmentAndDeleteToken(`
    UPDATE workspace_worker_enrollments
    SET status = 'attached', workspace_id = $1, attached_at = $2, updated_at = $2
    WHERE id = $3 AND user_id = $4 AND status = 'claimed'
      AND claimed_by = $5 AND (workspace_id IS NULL OR workspace_id = $1)
    RETURNING *
  `, [input.workspaceId, now, input.enrollmentId, input.userId, input.claimedBy],
    `Workspace worker enrollment cannot be attached: ${input.enrollmentId}`,
  );
}

export async function failWorkspaceWorkerEnrollment(input: {
  userId: string;
  enrollmentId: string;
  status?: "cancelled" | "expired" | "failed";
  errorCode?: string;
  errorMessage?: string;
  allowAttached?: boolean;
}): Promise<WorkspaceWorkerEnrollment | null> {
  const nextStatus = input.status ?? "failed";
  const now = new Date().toISOString();
  return getSqlConnection().transaction(async (transaction) => {
    await transaction.run(`
      UPDATE workspace_worker_enrollments
      SET status = $1, error_code = $2, error_message = $3, updated_at = $4
      WHERE id = $5 AND user_id = $6
        AND status NOT IN ('cancelled', 'expired', 'failed')
        AND ($7 = 1 OR status != 'attached')
    `, [nextStatus, input.errorCode ?? null, input.errorMessage ?? null, now,
      input.enrollmentId, input.userId, input.allowAttached === true ? 1 : 0]);
    const enrollment = await getWorkspaceWorkerEnrollment(input.userId, input.enrollmentId, transaction);
    if (enrollment && ["cancelled", "expired", "failed"].includes(enrollment.status)) {
      await deleteMeshEnrollmentToken(enrollment.tokenId, input.userId, transaction);
    }
    return enrollment;
  });
}

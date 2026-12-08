import { getSqlExecutor } from "./database";
import type { SqlExecutor } from "./sql-connection";

interface EnrollmentTokenRow {
  id: string;
  user_id: string;
  name: string;
  controller_node_id: string;
  controller_fingerprint: string;
  purpose: string;
  workspace_worker_enrollment_id: string | null;
  created_at: string;
  expires_at: string;
  consumed_at: string | null;
}

export interface MeshEnrollmentTokenSummary {
  id: string;
  name: string;
  createdAt: string;
  expiresAt: string;
  consumedAt: string | null;
  controllerNodeId: string;
  controllerFingerprint: string;
  purpose: "global" | "workspace-worker";
  workspaceWorkerEnrollmentId: string | null;
}

function hashToken(token: string): string {
  return new Bun.CryptoHasher("sha256").update(token).digest("hex");
}

function summarize(row: EnrollmentTokenRow): MeshEnrollmentTokenSummary {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    consumedAt: row.consumed_at,
    controllerNodeId: row.controller_node_id,
    controllerFingerprint: row.controller_fingerprint,
    purpose: row.purpose as "global" | "workspace-worker",
    workspaceWorkerEnrollmentId: row.workspace_worker_enrollment_id,
  };
}

export async function createMeshEnrollmentToken(
  userId: string,
  name: string,
  ttlSeconds: number,
  controller: {
    nodeId: string;
    fingerprint: string;
  },
  options: {
    purpose?: "global" | "workspace-worker";
    workspaceWorkerEnrollmentId?: string;
    token?: string;
    expiresAt?: string;
    relay?: { relayUrl: string; relayFingerprint: string };
  } = {},
  executor: SqlExecutor = getSqlExecutor(),
): Promise<{ token: string; enrollment: MeshEnrollmentTokenSummary }> {
  const id = crypto.randomUUID();
  const token = options.token
    ?? `clanky_mesh_${crypto.getRandomValues(new Uint8Array(32)).toHex()}`;
  const createdAt = new Date().toISOString();
  const expiresAt = options.expiresAt
    ?? new Date(Date.now() + ttlSeconds * 1000).toISOString();
  await executor.run(
    `INSERT INTO mesh_enrollment_tokens
      (id, user_id, token_hash, name, controller_node_id,
       controller_fingerprint, purpose, workspace_worker_enrollment_id,
       relay_url, relay_fingerprint,
       created_at, expires_at, consumed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NULL)`,
    [
      id,
      userId,
      hashToken(token),
      name,
      controller.nodeId,
      controller.fingerprint,
      options.purpose ?? "global",
      options.workspaceWorkerEnrollmentId ?? null,
      options.relay?.relayUrl ?? null,
      options.relay?.relayFingerprint ?? null,
      createdAt,
      expiresAt,
    ],
  );
  return {
    token,
    enrollment: {
      id,
      name,
      controllerNodeId: controller.nodeId,
      controllerFingerprint: controller.fingerprint,
      createdAt,
      expiresAt,
      consumedAt: null,
      purpose: options.purpose ?? "global",
      workspaceWorkerEnrollmentId: options.workspaceWorkerEnrollmentId ?? null,
    },
  };
}

export async function listMeshEnrollmentTokens(userId: string): Promise<MeshEnrollmentTokenSummary[]> {
  const rows = await getSqlExecutor().all<EnrollmentTokenRow>(
    `SELECT id, user_id, name, controller_node_id,
              controller_fingerprint, purpose, workspace_worker_enrollment_id,
              created_at, expires_at, consumed_at
       FROM mesh_enrollment_tokens
       WHERE user_id = $1
       ORDER BY created_at DESC`,
    [userId],
  );
  return rows.map(summarize);
}

export async function consumeMeshEnrollmentToken(
  token: string,
  expectedController: {
    nodeId: string;
    fingerprint: string;
    legacyFingerprint?: string | null;
  },
  relay?: { relayUrl: string; relayFingerprint: string; legacyRelayFingerprint?: string | null },
): Promise<{
  userId: string;
  controllerNodeId: string;
  controllerFingerprint: string;
  purpose: "global" | "workspace-worker";
  workspaceWorkerEnrollmentId: string | null;
} | null> {
  const consumedAt = new Date().toISOString();
  const row = await getSqlExecutor().get<{
    user_id: string;
    controller_node_id: string;
    controller_fingerprint: string;
    purpose: string;
    workspace_worker_enrollment_id: string | null;
  }>(
    `UPDATE mesh_enrollment_tokens
     SET consumed_at = $1
     WHERE token_hash = $2
       AND consumed_at IS NULL
       AND controller_node_id = $3
       AND (controller_fingerprint = $4 OR controller_fingerprint = $7)
       AND (relay_url IS NULL OR
         (relay_url = $5 AND (relay_fingerprint = $6 OR relay_fingerprint = $8)))
       AND expires_at > $1
     RETURNING user_id, controller_node_id, controller_fingerprint,
               purpose, workspace_worker_enrollment_id`,
    [
      consumedAt,
      hashToken(token),
      expectedController.nodeId,
      expectedController.fingerprint,
      relay?.relayUrl ?? null,
      relay?.relayFingerprint ?? null,
      expectedController.legacyFingerprint ?? expectedController.fingerprint,
      relay?.legacyRelayFingerprint ?? relay?.relayFingerprint ?? null,
    ],
  );
  return row
    ? {
        userId: row.user_id,
        controllerNodeId: row.controller_node_id,
        controllerFingerprint: row.controller_fingerprint,
        purpose: row.purpose as "global" | "workspace-worker",
        workspaceWorkerEnrollmentId: row.workspace_worker_enrollment_id,
      }
    : null;
}

export async function deleteMeshEnrollmentToken(id: string, userId: string, executor: SqlExecutor = getSqlExecutor()): Promise<boolean> {
  const result = await executor.run(
    "DELETE FROM mesh_enrollment_tokens WHERE id = $1 AND user_id = $2", [id, userId],
  );
  return result.changes > 0;
}

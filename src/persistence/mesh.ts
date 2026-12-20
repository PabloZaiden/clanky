/**
 * Persistence for the controller-worker mesh.
 *
 * Controllers store worker registrations. Workers store controller grants.
 * No links, no members, no peer-to-peer gossip. Trust is per durable
 * controller-worker grant.
 */

import { createLogger } from "@pablozaiden/webapp/server";
import type {
  MeshControllerGrant,
  MeshGrantStatus,
  MeshPeerRoute,
  MeshTransport,
  MeshWorkerRegistration,
  MeshWorkerRegistrationScope,
} from "@/shared/mesh";
import {
  isMeshOutboundRoute,
} from "@/shared/mesh";
import {
  isMeshProtocolGeneration,
  isSupportedMeshProtocolVersion,
  normalizeMeshProtocolVersions,
  type MeshProtocolGeneration,
  type MeshProtocolVersion,
} from "@/shared/mesh-protocol";
import {
  type ExecutionHostBinding,
  type ExecutionHostCapabilities,
  type ExecutionHostPlatform,
  type ExecutionHostRef,
  parseExecutionHostRuntimeSnapshot,
} from "@/shared/execution-host";
import {
  deleteExecutionHost,
  ensureExecutionHost,
  getExecutionHostByRef,
  revokeExecutionHost,
  updateExecutionHostRuntimeSnapshot,
} from "./execution-hosts";
import {
  buildMeshEnrollmentTargetKey,
  buildMeshTargetKey,
  buildMeshWorkspaceTargetKey,
} from "./workspace-target-key";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { getDataDir, getSqlConnection, getSqlExecutor } from "./database";
import type { SqlExecutor } from "./sql-connection";
import { InvalidMeshRelayRouteError } from "./errors";
import { assertActiveControllerWorkerIdentity } from "./controller-relay-pairing";

const log = createLogger("persistence:mesh");
const MAX_MESH_WORKER_KILL_NONCES = 256;
export const MESH_GRANTS_STAMP_FILENAME = "mesh-grants.stamp";

async function notifyControllerGrantsChanged(): Promise<void> {
  try {
    await writeFile(join(getDataDir(), MESH_GRANTS_STAMP_FILENAME), `${String(Date.now())}\n`, { mode: 0o600 });
  } catch {
    // Best-effort wakeup signal; the worker also reconciles grants on its periodic fallback timer.
  }
}

// ---------------------------------------------------------------------------
// Worker registrations (controller side)
// ---------------------------------------------------------------------------

export interface SaveWorkerRegistrationInput {
  workerNodeId: string;
  localUserId: string;
  workerInstanceName: string | null;
  workerEndpoint: string;
  workerTransport: MeshTransport;
  workerPublicKey: string;
  workerFingerprint: string;
  workerEncryptionPublicKey: string;
  workerTlsCertificate: string | null;
  workerTlsFingerprint: string | null;
  route?: MeshPeerRoute;
  workerDirectory: string | null;
  workerPlatform?: ExecutionHostPlatform | null;
  workerCapabilities: ExecutionHostCapabilities | null;
  workerAcceptRemoteExecution: boolean;
  workerConfigRevision: number;
  workerBinaryVersion?: string | null;
  workerSupportedProtocolVersions: readonly MeshProtocolGeneration[];
  workerPreferredProtocolVersion: MeshProtocolGeneration;
  workerNegotiatedProtocolVersion: MeshProtocolVersion;
  controllerKeyConfirmedFingerprint?: string | null;
  registrationScope?: "global" | "workspace";
  workspaceWorkerEnrollmentId?: string;
  workspaceId?: string;
}

export function getWorkerRegistrationExecutionHostRef(
  registration: Pick<
    MeshWorkerRegistration,
    "workerNodeId" | "registrationScope" | "workspaceWorkerEnrollmentId" | "workspaceId"
  >,
): ExecutionHostRef {
  if (registration.registrationScope === "workspace") {
    if (registration.workspaceId) {
      return {
        kind: "mesh",
        scope: "workspace",
        workspaceId: registration.workspaceId,
        nodeId: registration.workerNodeId,
      };
    }
    if (registration.workspaceWorkerEnrollmentId) {
      return {
        kind: "mesh",
        scope: "enrollment",
        enrollmentId: registration.workspaceWorkerEnrollmentId,
        nodeId: registration.workerNodeId,
      };
    }
  }
  return { kind: "mesh", nodeId: registration.workerNodeId };
}

function getWorkerRegistrationTargetKey(
  input: Pick<
    SaveWorkerRegistrationInput,
    "workerNodeId" | "registrationScope" | "workspaceWorkerEnrollmentId" | "workspaceId"
  >,
): string {
  if (input.registrationScope === "workspace") {
    if (input.workspaceId) {
      return buildMeshWorkspaceTargetKey(input.workspaceId, input.workerNodeId);
    }
    if (input.workspaceWorkerEnrollmentId) {
      return buildMeshEnrollmentTargetKey(
        input.workspaceWorkerEnrollmentId,
        input.workerNodeId,
      );
    }
  }
  return buildMeshTargetKey(input.workerNodeId);
}

export async function saveWorkerRegistration(
  input: SaveWorkerRegistrationInput,
): Promise<MeshWorkerRegistration> {
  const now = new Date().toISOString();
  const route: MeshPeerRoute = input.route ?? {
    kind: "direct",
    endpoint: input.workerEndpoint,
    transport: input.workerTransport,
    tlsTrust: input.workerTransport === "https" ? "pinned" : "none",
    tlsCertificate: input.workerTlsCertificate,
    tlsFingerprint: input.workerTlsFingerprint,
  };
  const reg = await getSqlConnection().transaction(async (transaction) => {
    await assertActiveControllerWorkerIdentity({
      nodeId: input.workerNodeId,
      publicKey: input.workerPublicKey,
      fingerprint: input.workerFingerprint,
    }, transaction);

    const row = await transaction.get<WorkerRegistrationRow>(
      `INSERT INTO mesh_worker_registrations (
      worker_node_id, local_user_id, worker_instance_name,
      worker_endpoint, worker_transport,
      worker_public_key, worker_fingerprint, worker_encryption_public_key,
      worker_tls_certificate, worker_tls_fingerprint,
      route_kind, relay_url, relay_fingerprint,
      worker_directory, worker_platform_os, worker_platform_architecture,
      worker_capabilities_json,
      worker_accept_remote_execution, worker_config_revision, registration_scope,
      workspace_worker_enrollment_id, workspace_id,
      worker_binary_version, worker_supported_protocol_versions_json,
      worker_preferred_protocol_version, worker_negotiated_protocol_version,
      worker_protocol_updated_at, controller_key_confirmed_fingerprint, grant_status, created_at, updated_at
    ) VALUES (
      $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
      $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, 'active', $27, $27
    )
    ON CONFLICT(local_user_id, worker_node_id) DO UPDATE SET
      worker_instance_name = excluded.worker_instance_name,
      worker_endpoint = excluded.worker_endpoint,
      worker_transport = excluded.worker_transport,
      worker_public_key = excluded.worker_public_key,
      worker_fingerprint = excluded.worker_fingerprint,
      worker_encryption_public_key = excluded.worker_encryption_public_key,
      worker_tls_certificate = excluded.worker_tls_certificate,
      worker_tls_fingerprint = excluded.worker_tls_fingerprint,
      route_kind = excluded.route_kind,
      relay_url = excluded.relay_url,
      relay_fingerprint = excluded.relay_fingerprint,
      worker_directory = excluded.worker_directory,
      worker_platform_os = excluded.worker_platform_os,
      worker_platform_architecture = excluded.worker_platform_architecture,
      worker_capabilities_json = excluded.worker_capabilities_json,
      worker_accept_remote_execution = excluded.worker_accept_remote_execution,
      worker_config_revision = excluded.worker_config_revision,
      worker_binary_version = excluded.worker_binary_version,
      worker_supported_protocol_versions_json = excluded.worker_supported_protocol_versions_json,
      worker_preferred_protocol_version = excluded.worker_preferred_protocol_version,
      worker_negotiated_protocol_version = excluded.worker_negotiated_protocol_version,
      worker_protocol_updated_at = excluded.worker_protocol_updated_at,
      controller_key_confirmed_fingerprint = excluded.controller_key_confirmed_fingerprint,
      registration_scope = excluded.registration_scope,
      workspace_worker_enrollment_id = excluded.workspace_worker_enrollment_id,
      workspace_id = excluded.workspace_id,
      grant_status = 'active',
      updated_at = excluded.updated_at
    RETURNING *`,
      [
        input.workerNodeId,
        input.localUserId,
        input.workerInstanceName,
        input.workerEndpoint,
        input.workerTransport,
        input.workerPublicKey,
        input.workerFingerprint,
        input.workerEncryptionPublicKey,
        input.workerTlsCertificate,
        input.workerTlsFingerprint,
        isMeshOutboundRoute(route) ? "direct-outbound" : route.kind,
        route.kind === "relay" ? route.relayUrl : null,
        route.kind === "relay" ? route.relayFingerprint : null,
        input.workerDirectory,
        input.workerPlatform?.os ?? null,
        input.workerPlatform?.architecture ?? null,
        input.workerCapabilities ? JSON.stringify(input.workerCapabilities) : null,
        input.workerAcceptRemoteExecution ? 1 : 0,
        input.workerConfigRevision,
        input.registrationScope ?? "global",
        input.workspaceWorkerEnrollmentId ?? null,
        input.workspaceId ?? null,
        input.workerBinaryVersion ?? null,
        JSON.stringify(input.workerSupportedProtocolVersions),
        input.workerPreferredProtocolVersion,
        input.workerNegotiatedProtocolVersion,
        now,
        input.controllerKeyConfirmedFingerprint ?? null,
      ],
    );
    if (!row) throw new Error("Failed to save worker registration");
    const registration = mapWorkerRegistrationRow(row);

    await transaction.run("DELETE FROM mesh_worker_revocations WHERE local_user_id = $1 AND worker_node_id = $2",
      [input.localUserId, input.workerNodeId]);

    // Keep dedicated hosts scoped to their enrollment or workspace.
    await ensureExecutionHost(
      input.localUserId,
      getWorkerRegistrationExecutionHostRef(registration),
      getWorkerRegistrationTargetKey(input),
      {
        runtime: {
          platform: input.workerPlatform ?? null,
          capabilities: input.workerCapabilities ?? {},
        },
      },
      transaction,
    );
    return registration;
  });

  log.info("Saved worker registration", {
    workerNodeId: input.workerNodeId,
    instanceName: input.workerInstanceName,
  });

  return reg;
}

export async function getWorkerRegistration(
  workerNodeId: string,
  localUserId: string,
  executor: SqlExecutor = getSqlExecutor(),
): Promise<MeshWorkerRegistration | null> {
  const row = await executor.get<WorkerRegistrationRow>(
    "SELECT * FROM mesh_worker_registrations WHERE worker_node_id = $1 AND local_user_id = $2",
    [workerNodeId, localUserId],
  );
  return row ? mapWorkerRegistrationRow(row) : null;
}

export async function migrateWorkerEncryptionKey(worker: MeshWorkerRegistration, publicKey: string): Promise<boolean> {
  const result = await getSqlExecutor().run(
    `UPDATE mesh_worker_registrations SET worker_encryption_public_key = $1, updated_at = $2
     WHERE worker_node_id = $3 AND local_user_id = $4 AND grant_status = 'active'
       AND worker_public_key = $5 AND worker_encryption_public_key IN ($6, $1)`,
    [publicKey, new Date().toISOString(), worker.workerNodeId, worker.localUserId,
      worker.workerPublicKey, worker.workerEncryptionPublicKey],
  );
  return result.changes === 1;
}

export async function migrateWorkerSigningKey(
  worker: MeshWorkerRegistration,
  next: {
    publicKey: string;
    fingerprint: string;
    encryptionPublicKey?: string;
  },
): Promise<boolean> {
  return await getSqlConnection().transaction(async (transaction) => {
    const result = await transaction.run(
      `UPDATE mesh_worker_registrations
       SET worker_public_key = $1,
           worker_fingerprint = $2,
           worker_encryption_public_key = COALESCE($3, worker_encryption_public_key),
           updated_at = $4
       WHERE worker_node_id = $5 AND local_user_id = $6 AND grant_status = 'active'
         AND worker_public_key IN ($7, $1)`,
      [
        next.publicKey,
        next.fingerprint,
        next.encryptionPublicKey ?? null,
        new Date().toISOString(),
        worker.workerNodeId,
        worker.localUserId,
        worker.workerPublicKey,
      ],
    );
    if (result.changes !== 1) return false;
    await transaction.run(
      "UPDATE ssh_key_sources SET host_fingerprint = $1 WHERE user_id = $2 AND host_fingerprint = $3",
      [next.fingerprint, worker.localUserId, worker.workerFingerprint],
    );
    return true;
  });
}

export async function confirmWorkerControllerSigningKey(
  worker: Pick<MeshWorkerRegistration, "workerNodeId" | "localUserId">,
  controllerFingerprint: string,
): Promise<boolean> {
  const result = await getSqlExecutor().run(
    `UPDATE mesh_worker_registrations
     SET controller_key_confirmed_fingerprint = $1, updated_at = $2
     WHERE worker_node_id = $3 AND local_user_id = $4 AND grant_status = 'active'`,
    [controllerFingerprint, new Date().toISOString(), worker.workerNodeId, worker.localUserId],
  );
  return result.changes === 1;
}

export async function listAllActiveWorkerRegistrations(): Promise<MeshWorkerRegistration[]> {
  const rows = await getSqlExecutor().all<WorkerRegistrationRow>(
    "SELECT * FROM mesh_worker_registrations WHERE grant_status = 'active' ORDER BY created_at ASC",
  );
  return mapValidWorkerRegistrationRows(rows);
}

export async function countAllPendingWorkerRevocations(): Promise<number> {
  const row = await getSqlExecutor().get<{ count: number }>(
    "SELECT COUNT(*) AS count FROM mesh_worker_revocations",
  );
  return Number(row?.count ?? 0);
}

export async function migrateWorkerTlsPin(
  worker: MeshWorkerRegistration, previous: string, certificate: string, fingerprint: string,
): Promise<boolean> {
  const result = await getSqlExecutor().run(
    `UPDATE mesh_worker_registrations SET worker_tls_certificate = $1, worker_tls_fingerprint = $2, updated_at = $3
     WHERE worker_node_id = $4 AND local_user_id = $5 AND grant_status = 'active'
       AND route_kind = 'direct' AND worker_endpoint = $6 AND worker_public_key = $7
       AND worker_tls_fingerprint IN ($8, $2)`,
    [certificate, fingerprint, new Date().toISOString(), worker.workerNodeId, worker.localUserId,
      worker.workerEndpoint, worker.workerPublicKey, previous],
  );
  return result.changes === 1;
}

export async function listWorkerRegistrations(
  localUserId: string,
): Promise<MeshWorkerRegistration[]> {
  const rows = await getSqlExecutor().all<WorkerRegistrationRow>(
    "SELECT * FROM mesh_worker_registrations WHERE local_user_id = $1 ORDER BY created_at ASC",
    [localUserId],
  );
  return mapValidWorkerRegistrationRows(rows);
}

export async function listActiveWorkerRegistrations(
  localUserId: string,
): Promise<MeshWorkerRegistration[]> {
  const rows = await getSqlExecutor().all<WorkerRegistrationRow>(
    "SELECT * FROM mesh_worker_registrations WHERE local_user_id = $1 AND grant_status = 'active' ORDER BY created_at ASC",
    [localUserId],
  );
  return mapValidWorkerRegistrationRows(rows);
}

export async function listGloballyDiscoverableWorkerRegistrations(
  localUserId: string,
): Promise<MeshWorkerRegistration[]> {
  const rows = await getSqlExecutor().all<WorkerRegistrationRow>(
    "SELECT * FROM mesh_worker_registrations WHERE local_user_id = $1 AND grant_status = 'active' AND registration_scope = 'global' ORDER BY created_at ASC",
    [localUserId],
  );
  return mapValidWorkerRegistrationRows(rows);
}

export async function revokeWorkerRegistration(
  workerNodeId: string,
  localUserId: string,
  scope: MeshWorkerRegistrationScope,
): Promise<"revoked" | "not-found" | "scope-mismatch"> {
  const now = new Date().toISOString();

  const result = await getSqlConnection().transaction(async (transaction) => {
    const row = await transaction.get<WorkerRegistrationRow>(
      "SELECT * FROM mesh_worker_registrations WHERE worker_node_id = $1 AND local_user_id = $2",
      [workerNodeId, localUserId],
    );
    if (!row) return "not-found";
    if (row.registration_scope !== scope) return "scope-mismatch";
    await transaction.run(`INSERT INTO mesh_worker_revocations (id, local_user_id, worker_node_id, registration_json)
      VALUES ($1, $2, $3, $4) ON CONFLICT(local_user_id, worker_node_id) DO NOTHING`,
    [crypto.randomUUID(), localUserId, workerNodeId, JSON.stringify(row)]);
    const host = await getExecutionHostByRef(
      localUserId,
      getWorkerRegistrationExecutionHostRef({
        workerNodeId: row.worker_node_id,
        registrationScope: scope,
        workspaceWorkerEnrollmentId: row.workspace_worker_enrollment_id,
        workspaceId: row.workspace_id,
      }),
      transaction,
    );
    if (scope === "global") {
      await transaction.run("DELETE FROM mesh_worker_registrations WHERE worker_node_id = $1 AND local_user_id = $2",
        [workerNodeId, localUserId]);
    } else {
      await transaction.run("UPDATE mesh_worker_registrations SET grant_status = 'revoked', updated_at = $1 WHERE worker_node_id = $2 AND local_user_id = $3",
        [now, workerNodeId, localUserId]);
    }

    if (host) {
      await revokeExecutionHost(localUserId, host.id, transaction);
    }
    return "revoked";
  });

  if (result === "revoked") log.info("Revoked worker registration", { workerNodeId, scope });
  return result;
}

export interface PendingWorkerRevocation {
  id: string;
  registration: MeshWorkerRegistration;
}

export async function migratePendingWorkerRevocationTlsPin(
  notice: PendingWorkerRevocation, previous: string, certificate: string, fingerprint: string,
): Promise<boolean> {
  const worker = notice.registration;
  const executor = getSqlExecutor();
  const extract = (field: "route_kind" | "worker_endpoint" | "worker_public_key" | "worker_tls_fingerprint") =>
    executor.dialect === "sqlite"
      ? `json_extract(registration_json, '$.${field}')`
      : `(CAST(registration_json AS jsonb) ->> '${field}')`;
  const update = executor.dialect === "sqlite"
    ? "json_set(registration_json, '$.worker_tls_certificate', $1, '$.worker_tls_fingerprint', $2)"
    : `CAST(jsonb_set(
        jsonb_set(CAST(registration_json AS jsonb), '{worker_tls_certificate}', to_jsonb(CAST($1 AS TEXT))),
        '{worker_tls_fingerprint}', to_jsonb(CAST($2 AS TEXT))) AS TEXT)`;
  const result = await executor.run(
    `UPDATE mesh_worker_revocations
     SET registration_json = ${update}
     WHERE id = $3 AND local_user_id = $4 AND worker_node_id = $5
       AND ${extract("route_kind")} = 'direct'
       AND ${extract("worker_endpoint")} = $6
       AND ${extract("worker_public_key")} = $7
       AND ${extract("worker_tls_fingerprint")} IN ($8, $2)`,
    [certificate, fingerprint, notice.id, worker.localUserId, worker.workerNodeId,
      worker.workerEndpoint, worker.workerPublicKey, previous],
  );
  return result.changes === 1;
}

export async function listPendingWorkerRevocations(localUserId: string): Promise<PendingWorkerRevocation[]> {
  const rows = await getSqlExecutor().all<{ id: string; registration_json: string }>(
    "SELECT id, registration_json FROM mesh_worker_revocations WHERE local_user_id = $1", [localUserId],
  );
  const pending: PendingWorkerRevocation[] = [];
  for (const row of rows) {
    try {
      pending.push({ id: row.id, registration: mapWorkerRegistrationRow(JSON.parse(row.registration_json) as WorkerRegistrationRow) });
    } catch (error) {
      if (!(error instanceof InvalidMeshRelayRouteError)) throw error;
      log.warn("Pending worker revocation has an invalid persisted route", { id: row.id });
    }
  }
  return pending;
}

export async function acknowledgeWorkerRevocation(id: string, localUserId: string): Promise<void> {
  await getSqlExecutor().run(
    "DELETE FROM mesh_worker_revocations WHERE id = $1 AND local_user_id = $2",
    [id, localUserId],
  );
}

export async function deleteRevokedWorkerRegistration(
  workerNodeId: string,
  localUserId: string,
): Promise<void> {
  const removed = await getSqlConnection().transaction(async (transaction) => {
    const row = await transaction.get<WorkerRegistrationRow>(
      `DELETE FROM mesh_worker_registrations WHERE worker_node_id = $1 AND local_user_id = $2
       AND grant_status = 'revoked' RETURNING *`,
      [workerNodeId, localUserId],
    );
    if (!row) return false;
    if (row.registration_scope === "workspace") {
      const host = await getExecutionHostByRef(
        localUserId,
        getWorkerRegistrationExecutionHostRef({
          workerNodeId: row.worker_node_id,
          registrationScope: "workspace",
          workspaceWorkerEnrollmentId: row.workspace_worker_enrollment_id,
          workspaceId: row.workspace_id,
        }),
        transaction,
      );
      if (host) await deleteExecutionHost(localUserId, host.id, transaction);
    }
    return true;
  });
  if (!removed) {
    log.debug("Revoked worker registration was already removed", { workerNodeId });
    return;
  }
  log.info("Deleted revoked worker registration", { workerNodeId });
}

export async function getWorkerRegistrationByEnrollment(
  enrollmentId: string,
  localUserId: string,
): Promise<MeshWorkerRegistration | null> {
  const row = await getSqlExecutor().get<WorkerRegistrationRow>(
    "SELECT * FROM mesh_worker_registrations WHERE workspace_worker_enrollment_id = $1 AND local_user_id = $2",
    [enrollmentId, localUserId],
  );
  return row ? mapWorkerRegistrationRow(row) : null;
}

export async function getWorkerRegistrationByWorkspace(
  workspaceId: string,
  localUserId: string,
): Promise<MeshWorkerRegistration | null> {
  const row = await getSqlExecutor().get<WorkerRegistrationRow>(
    "SELECT * FROM mesh_worker_registrations WHERE workspace_id = $1 AND local_user_id = $2",
    [workspaceId, localUserId],
  );
  return row ? mapWorkerRegistrationRow(row) : null;
}

export async function updateWorkerDisplayName(input: {
  workerNodeId: string;
  localUserId: string;
  displayName: string | null;
}): Promise<MeshWorkerRegistration | null> {
  const now = new Date().toISOString();
  const row = await getSqlExecutor().get<WorkerRegistrationRow>(
    `UPDATE mesh_worker_registrations
     SET display_name = $1, updated_at = $2
     WHERE worker_node_id = $3 AND local_user_id = $4
       AND registration_scope = 'global' AND grant_status = 'active'
     RETURNING *`,
    [
      input.displayName,
      now,
      input.workerNodeId,
      input.localUserId,
    ],
  );
  return row ? mapWorkerRegistrationRow(row) : null;
}

export async function updateWorkerRegistrationEndpoint(input: {
  workerNodeId: string;
  localUserId: string;
  workerEndpoint: string;
}): Promise<MeshWorkerRegistration> {
  const now = new Date().toISOString();
  const row = await getSqlExecutor().get<WorkerRegistrationRow>(
    `UPDATE mesh_worker_registrations
     SET worker_endpoint = $1, updated_at = $2
     WHERE worker_node_id = $3 AND local_user_id = $4
       AND registration_scope = 'workspace' AND grant_status = 'active'
     RETURNING *`,
    [
      input.workerEndpoint,
      now,
      input.workerNodeId,
      input.localUserId,
    ],
  );
  if (!row) {
    throw new Error(`Active workspace worker registration not found: ${input.workerNodeId}`);
  }
  return mapWorkerRegistrationRow(row);
}

export async function moveDedicatedWorkerToWorkspace(input: {
  workerNodeId: string;
  localUserId: string;
  enrollmentId: string;
  workspaceId: string;
}): Promise<ExecutionHostBinding> {
  return getSqlConnection().transaction(async (transaction) => {
    const registration = await getWorkerRegistration(input.workerNodeId, input.localUserId, transaction);
    if (!registration
      || registration.registrationScope !== "workspace"
      || registration.workspaceWorkerEnrollmentId !== input.enrollmentId
      || registration.grantStatus !== "active") {
      throw new Error(`Dedicated worker registration not found: ${input.workerNodeId}`);
    }

    const enrollmentRef = getWorkerRegistrationExecutionHostRef(registration);
    const workspaceRef: ExecutionHostRef = {
      kind: "mesh",
      scope: "workspace",
      workspaceId: input.workspaceId,
      nodeId: input.workerNodeId,
    };
    const workspaceHost = await ensureExecutionHost(
      input.localUserId,
      workspaceRef,
      buildMeshWorkspaceTargetKey(input.workspaceId, input.workerNodeId),
      {
        runtime: {
          platform: registration.workerPlatform,
          capabilities: registration.workerCapabilities ?? {},
        },
      },
      transaction,
    );
    const oldHost = await getExecutionHostByRef(input.localUserId, enrollmentRef, transaction);
    await transaction.run(
      `UPDATE mesh_worker_registrations
       SET workspace_id = $1, updated_at = $2
       WHERE worker_node_id = $3 AND local_user_id = $4`,
      [
        input.workspaceId,
        new Date().toISOString(),
        input.workerNodeId,
        input.localUserId,
      ],
    );
    if (oldHost && oldHost.id !== workspaceHost.id) {
      await revokeExecutionHost(input.localUserId, oldHost.id, transaction);
    }
    return {
      host: workspaceHost.ref,
      targetKey: workspaceHost.targetKey,
      revision: workspaceHost.revision,
    };
  });
}

export async function updateWorkerHealthSnapshot(input: {
  workerNodeId: string;
  localUserId: string;
  directory: string;
  platform: ExecutionHostPlatform | null;
  capabilities: ExecutionHostCapabilities;
  acceptRemoteExecution: boolean;
  configRevision: number;
  binaryVersion?: string | null;
  supportedProtocolVersions?: readonly MeshProtocolGeneration[];
  preferredProtocolVersion?: MeshProtocolGeneration;
  negotiatedProtocolVersion?: MeshProtocolVersion | null;
}, executor?: SqlExecutor): Promise<void> {
  const now = new Date().toISOString();
  const update = async (transaction: SqlExecutor): Promise<void> => {
    const row = await transaction.get<WorkerRegistrationRow>(
      `UPDATE mesh_worker_registrations SET
        worker_directory = $1,
        worker_platform_os = $2,
        worker_platform_architecture = $3,
        worker_capabilities_json = $4,
        worker_accept_remote_execution = $5,
        worker_config_revision = $6,
        worker_binary_version = COALESCE($7, worker_binary_version),
        worker_supported_protocol_versions_json = COALESCE(
          $8, worker_supported_protocol_versions_json
        ),
        worker_preferred_protocol_version = COALESCE(
          $9, worker_preferred_protocol_version
        ),
        worker_negotiated_protocol_version = COALESCE(
          $10, worker_negotiated_protocol_version
        ),
        worker_protocol_updated_at = CASE
          WHEN CAST($10 AS INTEGER) IS NULL THEN worker_protocol_updated_at
          ELSE $11
        END,
        last_seen_at = $11,
        updated_at = $11
      WHERE worker_node_id = $12 AND local_user_id = $13
      RETURNING *`,
      [
        input.directory,
        input.platform?.os ?? null,
        input.platform?.architecture ?? null,
        JSON.stringify(input.capabilities),
        input.acceptRemoteExecution ? 1 : 0,
        input.configRevision,
        input.binaryVersion ?? null,
        input.supportedProtocolVersions
          ? JSON.stringify(input.supportedProtocolVersions)
          : null,
        input.preferredProtocolVersion ?? null,
        input.negotiatedProtocolVersion ?? null,
        now,
        input.workerNodeId,
        input.localUserId,
      ],
    );
    if (row) {
      const registration = mapWorkerRegistrationRow(row);
      await updateExecutionHostRuntimeSnapshot(
        input.localUserId,
        getWorkerRegistrationExecutionHostRef(registration),
        {
          platform: input.platform,
          capabilities: input.capabilities,
        },
        transaction,
      );
    }
  };
  if (executor) await update(executor);
  else await getSqlConnection().transaction(update);
}

export async function updateWorkerNegotiatedProtocolVersion(input: {
  workerNodeId: string;
  localUserId: string;
  negotiatedProtocolVersion: MeshProtocolVersion;
  preferredProtocolVersion?: MeshProtocolGeneration;
  binaryVersion?: string;
  supportedProtocolVersions?: readonly MeshProtocolGeneration[];
}): Promise<void> {
  const now = new Date().toISOString();
  await getSqlExecutor().run(
    `UPDATE mesh_worker_registrations SET
      worker_negotiated_protocol_version = $1,
      worker_binary_version = COALESCE($2, worker_binary_version),
      worker_supported_protocol_versions_json = COALESCE($3, worker_supported_protocol_versions_json),
      worker_preferred_protocol_version = COALESCE(
        $4, worker_preferred_protocol_version
      ),
      worker_protocol_updated_at = $5,
      updated_at = $5
    WHERE worker_node_id = $6 AND local_user_id = $7`,
    [
      input.negotiatedProtocolVersion,
      input.binaryVersion ?? null,
      input.supportedProtocolVersions ? JSON.stringify(input.supportedProtocolVersions) : null,
      input.preferredProtocolVersion ?? null,
      now,
      input.workerNodeId,
      input.localUserId,
    ],
  );
}

// ---------------------------------------------------------------------------
// Controller grants (worker side)
// ---------------------------------------------------------------------------

export interface SaveControllerGrantInput {
  controllerNodeId: string;
  controllerInstanceName: string | null;
  controllerPublicKey: string;
  controllerFingerprint: string;
  controllerEncryptionPublicKey: string;
  controllerRoute?: MeshPeerRoute | null;
  controllerBinaryVersion?: string | null;
  controllerSupportedProtocolVersions: readonly MeshProtocolGeneration[];
  controllerPreferredProtocolVersion: MeshProtocolGeneration;
  controllerNegotiatedProtocolVersion: MeshProtocolVersion;
  workerKeyConfirmedFingerprint?: string | null;
}

export class InconsistentMeshControllerRelayGrantError extends Error {
  constructor(readonly controllerNodeId: string) {
    super("A worker may have only one active relay controller association.");
    this.name = "InconsistentMeshControllerRelayGrantError";
  }
}

export async function saveControllerGrant(
  input: SaveControllerGrantInput,
): Promise<MeshControllerGrant> {
  const now = new Date().toISOString();

  const grant = await getSqlConnection().transaction(async (transaction) => {
    if (input.controllerRoute?.kind === "relay") {
      const conflicting = await transaction.get<{ controller_node_id: string }>(`
        SELECT controller_node_id
        FROM mesh_controller_grants
        WHERE grant_status = 'active'
          AND route_kind = 'relay'
          AND controller_node_id <> $1
        LIMIT 1
      `, [input.controllerNodeId]);
      if (conflicting) {
        throw new InconsistentMeshControllerRelayGrantError(
          conflicting.controller_node_id,
        );
      }
    }
    const row = await transaction.get<ControllerGrantRow>(
      `INSERT INTO mesh_controller_grants (
      controller_node_id, controller_instance_name,
      controller_public_key, controller_fingerprint,
      controller_encryption_public_key,
      controller_endpoint, route_kind, relay_url, relay_fingerprint,
      controller_tls_certificate, controller_tls_fingerprint,
      controller_binary_version, controller_supported_protocol_versions_json,
      controller_preferred_protocol_version, controller_negotiated_protocol_version,
      controller_protocol_updated_at, worker_key_confirmed_fingerprint,
      grant_status, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, 'active', $16, $16)
    ON CONFLICT(controller_node_id) DO UPDATE SET
      controller_instance_name = excluded.controller_instance_name,
      controller_public_key = excluded.controller_public_key,
      controller_fingerprint = excluded.controller_fingerprint,
      controller_encryption_public_key = excluded.controller_encryption_public_key,
      controller_endpoint = excluded.controller_endpoint,
      route_kind = excluded.route_kind,
      relay_url = excluded.relay_url,
      relay_fingerprint = excluded.relay_fingerprint,
      controller_tls_certificate = excluded.controller_tls_certificate,
      controller_tls_fingerprint = excluded.controller_tls_fingerprint,
      controller_binary_version = excluded.controller_binary_version,
      controller_supported_protocol_versions_json = excluded.controller_supported_protocol_versions_json,
      controller_preferred_protocol_version = excluded.controller_preferred_protocol_version,
      controller_negotiated_protocol_version = excluded.controller_negotiated_protocol_version,
      controller_protocol_updated_at = excluded.controller_protocol_updated_at,
      worker_key_confirmed_fingerprint = excluded.worker_key_confirmed_fingerprint,
      grant_status = 'active',
      updated_at = excluded.updated_at
    RETURNING *`,
      [
        input.controllerNodeId,
        input.controllerInstanceName,
        input.controllerPublicKey,
        input.controllerFingerprint,
        input.controllerEncryptionPublicKey,
        input.controllerRoute?.kind === "direct"
          ? input.controllerRoute.endpoint
          : null,
        isMeshOutboundRoute(input.controllerRoute)
          ? "direct-outbound"
          : input.controllerRoute?.kind ?? "direct",
        input.controllerRoute?.kind === "relay"
          ? input.controllerRoute.relayUrl
          : null,
        input.controllerRoute?.kind === "relay"
          ? input.controllerRoute.relayFingerprint
          : null,
        input.controllerRoute?.kind === "direct" ? input.controllerRoute.tlsCertificate : null,
        input.controllerRoute?.kind === "direct" ? input.controllerRoute.tlsFingerprint : null,
        input.controllerBinaryVersion ?? null,
        JSON.stringify(input.controllerSupportedProtocolVersions),
        input.controllerPreferredProtocolVersion,
        input.controllerNegotiatedProtocolVersion,
        now,
        input.workerKeyConfirmedFingerprint ?? null,
      ],
    );
    if (!row) throw new Error("Failed to save controller grant");
    return mapControllerGrantRow(row);
  });

  log.info("Saved controller grant", {
    controllerNodeId: input.controllerNodeId,
    instanceName: input.controllerInstanceName,
  });
  await notifyControllerGrantsChanged();

  return grant;
}

export async function getControllerGrant(
  controllerNodeId: string,
): Promise<MeshControllerGrant | null> {
  const row = await getSqlExecutor().get<ControllerGrantRow>(
    "SELECT * FROM mesh_controller_grants WHERE controller_node_id = $1", [controllerNodeId],
  );
  return row ? mapControllerGrantRow(row) : null;
}

export async function migrateControllerEncryptionKey(grant: MeshControllerGrant, publicKey: string): Promise<boolean> {
  const result = await getSqlExecutor().run(
    `UPDATE mesh_controller_grants SET controller_encryption_public_key = $1, updated_at = $2
     WHERE controller_node_id = $3 AND grant_status = 'active' AND controller_public_key = $4
       AND controller_encryption_public_key IN ($5, $1)`,
    [publicKey, new Date().toISOString(), grant.controllerNodeId, grant.controllerPublicKey,
      grant.controllerEncryptionPublicKey],
  );
  return result.changes === 1;
}

export async function migrateControllerGrantSigningKey(
  grant: MeshControllerGrant,
  next: {
    publicKey: string;
    fingerprint: string;
    encryptionPublicKey?: string;
    workerKeyConfirmedFingerprint?: string;
  },
): Promise<boolean> {
  const result = await getSqlExecutor().run(
    `UPDATE mesh_controller_grants
     SET controller_public_key = $1,
         controller_fingerprint = $2,
         controller_encryption_public_key = COALESCE($3, controller_encryption_public_key),
         worker_key_confirmed_fingerprint = COALESCE($4, worker_key_confirmed_fingerprint),
         updated_at = $5
     WHERE controller_node_id = $6 AND grant_status = 'active'
       AND controller_public_key IN ($7, $1)`,
    [
      next.publicKey,
      next.fingerprint,
      next.encryptionPublicKey ?? null,
      next.workerKeyConfirmedFingerprint ?? null,
      new Date().toISOString(),
      grant.controllerNodeId,
      grant.controllerPublicKey,
    ],
  );
  return result.changes === 1;
}

export async function confirmControllerGrantWorkerSigningKey(
  grant: Pick<MeshControllerGrant, "controllerNodeId">,
  workerFingerprint: string,
): Promise<boolean> {
  const result = await getSqlExecutor().run(
    `UPDATE mesh_controller_grants
     SET worker_key_confirmed_fingerprint = $1, updated_at = $2
     WHERE controller_node_id = $3 AND grant_status = 'active'`,
    [workerFingerprint, new Date().toISOString(), grant.controllerNodeId],
  );
  return result.changes === 1;
}

export async function migrateControllerGrantRelayFingerprint(
  controllerNodeId: string,
  oldRelayFingerprint: string,
  newRelayFingerprint: string,
): Promise<boolean> {
  const result = await getSqlExecutor().run(
    `UPDATE mesh_controller_grants
     SET relay_fingerprint = $1, updated_at = $2
     WHERE controller_node_id = $3 AND grant_status = 'active'
       AND route_kind = 'relay' AND relay_fingerprint IN ($4, $1)`,
    [newRelayFingerprint, new Date().toISOString(), controllerNodeId, oldRelayFingerprint],
  );
  return result.changes === 1;
}

export async function migrateControllerTlsPin(
  grant: MeshControllerGrant, endpoint: string, previous: string, certificate: string, fingerprint: string,
): Promise<boolean> {
  const result = await getSqlExecutor().run(
    `UPDATE mesh_controller_grants SET controller_tls_certificate = $1, controller_tls_fingerprint = $2, updated_at = $3
     WHERE controller_node_id = $4 AND grant_status = 'active' AND route_kind IN ('direct', 'direct-outbound')
       AND controller_endpoint = $5 AND controller_public_key = $6 AND controller_tls_fingerprint IN ($7, $2)`,
    [certificate, fingerprint, new Date().toISOString(), grant.controllerNodeId,
      endpoint, grant.controllerPublicKey, previous],
  );
  return result.changes === 1;
}

export async function listControllerGrants(): Promise<MeshControllerGrant[]> {
  const rows = await getSqlExecutor().all<ControllerGrantRow>(
    "SELECT * FROM mesh_controller_grants ORDER BY created_at ASC",
  );
  return rows.map(mapControllerGrantRow);
}

export async function listActiveControllerGrants(): Promise<
  MeshControllerGrant[]
> {
  const rows = await getSqlExecutor().all<ControllerGrantRow>(
    "SELECT * FROM mesh_controller_grants WHERE grant_status = 'active' ORDER BY created_at ASC",
  );
  return rows.map(mapControllerGrantRow);
}

export async function updateControllerGrantProtocolMetadata(input: {
  controllerNodeId: string;
  controllerBinaryVersion?: string | null;
  controllerSupportedProtocolVersions: readonly MeshProtocolGeneration[];
  controllerPreferredProtocolVersion: MeshProtocolGeneration;
  controllerNegotiatedProtocolVersion: MeshProtocolVersion;
}): Promise<void> {
  const now = new Date().toISOString();
  const result = await getSqlExecutor().run(
    `UPDATE mesh_controller_grants SET
      controller_binary_version = $1,
      controller_supported_protocol_versions_json = $2,
      controller_preferred_protocol_version = $3,
      controller_negotiated_protocol_version = $4,
      controller_protocol_updated_at = $5,
      updated_at = $5
    WHERE controller_node_id = $6`,
    [
      input.controllerBinaryVersion ?? null,
      JSON.stringify(input.controllerSupportedProtocolVersions),
      input.controllerPreferredProtocolVersion,
      input.controllerNegotiatedProtocolVersion,
      now,
      input.controllerNodeId,
    ],
  );
  if (result.changes === 0) {
    throw new Error(`Controller grant not found: ${input.controllerNodeId}`);
  }
}

export async function revokeControllerGrant(
  controllerNodeId: string,
): Promise<void> {
  const now = new Date().toISOString();
  const result = await getSqlExecutor().run(
    "UPDATE mesh_controller_grants SET grant_status = 'revoked', updated_at = $1 WHERE controller_node_id = $2",
    [now, controllerNodeId],
  );
  if (result.changes === 0) {
    throw new Error(`Controller grant not found: ${controllerNodeId}`);
  }
  log.info("Revoked controller grant", { controllerNodeId });
  await notifyControllerGrantsChanged();
}

export async function deleteRevokedControllerGrant(
  controllerNodeId: string,
): Promise<void> {
  const result = await getSqlExecutor().run(
    "DELETE FROM mesh_controller_grants WHERE controller_node_id = $1 AND grant_status = 'revoked'",
    [controllerNodeId],
  );
  if (result.changes === 0) {
    throw new Error(
      `Revoked controller grant not found: ${controllerNodeId}`,
    );
  }
  log.info("Deleted revoked controller grant", { controllerNodeId });
  await notifyControllerGrantsChanged();
}

/**
 * Atomically claim a worker-kill nonce until its signed request expires.
 *
 * The ledger is persisted on workers so a supervisor restart cannot make a
 * captured, still-valid kill envelope usable a second time.
 */
export type MeshWorkerKillNonceClaim = "claimed" | "replay" | "capacity";

export async function claimMeshWorkerKillNonce(
  nonce: string,
  expiresAt: string,
): Promise<MeshWorkerKillNonceClaim> {
  const now = new Date().toISOString();
  return getSqlConnection().transaction(async (transaction) => {
    await transaction.run(
      "DELETE FROM mesh_worker_kill_nonces WHERE expires_at <= $1",
      [now],
    );
    if (await transaction.get("SELECT 1 FROM mesh_worker_kill_nonces WHERE nonce = $1", [nonce])) {
      return "replay";
    }
    const count = await transaction.get<{ count: number }>("SELECT COUNT(*) AS count FROM mesh_worker_kill_nonces");
    if (count && count.count >= MAX_MESH_WORKER_KILL_NONCES) {
      return "capacity";
    }
    const result = await transaction.run(
      `INSERT INTO mesh_worker_kill_nonces (nonce, expires_at)
       VALUES ($1, $2)
       ON CONFLICT(nonce) DO NOTHING`,
      [nonce, expiresAt],
    );
    return result.changes === 1 ? "claimed" : "replay";
  });
}

// ---------------------------------------------------------------------------
// Row mapping
// ---------------------------------------------------------------------------

interface WorkerRegistrationRow {
  worker_node_id: string;
  local_user_id: string;
  worker_instance_name: string | null;
  display_name: string | null;
  worker_endpoint: string;
  worker_transport: string;
  worker_public_key: string;
  worker_fingerprint: string;
  worker_encryption_public_key: string;
  worker_tls_certificate: string | null;
  worker_tls_fingerprint: string | null;
  route_kind: string;
  relay_url: string | null;
  relay_fingerprint: string | null;
  worker_directory: string | null;
  worker_platform_os: string | null;
  worker_platform_architecture: string | null;
  worker_capabilities_json: string | null;
  worker_accept_remote_execution: number;
  worker_config_revision: number;
  registration_scope: string;
  workspace_worker_enrollment_id: string | null;
  workspace_id: string | null;
  grant_status: string;
  worker_binary_version: string | null;
  worker_supported_protocol_versions_json: string | null;
  worker_preferred_protocol_version: number | null;
  worker_negotiated_protocol_version: number | null;
  worker_protocol_updated_at: string | null;
  controller_key_confirmed_fingerprint: string | null;
  last_seen_at: string | null;
  created_at: string;
  updated_at: string;
}

function parsePersistedProtocolVersions(
  value: string | null,
  peerNodeId: string,
): MeshProtocolGeneration[] {
  if (!value) {
    log.warn("Missing persisted Mesh protocol metadata", { peerNodeId });
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || parsed.some((version) => !isMeshProtocolGeneration(version))) {
      throw new Error("protocol versions must be an array of numbers");
    }
    const normalized = normalizeMeshProtocolVersions(parsed);
    if (normalized.length === 0) {
      log.warn("Persisted Mesh metadata does not advertise a supported generation", {
        peerNodeId,
      });
    }
    return normalized;
  } catch (error) {
    log.warn("Invalid persisted Mesh protocol metadata", {
      peerNodeId,
      error: String(error),
    });
    return [];
  }
}

function persistedProtocolVersion(
  value: number | null,
  peerNodeId: string,
): MeshProtocolVersion | null {
  if (isSupportedMeshProtocolVersion(value)) {
    return value;
  }
  if (value !== null) {
    log.warn("Unsupported persisted Mesh protocol generation", {
      peerNodeId,
      protocolVersion: value,
    });
  }
  return null;
}

function persistedProtocolGeneration(
  value: number | null,
  peerNodeId: string,
): MeshProtocolGeneration | null {
  if (isMeshProtocolGeneration(value)) {
    return value;
  }
  if (value !== null) {
    log.warn("Invalid persisted Mesh protocol generation", {
      peerNodeId,
      protocolVersion: value,
    });
  }
  return null;
}

function mapWorkerRegistrationRow(
  row: WorkerRegistrationRow,
): MeshWorkerRegistration {
  const hasPlatform = row.worker_platform_os !== null
    || row.worker_platform_architecture !== null;
  let platform: ExecutionHostPlatform | null = null;
  let capabilities: ExecutionHostCapabilities | null = null;
  if (row.worker_capabilities_json !== null || hasPlatform) {
    try {
      const runtime = parseExecutionHostRuntimeSnapshot(
        {
          os: row.worker_platform_os,
          architecture: row.worker_platform_architecture,
        },
        JSON.parse(row.worker_capabilities_json ?? "null") as unknown,
      );
      if (!runtime) {
        throw new Error("platform and capabilities must form a valid runtime snapshot");
      }
      platform = runtime.platform;
      capabilities = runtime.capabilities;
    } catch (error) {
      log.warn("Invalid worker runtime snapshot", {
        workerNodeId: row.worker_node_id,
        error: String(error),
      });
      platform = null;
      capabilities = {};
    }
  }
  let route: MeshPeerRoute;
  if (row.route_kind === "relay") {
    if (!row.relay_url || !row.relay_fingerprint) {
      throw new InvalidMeshRelayRouteError("worker", row.worker_node_id);
    }
    route = {
      kind: "relay",
      targetNodeId: row.worker_node_id,
      relayUrl: row.relay_url,
      relayFingerprint: row.relay_fingerprint,
    };
  } else if (row.route_kind === "direct-outbound") {
    route = {
      kind: "direct",
      connection: "outbound",
      endpoint: row.worker_endpoint,
      targetNodeId: row.worker_node_id,
      transport: "https",
      tlsTrust: "system",
      tlsCertificate: null,
      tlsFingerprint: null,
    };
  } else {
    route = {
      kind: "direct",
      endpoint: row.worker_endpoint,
      transport: row.worker_transport as MeshTransport,
      tlsTrust: row.worker_transport === "https" ? "pinned" : "none",
      tlsCertificate: row.worker_tls_certificate,
      tlsFingerprint: row.worker_tls_fingerprint,
    };
  }

  return {
    workerNodeId: row.worker_node_id,
    localUserId: row.local_user_id,
    workerInstanceName: row.worker_instance_name,
    displayName: row.display_name ?? null,
    workerEndpoint: row.worker_endpoint,
    workerTransport: row.worker_transport as MeshTransport,
    workerPublicKey: row.worker_public_key,
    workerFingerprint: row.worker_fingerprint,
    workerEncryptionPublicKey: row.worker_encryption_public_key,
    workerTlsCertificate: row.worker_tls_certificate,
    workerTlsFingerprint: row.worker_tls_fingerprint,
    route,
    workerDirectory: row.worker_directory,
    workerPlatform: platform,
    workerCapabilities: capabilities,
    workerAcceptRemoteExecution: row.worker_accept_remote_execution === 1,
    workerConfigRevision: row.worker_config_revision,
    registrationScope: row.registration_scope === "workspace" ? "workspace" : "global",
    workspaceWorkerEnrollmentId: row.workspace_worker_enrollment_id,
    workspaceId: row.workspace_id,
    grantStatus: row.grant_status as MeshGrantStatus,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    workerBinaryVersion: row.worker_binary_version,
    workerSupportedProtocolVersions: parsePersistedProtocolVersions(
      row.worker_supported_protocol_versions_json,
      row.worker_node_id,
    ),
    workerPreferredProtocolVersion: persistedProtocolGeneration(
      row.worker_preferred_protocol_version,
      row.worker_node_id,
    ) ?? undefined,
    workerNegotiatedProtocolVersion: persistedProtocolVersion(
      row.worker_negotiated_protocol_version,
      row.worker_node_id,
    ),
    controllerKeyConfirmedFingerprint: row.controller_key_confirmed_fingerprint ?? null,
  };
}

function mapValidWorkerRegistrationRows(
  rows: WorkerRegistrationRow[],
): MeshWorkerRegistration[] {
  const registrations: MeshWorkerRegistration[] = [];
  for (const row of rows) {
    try {
      registrations.push(mapWorkerRegistrationRow(row));
    } catch (error) {
      if (!(error instanceof InvalidMeshRelayRouteError)) {
        throw error;
      }
      log.error("Skipping worker registration with an invalid relay route", {
        workerNodeId: row.worker_node_id,
        localUserId: row.local_user_id,
      });
    }
  }
  return registrations;
}

interface ControllerGrantRow {
  controller_node_id: string;
  controller_instance_name: string | null;
  controller_public_key: string;
  controller_fingerprint: string;
  controller_encryption_public_key: string;
  controller_endpoint: string | null;
  controller_tls_certificate: string | null;
  controller_tls_fingerprint: string | null;
  route_kind: string;
  relay_url: string | null;
  relay_fingerprint: string | null;
  controller_binary_version: string | null;
  controller_supported_protocol_versions_json: string | null;
  controller_preferred_protocol_version: number | null;
  controller_negotiated_protocol_version: number | null;
  controller_protocol_updated_at: string | null;
  worker_key_confirmed_fingerprint: string | null;
  grant_status: string;
  created_at: string;
  updated_at: string;
}

function mapControllerGrantRow(
  row: ControllerGrantRow,
): MeshControllerGrant {
  let controllerRoute: MeshPeerRoute | null;
  if (row.route_kind === "relay") {
    if (!row.relay_url || !row.relay_fingerprint) {
      throw new InvalidMeshRelayRouteError("controller", row.controller_node_id);
    }
    controllerRoute = {
      kind: "relay",
      targetNodeId: row.controller_node_id,
      relayUrl: row.relay_url,
      relayFingerprint: row.relay_fingerprint,
    };
  } else if (row.route_kind === "direct-outbound" && row.controller_endpoint) {
    controllerRoute = {
      kind: "direct",
      connection: "outbound",
      endpoint: row.controller_endpoint,
      targetNodeId: row.controller_node_id,
      transport: "https",
      tlsTrust: row.controller_tls_certificate === null ? "system" : "pinned",
      tlsCertificate: row.controller_tls_certificate,
      tlsFingerprint: row.controller_tls_fingerprint,
    };
  } else {
    controllerRoute = row.controller_endpoint
      ? {
        kind: "direct",
        endpoint: row.controller_endpoint,
        transport: row.controller_endpoint.startsWith("https:")
          ? "https"
          : "http",
        tlsTrust: row.controller_endpoint.startsWith("https:")
          ? row.controller_tls_certificate === null ? "system" : "pinned"
          : "none",
        tlsCertificate: row.controller_tls_certificate,
        tlsFingerprint: row.controller_tls_fingerprint,
      }
      : null;
  }
  return {
    controllerNodeId: row.controller_node_id,
    controllerInstanceName: row.controller_instance_name,
    controllerPublicKey: row.controller_public_key,
    controllerFingerprint: row.controller_fingerprint,
    controllerEncryptionPublicKey: row.controller_encryption_public_key,
    controllerRoute,
    grantStatus: row.grant_status as MeshGrantStatus,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    controllerBinaryVersion: row.controller_binary_version,
    controllerSupportedProtocolVersions: parsePersistedProtocolVersions(
      row.controller_supported_protocol_versions_json,
      row.controller_node_id,
    ),
    controllerPreferredProtocolVersion: persistedProtocolGeneration(
      row.controller_preferred_protocol_version,
      row.controller_node_id,
    ) ?? undefined,
    controllerNegotiatedProtocolVersion: persistedProtocolVersion(
      row.controller_negotiated_protocol_version,
      row.controller_node_id,
    ),
    workerKeyConfirmedFingerprint: row.worker_key_confirmed_fingerprint ?? null,
  };
}

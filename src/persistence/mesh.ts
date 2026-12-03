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
  MESH_LEGACY_PROTOCOL_VERSION,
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
import { getDatabase } from "./database";
import { InvalidMeshRelayRouteError } from "./errors";
import { assertActiveControllerWorkerIdentity } from "./controller-relay-pairing";

const log = createLogger("persistence:mesh");
const MAX_MESH_WORKER_KILL_NONCES = 256;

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
  workerSupportedProtocolVersions?: readonly MeshProtocolGeneration[];
  workerPreferredProtocolVersion?: MeshProtocolGeneration;
  workerNegotiatedProtocolVersion?: MeshProtocolVersion | null;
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
  const db = getDatabase();
  const now = new Date().toISOString();
  const route: MeshPeerRoute = input.route ?? {
    kind: "direct",
    endpoint: input.workerEndpoint,
    transport: input.workerTransport,
    tlsTrust: input.workerTransport === "https" ? "pinned" : "none",
    tlsCertificate: input.workerTlsCertificate,
    tlsFingerprint: input.workerTlsFingerprint,
  };
  assertActiveControllerWorkerIdentity({
    nodeId: input.workerNodeId,
    publicKey: input.workerPublicKey,
    fingerprint: input.workerFingerprint,
  });

  db.run(
    `INSERT INTO mesh_worker_registrations (
      worker_node_id, local_user_id, worker_instance_name,
      worker_endpoint, worker_transport,
      worker_public_key, worker_fingerprint, worker_encryption_public_key,
      worker_tls_certificate, worker_tls_fingerprint,
      route_kind, relay_url, relay_fingerprint,
      worker_directory, worker_platform_os, worker_platform_architecture,
      worker_capabilities_json,
      worker_accept_remote_execution,       worker_config_revision, registration_scope,
      workspace_worker_enrollment_id, workspace_id,
      worker_binary_version, worker_supported_protocol_versions_json,
      worker_preferred_protocol_version, worker_negotiated_protocol_version,
      worker_protocol_updated_at, grant_status, created_at, updated_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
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
      registration_scope = excluded.registration_scope,
      workspace_worker_enrollment_id = excluded.workspace_worker_enrollment_id,
      workspace_id = excluded.workspace_id,
      grant_status = 'active',
      updated_at = excluded.updated_at`,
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
      JSON.stringify(input.workerSupportedProtocolVersions ?? [MESH_LEGACY_PROTOCOL_VERSION]),
      input.workerPreferredProtocolVersion ?? MESH_LEGACY_PROTOCOL_VERSION,
      input.workerNegotiatedProtocolVersion ?? MESH_LEGACY_PROTOCOL_VERSION,
      now,
      "active",
      now,
      now,
    ],
  );

  db.run("DELETE FROM mesh_worker_revocations WHERE local_user_id = ? AND worker_node_id = ?",
    [input.localUserId, input.workerNodeId]);

  // Ensure the worker's canonical host exists, but keep dedicated hosts
  // scoped to their enrollment or workspace instead of global discovery.
  ensureExecutionHost(
    input.localUserId,
    getWorkerRegistrationExecutionHostRef({
      workerNodeId: input.workerNodeId,
      registrationScope: input.registrationScope ?? "global",
      workspaceWorkerEnrollmentId: input.workspaceWorkerEnrollmentId ?? null,
      workspaceId: input.workspaceId ?? null,
    }),
    getWorkerRegistrationTargetKey({
      workerNodeId: input.workerNodeId,
      registrationScope: input.registrationScope ?? "global",
      workspaceWorkerEnrollmentId: input.workspaceWorkerEnrollmentId,
      workspaceId: input.workspaceId,
    }),
    {
      runtime: {
        platform: input.workerPlatform ?? null,
        capabilities: input.workerCapabilities ?? {},
      },
    },
  );

  const reg = await getWorkerRegistration(input.workerNodeId, input.localUserId);
  if (!reg) {
    throw new Error("Failed to save worker registration");
  }

  log.info("Saved worker registration", {
    workerNodeId: input.workerNodeId,
    instanceName: input.workerInstanceName,
  });

  return reg;
}

export function getWorkerRegistration(
  workerNodeId: string,
  localUserId: string,
): MeshWorkerRegistration | null {
  const db = getDatabase();
  const row = db
    .query("SELECT * FROM mesh_worker_registrations WHERE worker_node_id = ? AND local_user_id = ?")
    .get(workerNodeId, localUserId) as WorkerRegistrationRow | null;
  return row ? mapWorkerRegistrationRow(row) : null;
}

export function migrateWorkerEncryptionKey(worker: MeshWorkerRegistration, publicKey: string): boolean {
  return getDatabase().run(
    `UPDATE mesh_worker_registrations SET worker_encryption_public_key = ?, updated_at = ?
     WHERE worker_node_id = ? AND local_user_id = ? AND grant_status = 'active'
       AND worker_public_key = ? AND worker_encryption_public_key IN (?, ?)`,
    [publicKey, new Date().toISOString(), worker.workerNodeId, worker.localUserId,
      worker.workerPublicKey, worker.workerEncryptionPublicKey, publicKey],
  ).changes === 1;
}

export function migrateWorkerTlsPin(
  worker: MeshWorkerRegistration, previous: string, certificate: string, fingerprint: string,
): boolean {
  return getDatabase().run(
    `UPDATE mesh_worker_registrations SET worker_tls_certificate = ?, worker_tls_fingerprint = ?, updated_at = ?
     WHERE worker_node_id = ? AND local_user_id = ? AND grant_status = 'active'
       AND route_kind = 'direct' AND worker_endpoint = ? AND worker_public_key = ?
       AND worker_tls_fingerprint IN (?, ?)`,
    [certificate, fingerprint, new Date().toISOString(), worker.workerNodeId, worker.localUserId,
      worker.workerEndpoint, worker.workerPublicKey, previous, fingerprint],
  ).changes === 1;
}

export async function listWorkerRegistrations(
  localUserId: string,
): Promise<MeshWorkerRegistration[]> {
  const db = getDatabase();
  const rows = db
    .query(
      "SELECT * FROM mesh_worker_registrations WHERE local_user_id = ? ORDER BY created_at ASC",
    )
    .all(localUserId) as WorkerRegistrationRow[];
  return mapValidWorkerRegistrationRows(rows);
}

export async function listActiveWorkerRegistrations(
  localUserId: string,
): Promise<MeshWorkerRegistration[]> {
  const db = getDatabase();
  const rows = db
    .query(
      "SELECT * FROM mesh_worker_registrations WHERE local_user_id = ? AND grant_status = 'active' ORDER BY created_at ASC",
    )
    .all(localUserId) as WorkerRegistrationRow[];
  return mapValidWorkerRegistrationRows(rows);
}

export async function listGloballyDiscoverableWorkerRegistrations(
  localUserId: string,
): Promise<MeshWorkerRegistration[]> {
  const db = getDatabase();
  const rows = db
    .query(
      "SELECT * FROM mesh_worker_registrations WHERE local_user_id = ? AND grant_status = 'active' AND registration_scope = 'global' ORDER BY created_at ASC",
    )
    .all(localUserId) as WorkerRegistrationRow[];
  return mapValidWorkerRegistrationRows(rows);
}

export async function revokeWorkerRegistration(
  workerNodeId: string,
  localUserId: string,
  scope: MeshWorkerRegistrationScope,
): Promise<"revoked" | "not-found" | "scope-mismatch"> {
  const db = getDatabase();
  const now = new Date().toISOString();

  const txn = db.transaction((): "revoked" | "not-found" | "scope-mismatch" => {
    const row = db
      .query("SELECT * FROM mesh_worker_registrations WHERE worker_node_id = ? AND local_user_id = ?")
      .get(workerNodeId, localUserId) as WorkerRegistrationRow | null;
    if (!row) return "not-found";
    if (row.registration_scope !== scope) return "scope-mismatch";
    db.run(`INSERT INTO mesh_worker_revocations (id, local_user_id, worker_node_id, registration_json)
      VALUES (?, ?, ?, ?) ON CONFLICT(local_user_id, worker_node_id) DO NOTHING`,
    [crypto.randomUUID(), localUserId, workerNodeId, JSON.stringify(row)]);
    const host = getExecutionHostByRef(
      localUserId,
      getWorkerRegistrationExecutionHostRef({
        workerNodeId: row.worker_node_id,
        registrationScope: scope,
        workspaceWorkerEnrollmentId: row.workspace_worker_enrollment_id,
        workspaceId: row.workspace_id,
      }),
    );
    if (scope === "global") {
      db.run("DELETE FROM mesh_worker_registrations WHERE worker_node_id = ? AND local_user_id = ?",
        [workerNodeId, localUserId]);
    } else {
      db.run("UPDATE mesh_worker_registrations SET grant_status = 'revoked', updated_at = ? WHERE worker_node_id = ? AND local_user_id = ?",
        [now, workerNodeId, localUserId]);
    }

    if (host) {
      revokeExecutionHost(localUserId, host.id);
    }
    return "revoked";
  });

  const result = txn();
  if (result === "revoked") log.info("Revoked worker registration", { workerNodeId, scope });
  return result;
}

export interface PendingWorkerRevocation {
  id: string;
  registration: MeshWorkerRegistration;
}

export function migratePendingWorkerRevocationTlsPin(
  notice: PendingWorkerRevocation, previous: string, certificate: string, fingerprint: string,
): boolean {
  const worker = notice.registration;
  return getDatabase().run(
    `UPDATE mesh_worker_revocations
     SET registration_json = json_set(registration_json, '$.worker_tls_certificate', ?, '$.worker_tls_fingerprint', ?)
     WHERE id = ? AND local_user_id = ? AND worker_node_id = ?
       AND json_extract(registration_json, '$.route_kind') = 'direct'
       AND json_extract(registration_json, '$.worker_endpoint') = ?
       AND json_extract(registration_json, '$.worker_public_key') = ?
       AND json_extract(registration_json, '$.worker_tls_fingerprint') IN (?, ?)`,
    [certificate, fingerprint, notice.id, worker.localUserId, worker.workerNodeId,
      worker.workerEndpoint, worker.workerPublicKey, previous, fingerprint],
  ).changes === 1;
}

export async function listPendingWorkerRevocations(localUserId: string): Promise<PendingWorkerRevocation[]> {
  const rows = getDatabase().query("SELECT id, registration_json FROM mesh_worker_revocations WHERE local_user_id = ?")
    .all(localUserId) as Array<{ id: string; registration_json: string }>;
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

export function acknowledgeWorkerRevocation(id: string, localUserId: string): void {
  getDatabase().run("DELETE FROM mesh_worker_revocations WHERE id = ? AND local_user_id = ?", [id, localUserId]);
}

export async function deleteRevokedWorkerRegistration(
  workerNodeId: string,
  localUserId: string,
): Promise<void> {
  const db = getDatabase();
  const row = db
    .query(
      "SELECT * FROM mesh_worker_registrations WHERE worker_node_id = ? AND local_user_id = ? AND grant_status = 'revoked'",
    )
    .get(workerNodeId, localUserId) as WorkerRegistrationRow | null;
  if (!row) {
    log.debug("Revoked worker registration was already removed", { workerNodeId });
    return;
  }
  const host = getExecutionHostByRef(
    localUserId,
    getWorkerRegistrationExecutionHostRef({
      workerNodeId: row.worker_node_id,
      registrationScope: row.registration_scope === "workspace"
        ? "workspace"
        : "global",
      workspaceWorkerEnrollmentId: row.workspace_worker_enrollment_id,
      workspaceId: row.workspace_id,
    }),
  );
  const result = db.run(
    "DELETE FROM mesh_worker_registrations WHERE worker_node_id = ? AND local_user_id = ? AND grant_status = 'revoked'",
    [workerNodeId, localUserId],
  );
  if (result.changes > 0 && row.registration_scope === "workspace" && host) {
    deleteExecutionHost(localUserId, host.id);
  }
  log.info("Deleted revoked worker registration", { workerNodeId });
}

export function getWorkerRegistrationByEnrollment(
  enrollmentId: string,
  localUserId: string,
): MeshWorkerRegistration | null {
  const row = getDatabase()
    .query(
      "SELECT * FROM mesh_worker_registrations WHERE workspace_worker_enrollment_id = ? AND local_user_id = ?",
    )
    .get(enrollmentId, localUserId) as WorkerRegistrationRow | null;
  return row ? mapWorkerRegistrationRow(row) : null;
}

export function getWorkerRegistrationByWorkspace(
  workspaceId: string,
  localUserId: string,
): MeshWorkerRegistration | null {
  const row = getDatabase()
    .query(
      "SELECT * FROM mesh_worker_registrations WHERE workspace_id = ? AND local_user_id = ?",
    )
    .get(workspaceId, localUserId) as WorkerRegistrationRow | null;
  return row ? mapWorkerRegistrationRow(row) : null;
}

export function updateWorkerRegistrationEndpoint(input: {
  workerNodeId: string;
  localUserId: string;
  workerEndpoint: string;
}): MeshWorkerRegistration {
  const db = getDatabase();
  const now = new Date().toISOString();
  const result = db.run(
    `UPDATE mesh_worker_registrations
     SET worker_endpoint = ?, updated_at = ?
     WHERE worker_node_id = ? AND local_user_id = ?
       AND registration_scope = 'workspace' AND grant_status = 'active'`,
    [
      input.workerEndpoint,
      now,
      input.workerNodeId,
      input.localUserId,
    ],
  );
  if (result.changes === 0) {
    throw new Error(`Active workspace worker registration not found: ${input.workerNodeId}`);
  }
  const registration = getWorkerRegistration(input.workerNodeId, input.localUserId);
  if (!registration) {
    throw new Error(`Worker registration not found after endpoint update: ${input.workerNodeId}`);
  }
  return registration;
}

export function moveDedicatedWorkerToWorkspace(input: {
  workerNodeId: string;
  localUserId: string;
  enrollmentId: string;
  workspaceId: string;
}): ExecutionHostBinding {
  const db = getDatabase();
  const registration = getWorkerRegistration(
    input.workerNodeId,
    input.localUserId,
  );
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
  const workspaceHost = ensureExecutionHost(
    input.localUserId,
    workspaceRef,
    buildMeshWorkspaceTargetKey(input.workspaceId, input.workerNodeId),
    {
      runtime: {
        platform: registration.workerPlatform,
        capabilities: registration.workerCapabilities ?? {},
      },
    },
  );
  const oldHost = getExecutionHostByRef(input.localUserId, enrollmentRef);
  const txn = db.transaction(() => {
    db.run(
      `UPDATE mesh_worker_registrations
       SET workspace_id = ?, updated_at = ?
       WHERE worker_node_id = ? AND local_user_id = ?`,
      [
        input.workspaceId,
        new Date().toISOString(),
        input.workerNodeId,
        input.localUserId,
      ],
    );
    if (oldHost && oldHost.id !== workspaceHost.id) {
      revokeExecutionHost(input.localUserId, oldHost.id);
    }
  });
  txn();
  return {
    host: workspaceHost.ref,
    targetKey: workspaceHost.targetKey,
    revision: workspaceHost.revision,
  };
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
}): Promise<void> {
  const db = getDatabase();
  const now = new Date().toISOString();
  const updateSnapshot = db.transaction(() => {
    db.run(
      `UPDATE mesh_worker_registrations SET
        worker_directory = ?,
        worker_platform_os = ?,
        worker_platform_architecture = ?,
        worker_capabilities_json = ?,
        worker_accept_remote_execution = ?,
        worker_config_revision = ?,
        worker_binary_version = COALESCE(?, worker_binary_version),
        worker_supported_protocol_versions_json = COALESCE(
          ?, worker_supported_protocol_versions_json
        ),
        worker_preferred_protocol_version = COALESCE(
          ?, worker_preferred_protocol_version
        ),
        worker_negotiated_protocol_version = COALESCE(
          ?, worker_negotiated_protocol_version
        ),
        worker_protocol_updated_at = CASE
          WHEN ? IS NULL THEN worker_protocol_updated_at
          ELSE ?
        END,
        last_seen_at = ?,
        updated_at = ?
      WHERE worker_node_id = ? AND local_user_id = ?`,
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
        input.negotiatedProtocolVersion ?? null,
        input.negotiatedProtocolVersion === undefined ? null : now,
        now,
        now,
        input.workerNodeId,
        input.localUserId,
      ],
    );
    const registration = getWorkerRegistration(
      input.workerNodeId,
      input.localUserId,
    );
    if (registration) {
      updateExecutionHostRuntimeSnapshot(
        input.localUserId,
        getWorkerRegistrationExecutionHostRef(registration),
        {
          platform: input.platform,
          capabilities: input.capabilities,
        },
      );
    }
  });
  updateSnapshot();
}

export async function updateWorkerNegotiatedProtocolVersion(input: {
  workerNodeId: string;
  localUserId: string;
  negotiatedProtocolVersion: MeshProtocolVersion;
  preferredProtocolVersion?: MeshProtocolGeneration;
  binaryVersion?: string;
  supportedProtocolVersions?: readonly MeshProtocolGeneration[];
}): Promise<void> {
  const db = getDatabase();
  const now = new Date().toISOString();
  db.run(
    `UPDATE mesh_worker_registrations SET
      worker_negotiated_protocol_version = ?,
      worker_binary_version = COALESCE(?, worker_binary_version),
      worker_supported_protocol_versions_json = COALESCE(?, worker_supported_protocol_versions_json),
      worker_preferred_protocol_version = COALESCE(
        ?, worker_preferred_protocol_version
      ),
      worker_protocol_updated_at = ?,
      updated_at = ?
    WHERE worker_node_id = ? AND local_user_id = ?`,
    [
      input.negotiatedProtocolVersion,
      input.binaryVersion ?? null,
      input.supportedProtocolVersions ? JSON.stringify(input.supportedProtocolVersions) : null,
      input.preferredProtocolVersion ?? null,
      now,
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
  controllerSupportedProtocolVersions?: readonly MeshProtocolGeneration[];
  controllerPreferredProtocolVersion?: MeshProtocolGeneration;
  controllerNegotiatedProtocolVersion?: MeshProtocolVersion | null;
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
  const db = getDatabase();
  const now = new Date().toISOString();

  const save = db.transaction(() => {
    if (input.controllerRoute?.kind === "relay") {
      const conflicting = db.query(`
        SELECT controller_node_id
        FROM mesh_controller_grants
        WHERE grant_status = 'active'
          AND route_kind = 'relay'
          AND controller_node_id <> ?
        LIMIT 1
      `).get(input.controllerNodeId) as { controller_node_id: string } | null;
      if (conflicting) {
        throw new InconsistentMeshControllerRelayGrantError(
          conflicting.controller_node_id,
        );
      }
    }
    db.run(
      `INSERT INTO mesh_controller_grants (
      controller_node_id, controller_instance_name,
      controller_public_key, controller_fingerprint,
      controller_encryption_public_key,
      controller_endpoint, route_kind, relay_url, relay_fingerprint,
      controller_tls_certificate, controller_tls_fingerprint,
      controller_binary_version, controller_supported_protocol_versions_json,
      controller_preferred_protocol_version, controller_negotiated_protocol_version,
      controller_protocol_updated_at,
      grant_status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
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
      grant_status = 'active',
      updated_at = excluded.updated_at`,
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
        JSON.stringify(
          input.controllerSupportedProtocolVersions
            ?? [MESH_LEGACY_PROTOCOL_VERSION],
        ),
        input.controllerPreferredProtocolVersion ?? MESH_LEGACY_PROTOCOL_VERSION,
        input.controllerNegotiatedProtocolVersion ?? MESH_LEGACY_PROTOCOL_VERSION,
        now,
        now,
        now,
      ],
    );
  });
  save();

  const grant = await getControllerGrant(input.controllerNodeId);
  if (!grant) {
    throw new Error("Failed to save controller grant");
  }

  log.info("Saved controller grant", {
    controllerNodeId: input.controllerNodeId,
    instanceName: input.controllerInstanceName,
  });

  return grant;
}

export async function getControllerGrant(
  controllerNodeId: string,
): Promise<MeshControllerGrant | null> {
  const db = getDatabase();
  const row = db
    .query(
      "SELECT * FROM mesh_controller_grants WHERE controller_node_id = ?",
    )
    .get(controllerNodeId) as ControllerGrantRow | null;
  return row ? mapControllerGrantRow(row) : null;
}

export function migrateControllerEncryptionKey(grant: MeshControllerGrant, publicKey: string): boolean {
  return getDatabase().run(
    `UPDATE mesh_controller_grants SET controller_encryption_public_key = ?, updated_at = ?
     WHERE controller_node_id = ? AND grant_status = 'active' AND controller_public_key = ?
       AND controller_encryption_public_key IN (?, ?)`,
    [publicKey, new Date().toISOString(), grant.controllerNodeId, grant.controllerPublicKey,
      grant.controllerEncryptionPublicKey, publicKey],
  ).changes === 1;
}

export function migrateControllerTlsPin(
  grant: MeshControllerGrant, endpoint: string, previous: string, certificate: string, fingerprint: string,
): boolean {
  return getDatabase().run(
    `UPDATE mesh_controller_grants SET controller_tls_certificate = ?, controller_tls_fingerprint = ?, updated_at = ?
     WHERE controller_node_id = ? AND grant_status = 'active' AND route_kind IN ('direct', 'direct-outbound')
       AND controller_endpoint = ? AND controller_public_key = ? AND controller_tls_fingerprint IN (?, ?)`,
    [certificate, fingerprint, new Date().toISOString(), grant.controllerNodeId,
      endpoint, grant.controllerPublicKey, previous, fingerprint],
  ).changes === 1;
}

export async function listControllerGrants(): Promise<MeshControllerGrant[]> {
  const db = getDatabase();
  const rows = db
    .query(
      "SELECT * FROM mesh_controller_grants ORDER BY created_at ASC",
    )
    .all() as ControllerGrantRow[];
  return rows.map(mapControllerGrantRow);
}

export async function listActiveControllerGrants(): Promise<
  MeshControllerGrant[]
> {
  const db = getDatabase();
  const rows = db
    .query(
      "SELECT * FROM mesh_controller_grants WHERE grant_status = 'active' ORDER BY created_at ASC",
    )
    .all() as ControllerGrantRow[];
  return rows.map(mapControllerGrantRow);
}

export async function updateControllerGrantProtocolMetadata(input: {
  controllerNodeId: string;
  controllerBinaryVersion?: string | null;
  controllerSupportedProtocolVersions: readonly MeshProtocolGeneration[];
  controllerPreferredProtocolVersion: MeshProtocolGeneration;
  controllerNegotiatedProtocolVersion: MeshProtocolVersion;
}): Promise<void> {
  const db = getDatabase();
  const now = new Date().toISOString();
  const result = db.run(
    `UPDATE mesh_controller_grants SET
      controller_binary_version = ?,
      controller_supported_protocol_versions_json = ?,
      controller_preferred_protocol_version = ?,
      controller_negotiated_protocol_version = ?,
      controller_protocol_updated_at = ?,
      updated_at = ?
    WHERE controller_node_id = ?`,
    [
      input.controllerBinaryVersion ?? null,
      JSON.stringify(input.controllerSupportedProtocolVersions),
      input.controllerPreferredProtocolVersion,
      input.controllerNegotiatedProtocolVersion,
      now,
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
  const db = getDatabase();
  const now = new Date().toISOString();
  const result = db.run(
    "UPDATE mesh_controller_grants SET grant_status = 'revoked', updated_at = ? WHERE controller_node_id = ?",
    [now, controllerNodeId],
  );
  if (result.changes === 0) {
    throw new Error(`Controller grant not found: ${controllerNodeId}`);
  }
  log.info("Revoked controller grant", { controllerNodeId });
}

export async function deleteRevokedControllerGrant(
  controllerNodeId: string,
): Promise<void> {
  const db = getDatabase();
  const result = db.run(
    "DELETE FROM mesh_controller_grants WHERE controller_node_id = ? AND grant_status = 'revoked'",
    [controllerNodeId],
  );
  if (result.changes === 0) {
    throw new Error(
      `Revoked controller grant not found: ${controllerNodeId}`,
    );
  }
  log.info("Deleted revoked controller grant", { controllerNodeId });
}

/**
 * Atomically claim a worker-kill nonce until its signed request expires.
 *
 * The ledger is persisted on workers so a supervisor restart cannot make a
 * captured, still-valid kill envelope usable a second time.
 */
export type MeshWorkerKillNonceClaim = "claimed" | "replay" | "capacity";

export function claimMeshWorkerKillNonce(
  nonce: string,
  expiresAt: string,
): MeshWorkerKillNonceClaim {
  const db = getDatabase();
  const now = new Date().toISOString();
  const claim = db.transaction(() => {
    db.run(
      "DELETE FROM mesh_worker_kill_nonces WHERE expires_at <= ?",
      [now],
    );
    if (db.query("SELECT 1 FROM mesh_worker_kill_nonces WHERE nonce = ?").get(nonce)) {
      return "replay" as const;
    }
    const count = db
      .query("SELECT COUNT(*) AS count FROM mesh_worker_kill_nonces")
      .get() as { count: number };
    if (count.count >= MAX_MESH_WORKER_KILL_NONCES) {
      return "capacity" as const;
    }
    const result = db.run(
      `INSERT INTO mesh_worker_kill_nonces (nonce, expires_at)
       VALUES (?, ?)
       ON CONFLICT(nonce) DO NOTHING`,
      [nonce, expiresAt],
    );
    return result.changes === 1 ? "claimed" as const : "replay" as const;
  });
  return claim();
}

// ---------------------------------------------------------------------------
// Row mapping
// ---------------------------------------------------------------------------

interface WorkerRegistrationRow {
  worker_node_id: string;
  local_user_id: string;
  worker_instance_name: string | null;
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
    ) ?? MESH_LEGACY_PROTOCOL_VERSION,
    workerNegotiatedProtocolVersion: persistedProtocolVersion(
      row.worker_negotiated_protocol_version,
      row.worker_node_id,
    ),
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
    ) ?? MESH_LEGACY_PROTOCOL_VERSION,
    controllerNegotiatedProtocolVersion: persistedProtocolVersion(
      row.controller_negotiated_protocol_version,
      row.controller_node_id,
    ),
  };
}

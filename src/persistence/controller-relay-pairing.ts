/**
 * Controller-owned relay pairing and relay authorization persistence.
 */

import type { MeshRelayPeerIdentity } from "@/shared/mesh-relay";
import { normalizeMeshRelayOrigin } from "@/shared/mesh-relay";
import {
  normalizeMeshProtocolVersions,
  type MeshProtocolGeneration,
  type MeshProtocolVersion,
} from "@/shared/mesh-protocol";
import { getSqlConnection, getSqlExecutor } from "./database";
import type { SqlExecutor } from "./sql-connection";
import { InvalidMeshRelayRouteError } from "./errors";
import { getMeshNodeFingerprint } from "./mesh-node-identity";

export interface ControllerRelayPairing {
  name: string;
  isPrimary: boolean;
  relayUrl: string;
  relayPublicKey: string;
  relayFingerprint: string;
  controllerNodeId: string;
  controllerFingerprint: string;
  controllerKeyConfirmedFingerprint: string | null;
  pairedAt: string;
  updatedAt: string;
  relayBinaryVersion: string | null;
  relaySupportedProtocolVersions: MeshProtocolGeneration[];
  relayPreferredProtocolVersion: MeshProtocolGeneration;
  relayNegotiatedProtocolVersion: MeshProtocolGeneration;
}

export interface SaveControllerRelayPairingInput {
  name: string;
  relayUrl: string;
  relayPublicKey: string;
  relayFingerprint: string;
  controllerNodeId: string;
  controllerFingerprint: string;
  controllerKeyConfirmedFingerprint?: string | null;
  relayBinaryVersion?: string | null;
  relaySupportedProtocolVersions: readonly MeshProtocolGeneration[];
  relayPreferredProtocolVersion: MeshProtocolGeneration;
  relayNegotiatedProtocolVersion: MeshProtocolVersion;
}

interface ControllerRelayPairingRow {
  name: string;
  is_primary: number;
  relay_url: string;
  relay_public_key: string;
  relay_fingerprint: string;
  controller_node_id: string;
  controller_fingerprint: string;
  controller_key_confirmed_fingerprint: string | null;
  paired_at: string;
  updated_at: string;
  relay_binary_version: string | null;
  relay_supported_protocol_versions_json: string | null;
  relay_preferred_protocol_version: number;
  relay_negotiated_protocol_version: number;
  relay_protocol_updated_at: string | null;
}

interface ActiveWorkerIdentityRow {
  worker_node_id: string;
  worker_public_key: string;
  worker_fingerprint: string;
  route_kind: string;
  relay_url: string | null;
  relay_fingerprint: string | null;
}

export interface ControllerRelayAuthorizationRoute {
  relayUrl: string;
  relayFingerprint: string;
  directOutbound?: boolean;
}

export class InconsistentMeshWorkerIdentityError extends Error {
  readonly code = "mesh_worker_identity_inconsistent";

  constructor(readonly nodeId: string) {
    super(`Active Mesh worker registrations disagree for node "${nodeId}".`);
    this.name = "InconsistentMeshWorkerIdentityError";
  }
}

function mapPairing(row: ControllerRelayPairingRow): ControllerRelayPairing {
  let supportedProtocolVersions: MeshProtocolGeneration[] = [];
  try {
    const parsed: unknown = JSON.parse(
      row.relay_supported_protocol_versions_json ?? "[]",
    );
    if (Array.isArray(parsed)) {
      supportedProtocolVersions = normalizeMeshProtocolVersions(parsed);
    }
  } catch {
    // Optional metadata must not make a valid pairing unreadable.
  }
  return {
    name: row.name,
    isPrimary: row.is_primary === 1,
    relayUrl: row.relay_url,
    relayPublicKey: row.relay_public_key,
    relayFingerprint: row.relay_fingerprint,
    controllerNodeId: row.controller_node_id,
    controllerFingerprint: row.controller_fingerprint,
    controllerKeyConfirmedFingerprint: row.controller_key_confirmed_fingerprint ?? null,
    pairedAt: row.paired_at,
    updatedAt: row.updated_at,
    relayBinaryVersion: row.relay_binary_version,
    relaySupportedProtocolVersions: supportedProtocolVersions,
    relayPreferredProtocolVersion: row.relay_preferred_protocol_version,
    relayNegotiatedProtocolVersion: row.relay_negotiated_protocol_version,
  };
}

function relayNameMatch(executor: SqlExecutor, parameter: `$${number}`): string {
  return executor.dialect === "sqlite"
    ? `name = ${parameter} COLLATE NOCASE`
    : `lower(name COLLATE "C") = lower(CAST(${parameter} AS TEXT) COLLATE "C")`;
}

function relayNameConflict(executor: SqlExecutor): string {
  return executor.dialect === "sqlite" ? "name" : 'lower(name COLLATE "C")';
}

export async function getControllerRelayPairing(
  name: string,
  executor: SqlExecutor = getSqlExecutor(),
): Promise<ControllerRelayPairing | null> {
  const row = await executor.get<ControllerRelayPairingRow>(`
    SELECT * FROM mesh_controller_relays WHERE ${relayNameMatch(executor, "$1")}
  `, [name]);
  return row ? mapPairing(row) : null;
}

export async function getPrimaryControllerRelayPairing(): Promise<ControllerRelayPairing | null> {
  const row = await getSqlExecutor().get<ControllerRelayPairingRow>(`
    SELECT * FROM mesh_controller_relays WHERE is_primary = 1
  `);
  return row ? mapPairing(row) : null;
}

export async function listControllerRelayPairings(): Promise<ControllerRelayPairing[]> {
  const executor = getSqlExecutor();
  const nameOrder = executor.dialect === "sqlite" ? "name COLLATE NOCASE" : 'lower(name COLLATE "C")';
  const rows = await executor.all<ControllerRelayPairingRow>(`
    SELECT * FROM mesh_controller_relays
    ORDER BY is_primary DESC, ${nameOrder}
  `);
  return rows.map(mapPairing);
}

export async function saveControllerRelayPairing(
  input: SaveControllerRelayPairingInput,
): Promise<ControllerRelayPairing> {
  const relayUrl = normalizeMeshRelayOrigin(input.relayUrl);
  return getSqlConnection().transaction(async (transaction) => {
    const existing = await getControllerRelayPairing(input.name, transaction);
    const now = new Date().toISOString();
    const pairedAt = existing
      && existing.relayUrl === relayUrl
      && existing.relayFingerprint === input.relayFingerprint
      ? existing.pairedAt
      : now;
    const isPrimary = existing?.isPrimary
      ?? !(await transaction.get("SELECT 1 FROM mesh_controller_relays LIMIT 1"));
    const confirmedFingerprint = input.controllerKeyConfirmedFingerprint !== undefined
      ? input.controllerKeyConfirmedFingerprint
      : existing?.controllerKeyConfirmedFingerprint ?? input.controllerFingerprint;
    await transaction.run(`
      INSERT INTO mesh_controller_relays (
        name, is_primary, relay_url, relay_public_key, relay_fingerprint,
        controller_node_id, controller_fingerprint, controller_key_confirmed_fingerprint,
        paired_at, updated_at,
        relay_binary_version, relay_supported_protocol_versions_json,
        relay_preferred_protocol_version, relay_negotiated_protocol_version,
        relay_protocol_updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $10)
      ON CONFLICT(${relayNameConflict(transaction)}) DO UPDATE SET
        relay_url = excluded.relay_url,
        relay_public_key = excluded.relay_public_key,
        relay_fingerprint = excluded.relay_fingerprint,
        controller_node_id = excluded.controller_node_id,
        controller_fingerprint = excluded.controller_fingerprint,
        controller_key_confirmed_fingerprint = excluded.controller_key_confirmed_fingerprint,
        paired_at = excluded.paired_at,
        updated_at = excluded.updated_at,
        relay_binary_version = excluded.relay_binary_version,
        relay_supported_protocol_versions_json = excluded.relay_supported_protocol_versions_json,
        relay_preferred_protocol_version = excluded.relay_preferred_protocol_version,
        relay_negotiated_protocol_version = excluded.relay_negotiated_protocol_version,
        relay_protocol_updated_at = excluded.relay_protocol_updated_at
    `, [input.name, isPrimary ? 1 : 0, relayUrl, input.relayPublicKey,
      input.relayFingerprint, input.controllerNodeId, input.controllerFingerprint, confirmedFingerprint, pairedAt,
      now, input.relayBinaryVersion ?? null, JSON.stringify(input.relaySupportedProtocolVersions),
      input.relayPreferredProtocolVersion, input.relayNegotiatedProtocolVersion]);
    return {
      ...input,
      controllerKeyConfirmedFingerprint: confirmedFingerprint,
      isPrimary,
      relayUrl,
      pairedAt,
      updatedAt: now,
      relayBinaryVersion: input.relayBinaryVersion ?? null,
      relaySupportedProtocolVersions: [...input.relaySupportedProtocolVersions],
    };
  });
}

export async function migrateControllerRelaySigningKey(
  name: string,
  input: {
    relayPublicKey: string;
    relayFingerprint: string;
  },
): Promise<ControllerRelayPairing | null> {
  return getSqlConnection().transaction(async (transaction) => {
    const existing = await getControllerRelayPairing(name, transaction);
    if (!existing) return null;
    if (
      existing.relayPublicKey === input.relayPublicKey
      && existing.relayFingerprint === input.relayFingerprint
    ) {
      return existing;
    }
    const oldFingerprint = existing.relayFingerprint;
    const now = new Date().toISOString();
    await transaction.run(`
      UPDATE mesh_controller_relays
      SET relay_public_key = $1,
          relay_fingerprint = $2,
          updated_at = $3
      WHERE ${relayNameMatch(transaction, "$4")}
    `, [input.relayPublicKey, input.relayFingerprint, now, name]);
    await transaction.run(`
      UPDATE mesh_worker_registrations
      SET relay_fingerprint = $1, updated_at = $2
      WHERE route_kind = 'relay' AND relay_url = $3 AND relay_fingerprint = $4
    `, [input.relayFingerprint, now, existing.relayUrl, oldFingerprint]);
    await transaction.run(`
      UPDATE collaboration_invitations
      SET relay_fingerprint = $1
      WHERE relay_url = $2 AND relay_fingerprint = $3
    `, [input.relayFingerprint, existing.relayUrl, oldFingerprint]);
    await transaction.run(`
      UPDATE collaboration_guests
      SET relay_fingerprint = $1
      WHERE relay_url = $2 AND relay_fingerprint = $3
    `, [input.relayFingerprint, existing.relayUrl, oldFingerprint]);
    await transaction.run(`
      UPDATE collaboration_connections
      SET relay_fingerprint = $1, updated_at = $2
      WHERE relay_url = $3 AND relay_fingerprint = $4
    `, [input.relayFingerprint, now, existing.relayUrl, oldFingerprint]);
    return await getControllerRelayPairing(name, transaction);
  });
}

export async function confirmControllerRelayControllerKey(
  name: string,
  controllerFingerprint: string,
): Promise<ControllerRelayPairing | null> {
  const executor = getSqlExecutor();
  const now = new Date().toISOString();
  const row = await executor.get<ControllerRelayPairingRow>(`
    UPDATE mesh_controller_relays
    SET controller_fingerprint = $1,
        controller_key_confirmed_fingerprint = $1,
        updated_at = $2
    WHERE ${relayNameMatch(executor, "$3")}
    RETURNING *
  `, [controllerFingerprint, now, name]);
  return row ? mapPairing(row) : null;
}

export async function restoreControllerRelayPairing(
  pairing: ControllerRelayPairing,
): Promise<void> {
  const executor = getSqlExecutor();
  await executor.run(`
    INSERT INTO mesh_controller_relays (
      name, is_primary, relay_url, relay_public_key, relay_fingerprint,
      controller_node_id, controller_fingerprint, controller_key_confirmed_fingerprint,
      paired_at, updated_at,
      relay_binary_version, relay_supported_protocol_versions_json,
      relay_preferred_protocol_version, relay_negotiated_protocol_version,
      relay_protocol_updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $10)
    ON CONFLICT(${relayNameConflict(executor)}) DO UPDATE SET
      is_primary = excluded.is_primary,
      relay_url = excluded.relay_url,
      relay_public_key = excluded.relay_public_key,
      relay_fingerprint = excluded.relay_fingerprint,
      controller_node_id = excluded.controller_node_id,
      controller_fingerprint = excluded.controller_fingerprint,
      controller_key_confirmed_fingerprint = excluded.controller_key_confirmed_fingerprint,
      paired_at = excluded.paired_at,
      updated_at = excluded.updated_at,
      relay_binary_version = excluded.relay_binary_version,
      relay_supported_protocol_versions_json = excluded.relay_supported_protocol_versions_json,
      relay_preferred_protocol_version = excluded.relay_preferred_protocol_version,
      relay_negotiated_protocol_version = excluded.relay_negotiated_protocol_version,
      relay_protocol_updated_at = excluded.relay_protocol_updated_at
  `, [
    pairing.name,
    pairing.isPrimary ? 1 : 0,
    pairing.relayUrl,
    pairing.relayPublicKey,
    pairing.relayFingerprint,
    pairing.controllerNodeId,
    pairing.controllerFingerprint,
    pairing.controllerKeyConfirmedFingerprint,
    pairing.pairedAt,
    pairing.updatedAt,
    pairing.relayBinaryVersion,
    JSON.stringify(pairing.relaySupportedProtocolVersions),
    pairing.relayPreferredProtocolVersion,
    pairing.relayNegotiatedProtocolVersion,
  ]);
}

export async function deleteControllerRelayPairing(name: string): Promise<void> {
  const executor = getSqlExecutor();
  await executor.run(`DELETE FROM mesh_controller_relays WHERE ${relayNameMatch(executor, "$1")}`, [name]);
}

export async function setPrimaryControllerRelayPairing(
  name: string,
): Promise<ControllerRelayPairing | null> {
  return getSqlConnection().transaction(async (transaction) => {
    if (!(await getControllerRelayPairing(name, transaction))) return null;
    await transaction.run("UPDATE mesh_controller_relays SET is_primary = 0 WHERE is_primary = 1");
    const row = await transaction.get<ControllerRelayPairingRow>(`
      UPDATE mesh_controller_relays
      SET is_primary = 1, updated_at = $1
      WHERE ${relayNameMatch(transaction, "$2")}
      RETURNING *
    `, [new Date().toISOString(), name]);
    return row ? mapPairing(row) : null;
  });
}

/**
 * Enforce the controller-wide worker identity invariant before a registration
 * is written. Exact duplicates across owners are valid; reusing a node id,
 * public key, or fingerprint for different identity material is not.
 */
export async function assertActiveControllerWorkerIdentity(
  identity: MeshRelayPeerIdentity,
  executor: SqlExecutor = getSqlExecutor(),
): Promise<void> {
  const rows = await executor.all<ActiveWorkerIdentityRow>(`
    SELECT worker_node_id, worker_public_key, worker_fingerprint,
      route_kind, relay_url, relay_fingerprint
    FROM mesh_worker_registrations
    WHERE grant_status = 'active'
      AND (
        worker_node_id = $1
        OR worker_public_key = $2
        OR worker_fingerprint = $3
      )
  `, [identity.nodeId, identity.publicKey, identity.fingerprint]);
  if (rows.some((row) => (
    row.worker_node_id !== identity.nodeId
    || row.worker_public_key !== identity.publicKey
    || row.worker_fingerprint !== identity.fingerprint
  ))) {
    throw new InconsistentMeshWorkerIdentityError(identity.nodeId);
  }
}

/**
 * Return active-worker and pending-teardown transport identities. Global
 * identity invariants are checked before non-matching routes are omitted.
 * Pending teardown keeps transport reachability, never an execution grant.
 */
export async function listControllerWorkerTransportIdentities(
  route: ControllerRelayAuthorizationRoute,
): Promise<MeshRelayPeerIdentity[]> {
  const executor = getSqlExecutor();
  const pendingIdentity = (field: "worker_public_key" | "worker_fingerprint" | "route_kind" | "relay_url" | "relay_fingerprint") =>
    executor.dialect === "sqlite"
      ? `json_extract(registration_json, '$.${field}')`
      : `CAST(registration_json AS json) ->> '${field}'`;
  const rows = await executor.all<ActiveWorkerIdentityRow>(`
    SELECT worker_node_id, worker_public_key, worker_fingerprint,
      route_kind, relay_url, relay_fingerprint
    FROM mesh_worker_registrations
    WHERE grant_status = 'active'
    UNION ALL
    SELECT worker_node_id,
      ${pendingIdentity("worker_public_key")},
      ${pendingIdentity("worker_fingerprint")},
      ${pendingIdentity("route_kind")},
      ${pendingIdentity("relay_url")},
      ${pendingIdentity("relay_fingerprint")}
    FROM mesh_worker_revocations pending
    WHERE NOT EXISTS (
      SELECT 1 FROM mesh_worker_registrations active
      WHERE active.worker_node_id = pending.worker_node_id AND active.grant_status = 'active'
    )
    ORDER BY worker_node_id, worker_fingerprint, worker_public_key
  `);
  const byNodeId = new Map<string, MeshRelayPeerIdentity>();
  const byFingerprint = new Map<string, MeshRelayPeerIdentity>();
  const matching = new Map<string, MeshRelayPeerIdentity>();
  for (const row of rows) {
    if (
      row.route_kind === "relay"
      && (!row.relay_url || !row.relay_fingerprint)
    ) {
      throw new InvalidMeshRelayRouteError("worker", row.worker_node_id);
    }
    const identity: MeshRelayPeerIdentity = {
      nodeId: row.worker_node_id,
      publicKey: row.worker_public_key,
      fingerprint: row.worker_fingerprint,
    };
    const exactKey = JSON.stringify([
      identity.nodeId,
      identity.publicKey,
      identity.fingerprint,
    ]);
    const existing = byNodeId.get(identity.nodeId);
    if (
      existing
      && (
        existing.publicKey !== identity.publicKey
        || existing.fingerprint !== identity.fingerprint
      )
    ) {
      throw new InconsistentMeshWorkerIdentityError(identity.nodeId);
    }
    const fingerprintOwner = byFingerprint.get(identity.fingerprint);
    if (
      fingerprintOwner
      && (
        fingerprintOwner.nodeId !== identity.nodeId
        || fingerprintOwner.publicKey !== identity.publicKey
      )
    ) {
      throw new InconsistentMeshWorkerIdentityError(identity.nodeId);
    }
    let derivedFingerprint: string;
    try {
      derivedFingerprint = getMeshNodeFingerprint(identity.publicKey);
    } catch {
      throw new InconsistentMeshWorkerIdentityError(identity.nodeId);
    }
    if (derivedFingerprint !== identity.fingerprint) {
      throw new InconsistentMeshWorkerIdentityError(identity.nodeId);
    }
    byNodeId.set(identity.nodeId, identity);
    byFingerprint.set(identity.fingerprint, identity);
    if (
      route.directOutbound
        ? row.route_kind === "direct-outbound"
        : row.route_kind === "relay"
          && row.relay_url === route.relayUrl
          && row.relay_fingerprint === route.relayFingerprint
    ) {
      matching.set(exactKey, identity);
    }
  }
  return [...matching.values()];
}

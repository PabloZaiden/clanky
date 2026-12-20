/**
 * Read-only P-384 cryptographic migration status collector for controller and worker nodes.
 */

import { X509Certificate } from "node:crypto";
import type {
  EncryptionKeyAlgorithm,
  MeshCryptoMigrationStatus,
  MeshPeerMigrationItem,
  SigningKeyAlgorithm,
  TlsKeyAlgorithm,
} from "@/contracts/schemas/crypto-migration";
import {
  getEncryptionKeyAlgorithm,
  getSigningKeyAlgorithm,
  getTlsKeyAlgorithm,
} from "../lib/key-algorithms";
import { getSqlConnection } from "../persistence/database";
import { readControllerTlsIdentity } from "../persistence/controller-tls";
import { getMeshWorkerTlsIdentity } from "../persistence/mesh-worker-tls";
import {
  ensureLocalMeshNodeIdentity,
  getLocalMeshSigningMigrationState,
} from "../persistence/mesh-node-identity";
import { getMeshRuntimeRole } from "./mesh-runtime";

function safeSigningAlgorithm(publicKeyPem: string): SigningKeyAlgorithm {
  try {
    return getSigningKeyAlgorithm(publicKeyPem);
  } catch {
    return "ed25519";
  }
}

function safeEncryptionAlgorithm(publicKeyPem: string | null | undefined): EncryptionKeyAlgorithm | null {
  if (!publicKeyPem) return null;
  try {
    return getEncryptionKeyAlgorithm(publicKeyPem);
  } catch {
    return null;
  }
}

function safeTlsAlgorithm(certificatePem: string | null | undefined): TlsKeyAlgorithm | null {
  if (!certificatePem) return null;
  try {
    return getTlsKeyAlgorithm(new X509Certificate(certificatePem).publicKey);
  } catch {
    return null;
  }
}

export async function getMeshCryptoMigrationStatus(): Promise<MeshCryptoMigrationStatus> {
  const role = getMeshRuntimeRole();
  const [identity, signingState] = await Promise.all([
    ensureLocalMeshNodeIdentity(),
    getLocalMeshSigningMigrationState(),
  ]);
  const db = getSqlConnection();
  const primaryAlgorithm = safeSigningAlgorithm(identity.publicKey);
  const encryptionAlgorithm = safeEncryptionAlgorithm(identity.encryptionPublicKey) ?? "p256";

  const tlsIdentity = role === "controller"
    ? await readControllerTlsIdentity()
    : await getMeshWorkerTlsIdentity();
  const tlsAlgorithm = safeTlsAlgorithm(tlsIdentity?.certificate);
  const localTls = {
    configured: tlsIdentity !== null,
    algorithm: tlsAlgorithm,
    hasPendingRotationProof: Boolean(tlsIdentity?.rotation),
  };

  let deviceAuthJwt: MeshCryptoMigrationStatus["deviceAuthJwt"] = null;
  if (role === "controller") {
    const jwtRows = await db.all<{ alg: string; active: number }>(
      "SELECT alg, active FROM webapp_signing_keys",
    );
    const activeRow = jwtRows.find((row) => row.active === 1);
    const retiredKeyCount = jwtRows.filter((row) => row.active !== 1).length;
    deviceAuthJwt = {
      activeAlgorithm: activeRow?.alg ?? null,
      retiredKeyCount,
      migrated: (activeRow === undefined || activeRow.alg === "ES384") && retiredKeyCount === 0,
    };
  }

  const items: MeshPeerMigrationItem[] = [];
  let pendingRevocations = 0;
  let pendingCollaborationInvitations = 0;
  let pendingEnrollmentTokens = 0;

  if (role === "controller") {
    const workers = await db.all<{
      worker_node_id: string;
      worker_instance_name: string | null;
      display_name: string | null;
      worker_public_key: string;
      worker_encryption_public_key: string;
      worker_tls_certificate: string | null;
      registration_scope: string;
      worker_negotiated_protocol_version: number | null;
      controller_key_confirmed_fingerprint: string | null;
    }>(
      `SELECT
        worker_node_id,
        worker_instance_name,
        display_name,
        worker_public_key,
        worker_encryption_public_key,
        worker_tls_certificate,
        registration_scope,
        worker_negotiated_protocol_version,
        controller_key_confirmed_fingerprint
       FROM mesh_worker_registrations
       WHERE grant_status = 'active'
       ORDER BY worker_node_id`,
    );

    for (const worker of workers) {
      const peerSigningAlgorithm = safeSigningAlgorithm(worker.worker_public_key);
      const peerEncryptionAlgorithm = safeEncryptionAlgorithm(worker.worker_encryption_public_key);
      const peerTlsAlgorithm = safeTlsAlgorithm(worker.worker_tls_certificate);
      const localKeyConfirmed = worker.controller_key_confirmed_fingerprint === identity.fingerprint;
      const migrated = peerSigningAlgorithm === "p384"
        && (peerEncryptionAlgorithm === null || peerEncryptionAlgorithm === "p384")
        && (peerTlsAlgorithm === null || peerTlsAlgorithm === "p384")
        && localKeyConfirmed;
      items.push({
        id: worker.worker_node_id,
        name: worker.display_name?.trim() || worker.worker_instance_name,
        kind: worker.registration_scope === "workspace" ? "workspace-worker" : "worker",
        peerSigningAlgorithm,
        peerEncryptionAlgorithm,
        peerTlsAlgorithm,
        localKeyConfirmed,
        protocolVersion: worker.worker_negotiated_protocol_version,
        migrated,
      });
    }

    const relays = await db.all<{
      name: string;
      relay_public_key: string;
      relay_negotiated_protocol_version: number | null;
      controller_key_confirmed_fingerprint: string | null;
    }>(
      `SELECT
        name,
        relay_public_key,
        relay_negotiated_protocol_version,
        controller_key_confirmed_fingerprint
       FROM mesh_controller_relays
       ORDER BY name`,
    );

    for (const relay of relays) {
      const peerSigningAlgorithm = safeSigningAlgorithm(relay.relay_public_key);
      const localKeyConfirmed = relay.controller_key_confirmed_fingerprint === identity.fingerprint;
      items.push({
        id: relay.name,
        name: relay.name,
        kind: "relay",
        peerSigningAlgorithm,
        peerEncryptionAlgorithm: null,
        peerTlsAlgorithm: null,
        localKeyConfirmed,
        protocolVersion: relay.relay_negotiated_protocol_version,
        migrated: peerSigningAlgorithm === "p384" && localKeyConfirmed,
      });
    }

    const guests = await db.all<{
      id: string;
      name: string | null;
      public_key: string;
      controller_key_confirmed_fingerprint: string | null;
    }>(
      `SELECT
        id,
        name,
        public_key,
        controller_key_confirmed_fingerprint
       FROM collaboration_guests
       WHERE revoked_at IS NULL
       ORDER BY id`,
    );

    for (const guest of guests) {
      const peerSigningAlgorithm = safeSigningAlgorithm(guest.public_key);
      const localKeyConfirmed = guest.controller_key_confirmed_fingerprint === identity.fingerprint;
      items.push({
        id: guest.id,
        name: guest.name,
        kind: "collaboration-guest",
        peerSigningAlgorithm,
        peerEncryptionAlgorithm: null,
        peerTlsAlgorithm: null,
        localKeyConfirmed,
        protocolVersion: null,
        migrated: peerSigningAlgorithm === "p384" && localKeyConfirmed,
      });
    }

    const revRow = await db.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM mesh_worker_revocations",
    );
    pendingRevocations = Number(revRow?.count ?? 0);

    const invRow = await db.get<{ count: number }>(
      `SELECT COUNT(*) AS count
       FROM collaboration_invitations
       WHERE consumed_at IS NULL
         AND revoked_at IS NULL
         AND expires_at > $1
         AND controller_fingerprint != $2`,
      [new Date().toISOString(), identity.fingerprint],
    );
    pendingCollaborationInvitations = Number(invRow?.count ?? 0);

    const tokenRow = await db.get<{ count: number }>(
      `SELECT COUNT(*) AS count
       FROM mesh_enrollment_tokens
       WHERE consumed_at IS NULL
         AND expires_at > $1
         AND controller_fingerprint != $2`,
      [new Date().toISOString(), identity.fingerprint],
    );
    pendingEnrollmentTokens = Number(tokenRow?.count ?? 0);
  } else {
    const controllers = await db.all<{
      controller_node_id: string;
      controller_instance_name: string | null;
      controller_public_key: string;
      controller_encryption_public_key: string;
      controller_tls_certificate: string | null;
      controller_negotiated_protocol_version: number | null;
      worker_key_confirmed_fingerprint: string | null;
    }>(
      `SELECT
        controller_node_id,
        controller_instance_name,
        controller_public_key,
        controller_encryption_public_key,
        controller_tls_certificate,
        controller_negotiated_protocol_version,
        worker_key_confirmed_fingerprint
       FROM mesh_controller_grants
       WHERE grant_status = 'active'
       ORDER BY controller_node_id`,
    );

    for (const controller of controllers) {
      const peerSigningAlgorithm = safeSigningAlgorithm(controller.controller_public_key);
      const peerEncryptionAlgorithm = safeEncryptionAlgorithm(controller.controller_encryption_public_key);
      const peerTlsAlgorithm = safeTlsAlgorithm(controller.controller_tls_certificate);
      const localKeyConfirmed = controller.worker_key_confirmed_fingerprint === identity.fingerprint;
      const migrated = peerSigningAlgorithm === "p384"
        && (peerEncryptionAlgorithm === null || peerEncryptionAlgorithm === "p384")
        && (peerTlsAlgorithm === null || peerTlsAlgorithm === "p384")
        && localKeyConfirmed;
      items.push({
        id: controller.controller_node_id,
        name: controller.controller_instance_name,
        kind: "controller",
        peerSigningAlgorithm,
        peerEncryptionAlgorithm,
        peerTlsAlgorithm,
        localKeyConfirmed,
        protocolVersion: controller.controller_negotiated_protocol_version,
        migrated,
      });
    }
  }

  const migratedCount = items.filter((item) => item.migrated).length;
  const pendingCount = items.length - migratedCount;
  const complete = primaryAlgorithm === "p384"
    && signingState.legacy === null
    && encryptionAlgorithm === "p384"
    && signingState.legacyEncryption === null
    && (!localTls.configured || localTls.algorithm === "p384")
    && (deviceAuthJwt === null || deviceAuthJwt.migrated)
    && pendingCount === 0
    && pendingRevocations === 0
    && pendingCollaborationInvitations === 0
    && pendingEnrollmentTokens === 0;

  return {
    targetAlgorithm: "p384",
    role,
    complete,
    localSigning: {
      primaryAlgorithm,
      primaryFingerprint: identity.fingerprint,
      legacyKeyRetained: signingState.legacy !== null,
      legacyFingerprint: signingState.legacy?.fingerprint ?? null,
    },
    localEncryption: {
      algorithm: encryptionAlgorithm,
      legacyKeyRetained: signingState.legacyEncryption !== null,
    },
    localTls,
    deviceAuthJwt,
    peers: {
      totalActive: items.length,
      migrated: migratedCount,
      pending: pendingCount,
      pendingRevocations,
      pendingCollaborationInvitations,
      pendingEnrollmentTokens,
      items,
    },
  };
}

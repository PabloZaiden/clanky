/**
 * Authenticated Mesh v9 signing-key migration exchange (Ed25519 -> P-384).
 *
 * Exchanges dual-signed SigningKeyMigrationProof objects over an already
 * trusted controller-worker route, atomically updates persisted peer public
 * keys and confirmation fingerprints, and retires each node's legacy Ed25519
 * private key as soon as all active peers confirm its P-384 identity.
 */

import { createPublicKey } from "node:crypto";
import { createLogger } from "@pablozaiden/webapp/server";
import {
  MeshIdentityMigrationResponseSchema,
  type MeshIdentityMigrationRequest,
  type MeshIdentityMigrationResponse,
} from "@/contracts/schemas/mesh";
import type { MeshWorkerRegistration } from "@/shared/mesh";
import { DomainError } from "../domain/domain-error";
import {
  isP384Key,
  verifySigningKeyMigrationProof,
} from "../lib/key-algorithms";
import {
  confirmControllerGrantWorkerSigningKey,
  confirmWorkerControllerSigningKey,
  getControllerGrant,
  migrateControllerEncryptionKey,
  migrateControllerGrantSigningKey,
  migrateWorkerSigningKey,
} from "../persistence/mesh";
import {
  ensureLocalMeshNodeIdentity,
  getLocalMeshSigningMigrationState,
  isAllowedMeshEncryptionKeyUpgrade,
  maybeDiscardLocalLegacyMeshSigningKey,
  signMeshPayload,
  signMeshPayloadLegacy,
  verifyMeshPayloadSignature,
} from "../persistence/mesh-node-identity";
import { meshStateEventEmitter } from "./event-emitter";
import { postMeshControlMessage, readMeshControlResponseJson } from "./mesh-control-client";
import { assertMeshPeerIdentity } from "./mesh-peer-auth";
import { requireMeshRuntimeRole } from "./mesh-runtime";

const log = createLogger("core:mesh-identity-migration");
const MIGRATION_CLOCK_SKEW_MS = 5 * 60_000;

export function needsMeshWorkerMigrationSync(
  worker: MeshWorkerRegistration,
  localPrimaryFingerprint: string,
): boolean {
  if (
    worker.controllerKeyConfirmedFingerprint !== localPrimaryFingerprint
    || (worker.workerNegotiatedProtocolVersion ?? 8) < 9
  ) {
    return true;
  }
  try {
    return !isP384Key(createPublicKey(worker.workerPublicKey))
      || !isP384Key(createPublicKey(worker.workerEncryptionPublicKey));
  } catch {
    return true;
  }
}

export function buildMeshIdentityMigrationRequestSigningPayload(
  input: Omit<MeshIdentityMigrationRequest, "signature" | "legacySignature">,
): string {
  return JSON.stringify([
    "clanky-mesh-identity-migration-request-v9",
    input.protocolVersion,
    input.controllerNodeId,
    input.controllerPublicKey,
    input.controllerFingerprint,
    input.controllerEncryptionPublicKey,
    input.confirmedWorkerFingerprint,
    input.controllerSigningKeyMigration ?? null,
    input.nonce,
    input.sentAt,
  ]);
}

export function buildMeshIdentityMigrationResponseSigningPayload(
  input: Omit<MeshIdentityMigrationResponse, "signature">,
): string {
  return JSON.stringify([
    "clanky-mesh-identity-migration-response-v9",
    input.protocolVersion,
    input.workerNodeId,
    input.controllerNodeId,
    input.requestNonce,
    input.workerPublicKey,
    input.workerFingerprint,
    input.workerEncryptionPublicKey,
    input.confirmedControllerFingerprint,
    input.workerSigningKeyMigration ?? null,
    input.workerLegacyRetired,
  ]);
}

export async function syncMeshWorkerIdentityMigration(
  worker: MeshWorkerRegistration,
  signal?: AbortSignal,
): Promise<boolean> {
  requireMeshRuntimeRole("controller");
  const identity = await ensureLocalMeshNodeIdentity();
  const state = await getLocalMeshSigningMigrationState();
  const unsigned: Omit<MeshIdentityMigrationRequest, "signature" | "legacySignature"> = {
    protocolVersion: 9,
    controllerNodeId: state.nodeId,
    controllerPublicKey: state.primary.publicKey,
    controllerFingerprint: state.primary.fingerprint,
    controllerEncryptionPublicKey: identity.encryptionPublicKey,
    confirmedWorkerFingerprint: worker.workerFingerprint,
    ...(state.legacy ? { controllerSigningKeyMigration: state.legacy.migrationProof } : {}),
    nonce: crypto.randomUUID(),
    sentAt: new Date().toISOString(),
  };
  const payload = buildMeshIdentityMigrationRequestSigningPayload(unsigned);
  const signature = await signMeshPayload(payload);
  const legacySignature = state.legacy ? await signMeshPayloadLegacy(payload) : null;
  const requestBody: MeshIdentityMigrationRequest = {
    ...unsigned,
    signature,
    ...(legacySignature ? { legacySignature } : {}),
  };

  const response = await postMeshControlMessage(
    worker.route,
    "api/mesh/internal/identity-migration",
    requestBody,
    unsigned.nonce,
    {
      signal,
      headers: {
        "x-clanky-mesh-node-id": state.nodeId,
      },
    },
  );
  const parsed = MeshIdentityMigrationResponseSchema.safeParse(
    await readMeshControlResponseJson(response, { signal, maxBytes: 16_384 }),
  );
  if (!parsed.success) {
    throw new DomainError(
      "mesh_identity_migration_invalid",
      "The worker identity migration response has an invalid shape.",
      { cause: parsed.error },
    );
  }
  const reply = parsed.data;
  if (
    reply.workerNodeId !== worker.workerNodeId
    || reply.controllerNodeId !== state.nodeId
    || reply.requestNonce !== unsigned.nonce
    || reply.confirmedControllerFingerprint !== state.primary.fingerprint
  ) {
    throw new DomainError(
      "mesh_identity_migration_invalid",
      "The worker identity migration response does not match this controller.",
    );
  }
  assertMeshPeerIdentity(reply.workerPublicKey, reply.workerFingerprint, "migrating worker");

  let workerKeyChanged = false;
  if (reply.workerFingerprint !== worker.workerFingerprint) {
    if (
      !reply.workerSigningKeyMigration
      || reply.workerSigningKeyMigration.previousFingerprint !== worker.workerFingerprint
      || reply.workerSigningKeyMigration.nextFingerprint !== reply.workerFingerprint
    ) {
      throw new DomainError(
        "mesh_peer_not_trusted",
        "The worker identity migration response does not link to the trusted worker key.",
      );
    }
    try {
      verifySigningKeyMigrationProof(reply.workerSigningKeyMigration, {
        scope: "mesh-node",
        nodeId: worker.workerNodeId,
        previousPublicKey: worker.workerPublicKey,
        previousFingerprint: worker.workerFingerprint,
      });
    } catch (error) {
      throw new DomainError(
        "mesh_peer_not_trusted",
        "The worker signing-key migration proof is invalid.",
        { cause: error },
      );
    }
    const encryptionPublicKey = reply.workerEncryptionPublicKey !== worker.workerEncryptionPublicKey
      && isAllowedMeshEncryptionKeyUpgrade(worker.workerEncryptionPublicKey, reply.workerEncryptionPublicKey)
      ? reply.workerEncryptionPublicKey
      : undefined;
    if (!(await migrateWorkerSigningKey(worker, {
      publicKey: reply.workerPublicKey,
      fingerprint: reply.workerFingerprint,
      encryptionPublicKey,
    }))) {
      throw new DomainError(
        "mesh_peer_not_trusted",
        "The worker registration changed during signing-key migration.",
      );
    }
    worker.workerPublicKey = reply.workerPublicKey;
    worker.workerFingerprint = reply.workerFingerprint;
    if (encryptionPublicKey) {
      worker.workerEncryptionPublicKey = encryptionPublicKey;
    }
    workerKeyChanged = true;
  }

  const { signature: replySignature, ...unsignedReply } = reply;
  if (!verifyMeshPayloadSignature(
    buildMeshIdentityMigrationResponseSigningPayload(unsignedReply),
    replySignature,
    worker.workerPublicKey,
  )) {
    throw new DomainError(
      "mesh_identity_migration_invalid",
      "The worker identity migration response signature is invalid.",
    );
  }

  const confirmed = await confirmWorkerControllerSigningKey(worker, state.primary.fingerprint);
  if (confirmed) {
    worker.controllerKeyConfirmedFingerprint = state.primary.fingerprint;
  }
  const controllerRetired = await maybeDiscardLocalLegacyMeshSigningKey();
  if (workerKeyChanged) {
    meshStateEventEmitter.emit(
      {
        type: "mesh.changed",
        reason: "enrollment",
        impact: "resources",
        scope: { userId: worker.localUserId, workerNodeIds: [worker.workerNodeId] },
      },
      { userId: worker.localUserId },
    );
  }
  log.info("Synchronized Mesh P-384 signing-key migration with worker", {
    workerNodeId: worker.workerNodeId,
    workerKeyChanged,
    workerLegacyRetired: reply.workerLegacyRetired,
    controllerLegacyRetired: controllerRetired,
  });
  return workerKeyChanged || confirmed;
}

export async function receiveMeshIdentityMigration(
  request: MeshIdentityMigrationRequest,
): Promise<MeshIdentityMigrationResponse> {
  requireMeshRuntimeRole("worker");
  const sentAtMs = Date.parse(request.sentAt);
  if (!Number.isFinite(sentAtMs) || Math.abs(Date.now() - sentAtMs) > MIGRATION_CLOCK_SKEW_MS) {
    throw new DomainError(
      "mesh_identity_migration_invalid",
      "The controller identity migration request timestamp is outside the allowed window.",
    );
  }
  assertMeshPeerIdentity(
    request.controllerPublicKey,
    request.controllerFingerprint,
    "migrating controller",
  );
  const grant = await getControllerGrant(request.controllerNodeId);
  if (!grant || grant.grantStatus !== "active") {
    throw new DomainError(
      "mesh_peer_not_trusted",
      "The migrating controller does not have an active grant on this worker.",
    );
  }

  const { signature, legacySignature, ...unsigned } = request;
  const payload = buildMeshIdentityMigrationRequestSigningPayload(unsigned);
  const localIdentity = await ensureLocalMeshNodeIdentity();
  const localState = await getLocalMeshSigningMigrationState();

  const workerConfirmed = request.confirmedWorkerFingerprint === localState.primary.fingerprint;
  if (
    !workerConfirmed
    && (!localState.legacy || request.confirmedWorkerFingerprint !== localState.legacy.fingerprint)
  ) {
    throw new DomainError(
      "mesh_peer_identity_mismatch",
      "The controller confirmed an unrecognized worker fingerprint.",
    );
  }

  if (
    grant.controllerPublicKey === request.controllerPublicKey
    && grant.controllerFingerprint === request.controllerFingerprint
  ) {
    if (!verifyMeshPayloadSignature(payload, signature, grant.controllerPublicKey)) {
      throw new DomainError(
        "mesh_identity_migration_invalid",
        "The controller identity migration signature is invalid.",
      );
    }
    if (grant.controllerEncryptionPublicKey !== request.controllerEncryptionPublicKey) {
      if (
        !isAllowedMeshEncryptionKeyUpgrade(
          grant.controllerEncryptionPublicKey,
          request.controllerEncryptionPublicKey,
        )
        || !(await migrateControllerEncryptionKey(grant, request.controllerEncryptionPublicKey))
      ) {
        throw new DomainError(
          "mesh_peer_not_trusted",
          "The controller encryption key upgrade is not permitted.",
        );
      }
      grant.controllerEncryptionPublicKey = request.controllerEncryptionPublicKey;
    }
    if (workerConfirmed) {
      await confirmControllerGrantWorkerSigningKey(grant, localState.primary.fingerprint);
    }
  } else {
    const proof = request.controllerSigningKeyMigration;
    if (
      !proof
      || !legacySignature
      || proof.previousFingerprint !== grant.controllerFingerprint
      || proof.nextFingerprint !== request.controllerFingerprint
    ) {
      throw new DomainError(
        "mesh_peer_not_trusted",
        "The controller identity migration request does not link to the stored controller grant.",
      );
    }
    try {
      verifySigningKeyMigrationProof(proof, {
        scope: "mesh-node",
        nodeId: grant.controllerNodeId,
        previousPublicKey: grant.controllerPublicKey,
        previousFingerprint: grant.controllerFingerprint,
      });
    } catch (error) {
      throw new DomainError(
        "mesh_peer_not_trusted",
        "The controller signing-key migration proof is invalid.",
        { cause: error },
      );
    }
    if (
      !verifyMeshPayloadSignature(payload, signature, request.controllerPublicKey)
      || !verifyMeshPayloadSignature(payload, legacySignature, grant.controllerPublicKey)
    ) {
      throw new DomainError(
        "mesh_identity_migration_invalid",
        "The controller identity migration signatures are invalid.",
      );
    }
    let nextEncryptionKey: string | undefined;
    if (grant.controllerEncryptionPublicKey !== request.controllerEncryptionPublicKey) {
      if (!isAllowedMeshEncryptionKeyUpgrade(
        grant.controllerEncryptionPublicKey,
        request.controllerEncryptionPublicKey,
      )) {
        throw new DomainError(
          "mesh_peer_not_trusted",
          "The controller encryption key upgrade is not permitted.",
        );
      }
      nextEncryptionKey = request.controllerEncryptionPublicKey;
    }
    if (!(await migrateControllerGrantSigningKey(grant, {
      publicKey: request.controllerPublicKey,
      fingerprint: request.controllerFingerprint,
      encryptionPublicKey: nextEncryptionKey,
      workerKeyConfirmedFingerprint: workerConfirmed ? localState.primary.fingerprint : undefined,
    }))) {
      throw new DomainError(
        "mesh_peer_not_trusted",
        "The controller grant changed during signing-key migration.",
      );
    }
    grant.controllerPublicKey = request.controllerPublicKey;
    grant.controllerFingerprint = request.controllerFingerprint;
    if (nextEncryptionKey) {
      grant.controllerEncryptionPublicKey = nextEncryptionKey;
    }
  }

  const workerLegacyRetired = await maybeDiscardLocalLegacyMeshSigningKey();
  const postState = await getLocalMeshSigningMigrationState();
  const unsignedReply: Omit<MeshIdentityMigrationResponse, "signature"> = {
    protocolVersion: 9,
    workerNodeId: localIdentity.nodeId,
    controllerNodeId: request.controllerNodeId,
    requestNonce: request.nonce,
    workerPublicKey: postState.primary.publicKey,
    workerFingerprint: postState.primary.fingerprint,
    workerEncryptionPublicKey: localIdentity.encryptionPublicKey,
    confirmedControllerFingerprint: request.controllerFingerprint,
    ...(postState.legacy ? { workerSigningKeyMigration: postState.legacy.migrationProof } : {}),
    workerLegacyRetired: workerLegacyRetired || postState.legacy === null,
  };
  return {
    ...unsignedReply,
    signature: await signMeshPayload(
      buildMeshIdentityMigrationResponseSigningPayload(unsignedReply),
    ),
  };
}

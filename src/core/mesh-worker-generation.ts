/**
 * Discover and verify the worker generation before emitting any contract.
 */
import { MeshWorkerProtocolDescriptorSchema, type MeshWorkerProtocolDescriptor } from "@/contracts/schemas/mesh";
import type { MeshWorkerRegistration } from "@/shared/mesh";
import { MESH_PROTOCOL_VERSION_HEADER, MESH_PROTOCOL_VERSIONS_HEADER, MESH_SUPPORTED_PROTOCOL_VERSIONS, isSupportedMeshProtocolVersion, negotiateMeshProtocolVersion, serializeMeshProtocolVersions, parseMeshProtocolVersionsHeader, meshProtocolProjection, type MeshProtocolVersion } from "@/shared/mesh-protocol";
import { describeMeshTransportFailure, requestMeshPeer } from "./mesh-peer-transport";
import { meshRouteSupportedProtocolVersions } from "./mesh-route-version";
import {
  ensureLocalMeshNodeIdentity,
  getLocalMeshSigningMigrationState,
  isAllowedMeshEncryptionKeyUpgrade,
  signMeshPayload,
  verifyMeshPayloadSignature,
} from "../persistence/mesh-node-identity";
import { verifySigningKeyMigrationProof } from "../lib/key-algorithms";
import { DomainError } from "../domain/domain-error";
import { requireMeshRuntimeRole } from "./mesh-runtime";
import { getLocalMeshProtocolMetadata } from "./mesh-protocol-version";
import { readMeshControlResponseJson } from "./mesh-control-client";
import {
  getWorkerRegistration,
  migrateWorkerEncryptionKey,
  migrateWorkerSigningKey,
  updateWorkerNegotiatedProtocolVersion,
} from "../persistence/mesh";
import { MESH_EXECUTION_CONTROL_VERSION } from "@/shared/mesh-execution";
import { refreshWorkerTlsPin } from "./mesh-tls-rotation";
import { syncMeshWorkerIdentityMigration } from "./mesh-identity-migration";

export function meshWorkerGenerationSigningPayload(input: Omit<MeshWorkerProtocolDescriptor, "signature">): string {
  return JSON.stringify([
    `clanky-mesh-worker-generation-v${input.protocolVersion}`, input.nodeId, input.fingerprint, input.requestNonce, input.binaryVersion, input.supportedProtocolVersions, input.preferredProtocolVersion,
    ["control-tools", input.controlTools],
    ["continuity", input.continuity],
    ["encryption-key", input.encryptionPublicKey],
    ...(input.signingKeyMigration ? [["signing-key-migration", input.signingKeyMigration]] : []),
  ]);
}

export async function describeMeshWorkerGeneration(
  versionsHeader: string | null,
  nonce: string | null,
  localVersions: readonly MeshProtocolVersion[] = MESH_SUPPORTED_PROTOCOL_VERSIONS,
): Promise<MeshWorkerProtocolDescriptor> {
  requireMeshRuntimeRole("worker");
  const selected = negotiateMeshProtocolVersion(
    localVersions,
    parseMeshProtocolVersionsHeader(versionsHeader),
  );
  if (!selected || !nonce || nonce.length > 200) throw new DomainError("mesh_execution_protocol_mismatch", "Supported generations and a request nonce are required.");
  const identity = await ensureLocalMeshNodeIdentity();
  const signingState = await getLocalMeshSigningMigrationState();
  const useLegacy = selected < 9 && signingState.legacy !== null;
  const encryptionPublicKey = selected < 9 && signingState.legacyEncryption
    ? signingState.legacyEncryption.publicKey
    : identity.encryptionPublicKey;
  const descriptor: Omit<MeshWorkerProtocolDescriptor, "signature"> = {
    ...meshProtocolProjection(selected),
    supportedProtocolVersions: [...localVersions],
    preferredProtocolVersion: localVersions[0]!,
    nodeId: identity.nodeId,
    fingerprint: useLegacy ? signingState.legacy!.fingerprint : signingState.primary.fingerprint,
    requestNonce: nonce,
    binaryVersion: getLocalMeshProtocolMetadata().binaryVersion!,
    controlTools: MESH_EXECUTION_CONTROL_VERSION,
    continuity: 1,
    encryptionPublicKey,
    ...(selected >= 9 && signingState.legacy
      ? { signingKeyMigration: signingState.legacy.migrationProof }
      : {}),
  };
  return {
    ...descriptor,
    signature: await signMeshPayload(meshWorkerGenerationSigningPayload(descriptor), { useLegacy }),
  };
}

const MESH_WORKER_GENERATION_DISCOVERY_TIMEOUT_MS = 20_000;

export async function discoverMeshWorkerGeneration(worker: MeshWorkerRegistration, signal?: AbortSignal, fetch?: typeof globalThis.fetch): Promise<MeshProtocolVersion> {
  const versions = await meshRouteSupportedProtocolVersions(worker.route);
  if (versions.length === 0) {
    throw new DomainError("mesh_execution_protocol_mismatch", "The Mesh route has no supported generation.");
  }
  const nonce = crypto.randomUUID();
  const controller = new AbortController();
  const abort = (): void => controller.abort(signal?.reason);
  if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(), MESH_WORKER_GENERATION_DISCOVERY_TIMEOUT_MS);
  try {
    await refreshWorkerTlsPin(worker, controller.signal);
    const response = await requestMeshPeer(worker.route, "api/mesh/internal/protocol", {
      method: "GET", signal: controller.signal, fetch,
      headers: {
        [MESH_PROTOCOL_VERSIONS_HEADER]: serializeMeshProtocolVersions(versions), "x-clanky-mesh-request-id": nonce,
      },
    });
    if (response.status === 404) {
      await response.body?.cancel();
      throw new DomainError("mesh_execution_protocol_mismatch", "The worker does not expose generation discovery.");
    }
    if (!response.ok) {
      await response.body?.cancel();
      const transient = [502, 503, 504].includes(response.status);
      throw new DomainError(
        transient ? "mesh_execution_unreachable" : "mesh_execution_protocol_mismatch",
        `The worker generation discovery request was rejected (HTTP ${response.status}).`,
        { details: { status: response.status } },
      );
    }
    const selectedValue = Number(response.headers.get(MESH_PROTOCOL_VERSION_HEADER));
    if (
      !isSupportedMeshProtocolVersion(selectedValue)
      || !versions.includes(selectedValue)
    ) {
      throw new DomainError("mesh_execution_protocol_mismatch", "The worker selected an unsupported generation.");
    }
    const selected = selectedValue;
    const parsed = MeshWorkerProtocolDescriptorSchema.safeParse(await readMeshControlResponseJson(response, { signal: controller.signal, maxBytes: 16_384 }));
    if (!parsed.success) {
      throw new DomainError("mesh_execution_protocol_mismatch", "The worker generation descriptor is invalid.", { cause: parsed.error });
    }
    const descriptor = parsed.data;
    const { signature, ...unsigned } = descriptor;
    if (
      descriptor.protocolVersion !== selected
      || descriptor.nodeId !== worker.workerNodeId
      || descriptor.requestNonce !== nonce
      || selected !== negotiateMeshProtocolVersion(versions, descriptor.supportedProtocolVersions)
    ) {
      throw new DomainError("mesh_execution_protocol_mismatch", "The worker generation descriptor is invalid.");
    }
    if (descriptor.fingerprint !== worker.workerFingerprint) {
      const migration = descriptor.protocolVersion >= 9 ? descriptor.signingKeyMigration : undefined;
      if (
        !migration
        || migration.previousFingerprint !== worker.workerFingerprint
        || migration.nextFingerprint !== descriptor.fingerprint
      ) {
        throw new DomainError("mesh_execution_protocol_mismatch", "The worker generation descriptor is invalid.");
      }
      try {
        verifySigningKeyMigrationProof(migration, {
          scope: "mesh-node",
          nodeId: worker.workerNodeId,
          previousPublicKey: worker.workerPublicKey,
          previousFingerprint: worker.workerFingerprint,
        });
      } catch (error) {
        throw new DomainError("mesh_peer_not_trusted", "The worker signing-key migration proof is invalid.", { cause: error });
      }
      if (!verifyMeshPayloadSignature(meshWorkerGenerationSigningPayload(unsigned), signature, migration.nextPublicKey)) {
        throw new DomainError("mesh_execution_protocol_mismatch", "The worker generation descriptor signature is invalid.");
      }
      const nextEncryptionKey = descriptor.encryptionPublicKey !== worker.workerEncryptionPublicKey
        ? (isAllowedMeshEncryptionKeyUpgrade(worker.workerEncryptionPublicKey, descriptor.encryptionPublicKey)
            ? descriptor.encryptionPublicKey
            : null)
        : undefined;
      if (nextEncryptionKey === null) {
        throw new DomainError("mesh_peer_not_trusted", "The worker encryption identity does not match its registration.");
      }
      if (!(await migrateWorkerSigningKey(worker, {
        publicKey: migration.nextPublicKey,
        fingerprint: migration.nextFingerprint,
        encryptionPublicKey: nextEncryptionKey,
      }))) {
        const refreshed = await getWorkerRegistration(worker.workerNodeId, worker.localUserId);
        if (
          !refreshed
          || refreshed.grantStatus !== "active"
          || refreshed.workerPublicKey !== migration.nextPublicKey
          || refreshed.workerFingerprint !== migration.nextFingerprint
        ) {
          throw new DomainError("mesh_peer_not_trusted", "The worker registration changed during signing-key migration.");
        }
        worker.workerPublicKey = refreshed.workerPublicKey;
        worker.workerFingerprint = refreshed.workerFingerprint;
        worker.workerEncryptionPublicKey = refreshed.workerEncryptionPublicKey;
        worker.controllerKeyConfirmedFingerprint = refreshed.controllerKeyConfirmedFingerprint;
      } else {
        worker.workerPublicKey = migration.nextPublicKey;
        worker.workerFingerprint = migration.nextFingerprint;
        if (nextEncryptionKey) {
          worker.workerEncryptionPublicKey = nextEncryptionKey;
        }
      }
    } else if (!verifyMeshPayloadSignature(meshWorkerGenerationSigningPayload(unsigned), signature, worker.workerPublicKey)) {
      throw new DomainError("mesh_execution_protocol_mismatch", "The worker generation descriptor is invalid.");
    }
    if (descriptor.encryptionPublicKey !== worker.workerEncryptionPublicKey) {
      if (!isAllowedMeshEncryptionKeyUpgrade(worker.workerEncryptionPublicKey, descriptor.encryptionPublicKey)) {
        throw new DomainError("mesh_peer_not_trusted", "The worker encryption identity does not match its registration.");
      }
      if (!(await migrateWorkerEncryptionKey(worker, descriptor.encryptionPublicKey))) {
        const refreshed = await getWorkerRegistration(worker.workerNodeId, worker.localUserId);
        if (!refreshed || refreshed.grantStatus !== "active" || refreshed.workerEncryptionPublicKey !== descriptor.encryptionPublicKey) {
          throw new DomainError("mesh_peer_not_trusted", "The worker encryption identity does not match its registration.");
        }
      }
      worker.workerEncryptionPublicKey = descriptor.encryptionPublicKey;
    }
    const existingSupported = worker.workerSupportedProtocolVersions ?? [];
    const supportedChanged =
      existingSupported.length !== descriptor.supportedProtocolVersions.length
      || existingSupported.some((value, index) => value !== descriptor.supportedProtocolVersions[index]);
    if (
      worker.workerNegotiatedProtocolVersion !== descriptor.protocolVersion
      || worker.workerPreferredProtocolVersion !== descriptor.preferredProtocolVersion
      || worker.workerBinaryVersion !== descriptor.binaryVersion
      || supportedChanged
    ) {
      await updateWorkerNegotiatedProtocolVersion({
        workerNodeId: worker.workerNodeId,
        localUserId: worker.localUserId,
        negotiatedProtocolVersion: descriptor.protocolVersion,
        preferredProtocolVersion: descriptor.preferredProtocolVersion,
        supportedProtocolVersions: descriptor.supportedProtocolVersions,
        binaryVersion: descriptor.binaryVersion,
      });
      worker.workerNegotiatedProtocolVersion = descriptor.protocolVersion;
      worker.workerPreferredProtocolVersion = descriptor.preferredProtocolVersion;
      worker.workerBinaryVersion = descriptor.binaryVersion;
      worker.workerSupportedProtocolVersions = [...descriptor.supportedProtocolVersions];
    }
    if (descriptor.protocolVersion >= 9) {
      const localState = await getLocalMeshSigningMigrationState();
      if (
        worker.controllerKeyConfirmedFingerprint !== localState.primary.fingerprint
        || descriptor.signingKeyMigration !== undefined
      ) {
        await syncMeshWorkerIdentityMigration(worker, controller.signal);
      }
    }
    return descriptor.protocolVersion;
  } catch (error) {
    if (signal?.aborted) {
      throw new DomainError("mesh_execution_aborted", "Worker generation discovery was aborted.", { cause: error });
    }
    if (controller.signal.aborted) {
      throw new DomainError(
        "mesh_execution_unreachable",
        `Worker generation discovery timed out after ${String(MESH_WORKER_GENERATION_DISCOVERY_TIMEOUT_MS / 1_000)} seconds.`,
        { cause: error },
      );
    }
    if (error instanceof DomainError) throw error;
    throw new DomainError("mesh_execution_unreachable", `Worker generation discovery could not complete. ${describeMeshTransportFailure(error)}`, { cause: error });
  } finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); }
}

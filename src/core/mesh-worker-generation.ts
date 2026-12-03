/**
 * Discover and verify the worker generation before emitting any contract.
 */
import { MeshWorkerProtocolDescriptorSchema, type MeshWorkerProtocolDescriptor } from "@/contracts/schemas/mesh";
import type { MeshWorkerRegistration } from "@/shared/mesh";
import { MESH_PROTOCOL_VERSION, MESH_PROTOCOL_VERSION_HEADER, MESH_PROTOCOL_VERSIONS_HEADER, MESH_SUPPORTED_PROTOCOL_VERSIONS, isSupportedMeshProtocolVersion, negotiateMeshProtocolVersion, serializeMeshProtocolVersions, parseMeshProtocolVersionsHeader, meshProtocolProjection, type MeshProtocolVersion } from "@/shared/mesh-protocol";
import { describeMeshTransportFailure, requestMeshPeer } from "./mesh-peer-transport";
import { meshRouteSupportedProtocolVersions } from "./mesh-route-version";
import { getMeshEncryptionKeyAlgorithm, verifyMeshPayloadSignature, ensureLocalMeshNodeIdentity, signMeshPayload } from "../persistence/mesh-node-identity";
import { DomainError } from "../domain/domain-error";
import { requireMeshRuntimeRole } from "./mesh-runtime";
import { getLocalMeshProtocolMetadata } from "./mesh-protocol-version";
import { readMeshControlResponseJson } from "./mesh-control-client";
import { migrateWorkerEncryptionKey, updateWorkerNegotiatedProtocolVersion } from "../persistence/mesh";
import { MESH_EXECUTION_CONTROL_VERSION } from "@/shared/mesh-execution";
import { refreshWorkerTlsPin } from "./mesh-tls-rotation";

export const MESH_ENCRYPTION_KEY_HEADER = "x-clanky-mesh-encryption-key";

export function meshWorkerGenerationSigningPayload(input: Omit<MeshWorkerProtocolDescriptor, "signature">): string {
  const payload: unknown[] = [`clanky-mesh-worker-generation-v${input.protocolVersion}`, input.nodeId, input.fingerprint, input.requestNonce, input.binaryVersion, input.supportedProtocolVersions, input.preferredProtocolVersion];
  if (input.controlTools !== undefined) payload.push(["control-tools", input.controlTools]);
  if (input.continuity !== undefined) payload.push(["continuity", input.continuity]);
  if (input.encryptionPublicKey !== undefined) payload.push(["encryption-key", input.encryptionPublicKey]);
  return JSON.stringify(payload);
}

export async function describeMeshWorkerGeneration(
  versionsHeader: string | null,
  nonce: string | null,
  localVersions: readonly MeshProtocolVersion[] = MESH_SUPPORTED_PROTOCOL_VERSIONS,
  controlTools?: MeshWorkerProtocolDescriptor["controlTools"],
  continuity?: 1,
  advertiseEncryptionKey = false,
): Promise<MeshWorkerProtocolDescriptor> {
  requireMeshRuntimeRole("worker");
  const selected = negotiateMeshProtocolVersion(
    localVersions,
    parseMeshProtocolVersionsHeader(versionsHeader),
  );
  if (!selected || !nonce || nonce.length > 200) throw new DomainError("mesh_execution_protocol_mismatch", "Supported generations and a request nonce are required.");
  const identity = await ensureLocalMeshNodeIdentity();
  if (selected === MESH_PROTOCOL_VERSION) {
    controlTools = MESH_EXECUTION_CONTROL_VERSION;
    continuity = 1;
    advertiseEncryptionKey = true;
  }
  const descriptor: Omit<MeshWorkerProtocolDescriptor, "signature"> = {
    ...meshProtocolProjection(selected),
    supportedProtocolVersions: [...localVersions],
    preferredProtocolVersion: localVersions[0]!,
    nodeId: identity.nodeId, fingerprint: identity.fingerprint, requestNonce: nonce,
    binaryVersion: getLocalMeshProtocolMetadata().binaryVersion!,
    ...(controlTools ? { controlTools } : {}),
    ...(continuity ? { continuity } : {}),
    ...(advertiseEncryptionKey ? { encryptionPublicKey: identity.encryptionPublicKey } : {}),
  };
  return { ...descriptor, signature: await signMeshPayload(meshWorkerGenerationSigningPayload(descriptor)) };
}

export async function discoverMeshWorkerGeneration(worker: MeshWorkerRegistration, signal?: AbortSignal, fetch?: typeof globalThis.fetch, controlTools = false, onContinuity?: (supported: boolean) => void): Promise<MeshProtocolVersion> {
  const versions = meshRouteSupportedProtocolVersions(worker.route);
  if (versions.length === 0) {
    throw new DomainError("mesh_execution_protocol_mismatch", "The Mesh route has no supported generation.");
  }
  const nonce = crypto.randomUUID();
  const controller = new AbortController();
  const abort = (): void => controller.abort(signal?.reason);
  if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    await refreshWorkerTlsPin(worker, controller.signal);
    const response = await requestMeshPeer(worker.route, "api/mesh/internal/protocol", {
      method: "GET", signal: controller.signal, fetch,
      headers: {
        [MESH_PROTOCOL_VERSIONS_HEADER]: serializeMeshProtocolVersions(versions), "x-clanky-mesh-request-id": nonce,
        ...(controlTools ? { "x-clanky-mesh-control-tools": String(MESH_EXECUTION_CONTROL_VERSION) } : {}),
        ...(onContinuity ? { "x-clanky-mesh-continuity": "1" } : {}),
        [MESH_ENCRYPTION_KEY_HEADER]: "1",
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
    if (descriptor.protocolVersion !== selected || descriptor.nodeId !== worker.workerNodeId
      || descriptor.requestNonce !== nonce || descriptor.fingerprint !== worker.workerFingerprint
      || selected !== negotiateMeshProtocolVersion(versions, descriptor.supportedProtocolVersions)
      || !verifyMeshPayloadSignature(meshWorkerGenerationSigningPayload(unsigned), signature, worker.workerPublicKey)
    ) throw new DomainError("mesh_execution_protocol_mismatch", "The worker generation descriptor is invalid.");
    if (selected === MESH_PROTOCOL_VERSION && (
      descriptor.controlTools !== MESH_EXECUTION_CONTROL_VERSION
      || descriptor.continuity !== 1
      || !descriptor.encryptionPublicKey
    )) {
      throw new DomainError("mesh_execution_protocol_mismatch", "The worker is missing required Mesh v8 capabilities.");
    }
    if (controlTools && descriptor.controlTools !== MESH_EXECUTION_CONTROL_VERSION) {
      throw new DomainError("control_unavailable", "Update the Mesh peers to support lease-owned Clanky control.");
    }
    if (descriptor.encryptionPublicKey && descriptor.encryptionPublicKey !== worker.workerEncryptionPublicKey) {
      if (getMeshEncryptionKeyAlgorithm(worker.workerEncryptionPublicKey) !== "rsa"
        || getMeshEncryptionKeyAlgorithm(descriptor.encryptionPublicKey) !== "p256"
        || !migrateWorkerEncryptionKey(worker, descriptor.encryptionPublicKey)) {
        throw new DomainError("mesh_peer_not_trusted", "The worker encryption identity does not match its registration.");
      }
      worker.workerEncryptionPublicKey = descriptor.encryptionPublicKey;
    }
    onContinuity?.(descriptor.continuity === 1);
    await updateWorkerNegotiatedProtocolVersion({
      workerNodeId: worker.workerNodeId,
      localUserId: worker.localUserId,
      negotiatedProtocolVersion: descriptor.protocolVersion,
      preferredProtocolVersion: descriptor.preferredProtocolVersion,
      supportedProtocolVersions: descriptor.supportedProtocolVersions,
      binaryVersion: descriptor.binaryVersion,
    });
    return descriptor.protocolVersion;
  } catch (error) {
    if (signal?.aborted) {
      throw new DomainError("mesh_execution_aborted", "Worker generation discovery was aborted.", { cause: error });
    }
    if (controller.signal.aborted) {
      throw new DomainError("mesh_execution_unreachable", "Worker generation discovery timed out after 10 seconds.", { cause: error });
    }
    if (error instanceof DomainError) throw error;
    throw new DomainError("mesh_execution_unreachable", `Worker generation discovery could not complete. ${describeMeshTransportFailure(error)}`, { cause: error });
  } finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); }
}

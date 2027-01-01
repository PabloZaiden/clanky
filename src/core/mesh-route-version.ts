/**
 * One route generation, constrained by every participating hop.
 */
import type { MeshPeerRoute, MeshRouteSecurity, MeshWorkerRegistration } from "@/shared/mesh";
import {
  MESH_SUPPORTED_PROTOCOL_VERSIONS,
  meshTransportProtocolVersions,
  isSupportedMeshProtocolVersion,
  negotiateMeshProtocolVersion,
  type MeshProtocolVersion,
} from "@/shared/mesh-protocol";
import { listControllerRelayPairings } from "../persistence/controller-relay-pairing";
import { DomainError } from "../domain/domain-error";

export async function meshRouteSupportedProtocolVersions(route: MeshPeerRoute): Promise<readonly MeshProtocolVersion[]> {
  if (route.kind === "direct") return meshTransportProtocolVersions(route.endpoint);
  const relay = (await listControllerRelayPairings()).find((pairing) => pairing.relayUrl === route.relayUrl && pairing.relayFingerprint === route.relayFingerprint);
  const relayVersion = relay?.relayNegotiatedProtocolVersion;
  if (
    !isSupportedMeshProtocolVersion(relayVersion)
    || !relay?.relaySupportedProtocolVersions.includes(relayVersion)
  ) {
    throw new DomainError("mesh_execution_protocol_mismatch", "The Mesh relay hop has no negotiated generation.");
  }
  return meshTransportProtocolVersions(route.relayUrl);
}

export async function meshWorkerRouteVersion(worker: MeshWorkerRegistration): Promise<MeshProtocolVersion> {
  const version = negotiateMeshProtocolVersion(
    await meshRouteSupportedProtocolVersions(worker.route),
    worker.workerSupportedProtocolVersions ?? [],
  );
  if (!version) throw new DomainError("mesh_execution_protocol_mismatch", "The Mesh route has no mutually supported generation.");
  return version;
}

export type UndeliverableWorkerRevocationReason =
  | "unsupported_worker_protocol"
  | "unsupported_transport"
  | "relay_pairing_removed";

/**
 * Classifies pending worker revocations that can never be delivered by this
 * controller, while treating paired relays whose generation has not yet been
 * negotiated during startup as transient.
 */
export async function findUndeliverableWorkerRevocationReason(
  worker: MeshWorkerRegistration,
): Promise<UndeliverableWorkerRevocationReason | null> {
  if (!negotiateMeshProtocolVersion(MESH_SUPPORTED_PROTOCOL_VERSIONS, worker.workerSupportedProtocolVersions ?? [])) {
    return "unsupported_worker_protocol";
  }
  const endpoint = worker.route.kind === "direct" ? worker.route.endpoint : worker.route.relayUrl;
  if (meshTransportProtocolVersions(endpoint).length === 0) {
    return "unsupported_transport";
  }
  const route = worker.route;
  if (route.kind === "relay") {
    const pairing = (await listControllerRelayPairings()).find(
      (candidate) =>
        candidate.relayUrl === route.relayUrl
        && candidate.relayFingerprint === route.relayFingerprint,
    );
    if (!pairing) {
      return "relay_pairing_removed";
    }
  }
  return null;
}

export async function meshWorkerRouteSecurity(worker: MeshWorkerRegistration): Promise<MeshRouteSecurity> {
  const unavailable = (fallbackReason: MeshRouteSecurity["fallbackReason"]): MeshRouteSecurity => ({
    protocolVersion: null, payloadProtection: "unavailable", fallbackReason,
  });
  if (worker.grantStatus !== "active") return unavailable("revoked");
  const endpoint = worker.route.kind === "direct" ? worker.route.endpoint : worker.route.relayUrl;
  if (meshTransportProtocolVersions(endpoint).length === 0) return unavailable("tls-unavailable");
  let versions: readonly MeshProtocolVersion[];
  try {
    versions = await meshRouteSupportedProtocolVersions(worker.route);
  } catch (error) {
    if (!(error instanceof DomainError) || error.code !== "mesh_execution_protocol_mismatch") throw error;
    return unavailable("protocol-unavailable");
  }
  const protocolVersion = negotiateMeshProtocolVersion(versions, worker.workerSupportedProtocolVersions ?? []);
  if (!protocolVersion) return unavailable("protocol-unavailable");
  return { protocolVersion, payloadProtection: "trusted-tls", fallbackReason: null };
}

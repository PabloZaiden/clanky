import { X509Certificate } from "node:crypto";
import { createLogger } from "@pablozaiden/webapp/server";
import type { MeshControllerGrant, MeshPeerRoute, MeshWorkerRegistration } from "@/shared/mesh";
import { DomainError } from "../domain/domain-error";
import { assertSelfSignedTlsCertificate, getTlsCertificateFingerprint } from "../lib/tls-certificate";
import { isP256Key } from "../lib/p256";
import {
  MESH_TLS_ROTATION_PATH, MeshTlsRotationSchema, readTlsPeerCertificate, verifyMeshTlsRotation,
} from "../lib/mesh-tls-rotation";
import {
  migrateControllerTlsPin, migratePendingWorkerRevocationTlsPin, migrateWorkerTlsPin, type PendingWorkerRevocation,
} from "../persistence/mesh";
import { verifyMeshPayloadSignature } from "../persistence/mesh-node-identity";
import { readMeshControlResponseJson } from "./mesh-control-client";
import { createMeshTlsFetch } from "./mesh-peer-transport";
import { assertMeshEndpointAllowed } from "./mesh-transport-config";

const log = createLogger("core:mesh-tls-rotation");

function isProbeConnectionFailure(error: unknown): boolean {
  return error instanceof Error && "code" in error && [
    "ConnectionRefused", "ConnectionClosed", "ECONNREFUSED", "ECONNRESET", "ECONNABORTED",
    "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH",
    "mesh_control_response_unreachable",
  ].includes(String(error.code));
}

async function refreshTlsPin(
  route: MeshPeerRoute | null,
  peer: { nodeId: string; publicKey: string },
  save: (previous: string, certificate: string, fingerprint: string) => Promise<boolean>,
  callerSignal?: AbortSignal,
): Promise<void> {
  if (route?.kind !== "direct" || route.tlsTrust !== "pinned" || !route.tlsCertificate || !route.tlsFingerprint) return;
  const certificate = route.tlsCertificate;
  const fingerprint = route.tlsFingerprint;
  const deadline = AbortSignal.timeout(5000);
  try {
    const previous = new X509Certificate(certificate);
    if (previous.publicKey.asymmetricKeyType !== "rsa") return;
    const endpoint = assertMeshEndpointAllowed(route.endpoint, "https");
    const hostname = endpoint.hostname.replace(/^\[|\]$/g, "");
    assertSelfSignedTlsCertificate(certificate, hostname, fingerprint);
    const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
    // This first connection only reads the public certificate, not HTTP or credentials.
    const candidate = await readTlsPeerCertificate(endpoint, signal);
    if (candidate.raw.equals(previous.raw)) return;
    if (!isP256Key(candidate.publicKey)) throw new Error("The new Mesh TLS certificate is not P-256.");
    const candidatePem = candidate.toString();
    const candidateFingerprint = getTlsCertificateFingerprint(candidatePem);
    assertSelfSignedTlsCertificate(candidatePem, hostname, candidateFingerprint);
    await readTlsPeerCertificate(endpoint, signal, { certificate: candidatePem });
    const response = await createMeshTlsFetch(endpoint.origin, candidatePem)(new URL(MESH_TLS_ROTATION_PATH, endpoint), {
      signal, credentials: "omit", keepalive: false,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`The Mesh TLS rotation proof was not available (HTTP ${response.status}).`);
    }
    const proof = MeshTlsRotationSchema.parse(await readMeshControlResponseJson(response, { signal, maxBytes: 8192 }));
    verifyMeshTlsRotation(proof, { ...peer, endpoint, certificate, fingerprint }, candidate, verifyMeshPayloadSignature);
    signal.throwIfAborted();
    if (!(await save(fingerprint, candidatePem, candidateFingerprint))) {
      throw new Error("The active Mesh registration no longer matches the certificate being rotated.");
    }
    route.tlsCertificate = candidatePem;
    route.tlsFingerprint = candidateFingerprint;
    log.info("Rotated a trusted Mesh TLS certificate to P-256", { nodeId: peer.nodeId });
  } catch (error) {
    callerSignal?.throwIfAborted();
    if (deadline.aborted || isProbeConnectionFailure(error)) {
      throw new DomainError("mesh_execution_unreachable", "The Mesh peer was unreachable during the TLS rotation probe.", { cause: error });
    }
    throw new DomainError("mesh_peer_tls_rotation_failed", "The pinned Mesh TLS certificate could not be verified for rotation.", { cause: error });
  }
}

export async function refreshPendingWorkerRevocationTlsPin(notice: PendingWorkerRevocation, signal?: AbortSignal): Promise<void> {
  const worker = notice.registration;
  await refreshTlsPin(worker.route, { nodeId: worker.workerNodeId, publicKey: worker.workerPublicKey },
    (previous, certificate, fingerprint) => migratePendingWorkerRevocationTlsPin(notice, previous, certificate, fingerprint),
    signal);
}

export async function refreshWorkerTlsPin(worker: MeshWorkerRegistration, signal?: AbortSignal): Promise<void> {
  if (worker.grantStatus !== "active") return;
  await refreshTlsPin(worker.route, { nodeId: worker.workerNodeId, publicKey: worker.workerPublicKey },
    async (previous, certificate, fingerprint) => {
      if (!(await migrateWorkerTlsPin(worker, previous, certificate, fingerprint))) return false;
      worker.workerTlsCertificate = certificate;
      worker.workerTlsFingerprint = fingerprint;
      return true;
    }, signal);
}

export async function refreshControllerTlsPin(grant: MeshControllerGrant, signal?: AbortSignal): Promise<void> {
  const route = grant.controllerRoute;
  if (grant.grantStatus !== "active" || route?.kind !== "direct") return;
  await refreshTlsPin(route, { nodeId: grant.controllerNodeId, publicKey: grant.controllerPublicKey },
    (previous, certificate, fingerprint) => migrateControllerTlsPin(grant, route.endpoint, previous, certificate, fingerprint),
    signal);
}

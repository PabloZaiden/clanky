/**
 * Durable TLS identity for a Mesh worker.
 *
 * The certificate is public and is sent during enrollment. The private key
 * remains in the worker database and is only loaded by the worker
 * server.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  X509Certificate as NodeX509Certificate,
} from "node:crypto";
import { isIP } from "node:net";
import { createSelfSignedTlsIdentity } from "../lib/self-signed-tls";
import { isP384Key } from "../lib/key-algorithms";
import { createMeshTlsRotation, MeshTlsRotationSchema, type MeshTlsRotation } from "../lib/mesh-tls-rotation";
import { assertSelfSignedTlsCertificate } from "../lib/tls-certificate";
import { DomainError } from "../domain/domain-error";
import { assertMeshEndpointAllowed } from "../core/mesh-transport-config";
import { signMeshPayload, signMeshPayloadLegacy } from "./mesh-node-identity";
import { readMeshTlsIdentity, writeMeshTlsIdentity } from "./mesh-tls-store";

const WORKER_TLS_IDENTITY_VERSION = 1;
const WORKER_TLS_VALIDITY_MS = 10 * 365 * 24 * 60 * 60 * 1000;
const WORKER_TLS_NOT_BEFORE_SKEW_MS = 7 * 24 * 60 * 60 * 1000;

export interface MeshWorkerTlsIdentity {
  endpoint: string;
  certificate: string;
  privateKey: string;
  fingerprint: string;
  createdAt: string;
  rotation?: MeshTlsRotation;
}

interface StoredMeshWorkerTlsIdentity extends MeshWorkerTlsIdentity {
  version: number;
}

let tlsIdentityMutationTail: Promise<void> = Promise.resolve();

async function withTlsIdentityMutation<T>(operation: () => Promise<T>): Promise<T> {
  const previousMutation = tlsIdentityMutationTail;
  let releaseMutation: () => void = () => {};
  tlsIdentityMutationTail = new Promise<void>((resolve) => {
    releaseMutation = resolve;
  });
  await previousMutation;
  try {
    return await operation();
  } finally {
    releaseMutation();
  }
}

export function getMeshWorkerTlsFingerprint(certificate: string): string {
  try {
    const parsed = new NodeX509Certificate(certificate);
    return `sha256:${createHash("sha256").update(parsed.raw).digest("hex")}`;
  } catch (error) {
    throw new DomainError(
      "mesh_worker_tls_certificate_invalid",
      "The stored Mesh worker TLS certificate is invalid.",
      { cause: error },
    );
  }
}

function endpointHostname(endpoint: string): string {
  const parsed = assertMeshEndpointAllowed(endpoint, "https");
  return parsed.hostname.replace(/^\[|\]$/g, "");
}

export function assertMeshWorkerTlsCertificate(
  certificate: string,
  endpoint: string,
  expectedFingerprint?: string,
): string {
  let parsedCertificate: NodeX509Certificate;
  try {
    parsedCertificate = new NodeX509Certificate(certificate);
  } catch (error) {
    throw new DomainError(
      "mesh_worker_tls_certificate_invalid",
      "The Mesh worker TLS certificate is invalid.",
      { cause: error },
    );
  }
  try {
    assertSelfSignedTlsCertificate(certificate, endpointHostname(endpoint), expectedFingerprint);
    if (!parsedCertificate.verify(parsedCertificate.publicKey)) {
      throw new Error("certificate is not self-signed");
    }
    const hostname = endpointHostname(endpoint);
    const matchesEndpoint = isIP(hostname) > 0
      ? parsedCertificate.checkIP(hostname)
      : parsedCertificate.checkHost(hostname);
    if (!matchesEndpoint) {
      throw new Error(`certificate does not cover ${hostname}`);
    }
  } catch (error) {
    throw new DomainError(
      "mesh_worker_tls_certificate_invalid",
      "The Mesh worker TLS certificate does not match its endpoint.",
      { cause: error },
    );
  }
  const fingerprint = getMeshWorkerTlsFingerprint(certificate);
  if (expectedFingerprint !== undefined && fingerprint !== expectedFingerprint) {
    throw new DomainError(
      "mesh_worker_tls_certificate_invalid",
      "The Mesh worker TLS certificate fingerprint does not match the certificate.",
    );
  }
  return fingerprint;
}

function validateTlsIdentity(identity: StoredMeshWorkerTlsIdentity): StoredMeshWorkerTlsIdentity {
  if (
    identity.version !== WORKER_TLS_IDENTITY_VERSION
    || typeof identity.endpoint !== "string"
    || typeof identity.certificate !== "string"
    || typeof identity.privateKey !== "string"
    || typeof identity.fingerprint !== "string"
    || typeof identity.createdAt !== "string"
    || identity.rotation !== undefined && !MeshTlsRotationSchema.safeParse(identity.rotation).success
  ) {
    throw new DomainError(
      "mesh_worker_tls_identity_invalid",
      "The stored Mesh worker TLS identity has an invalid shape.",
    );
  }
  let parsedCertificate: NodeX509Certificate;
  try {
    parsedCertificate = new NodeX509Certificate(identity.certificate);
  } catch (error) {
    throw new DomainError(
      "mesh_worker_tls_certificate_invalid",
      "The stored Mesh worker TLS certificate is invalid.",
      { cause: error },
    );
  }
  assertMeshWorkerTlsCertificate(
    identity.certificate,
    identity.endpoint,
    identity.fingerprint,
  );
  try {
    // Parsing the key here makes startup fail before Bun.serve receives a
    // malformed identity.
    const privateKey = createPrivateKey(identity.privateKey);
    const privatePublicKey = createPublicKey(privateKey).export({
      format: "der",
      type: "spki",
    });
    const certificatePublicKey = parsedCertificate.publicKey.export({
      format: "der",
      type: "spki",
    });
    if (!Buffer.from(privatePublicKey).equals(Buffer.from(certificatePublicKey))) {
      throw new Error("private key does not match certificate");
    }
  } catch (error) {
    if (error instanceof DomainError) {
      throw error;
    }
    throw new DomainError(
      "mesh_worker_tls_private_key_invalid",
      "The stored Mesh worker TLS private key is invalid or does not match the certificate.",
      { cause: error },
    );
  }
  if (!identity.privateKey.includes("BEGIN PRIVATE KEY")) {
    throw new DomainError(
      "mesh_worker_tls_private_key_invalid",
      "The stored Mesh worker TLS private key is invalid.",
    );
  }
  return identity;
}

async function readStoredTlsIdentity(): Promise<StoredMeshWorkerTlsIdentity | null> {
  const document = await readMeshTlsIdentity("worker");
  if (document === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(document);
  } catch (error) {
    throw new DomainError(
      "mesh_worker_tls_identity_invalid",
      "The stored Mesh worker TLS identity is not valid JSON.",
      { cause: error },
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new DomainError(
      "mesh_worker_tls_identity_invalid",
      "The stored Mesh worker TLS identity has an invalid shape.",
    );
  }
  return validateTlsIdentity(parsed as StoredMeshWorkerTlsIdentity);
}

async function createTlsIdentity(endpoint: string): Promise<StoredMeshWorkerTlsIdentity> {
  const hostname = endpointHostname(endpoint);
  const now = new Date();
  const identity = await createSelfSignedTlsIdentity({
    name: "CN=Clanky Mesh Worker",
    hostnames: [hostname],
    notBefore: new Date(now.getTime() - WORKER_TLS_NOT_BEFORE_SKEW_MS),
    notAfter: new Date(now.getTime() + WORKER_TLS_VALIDITY_MS),
  });
  return {
    version: WORKER_TLS_IDENTITY_VERSION,
    endpoint,
    ...identity,
    fingerprint: getMeshWorkerTlsFingerprint(identity.certificate),
    createdAt: now.toISOString(),
  };
}

/**
 * Load or create the worker certificate. A hostname change requires explicit
 * rotation so already-enrolled controllers never silently lose their pin.
 */
export async function ensureMeshWorkerTlsIdentity(
  endpoint: string,
  nodeId: string,
  options: { rotate?: boolean } = {},
): Promise<MeshWorkerTlsIdentity> {
  return await withTlsIdentityMutation(async () => {
    const normalizedEndpoint = assertMeshEndpointAllowed(endpoint, "https").origin;
    const existing = options.rotate ? null : await readStoredTlsIdentity();
    if (existing) {
      if (endpointHostname(existing.endpoint) !== endpointHostname(normalizedEndpoint)) {
        throw new DomainError(
          "mesh_worker_tls_endpoint_changed",
          "The Mesh worker endpoint hostname changed; rotate the worker TLS identity before restarting.",
        );
      }
      if (isP384Key(new NodeX509Certificate(existing.certificate).publicKey)) return existing;
    }
    const created = await createTlsIdentity(normalizedEndpoint);
    if (existing) {
      created.rotation = await createMeshTlsRotation(
        existing,
        created,
        normalizedEndpoint,
        nodeId,
        signMeshPayload,
        signMeshPayloadLegacy,
      );
    }
    await writeMeshTlsIdentity("worker", JSON.stringify(created), Boolean(existing || options.rotate));
    return created;
  });
}

export async function getMeshWorkerTlsIdentity(): Promise<MeshWorkerTlsIdentity | null> {
  return readStoredTlsIdentity();
}

export function getMeshWorkerServerTls(
  identity: MeshWorkerTlsIdentity,
): Bun.TLSOptions {
  return {
    cert: identity.certificate,
    key: identity.privateKey,
  };
}

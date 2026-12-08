import { createPrivateKey, createPublicKey, sign, verify, X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import { checkServerIdentity, connect } from "node:tls";
import { z } from "zod";
import { getSigningKeyAlgorithm, getTlsKeyAlgorithm, isP384Key } from "./key-algorithms";
import { assertSelfSignedTlsCertificate } from "./tls-certificate";

export const MESH_TLS_ROTATION_PATH = "/api/mesh/internal/tls-rotation";

const FingerprintSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const SignatureSchema = z.string().min(1).max(2048).regex(/^[A-Za-z0-9_-]+$/);
export const MeshTlsRotationSchema = z.object({
  version: z.literal(1),
  nodeId: z.uuid(),
  endpoint: z.string().max(2048),
  previousFingerprint: FingerprintSchema,
  nextFingerprint: FingerprintSchema,
  issuedAt: z.int(),
  expiresAt: z.int(),
  tlsSignature: SignatureSchema,
  meshSignature: SignatureSchema,
  legacyMeshSignature: SignatureSchema.optional(),
}).strict();
export type MeshTlsRotation = z.infer<typeof MeshTlsRotationSchema>;

type RotationPayload = Omit<MeshTlsRotation, "tlsSignature" | "meshSignature" | "legacyMeshSignature">;
type TlsKeyPair = { certificate: string; privateKey: string };

function isSupportedPreviousTlsAlgorithm(key: ReturnType<typeof createPublicKey>): boolean {
  try {
    const alg = getTlsKeyAlgorithm(key);
    return alg === "rsa" || alg === "p256";
  } catch {
    return false;
  }
}

function isSupportedMeshSigningKey(publicKey: string): boolean {
  try {
    const alg = getSigningKeyAlgorithm(publicKey);
    return alg === "ed25519" || alg === "p384";
  } catch {
    return false;
  }
}

function signingPayload(proof: RotationPayload): string {
  return JSON.stringify(["clanky-mesh-tls-rotation-v1", proof.nodeId, proof.endpoint,
    proof.previousFingerprint, proof.nextFingerprint, proof.issuedAt, proof.expiresAt]);
}

function hostname(endpoint: URL): string {
  return endpoint.hostname.replace(/^\[|\]$/g, "");
}

export function readTlsPeerCertificate(
  endpoint: URL,
  signal: AbortSignal,
  options: { certificate?: string; host?: string; port?: number } = {},
): Promise<X509Certificate> {
  const name = hostname(endpoint);
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const socket = connect({
      host: options.host ?? name,
      port: options.port ?? Number(endpoint.port || "443"),
      ...(isIP(name) ? {} : { servername: name }),
      ca: options.certificate,
      rejectUnauthorized: options.certificate !== undefined,
      checkServerIdentity: (_server, peer) => checkServerIdentity(name, peer),
    });
    const abort = (): void => finish(undefined, signal.reason);
    function finish(certificate?: X509Certificate, error?: unknown): void {
      signal.removeEventListener("abort", abort);
      socket.destroy();
      if (certificate) resolve(certificate);
      else reject(error);
    }
    socket.once("error", (error) => finish(undefined, error));
    socket.once("close", () => finish(undefined, new Error("The TLS handshake closed before authenticating the certificate.")));
    socket.once("secureConnect", () => {
      try {
        const peer = socket.getPeerCertificate();
        if (!peer.raw) throw new Error("The TLS peer did not present a certificate.");
        const certificate = new X509Certificate(peer.raw);
        if (options.certificate && (!socket.authorized
          || !certificate.raw.equals(new X509Certificate(options.certificate).raw))) {
          throw new Error("The TLS peer did not authenticate the expected certificate.");
        }
        finish(certificate);
      } catch (error) {
        finish(undefined, error);
      }
    });
    signal.addEventListener("abort", abort, { once: true });
  });
}

export async function createMeshTlsRotation(
  previous: TlsKeyPair,
  next: TlsKeyPair,
  endpoint: string,
  nodeId: string,
  signMeshPayload: (payload: string) => Promise<string>,
  signLegacyMeshPayload?: (payload: string) => Promise<string | null>,
): Promise<MeshTlsRotation> {
  const url = new URL(endpoint);
  const previousFingerprint = assertSelfSignedTlsCertificate(previous.certificate, hostname(url));
  const nextFingerprint = assertSelfSignedTlsCertificate(next.certificate, hostname(url));
  const previousCertificate = new X509Certificate(previous.certificate);
  const nextCertificate = new X509Certificate(next.certificate);
  if (!isSupportedPreviousTlsAlgorithm(previousCertificate.publicKey) || !isP384Key(nextCertificate.publicKey)) {
    throw new Error("Only migration from an RSA or P-256 TLS certificate to P-384 is supported.");
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert: next.certificate, key: next.privateKey },
    fetch: () => new Response(null, { status: 404 }),
  });
  try {
    await readTlsPeerCertificate(url, AbortSignal.timeout(5000), {
      host: server.hostname, port: server.port, certificate: next.certificate,
    });
  } finally {
    await server.stop(true);
  }
  const unsigned: RotationPayload = {
    version: 1, nodeId, endpoint: url.origin, previousFingerprint, nextFingerprint,
    issuedAt: Date.now(),
    expiresAt: Math.min(Date.parse(previousCertificate.validTo), Date.parse(nextCertificate.validTo)),
  };
  const payload = signingPayload(unsigned);
  const legacyMeshSignature = signLegacyMeshPayload ? await signLegacyMeshPayload(payload) : null;
  return MeshTlsRotationSchema.parse({
    ...unsigned,
    tlsSignature: sign("sha256", Buffer.from(payload), createPrivateKey(previous.privateKey)).toString("base64url"),
    meshSignature: await signMeshPayload(payload),
    ...(legacyMeshSignature ? { legacyMeshSignature } : {}),
  });
}

export function verifyMeshTlsRotation(
  proof: MeshTlsRotation,
  peer: { nodeId: string; publicKey: string; endpoint: URL; certificate: string; fingerprint: string },
  candidate: X509Certificate,
  verifyMeshPayloadSignature: (payload: string, signature: string, publicKey: string) => boolean,
): void {
  const name = hostname(peer.endpoint);
  const previous = new X509Certificate(peer.certificate);
  assertSelfSignedTlsCertificate(peer.certificate, name, peer.fingerprint);
  assertSelfSignedTlsCertificate(candidate.toString(), name, proof.nextFingerprint);
  const now = Date.now();
  const payload = signingPayload(proof);
  const meshVerified = verifyMeshPayloadSignature(payload, proof.meshSignature, peer.publicKey)
    || (proof.legacyMeshSignature !== undefined
      && verifyMeshPayloadSignature(payload, proof.legacyMeshSignature, peer.publicKey));
  if (proof.nodeId !== peer.nodeId || proof.endpoint !== peer.endpoint.origin
    || proof.previousFingerprint !== peer.fingerprint
    || !isSupportedPreviousTlsAlgorithm(previous.publicKey) || !isP384Key(candidate.publicKey)
    || !isSupportedMeshSigningKey(peer.publicKey)
    || proof.issuedAt > now + 5 * 60_000 || proof.expiresAt <= Math.max(now, proof.issuedAt)
    || proof.issuedAt < Math.max(Date.parse(previous.validFrom), Date.parse(candidate.validFrom))
    || proof.expiresAt > Math.min(Date.parse(previous.validTo), Date.parse(candidate.validTo))
    || !verify("sha256", Buffer.from(payload), previous.publicKey, Buffer.from(proof.tlsSignature, "base64url"))
    || !meshVerified) {
    throw new Error("The certificate rotation does not match the previously trusted Mesh identity.");
  }
}

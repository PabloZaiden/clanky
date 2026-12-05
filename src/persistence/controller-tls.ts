import { z } from "zod";
import {
  assertSelfSignedTlsCertificate,
  assertTlsPrivateKey,
  getTlsCertificateFingerprint,
} from "../lib/tls-certificate";
import { createSelfSignedTlsIdentity } from "../lib/self-signed-tls";
import { MeshTlsRotationSchema } from "../lib/mesh-tls-rotation";
import { DomainError } from "../domain/domain-error";
import { readMeshTlsIdentity, writeMeshTlsIdentity } from "./mesh-tls-store";
import type { SqlExecutor } from "./sql-connection";

const identitySchema = z.object({
  version: z.literal(1),
  endpoint: z.url(),
  certificate: z.string().max(32 * 1024),
  privateKey: z.string().max(32 * 1024),
  fingerprint: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  createdAt: z.iso.datetime(),
  rotation: MeshTlsRotationSchema.optional(),
});

export type ControllerTlsIdentity = z.infer<typeof identitySchema>;

export function validateControllerTlsIdentity(identity: ControllerTlsIdentity): void {
  const endpoint = new URL(identity.endpoint);
  if (endpoint.protocol !== "https:" || endpoint.origin !== identity.endpoint) {
    throw new DomainError("controller_tls_identity_invalid", "The controller TLS endpoint is invalid.");
  }
  try {
    assertSelfSignedTlsCertificate(identity.certificate, endpoint.hostname, identity.fingerprint);
    assertTlsPrivateKey(identity.certificate, identity.privateKey);
  } catch (error) {
    throw new DomainError("controller_tls_identity_invalid", "The controller TLS identity is invalid or expired.", { cause: error });
  }
}

export async function readControllerTlsIdentity(dataDir?: string): Promise<ControllerTlsIdentity | null> {
  const document = await readMeshTlsIdentity("controller", dataDir);
  if (document === null) return null;
  let identity: ControllerTlsIdentity;
  try {
    identity = identitySchema.parse(JSON.parse(document));
  } catch (error) {
    throw new DomainError("controller_tls_identity_invalid", "The stored controller TLS identity is malformed.", { cause: error });
  }
  validateControllerTlsIdentity(identity);
  return identity;
}

export async function createControllerTlsIdentity(endpoint: string): Promise<ControllerTlsIdentity> {
  const now = new Date();
  const keys = await createSelfSignedTlsIdentity({
    name: "CN=Clanky Controller",
    hostnames: [...new Set([new URL(endpoint).hostname.replace(/^\[|\]$/g, ""), "localhost", "127.0.0.1", "::1"])],
    notBefore: new Date(now.getTime() - 5 * 60 * 1000),
    notAfter: new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000),
  });
  return {
    version: 1,
    endpoint,
    ...keys,
    fingerprint: getTlsCertificateFingerprint(keys.certificate),
    createdAt: now.toISOString(),
  };
}

export async function writeControllerTlsIdentity(
  identity: ControllerTlsIdentity,
  options: { replace: boolean },
  db?: SqlExecutor,
): Promise<void> {
  validateControllerTlsIdentity(identity);
  await writeMeshTlsIdentity("controller", JSON.stringify(identity), options.replace, db);
}

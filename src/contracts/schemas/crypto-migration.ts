import { z } from "zod";

export const SigningKeyAlgorithmSchema = z.enum(["p384", "ed25519"]);
export const EncryptionKeyAlgorithmSchema = z.enum(["p384", "p256", "rsa"]);
export const TlsKeyAlgorithmSchema = z.enum(["p384", "p256", "rsa"]);

export type SigningKeyAlgorithm = z.infer<typeof SigningKeyAlgorithmSchema>;
export type EncryptionKeyAlgorithm = z.infer<typeof EncryptionKeyAlgorithmSchema>;
export type TlsKeyAlgorithm = z.infer<typeof TlsKeyAlgorithmSchema>;

export const SigningKeyMigrationScopeSchema = z.enum([
  "mesh-node",
  "mesh-relay",
  "collaboration-client",
]);

const FingerprintSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const SignatureSchema = z.string().min(1).max(2048).regex(/^[A-Za-z0-9_-]+$/);

export const SigningKeyMigrationProofSchema = z.object({
  version: z.literal(1),
  scope: SigningKeyMigrationScopeSchema,
  nodeId: z.string().min(1).max(200),
  previousPublicKey: z.string().min(1).max(4096),
  previousFingerprint: FingerprintSchema,
  nextPublicKey: z.string().min(1).max(4096),
  nextFingerprint: FingerprintSchema,
  issuedAt: z.int(),
  previousSignature: SignatureSchema,
  nextSignature: SignatureSchema,
}).strict();

export type SigningKeyMigrationProof = z.infer<typeof SigningKeyMigrationProofSchema>;
export type SigningKeyMigrationScope = z.infer<typeof SigningKeyMigrationScopeSchema>;

export function signingKeyMigrationPayload(input: {
  scope: SigningKeyMigrationScope;
  nodeId: string;
  previousFingerprint: string;
  nextFingerprint: string;
  issuedAt: number;
}): string {
  return JSON.stringify([
    "clanky-signing-key-migration-v1",
    input.scope,
    input.nodeId,
    input.previousFingerprint,
    input.nextFingerprint,
    input.issuedAt,
  ]);
}

export const MeshPeerMigrationItemSchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  kind: z.enum(["worker", "workspace-worker", "controller", "relay", "collaboration-guest"]),
  peerSigningAlgorithm: SigningKeyAlgorithmSchema,
  peerEncryptionAlgorithm: EncryptionKeyAlgorithmSchema.nullable().optional(),
  peerTlsAlgorithm: TlsKeyAlgorithmSchema.nullable().optional(),
  localKeyConfirmed: z.boolean(),
  protocolVersion: z.number().int().nullable().optional(),
  migrated: z.boolean(),
});

export const MeshCryptoMigrationStatusSchema = z.object({
  targetAlgorithm: z.literal("p384"),
  role: z.enum(["controller", "worker"]),
  complete: z.boolean(),
  localSigning: z.object({
    primaryAlgorithm: SigningKeyAlgorithmSchema,
    primaryFingerprint: z.string(),
    legacyKeyRetained: z.boolean(),
    legacyFingerprint: z.string().nullable(),
  }),
  localEncryption: z.object({
    algorithm: EncryptionKeyAlgorithmSchema,
    legacyKeyRetained: z.boolean(),
  }),
  localTls: z.object({
    configured: z.boolean(),
    algorithm: TlsKeyAlgorithmSchema.nullable(),
    hasPendingRotationProof: z.boolean(),
  }),
  deviceAuthJwt: z.object({
    activeAlgorithm: z.string().nullable(),
    retiredKeyCount: z.number().int().min(0),
    migrated: z.boolean(),
  }).nullable(),
  peers: z.object({
    totalActive: z.number().int().min(0),
    migrated: z.number().int().min(0),
    pending: z.number().int().min(0),
    pendingRevocations: z.number().int().min(0),
    pendingCollaborationInvitations: z.number().int().min(0),
    pendingEnrollmentTokens: z.number().int().min(0),
    items: z.array(MeshPeerMigrationItemSchema),
  }),
});

export type MeshPeerMigrationItem = z.infer<typeof MeshPeerMigrationItemSchema>;
export type MeshCryptoMigrationStatus = z.infer<typeof MeshCryptoMigrationStatusSchema>;

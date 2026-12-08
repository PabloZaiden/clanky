/**
 * Shared asymmetric key algorithm inspection, dual-algorithm signing/verification,
 * and cross-signed migration proofs for the Ed25519/P-256 -> P-384 transition.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import {
  SigningKeyMigrationProofSchema,
  SigningKeyMigrationScopeSchema,
  type SigningKeyMigrationProof,
  type SigningKeyMigrationScope,
} from "@/contracts/schemas/crypto-migration";

export { SigningKeyMigrationProofSchema, SigningKeyMigrationScopeSchema };
export type { SigningKeyMigrationProof, SigningKeyMigrationScope };

export const TARGET_SIGNING_KEY_ALGORITHM = "p384" as const;
export const TARGET_ENCRYPTION_KEY_ALGORITHM = "p384" as const;
export const TARGET_TLS_KEY_ALGORITHM = "p384" as const;

export type SigningKeyAlgorithm = "p384" | "ed25519";
export type EncryptionKeyAlgorithm = "p384" | "p256" | "rsa";
export type TlsKeyAlgorithm = "p384" | "p256" | "rsa";

export const FINGERPRINT_REGEX = /^sha256:[a-f0-9]{64}$/;

function toPublicKeyObject(key: string | KeyObject): KeyObject {
  return typeof key === "string" ? createPublicKey(key) : key;
}

function toPrivateKeyObject(key: string | KeyObject): KeyObject {
  return typeof key === "string" ? createPrivateKey(key) : key;
}

function asPem(value: string | Buffer): string {
  return typeof value === "string" ? value : value.toString("utf8");
}

export function isP384Key(key: KeyObject): boolean {
  return key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "secp384r1";
}

export function isP256Key(key: KeyObject): boolean {
  return key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1";
}

export function isEd25519Key(key: KeyObject): boolean {
  return key.asymmetricKeyType === "ed25519";
}

export function getSigningKeyAlgorithm(key: string | KeyObject): SigningKeyAlgorithm {
  const object = toPublicKeyObject(key);
  if (isP384Key(object)) return "p384";
  if (isEd25519Key(object)) return "ed25519";
  throw new Error("Unsupported signing key algorithm.");
}

export function tryGetSigningKeyAlgorithm(key: string | KeyObject): SigningKeyAlgorithm | null {
  try {
    return getSigningKeyAlgorithm(key);
  } catch {
    return null;
  }
}

export function getEncryptionKeyAlgorithm(key: string | KeyObject): EncryptionKeyAlgorithm {
  const object = toPublicKeyObject(key);
  if (isP384Key(object)) return "p384";
  if (isP256Key(object)) return "p256";
  if (object.asymmetricKeyType === "rsa") return "rsa";
  throw new Error("Unsupported encryption key algorithm.");
}

export function tryGetEncryptionKeyAlgorithm(key: string | KeyObject): EncryptionKeyAlgorithm | null {
  try {
    return getEncryptionKeyAlgorithm(key);
  } catch {
    return null;
  }
}

export function getTlsKeyAlgorithm(key: string | KeyObject): TlsKeyAlgorithm {
  const object = toPublicKeyObject(key);
  if (isP384Key(object)) return "p384";
  if (isP256Key(object)) return "p256";
  if (object.asymmetricKeyType === "rsa") return "rsa";
  throw new Error("Unsupported TLS key algorithm.");
}

export function tryGetTlsKeyAlgorithm(key: string | KeyObject): TlsKeyAlgorithm | null {
  try {
    return getTlsKeyAlgorithm(key);
  } catch {
    return null;
  }
}

export function getSpkiDer(publicKey: string | KeyObject): Buffer {
  return toPublicKeyObject(publicKey).export({ format: "der", type: "spki" });
}

export function getSpkiFingerprint(publicKey: string | KeyObject): string {
  return `sha256:${createHash("sha256").update(getSpkiDer(publicKey)).digest("hex")}`;
}

export function assertPrivateMatchesPublicKey(privateKey: string | KeyObject, publicKey: string | KeyObject): void {
  const privateObject = toPrivateKeyObject(privateKey);
  const derivedSpki = createPublicKey(privateObject).export({ format: "der", type: "spki" });
  const expectedSpki = getSpkiDer(publicKey);
  if (!derivedSpki.equals(expectedSpki)) {
    throw new Error("Private key does not match public key.");
  }
}

export function createP384KeyPair(): { publicKey: string; privateKey: string; fingerprint: string } {
  const pair = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
  const publicKey = asPem(pair.publicKey.export({ format: "pem", type: "spki" }));
  const privateKey = asPem(pair.privateKey.export({ format: "pem", type: "pkcs8" }));
  return {
    publicKey,
    privateKey,
    fingerprint: getSpkiFingerprint(publicKey),
  };
}

export function signPayloadWithKey(payload: string | Uint8Array, privateKey: string | KeyObject): string {
  const key = toPrivateKeyObject(privateKey);
  const data = typeof payload === "string" ? Buffer.from(payload, "utf8") : Buffer.from(payload);
  if (isEd25519Key(key)) {
    return sign(null, data, key).toString("base64url");
  }
  if (isP384Key(key)) {
    // IEEE P1363 fixed 96-byte (r || s) matches WebCrypto ECDSA P-384 + SHA-384 directly.
    return sign("sha384", data, { key, dsaEncoding: "ieee-p1363" }).toString("base64url");
  }
  throw new Error("Unsupported signing private key algorithm.");
}

export function verifyPayloadSignatureWithKey(
  payload: string | Uint8Array,
  signature: string,
  publicKey: string | KeyObject,
): boolean {
  try {
    const key = toPublicKeyObject(publicKey);
    const data = typeof payload === "string" ? Buffer.from(payload, "utf8") : Buffer.from(payload);
    const signatureBytes = Buffer.from(signature, "base64url");
    if (isEd25519Key(key)) {
      if (signatureBytes.byteLength !== 64) return false;
      return verify(null, data, key, signatureBytes);
    }
    if (isP384Key(key)) {
      if (signatureBytes.byteLength !== 96) return false;
      return verify("sha384", data, { key, dsaEncoding: "ieee-p1363" }, signatureBytes);
    }
    return false;
  } catch {
    return false;
  }
}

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

export function createSigningKeyMigrationProof(input: {
  scope: SigningKeyMigrationScope;
  nodeId: string;
  previousPublicKey: string;
  previousPrivateKey: string;
  nextPublicKey: string;
  nextPrivateKey: string;
  issuedAt?: number;
}): SigningKeyMigrationProof {
  if (getSigningKeyAlgorithm(input.previousPublicKey) !== "ed25519") {
    throw new Error("Signing key migration requires an Ed25519 previous key.");
  }
  if (getSigningKeyAlgorithm(input.nextPublicKey) !== "p384") {
    throw new Error("Signing key migration requires a P-384 next key.");
  }
  assertPrivateMatchesPublicKey(input.previousPrivateKey, input.previousPublicKey);
  assertPrivateMatchesPublicKey(input.nextPrivateKey, input.nextPublicKey);

  const previousFingerprint = getSpkiFingerprint(input.previousPublicKey);
  const nextFingerprint = getSpkiFingerprint(input.nextPublicKey);
  if (previousFingerprint === nextFingerprint) {
    throw new Error("Signing key migration requires distinct previous and next keys.");
  }
  const issuedAt = input.issuedAt ?? Date.now();
  const payload = signingKeyMigrationPayload({
    scope: input.scope,
    nodeId: input.nodeId,
    previousFingerprint,
    nextFingerprint,
    issuedAt,
  });

  return SigningKeyMigrationProofSchema.parse({
    version: 1,
    scope: input.scope,
    nodeId: input.nodeId,
    previousPublicKey: input.previousPublicKey,
    previousFingerprint,
    nextPublicKey: input.nextPublicKey,
    nextFingerprint,
    issuedAt,
    previousSignature: signPayloadWithKey(payload, input.previousPrivateKey),
    nextSignature: signPayloadWithKey(payload, input.nextPrivateKey),
  });
}

export function verifySigningKeyMigrationProof(
  proof: SigningKeyMigrationProof,
  expected: {
    scope: SigningKeyMigrationScope;
    nodeId?: string;
    previousPublicKey?: string;
    previousFingerprint: string;
  },
): void {
  const parsed = SigningKeyMigrationProofSchema.parse(proof);
  if (parsed.scope !== expected.scope) {
    throw new Error("Signing key migration scope does not match.");
  }
  if (expected.nodeId !== undefined && parsed.nodeId !== expected.nodeId) {
    throw new Error("Signing key migration node ID does not match.");
  }
  if (getSigningKeyAlgorithm(parsed.previousPublicKey) !== "ed25519") {
    throw new Error("Signing key migration previous key must be Ed25519.");
  }
  if (getSigningKeyAlgorithm(parsed.nextPublicKey) !== "p384") {
    throw new Error("Signing key migration next key must be P-384.");
  }
  const computedPreviousFingerprint = getSpkiFingerprint(parsed.previousPublicKey);
  const computedNextFingerprint = getSpkiFingerprint(parsed.nextPublicKey);
  if (computedPreviousFingerprint !== parsed.previousFingerprint || parsed.previousFingerprint !== expected.previousFingerprint) {
    throw new Error("Signing key migration previous fingerprint does not match the trusted identity.");
  }
  if (expected.previousPublicKey !== undefined && !getSpkiDer(parsed.previousPublicKey).equals(getSpkiDer(expected.previousPublicKey))) {
    throw new Error("Signing key migration previous public key does not match the trusted identity.");
  }
  if (computedNextFingerprint !== parsed.nextFingerprint || parsed.nextFingerprint === parsed.previousFingerprint) {
    throw new Error("Signing key migration next key fingerprint is invalid.");
  }
  if (parsed.issuedAt > Date.now() + 5 * 60_000) {
    throw new Error("Signing key migration timestamp is too far in the future.");
  }

  const payload = signingKeyMigrationPayload({
    scope: parsed.scope,
    nodeId: parsed.nodeId,
    previousFingerprint: parsed.previousFingerprint,
    nextFingerprint: parsed.nextFingerprint,
    issuedAt: parsed.issuedAt,
  });
  if (
    !verifyPayloadSignatureWithKey(payload, parsed.previousSignature, parsed.previousPublicKey)
    || !verifyPayloadSignatureWithKey(payload, parsed.nextSignature, parsed.nextPublicKey)
  ) {
    throw new Error("Signing key migration signatures could not be verified.");
  }
}

export function isValidSigningKeyMigrationProof(
  proof: SigningKeyMigrationProof,
  expected: {
    scope: SigningKeyMigrationScope;
    nodeId?: string;
    previousPublicKey?: string;
    previousFingerprint: string;
    nextPublicKey?: string;
    nextFingerprint?: string;
  },
): boolean {
  try {
    verifySigningKeyMigrationProof(proof, {
      scope: expected.scope,
      nodeId: expected.nodeId,
      previousPublicKey: expected.previousPublicKey,
      previousFingerprint: expected.previousFingerprint,
    });
    if (expected.nextFingerprint !== undefined && proof.nextFingerprint !== expected.nextFingerprint) {
      return false;
    }
    if (
      expected.nextPublicKey !== undefined
      && !getSpkiDer(proof.nextPublicKey).equals(getSpkiDer(expected.nextPublicKey))
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

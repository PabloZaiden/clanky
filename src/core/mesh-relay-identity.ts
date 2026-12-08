/**
 * Relay-owned P-384 identity (with dual Ed25519 migration support) and
 * persisted controller trust, stored in the relay's own database.
 */

import {
  createPrivateKey,
  createPublicKey,
  type KeyObject,
} from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createLogger } from "@pablozaiden/webapp/server";
import {
  SigningKeyMigrationProofSchema,
  type SigningKeyMigrationProof,
} from "@/contracts/schemas/crypto-migration";
import {
  createP384KeyPair,
  createSigningKeyMigrationProof,
  getSigningKeyAlgorithm,
  getSpkiFingerprint,
  isEd25519Key,
  isP384Key,
  isValidSigningKeyMigrationProof,
  signPayloadWithKey,
  verifyPayloadSignatureWithKey,
  type SigningKeyAlgorithm,
} from "../lib/key-algorithms";
import {
  loadRelayControllerTrustDocument,
  loadRelayIdentityDocument,
  saveRelayControllerTrustDocument,
  saveRelayIdentityDocument,
} from "../persistence/relay-identity";

const RELAY_IDENTITY_LEGACY_VERSION = 1;
const RELAY_IDENTITY_VERSION = 2;
const RELAY_CONTROLLER_TRUST_VERSION = 1;
const RELAY_IDENTITY_FILE_NAME = "relay-identity.json";
const SHA256_FINGERPRINT_PATTERN = /^sha256:[a-f0-9]{64}$/;
const log = createLogger("core:mesh-relay-identity");

export interface MeshRelayIdentity {
  publicKey: string;
  fingerprint: string;
  createdAt: string;
}

interface StoredLegacyRelaySigning {
  publicKey: string;
  privateKey?: string;
  fingerprint: string;
  proof: SigningKeyMigrationProof;
  retiredAt?: string | null;
}

interface StoredMeshRelayIdentity extends MeshRelayIdentity {
  version: number;
  privateKey: string;
  algorithm: SigningKeyAlgorithm;
  bootstrapFingerprint?: string;
  legacy?: StoredLegacyRelaySigning;
}

export interface MeshRelaySigningIdentity extends MeshRelayIdentity {
  algorithm?: SigningKeyAlgorithm;
  bootstrapFingerprint?: string;
  legacy?: {
    publicKey: string;
    fingerprint: string;
    proof: SigningKeyMigrationProof;
    sign?(payload: string): string;
    retiredAt?: string | null;
  };
  sign(payload: string): string;
  retireLegacyKey?(): Promise<boolean>;
}

export interface PersistedRelayControllerTrust {
  version: typeof RELAY_CONTROLLER_TRUST_VERSION;
  controllerFingerprint: string;
  bootstrapControllerFingerprint: string;
  controllerPublicKey: string | null;
  controllerNodeId: string | null;
  migrationProof: SigningKeyMigrationProof | null;
  migratedAt: string | null;
  updatedAt: string;
}

export interface RelayControllerTrustStore {
  get(): PersistedRelayControllerTrust;
  migrate(input: {
    nodeId: string;
    publicKey: string;
    fingerprint: string;
    proof: SigningKeyMigrationProof;
  }): Promise<PersistedRelayControllerTrust>;
  recordControllerIdentity(input: {
    nodeId: string;
    publicKey: string;
    fingerprint: string;
  }): Promise<PersistedRelayControllerTrust>;
}

function asPem(value: string | Buffer): string {
  return typeof value === "string" ? value : value.toString("utf8");
}

async function readLegacyRelayIdentity(dataDir: string): Promise<string | undefined> {
  try {
    return await readFile(join(dataDir, RELAY_IDENTITY_FILE_NAME), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw new Error(`Failed to read ${RELAY_IDENTITY_FILE_NAME}.`, { cause: error });
  }
}

function validateRelaySigningKey(key: KeyObject, label: string): SigningKeyAlgorithm {
  const algorithm = getSigningKeyAlgorithm(key);
  if (!algorithm) {
    throw new Error(`The relay ${label} must be a P-384 or Ed25519 key.`);
  }
  return algorithm;
}

function parseStoredRelayIdentity(raw: string): StoredMeshRelayIdentity {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("The stored relay identity is not valid JSON.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("The stored relay identity has an invalid shape.");
  }
  const record = value as Record<string, unknown>;
  const version = record["version"];
  if (
    (version !== RELAY_IDENTITY_LEGACY_VERSION && version !== RELAY_IDENTITY_VERSION)
    || typeof record["publicKey"] !== "string"
    || typeof record["privateKey"] !== "string"
    || typeof record["fingerprint"] !== "string"
    || typeof record["createdAt"] !== "string"
  ) {
    throw new Error("The stored relay identity has an invalid shape.");
  }
  const publicKey = createPublicKey(record["publicKey"]);
  const privateKey = createPrivateKey(record["privateKey"]);
  const pubAlg = validateRelaySigningKey(publicKey, "public key");
  const privAlg = validateRelaySigningKey(privateKey, "private key");
  if (pubAlg !== privAlg) {
    throw new Error("The stored relay signing key pair algorithm is inconsistent.");
  }
  const derivedPublicKey = asPem(
    createPublicKey(privateKey).export({ format: "pem", type: "spki" }),
  );
  if (
    derivedPublicKey !== record["publicKey"]
    || getMeshRelayFingerprint(record["publicKey"]) !== record["fingerprint"]
  ) {
    throw new Error("The stored relay signing identity is inconsistent.");
  }

  let legacy: StoredLegacyRelaySigning | undefined;
  if (record["legacy"] !== undefined) {
    if (!record["legacy"] || typeof record["legacy"] !== "object" || Array.isArray(record["legacy"])) {
      throw new Error("The stored relay legacy identity has an invalid shape.");
    }
    const leg = record["legacy"] as Record<string, unknown>;
    const proofParsed = SigningKeyMigrationProofSchema.safeParse(leg["proof"]);
    if (
      typeof leg["publicKey"] !== "string"
      || typeof leg["fingerprint"] !== "string"
      || !proofParsed.success
      || (leg["privateKey"] !== undefined && typeof leg["privateKey"] !== "string")
      || (leg["retiredAt"] !== undefined && leg["retiredAt"] !== null && typeof leg["retiredAt"] !== "string")
    ) {
      throw new Error("The stored relay legacy identity has an invalid shape.");
    }
    const legacyPub = createPublicKey(leg["publicKey"]);
    if (!isEd25519Key(legacyPub) || getSpkiFingerprint(leg["publicKey"]) !== leg["fingerprint"]) {
      throw new Error("The stored relay legacy public key is inconsistent.");
    }
    if (typeof leg["privateKey"] === "string") {
      const legacyPriv = createPrivateKey(leg["privateKey"]);
      if (
        !isEd25519Key(legacyPriv)
        || asPem(createPublicKey(legacyPriv).export({ format: "pem", type: "spki" })) !== leg["publicKey"]
      ) {
        throw new Error("The stored relay legacy private key is inconsistent.");
      }
    }
    if (
      !isValidSigningKeyMigrationProof(proofParsed.data, {
        scope: "mesh-relay",
        nodeId: "relay",
        previousPublicKey: leg["publicKey"],
        previousFingerprint: leg["fingerprint"],
        nextFingerprint: record["fingerprint"],
        nextPublicKey: record["publicKey"],
      })
    ) {
      throw new Error("The stored relay signing-key migration proof is invalid.");
    }
    legacy = {
      publicKey: leg["publicKey"],
      ...(typeof leg["privateKey"] === "string" ? { privateKey: leg["privateKey"] } : {}),
      fingerprint: leg["fingerprint"],
      proof: proofParsed.data,
      retiredAt: (leg["retiredAt"] as string | null | undefined) ?? null,
    };
  }

  const bootstrapFingerprint = typeof record["bootstrapFingerprint"] === "string"
    ? record["bootstrapFingerprint"]
    : undefined;

  return {
    version,
    publicKey: record["publicKey"],
    privateKey: record["privateKey"],
    fingerprint: record["fingerprint"],
    createdAt: record["createdAt"],
    algorithm: pubAlg,
    ...(bootstrapFingerprint ? { bootstrapFingerprint } : {}),
    ...(legacy ? { legacy } : {}),
  };
}

function createStoredRelayIdentity(): StoredMeshRelayIdentity {
  const keys = createP384KeyPair();
  return {
    version: RELAY_IDENTITY_VERSION,
    publicKey: keys.publicKey,
    privateKey: keys.privateKey,
    fingerprint: keys.fingerprint,
    createdAt: new Date().toISOString(),
    algorithm: "p384",
    bootstrapFingerprint: keys.fingerprint,
  };
}

function upgradeEd25519RelayIdentity(stored: StoredMeshRelayIdentity): StoredMeshRelayIdentity {
  const next = createP384KeyPair();
  const proof = createSigningKeyMigrationProof({
    scope: "mesh-relay",
    nodeId: "relay",
    previousPublicKey: stored.publicKey,
    previousPrivateKey: stored.privateKey,
    nextPublicKey: next.publicKey,
    nextPrivateKey: next.privateKey,
  });
  return {
    version: RELAY_IDENTITY_VERSION,
    publicKey: next.publicKey,
    privateKey: next.privateKey,
    fingerprint: next.fingerprint,
    createdAt: stored.createdAt,
    algorithm: "p384",
    bootstrapFingerprint: stored.bootstrapFingerprint ?? stored.fingerprint,
    legacy: {
      publicKey: stored.publicKey,
      privateKey: stored.privateKey,
      fingerprint: stored.fingerprint,
      proof,
      retiredAt: null,
    },
  };
}

export function getMeshRelayFingerprint(publicKeyPem: string): string {
  const key = createPublicKey(publicKeyPem);
  validateRelaySigningKey(key, "public key");
  return getSpkiFingerprint(key);
}

export function verifyMeshRelaySignature(
  payload: string,
  signature: string,
  publicKey: string,
): boolean {
  try {
    const key = createPublicKey(publicKey);
    validateRelaySigningKey(key, "public key");
    return verifyPayloadSignatureWithKey(payload, signature, key);
  } catch (error) {
    log.debug("Relay signature verification failed", {
      error: String(error),
    });
    return false;
  }
}

export async function ensureMeshRelayIdentity(
  dataDir: string,
  databaseUrl: string | undefined,
  bootstrap: string | undefined,
): Promise<MeshRelaySigningIdentity> {
  const expectedFingerprint = bootstrap === "new" ? undefined : bootstrap;
  if (expectedFingerprint !== undefined && !SHA256_FINGERPRINT_PATTERN.test(expectedFingerprint)) {
    throw new Error("CLANKY_RELAY_IDENTITY_BOOTSTRAP must be 'new' or the existing relay's sha256 Mesh fingerprint.");
  }
  function checkFingerprint(identity: StoredMeshRelayIdentity): void {
    if (expectedFingerprint === undefined) return;
    const accepted = new Set([
      identity.fingerprint,
      identity.bootstrapFingerprint,
      identity.legacy?.fingerprint,
    ].filter((value): value is string => typeof value === "string"));
    if (!accepted.has(expectedFingerprint)) {
      throw new Error("The relay signing fingerprint does not match CLANKY_RELAY_IDENTITY_BOOTSTRAP; check the database and legacy identity file.");
    }
  }
  const document = await loadRelayIdentityDocument(dataDir, databaseUrl, async () => {
    const legacy = await readLegacyRelayIdentity(dataDir);
    if (legacy !== undefined) {
      if (bootstrap === "new") {
        throw new Error(`A legacy ${RELAY_IDENTITY_FILE_NAME} exists; unset CLANKY_RELAY_IDENTITY_BOOTSTRAP or use the existing relay's fingerprint to migrate.`);
      }
      const identity = parseStoredRelayIdentity(legacy);
      checkFingerprint(identity);
      const upgraded = identity.algorithm === "ed25519"
        ? upgradeEd25519RelayIdentity(identity)
        : identity;
      return JSON.stringify(upgraded);
    }
    if (bootstrap !== "new") {
      throw new Error(`No relay signing identity was found. Restore the relay database or ${RELAY_IDENTITY_FILE_NAME}; only for a new relay, set CLANKY_RELAY_IDENTITY_BOOTSTRAP=new.`);
    }
    return JSON.stringify(createStoredRelayIdentity());
  });
  let stored = parseStoredRelayIdentity(document);
  checkFingerprint(stored);

  if (stored.algorithm === "ed25519") {
    stored = upgradeEd25519RelayIdentity(stored);
    await saveRelayIdentityDocument(dataDir, databaseUrl, JSON.stringify(stored));
    log.info("Upgraded relay signing identity from Ed25519 to P-384 with legacy fallback retained", {
      newFingerprint: stored.fingerprint,
      legacyFingerprint: stored.legacy?.fingerprint,
    });
  }

  const privateKey = createPrivateKey(stored.privateKey);
  let legacyPrivateKey = stored.legacy?.privateKey
    ? createPrivateKey(stored.legacy.privateKey)
    : undefined;

  const signingIdentity: MeshRelaySigningIdentity = {
    publicKey: stored.publicKey,
    fingerprint: stored.fingerprint,
    createdAt: stored.createdAt,
    algorithm: stored.algorithm,
    bootstrapFingerprint: stored.bootstrapFingerprint ?? stored.fingerprint,
    ...(stored.legacy ? {
      legacy: {
        publicKey: stored.legacy.publicKey,
        fingerprint: stored.legacy.fingerprint,
        proof: stored.legacy.proof,
        retiredAt: stored.legacy.retiredAt ?? null,
        ...(legacyPrivateKey ? {
          sign(payload: string): string {
            if (!legacyPrivateKey) {
              throw new Error("The legacy relay Ed25519 signing key has been retired.");
            }
            return signPayloadWithKey(payload, legacyPrivateKey);
          },
        } : {}),
      },
    } : {}),
    sign(payload: string): string {
      return signPayloadWithKey(payload, privateKey);
    },
    async retireLegacyKey(): Promise<boolean> {
      if (!stored.legacy || !stored.legacy.privateKey) {
        return false;
      }
      const retiredAt = new Date().toISOString();
      const updatedLegacy: StoredLegacyRelaySigning = {
        publicKey: stored.legacy.publicKey,
        fingerprint: stored.legacy.fingerprint,
        proof: stored.legacy.proof,
        retiredAt,
      };
      stored = { ...stored, legacy: updatedLegacy };
      legacyPrivateKey = undefined;
      if (signingIdentity.legacy) {
        delete signingIdentity.legacy.sign;
        signingIdentity.legacy.retiredAt = retiredAt;
      }
      await saveRelayIdentityDocument(dataDir, databaseUrl, JSON.stringify(stored));
      log.info("Retired legacy relay Ed25519 signing key", {
        fingerprint: stored.fingerprint,
        retiredLegacyFingerprint: updatedLegacy.fingerprint,
      });
      return true;
    },
  };

  return signingIdentity;
}

function parsePersistedControllerTrust(raw: string): PersistedRelayControllerTrust {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("The persisted relay controller trust record is not valid JSON.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("The persisted relay controller trust record has an invalid shape.");
  }
  const record = value as Record<string, unknown>;
  if (
    record["version"] !== RELAY_CONTROLLER_TRUST_VERSION
    || typeof record["controllerFingerprint"] !== "string"
    || !SHA256_FINGERPRINT_PATTERN.test(record["controllerFingerprint"])
    || typeof record["bootstrapControllerFingerprint"] !== "string"
    || !SHA256_FINGERPRINT_PATTERN.test(record["bootstrapControllerFingerprint"])
    || (record["controllerPublicKey"] !== null && typeof record["controllerPublicKey"] !== "string")
    || (record["controllerNodeId"] !== null && typeof record["controllerNodeId"] !== "string")
    || (record["migratedAt"] !== null && typeof record["migratedAt"] !== "string")
    || typeof record["updatedAt"] !== "string"
  ) {
    throw new Error("The persisted relay controller trust record has an invalid shape.");
  }
  let migrationProof: SigningKeyMigrationProof | null = null;
  if (record["migrationProof"] !== null && record["migrationProof"] !== undefined) {
    const parsed = SigningKeyMigrationProofSchema.safeParse(record["migrationProof"]);
    if (!parsed.success) {
      throw new Error("The persisted relay controller migration proof is invalid.");
    }
    migrationProof = parsed.data;
  }
  return {
    version: RELAY_CONTROLLER_TRUST_VERSION,
    controllerFingerprint: record["controllerFingerprint"],
    bootstrapControllerFingerprint: record["bootstrapControllerFingerprint"],
    controllerPublicKey: record["controllerPublicKey"] as string | null,
    controllerNodeId: record["controllerNodeId"] as string | null,
    migrationProof,
    migratedAt: record["migratedAt"] as string | null,
    updatedAt: record["updatedAt"],
  };
}

export async function ensureRelayControllerTrust(
  dataDir: string,
  databaseUrl: string | undefined,
  bootstrapControllerFingerprint: string | undefined,
): Promise<RelayControllerTrustStore> {
  const configured = bootstrapControllerFingerprint?.trim() || undefined;
  if (configured !== undefined && !SHA256_FINGERPRINT_PATTERN.test(configured)) {
    throw new Error("CLANKY_RELAY_CONTROLLER_FINGERPRINT must be a sha256 Mesh fingerprint.");
  }

  const raw = await loadRelayControllerTrustDocument(dataDir, databaseUrl);
  let current: PersistedRelayControllerTrust;
  if (raw !== undefined) {
    current = parsePersistedControllerTrust(raw);
    if (
      configured !== undefined
      && configured !== current.controllerFingerprint
      && configured !== current.bootstrapControllerFingerprint
    ) {
      throw new Error(
        "CLANKY_RELAY_CONTROLLER_FINGERPRINT does not match the relay's persisted controller trust.",
      );
    }
  } else {
    if (!configured) {
      throw new Error("CLANKY_RELAY_CONTROLLER_FINGERPRINT is required for initial relay pairing.");
    }
    const now = new Date().toISOString();
    current = {
      version: RELAY_CONTROLLER_TRUST_VERSION,
      controllerFingerprint: configured,
      bootstrapControllerFingerprint: configured,
      controllerPublicKey: null,
      controllerNodeId: null,
      migrationProof: null,
      migratedAt: null,
      updatedAt: now,
    };
    await saveRelayControllerTrustDocument(dataDir, databaseUrl, JSON.stringify(current));
  }

  return {
    get(): PersistedRelayControllerTrust {
      return { ...current };
    },
    async migrate(input): Promise<PersistedRelayControllerTrust> {
      const valid = isValidSigningKeyMigrationProof(input.proof, {
        scope: "mesh-node",
        nodeId: input.nodeId,
        previousFingerprint: current.controllerFingerprint,
        nextFingerprint: input.fingerprint,
        nextPublicKey: input.publicKey,
      });
      if (!valid || !isP384Key(createPublicKey(input.publicKey))) {
        throw new Error("The controller signing-key migration proof is invalid.");
      }
      if (current.controllerNodeId && current.controllerNodeId !== input.nodeId) {
        throw new Error("The controller node id does not match the persisted relay controller trust.");
      }
      const now = new Date().toISOString();
      current = {
        ...current,
        controllerFingerprint: input.fingerprint,
        controllerPublicKey: input.publicKey,
        controllerNodeId: input.nodeId,
        migrationProof: input.proof,
        migratedAt: now,
        updatedAt: now,
      };
      await saveRelayControllerTrustDocument(dataDir, databaseUrl, JSON.stringify(current));
      log.info("Migrated persisted relay controller trust to P-384", {
        nodeId: input.nodeId,
        newFingerprint: input.fingerprint,
        bootstrapFingerprint: current.bootstrapControllerFingerprint,
      });
      return { ...current };
    },
    async recordControllerIdentity(input): Promise<PersistedRelayControllerTrust> {
      if (input.fingerprint !== current.controllerFingerprint) {
        return { ...current };
      }
      if (
        current.controllerNodeId === input.nodeId
        && current.controllerPublicKey === input.publicKey
      ) {
        return { ...current };
      }
      current = {
        ...current,
        controllerNodeId: input.nodeId,
        controllerPublicKey: input.publicKey,
        updatedAt: new Date().toISOString(),
      };
      await saveRelayControllerTrustDocument(dataDir, databaseUrl, JSON.stringify(current));
      return { ...current };
    },
  };
}

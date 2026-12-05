/**
 * Relay-owned Ed25519 identity, independent from the normal Clanky database.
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
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createLogger } from "@pablozaiden/webapp/server";
import { loadRelayIdentityDocument } from "../persistence/relay-identity";

const RELAY_IDENTITY_VERSION = 1;
const RELAY_IDENTITY_FILE_NAME = "relay-identity.json";
const log = createLogger("core:mesh-relay-identity");

export interface MeshRelayIdentity {
  publicKey: string;
  fingerprint: string;
  createdAt: string;
}

interface StoredMeshRelayIdentity extends MeshRelayIdentity {
  version: number;
  privateKey: string;
}

export interface MeshRelaySigningIdentity extends MeshRelayIdentity {
  sign(payload: string): string;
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
  if (
    record["version"] !== RELAY_IDENTITY_VERSION
    || typeof record["publicKey"] !== "string"
    || typeof record["privateKey"] !== "string"
    || typeof record["fingerprint"] !== "string"
    || typeof record["createdAt"] !== "string"
  ) {
    throw new Error("The stored relay identity has an invalid shape.");
  }
  const stored: StoredMeshRelayIdentity = {
    version: RELAY_IDENTITY_VERSION,
    publicKey: record["publicKey"],
    privateKey: record["privateKey"],
    fingerprint: record["fingerprint"],
    createdAt: record["createdAt"],
  };
  validateStoredIdentity(stored);
  return stored;
}

function validateEd25519Key(key: KeyObject, label: string): void {
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error(`The relay ${label} must be an Ed25519 key.`);
  }
}

function validateStoredIdentity(identity: StoredMeshRelayIdentity): void {
  let publicKey: KeyObject;
  let privateKey: KeyObject;
  try {
    publicKey = createPublicKey(identity.publicKey);
    privateKey = createPrivateKey(identity.privateKey);
    validateEd25519Key(publicKey, "public key");
    validateEd25519Key(privateKey, "private key");
  } catch (error) {
    throw new Error("The stored relay signing key is invalid.", { cause: error });
  }
  const derivedPublicKey = asPem(
    createPublicKey(privateKey).export({ format: "pem", type: "spki" }),
  );
  if (
    derivedPublicKey !== identity.publicKey
    || getMeshRelayFingerprint(identity.publicKey) !== identity.fingerprint
  ) {
    throw new Error("The stored relay signing identity is inconsistent.");
  }
}

function createStoredRelayIdentity(): StoredMeshRelayIdentity {
  const keys = generateKeyPairSync("ed25519");
  const publicKey = asPem(keys.publicKey.export({ format: "pem", type: "spki" }));
  return {
    version: RELAY_IDENTITY_VERSION,
    publicKey,
    privateKey: asPem(keys.privateKey.export({ format: "pem", type: "pkcs8" })),
    fingerprint: getMeshRelayFingerprint(publicKey),
    createdAt: new Date().toISOString(),
  };
}

export function getMeshRelayFingerprint(publicKeyPem: string): string {
  const key = createPublicKey(publicKeyPem);
  validateEd25519Key(key, "public key");
  const der = key.export({ format: "der", type: "spki" });
  return `sha256:${createHash("sha256").update(der).digest("hex")}`;
}

export function verifyMeshRelaySignature(
  payload: string,
  signature: string,
  publicKey: string,
): boolean {
  try {
    const key = createPublicKey(publicKey);
    validateEd25519Key(key, "public key");
    return verify(
      null,
      Buffer.from(payload, "utf8"),
      key,
      Buffer.from(signature, "base64url"),
    );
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
  if (expectedFingerprint !== undefined && !/^sha256:[a-f0-9]{64}$/.test(expectedFingerprint)) {
    throw new Error("CLANKY_RELAY_IDENTITY_BOOTSTRAP must be 'new' or the existing relay's sha256 Mesh fingerprint.");
  }
  function checkFingerprint(identity: StoredMeshRelayIdentity): void {
    if (expectedFingerprint !== undefined && identity.fingerprint !== expectedFingerprint) {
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
      return JSON.stringify(identity);
    }
    if (bootstrap !== "new") {
      throw new Error(`No relay signing identity was found. Restore the relay database or ${RELAY_IDENTITY_FILE_NAME}; only for a new relay, set CLANKY_RELAY_IDENTITY_BOOTSTRAP=new.`);
    }
    return JSON.stringify(createStoredRelayIdentity());
  });
  const stored = parseStoredRelayIdentity(document);
  checkFingerprint(stored);
  const privateKey = createPrivateKey(stored.privateKey);
  return {
    publicKey: stored.publicKey,
    fingerprint: stored.fingerprint,
    createdAt: stored.createdAt,
    sign(payload: string): string {
      return sign(null, Buffer.from(payload, "utf8"), privateKey).toString("base64url");
    },
  };
}

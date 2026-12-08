/**
 * Local cryptographic identity for server-to-server mesh requests.
 *
 * The private key is kept in the database and is never returned by the
 * public identity helpers or replicated to another node.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  type KeyObject,
} from "node:crypto";
import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createLogger } from "@pablozaiden/webapp/server";
import { DomainError } from "../domain/domain-error";
import {
  createP384KeyPair,
  createSigningKeyMigrationProof,
  getEncryptionKeyAlgorithm,
  getSigningKeyAlgorithm,
  SigningKeyMigrationProofSchema,
  signPayloadWithKey,
  verifyPayloadSignatureWithKey,
  verifySigningKeyMigrationProof,
  type EncryptionKeyAlgorithm,
  type SigningKeyAlgorithm,
  type SigningKeyMigrationProof,
} from "../lib/key-algorithms";
import {
  MESH_INSTANCE_NAME_MAX_LENGTH,
  type MeshNodeIdentity,
} from "@/shared/mesh";
import {
  createDefaultExecutionNodeConfiguration,
  createExecutionHostRuntimeSnapshot,
  parseExecutionHostCapabilities,
  type ExecutionHostModelConfig,
  type ExecutionHostCapabilities,
  type ExecutionNodeConfiguration,
} from "@/shared/execution-host";
import { isAgentProvider } from "@/shared/settings";
import { getSqlExecutor } from "./database";

const log = createLogger("persistence:mesh-node-identity");
const IDENTITY_FILE_VERSION = 1;
const IDENTITY_FILE_NAME = "node-identity.json";
let identityMutationTail: Promise<void> = Promise.resolve();

function getDefaultExecutionCapabilities(): ExecutionHostCapabilities {
  return createExecutionHostRuntimeSnapshot(
    process.platform,
    process.arch,
  ).capabilities;
}

async function withIdentityMutation<T>(operation: () => Promise<T>): Promise<T> {
  const previousMutation = identityMutationTail;
  let releaseMutation: () => void = () => {};
  identityMutationTail = new Promise<void>((resolve) => {
    releaseMutation = resolve;
  });
  await previousMutation;
  try {
    return await operation();
  } finally {
    releaseMutation();
  }
}

interface StoredLegacyMeshSigningIdentity {
  publicKey: string;
  privateKey: string;
  fingerprint: string;
  migrationProof: SigningKeyMigrationProof;
}

interface StoredLegacyMeshEncryptionIdentity {
  publicKey: string;
  privateKey: string;
}

export interface LocalMeshSigningMigrationState {
  nodeId: string;
  primary: {
    publicKey: string;
    fingerprint: string;
    algorithm: SigningKeyAlgorithm;
  };
  legacy: {
    publicKey: string;
    fingerprint: string;
    algorithm: SigningKeyAlgorithm;
    migrationProof: SigningKeyMigrationProof;
  } | null;
  encryptionAlgorithm: EncryptionKeyAlgorithm;
  legacyEncryption: {
    publicKey: string;
    algorithm: EncryptionKeyAlgorithm;
  } | null;
}

interface StoredMeshNodeIdentity {
  version: number;
  nodeId: string;
  instanceName: string | null;
  meshEndpoint: string | null;
  managedMeshEndpoint: string | null;
  publicKey: string;
  privateKey: string;
  fingerprint: string;
  legacySigning?: StoredLegacyMeshSigningIdentity;
  encryptionPublicKey: string;
  encryptionPrivateKey: string;
  legacyEncryption?: StoredLegacyMeshEncryptionIdentity;
  execution: ExecutionNodeConfiguration;
  createdAt: string;
  updatedAt: string;
}

interface MeshNodeIdentityRow {
  node_id: string;
  instance_name: string | null;
  mesh_endpoint: string | null;
  public_key: string;
  fingerprint: string;
  encryption_public_key: string | null;
  identity_document: string | null;
}

const READ_IDENTITY = `
  SELECT node_id, instance_name, mesh_endpoint, public_key, fingerprint,
    encryption_public_key, identity_document
  FROM mesh_node_identity WHERE singleton = 1
`;
const INSERT_IDENTITY = `
  INSERT INTO mesh_node_identity (
    singleton, node_id, instance_name, mesh_endpoint, public_key, fingerprint,
    encryption_public_key, execution_config_json, identity_document, created_at, updated_at
  ) VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
`;
const UPSERT_IDENTITY = `${INSERT_IDENTITY}
  ON CONFLICT (singleton) DO UPDATE SET
    node_id = excluded.node_id,
    instance_name = excluded.instance_name,
    mesh_endpoint = excluded.mesh_endpoint,
    public_key = excluded.public_key,
    fingerprint = excluded.fingerprint,
    encryption_public_key = excluded.encryption_public_key,
    execution_config_json = excluded.execution_config_json,
    identity_document = excluded.identity_document,
    updated_at = excluded.updated_at
`;

function parseExecutionCapabilities(value: unknown): ExecutionHostCapabilities {
  const capabilities = parseExecutionHostCapabilities(value);
  if (!capabilities) {
    throw new DomainError(
      "mesh_node_identity_invalid",
      "The stored execution capabilities are invalid.",
    );
  }
  return capabilities;
}

function parseExecutionConfiguration(
  value: unknown,
  fallbackName: string,
  fallbackEndpoint: string | null,
): ExecutionNodeConfiguration {
  if (value === undefined || value === null) {
    return createDefaultExecutionNodeConfiguration(
      fallbackName,
      fallbackEndpoint,
      getDefaultExecutionCapabilities(),
    );
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new DomainError(
      "mesh_node_identity_invalid",
      "The stored execution configuration is invalid.",
    );
  }
  const record = value as Record<string, unknown>;
  const preferredModelValue = record["preferredModel"];
  let preferredModel: ExecutionHostModelConfig | null = null;
  if (preferredModelValue !== undefined && preferredModelValue !== null) {
    const preferredModelRecord = typeof preferredModelValue === "object"
      && !Array.isArray(preferredModelValue)
      ? preferredModelValue as Record<string, unknown>
      : null;
    const providerID = preferredModelRecord?.["providerID"];
    const modelID = preferredModelRecord?.["modelID"];
    const variant = preferredModelRecord?.["variant"];
    if (
      !isAgentProvider(providerID)
      || typeof modelID !== "string"
      || typeof variant !== "string"
      || !providerID.trim()
      || !modelID.trim()
    ) {
      throw new DomainError(
        "mesh_node_identity_invalid",
        "The stored preferred model is invalid.",
      );
    }
    preferredModel = {
      providerID,
      modelID,
      variant,
    };
  }
  if (
    typeof record["name"] !== "string"
    || (record["endpoint"] !== null && typeof record["endpoint"] !== "string")
    || (
      record["repositoriesBasePath"] !== null
      && typeof record["repositoriesBasePath"] !== "string"
    )
    || typeof record["acceptRemoteExecution"] !== "boolean"
    || typeof record["revision"] !== "number"
    || !Number.isInteger(record["revision"])
    || record["revision"] < 1
  ) {
    throw new DomainError(
      "mesh_node_identity_invalid",
      "The stored execution configuration has an invalid shape.",
    );
  }
  return {
    name: record["name"],
    endpoint: record["endpoint"],
    repositoriesBasePath: record["repositoriesBasePath"],
    preferredModel,
    acceptRemoteExecution: record["acceptRemoteExecution"],
    capabilities: parseExecutionCapabilities(record["capabilities"]),
    revision: record["revision"],
  };
}

function asPem(value: string | Buffer): string {
  return typeof value === "string" ? value : value.toString("utf8");
}

function createMeshEncryptionKeyPair(): {
  publicKey: string;
  privateKey: string;
} {
  return createP384KeyPair();
}

export function getMeshEncryptionKeyAlgorithm(publicKey: string): EncryptionKeyAlgorithm {
  try {
    return getEncryptionKeyAlgorithm(publicKey);
  } catch (error) {
    throw new DomainError(
      "mesh_encryption_identity_invalid",
      "The mesh encryption public key is invalid.",
      { cause: error },
    );
  }
}

export function isAllowedMeshEncryptionKeyUpgrade(
  currentPublicKey: string,
  nextPublicKey: string,
): boolean {
  const current = getMeshEncryptionKeyAlgorithm(currentPublicKey);
  const next = getMeshEncryptionKeyAlgorithm(nextPublicKey);
  return (current === "rsa" && (next === "p256" || next === "p384"))
    || (current === "p256" && next === "p384");
}

export function getMeshSigningKeyAlgorithm(publicKey: string): SigningKeyAlgorithm {
  try {
    return getSigningKeyAlgorithm(publicKey);
  } catch (error) {
    throw new DomainError(
      "mesh_node_identity_invalid",
      "The mesh signing public key is invalid.",
      { cause: error },
    );
  }
}

export function getMeshNodeFingerprint(publicKey: string): string {
  const key = createPublicKey(publicKey);
  const der = key.export({ format: "der", type: "spki" });
  return `sha256:${createHash("sha256").update(der).digest("hex")}`;
}

export function normalizeMeshInstanceName(value: string): string {
  const normalized = value.trim();
  if (
    normalized.length === 0
    || normalized.length > MESH_INSTANCE_NAME_MAX_LENGTH
    || /[\p{Cc}\p{Cf}]/u.test(normalized)
  ) {
    throw new DomainError(
      "mesh_instance_name_invalid",
      `The mesh instance name must be between 1 and ${MESH_INSTANCE_NAME_MAX_LENGTH} visible characters.`,
    );
  }
  return normalized;
}

export function requireMeshInstanceName(identity: MeshNodeIdentity): string {
  if (!identity.instanceName) {
    throw new DomainError(
      "mesh_instance_name_required",
      "Set a mesh instance name before joining a mesh.",
    );
  }
  return identity.instanceName;
}

function parseStoredIdentity(raw: string): StoredMeshNodeIdentity {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new DomainError("mesh_node_identity_invalid", "The stored mesh node identity is not valid JSON.", {
      cause: error,
    });
  }

  if (
    typeof parsed !== "object"
    || parsed === null
  ) {
    throw new DomainError("mesh_node_identity_invalid", "The stored mesh node identity has an invalid shape.");
  }
  const record = parsed as Record<string, unknown>;
  if (
    typeof record["version"] !== "number"
    || typeof record["nodeId"] !== "string"
    || typeof record["publicKey"] !== "string"
    || typeof record["privateKey"] !== "string"
    || typeof record["fingerprint"] !== "string"
    || typeof record["createdAt"] !== "string"
    || typeof record["updatedAt"] !== "string"
  ) {
    throw new DomainError("mesh_node_identity_invalid", "The stored mesh node identity has an invalid shape.");
  }

  if (
    typeof record["encryptionPublicKey"] !== "string"
    || typeof record["encryptionPrivateKey"] !== "string"
  ) {
    throw new DomainError("mesh_node_identity_invalid", "The stored mesh node encryption keys are invalid.");
  }

  const identity: StoredMeshNodeIdentity = {
    version: record["version"],
    nodeId: record["nodeId"],
    instanceName: null,
    meshEndpoint: null,
    managedMeshEndpoint: null,
    publicKey: record["publicKey"],
    privateKey: record["privateKey"],
    fingerprint: record["fingerprint"],
    encryptionPublicKey: record["encryptionPublicKey"],
    encryptionPrivateKey: record["encryptionPrivateKey"],
    execution: createDefaultExecutionNodeConfiguration(
      typeof record["instanceName"] === "string"
        ? record["instanceName"]
        : "This Clanky instance",
      typeof record["meshEndpoint"] === "string"
        ? record["meshEndpoint"]
        : null,
      getDefaultExecutionCapabilities(),
    ),
    createdAt: record["createdAt"],
    updatedAt: record["updatedAt"],
  };

  if (
    record["instanceName"] !== undefined
    && record["instanceName"] !== null
    && typeof record["instanceName"] !== "string"
  ) {
    throw new DomainError("mesh_node_identity_invalid", "The stored mesh instance name is invalid.");
  }
  if (typeof record["instanceName"] === "string") {
    identity.instanceName = normalizeMeshInstanceName(record["instanceName"]);
  }
  if (
    record["meshEndpoint"] !== undefined
    && record["meshEndpoint"] !== null
    && typeof record["meshEndpoint"] !== "string"
  ) {
    throw new DomainError("mesh_node_identity_invalid", "The stored Mesh endpoint is invalid.");
  }
  if (typeof record["meshEndpoint"] === "string") {
    identity.meshEndpoint = record["meshEndpoint"].trim() || null;
  }
  const managedEndpoint = record["managedMeshEndpoint"];
  if (managedEndpoint !== undefined && managedEndpoint !== null) {
    if (typeof managedEndpoint !== "string" || managedEndpoint !== identity.meshEndpoint) {
      throw new DomainError("mesh_node_identity_invalid", "The stored managed Mesh endpoint is invalid.");
    }
    identity.managedMeshEndpoint = managedEndpoint;
  }
  identity.execution = parseExecutionConfiguration(
    record["execution"],
    identity.instanceName ?? "This Clanky instance",
    identity.meshEndpoint,
  );

  if (identity.version !== IDENTITY_FILE_VERSION) {
    throw new DomainError("mesh_node_identity_version_unsupported", "The stored mesh node identity version is unsupported.", {
      details: { version: identity.version },
    });
  }

  let derivedFingerprint: string;
  try {
    derivedFingerprint = getMeshNodeFingerprint(identity.publicKey);
    const privateKey = createPrivateKey(identity.privateKey);
    const derivedPublicKey = asPem(createPublicKey(privateKey).export({ format: "pem", type: "spki" }));
    if (getMeshNodeFingerprint(derivedPublicKey) !== derivedFingerprint) {
      throw new Error("private and public keys do not match");
    }
  } catch (error) {
    throw new DomainError("mesh_node_identity_invalid", "The stored mesh node identity keys are invalid.", {
      cause: error,
    });
  }

  if (identity.fingerprint !== derivedFingerprint) {
    throw new DomainError("mesh_node_identity_invalid", "The stored mesh node identity fingerprint does not match its public key.");
  }
  getMeshSigningKeyAlgorithm(identity.publicKey);

  if (record["legacySigning"] !== undefined && record["legacySigning"] !== null) {
    if (typeof record["legacySigning"] !== "object" || Array.isArray(record["legacySigning"])) {
      throw new DomainError("mesh_node_identity_invalid", "The stored legacy mesh signing identity is invalid.");
    }
    const legacyRecord = record["legacySigning"] as Record<string, unknown>;
    const parsedProof = SigningKeyMigrationProofSchema.safeParse(legacyRecord["migrationProof"]);
    if (
      typeof legacyRecord["publicKey"] !== "string"
      || typeof legacyRecord["privateKey"] !== "string"
      || typeof legacyRecord["fingerprint"] !== "string"
      || !parsedProof.success
    ) {
      throw new DomainError("mesh_node_identity_invalid", "The stored legacy mesh signing identity has an invalid shape.");
    }
    try {
      const legacyFp = getMeshNodeFingerprint(legacyRecord["publicKey"]);
      const legacyPriv = createPrivateKey(legacyRecord["privateKey"]);
      const legacyDerivedPub = asPem(createPublicKey(legacyPriv).export({ format: "pem", type: "spki" }));
      if (
        legacyFp !== legacyRecord["fingerprint"]
        || getMeshNodeFingerprint(legacyDerivedPub) !== legacyFp
        || getMeshSigningKeyAlgorithm(legacyRecord["publicKey"]) !== "ed25519"
        || getMeshSigningKeyAlgorithm(identity.publicKey) !== "p384"
      ) {
        throw new Error("legacy mesh signing keypair mismatch");
      }
      verifySigningKeyMigrationProof(parsedProof.data, {
        scope: "mesh-node",
        nodeId: identity.nodeId,
        previousPublicKey: legacyRecord["publicKey"],
        previousFingerprint: legacyRecord["fingerprint"],
      });
    } catch (error) {
      throw new DomainError("mesh_node_identity_invalid", "The stored legacy mesh signing identity is invalid.", {
        cause: error,
      });
    }
    identity.legacySigning = {
      publicKey: legacyRecord["publicKey"],
      privateKey: legacyRecord["privateKey"],
      fingerprint: legacyRecord["fingerprint"],
      migrationProof: parsedProof.data,
    };
  }

  getMeshEncryptionKeyAlgorithm(identity.encryptionPublicKey);
  try {
    const privateKey = createPrivateKey(identity.encryptionPrivateKey);
    const derivedPublicKey = createPublicKey(privateKey).export({ format: "der", type: "spki" });
    const expectedPublicKey = createPublicKey(identity.encryptionPublicKey).export({
      format: "der",
      type: "spki",
    });
    if (!Buffer.from(derivedPublicKey).equals(Buffer.from(expectedPublicKey))) {
      throw new Error("mesh encryption private and public keys do not match");
    }
  } catch (error) {
    throw new DomainError(
      "mesh_node_identity_invalid",
      "The stored mesh node encryption keys are invalid.",
      { cause: error },
    );
  }

  if (record["legacyEncryption"] !== undefined && record["legacyEncryption"] !== null) {
    if (typeof record["legacyEncryption"] !== "object" || Array.isArray(record["legacyEncryption"])) {
      throw new DomainError("mesh_node_identity_invalid", "The stored legacy mesh encryption identity is invalid.");
    }
    const legacyEnc = record["legacyEncryption"] as Record<string, unknown>;
    if (typeof legacyEnc["publicKey"] !== "string" || typeof legacyEnc["privateKey"] !== "string") {
      throw new DomainError("mesh_node_identity_invalid", "The stored legacy mesh encryption identity has an invalid shape.");
    }
    try {
      const legacyAlg = getMeshEncryptionKeyAlgorithm(legacyEnc["publicKey"]);
      if (legacyAlg === "p384" || getMeshEncryptionKeyAlgorithm(identity.encryptionPublicKey) !== "p384") {
        throw new Error("legacy mesh encryption algorithm mismatch");
      }
      const legacyPriv = createPrivateKey(legacyEnc["privateKey"]);
      const derivedPub = createPublicKey(legacyPriv).export({ format: "der", type: "spki" });
      const expectedPub = createPublicKey(legacyEnc["publicKey"]).export({ format: "der", type: "spki" });
      if (!Buffer.from(derivedPub).equals(Buffer.from(expectedPub))) {
        throw new Error("legacy mesh encryption private and public keys do not match");
      }
    } catch (error) {
      throw new DomainError(
        "mesh_node_identity_invalid",
        "The stored legacy mesh encryption keys are invalid.",
        { cause: error },
      );
    }
    identity.legacyEncryption = {
      publicKey: legacyEnc["publicKey"],
      privateKey: legacyEnc["privateKey"],
    };
  }

  return identity;
}

async function readStoredIdentity(): Promise<StoredMeshNodeIdentity | null> {
  const row = await getSqlExecutor().get<MeshNodeIdentityRow>(READ_IDENTITY);
  if (!row) return null;
  if (!row.identity_document) {
    throw new DomainError("mesh_node_identity_missing", "The Mesh node private identity is missing from the database.");
  }
  const identity = parseStoredIdentity(row.identity_document);
  assertMatchingIdentity(row, identity);
  return identity;
}

function createStoredIdentity(
  instanceName: string | null = null,
  meshEndpoint: string | null = null,
  execution?: ExecutionNodeConfiguration,
): StoredMeshNodeIdentity {
  const signingKeys = createP384KeyPair();
  const encryptionKeys = createMeshEncryptionKeyPair();
  const now = new Date().toISOString();
  return {
    version: IDENTITY_FILE_VERSION,
    nodeId: crypto.randomUUID(),
    instanceName,
    meshEndpoint,
    managedMeshEndpoint: null,
    publicKey: signingKeys.publicKey,
    privateKey: signingKeys.privateKey,
    fingerprint: getMeshNodeFingerprint(signingKeys.publicKey),
    encryptionPublicKey: encryptionKeys.publicKey,
    encryptionPrivateKey: encryptionKeys.privateKey,
    execution: execution ?? createDefaultExecutionNodeConfiguration(
      instanceName ?? "This Clanky instance",
      meshEndpoint,
      getDefaultExecutionCapabilities(),
    ),
    createdAt: now,
    updatedAt: now,
  };
}

function publicIdentity(identity: StoredMeshNodeIdentity): MeshNodeIdentity {
  return {
    nodeId: identity.nodeId,
    instanceName: identity.instanceName,
    meshEndpoint: identity.meshEndpoint,
    publicKey: identity.publicKey,
    fingerprint: identity.fingerprint,
    encryptionPublicKey: identity.encryptionPublicKey,
    execution: identity.execution,
    createdAt: identity.createdAt,
    updatedAt: identity.updatedAt,
  };
}

function identityParameters(identity: StoredMeshNodeIdentity) {
  return [
    identity.nodeId,
    identity.instanceName,
    identity.meshEndpoint,
    identity.publicKey,
    identity.fingerprint,
    identity.encryptionPublicKey,
    JSON.stringify(identity.execution),
    JSON.stringify(identity),
    identity.createdAt,
    new Date().toISOString(),
  ];
}

async function upsertIdentity(identity: StoredMeshNodeIdentity): Promise<void> {
  await getSqlExecutor().run(UPSERT_IDENTITY, identityParameters(identity));
}

function assertMatchingIdentity(row: MeshNodeIdentityRow, identity: StoredMeshNodeIdentity, legacy = false): void {
  const pendingCurveProjection = legacy && row.encryption_public_key !== null
    && isAllowedMeshEncryptionKeyUpgrade(row.encryption_public_key, identity.encryptionPublicKey);
  if (
    row.node_id !== identity.nodeId
    || (row.instance_name ?? null) !== identity.instanceName
    || (row.mesh_endpoint ?? null) !== identity.meshEndpoint
    || row.public_key !== identity.publicKey
    || row.fingerprint !== identity.fingerprint
    || (row.encryption_public_key !== null && row.encryption_public_key !== identity.encryptionPublicKey && !pendingCurveProjection)
  ) {
    throw new DomainError(
      "mesh_node_identity_mismatch",
      "The mesh node identity in the database does not match the local private identity.",
      { details: { nodeId: row.node_id } },
    );
  }
}

export function migrateMeshNodeIdentity(db: Database): void {
  db.exec("ALTER TABLE mesh_node_identity ADD COLUMN identity_document TEXT");
  const row = db.query<MeshNodeIdentityRow, []>(READ_IDENTITY).get();
  if (!row) return;

  let legacyDocument: string;
  try {
    legacyDocument = readFileSync(join(dirname(db.filename), "mesh", IDENTITY_FILE_NAME), "utf8");
  } catch (error) {
    throw new DomainError("mesh_node_identity_missing", "Restore the original mesh/node-identity.json alongside clanky.db to migrate its Mesh identity.", { cause: error });
  }
  const identity = parseStoredIdentity(legacyDocument);
  assertMatchingIdentity(row, identity, true);
  db.run(UPSERT_IDENTITY, identityParameters(identity));
}

export async function ensureLocalMeshNodeIdentity(): Promise<MeshNodeIdentity> {
  return await withIdentityMutation(ensureLocalMeshNodeIdentityUnlocked);
}

async function hasAnyActivePeersForLegacyRetention(primaryFingerprint: string): Promise<boolean> {
  const executor = getSqlExecutor();
  const checks = [
    {
      sql: `SELECT 1 AS found FROM mesh_worker_registrations
        WHERE grant_status = 'active'
          AND (controller_key_confirmed_fingerprint IS NULL OR controller_key_confirmed_fingerprint != $1)
        LIMIT 1`,
      params: [primaryFingerprint],
    },
    {
      sql: "SELECT 1 AS found FROM mesh_worker_revocations LIMIT 1",
      params: [] as readonly string[],
    },
    {
      sql: `SELECT 1 AS found FROM mesh_controller_grants
        WHERE grant_status = 'active'
          AND (worker_key_confirmed_fingerprint IS NULL OR worker_key_confirmed_fingerprint != $1)
        LIMIT 1`,
      params: [primaryFingerprint],
    },
    {
      sql: `SELECT 1 AS found FROM mesh_controller_relays
        WHERE controller_key_confirmed_fingerprint IS NULL OR controller_key_confirmed_fingerprint != $1
        LIMIT 1`,
      params: [primaryFingerprint],
    },
    {
      sql: `SELECT 1 AS found FROM collaboration_guests
        WHERE revoked_at IS NULL
          AND (controller_key_confirmed_fingerprint IS NULL OR controller_key_confirmed_fingerprint != $1)
        LIMIT 1`,
      params: [primaryFingerprint],
    },
    {
      sql: `SELECT 1 AS found FROM collaboration_invitations
        WHERE consumed_at IS NULL AND revoked_at IS NULL AND expires_at > $1
          AND controller_fingerprint != $2
        LIMIT 1`,
      params: [new Date().toISOString(), primaryFingerprint],
    },
    {
      sql: `SELECT 1 AS found FROM mesh_enrollment_tokens
        WHERE consumed_at IS NULL AND expires_at > $1
          AND controller_fingerprint != $2
        LIMIT 1`,
      params: [new Date().toISOString(), primaryFingerprint],
    },
  ];
  for (const check of checks) {
    const row = await executor.get<{ found: number }>(check.sql, check.params);
    if (row) return true;
  }
  return false;
}

async function ensureLocalMeshNodeIdentityUnlocked(): Promise<MeshNodeIdentity> {
  let identity = await readStoredIdentity();
  if (!identity) {
    const candidate = createStoredIdentity();
    const inserted = await getSqlExecutor().run(
      `${INSERT_IDENTITY} ON CONFLICT (singleton) DO NOTHING`, identityParameters(candidate),
    );
    if (inserted.changes > 0) {
      log.info("Generated local mesh node identity", {
        nodeId: candidate.nodeId,
        fingerprint: candidate.fingerprint,
      });
      return publicIdentity(candidate);
    }
    identity = await readStoredIdentity();
    if (!identity) throw new DomainError("mesh_node_identity_missing", "The local mesh node identity is unavailable.");
  }
  let changed = false;
  if (getMeshSigningKeyAlgorithm(identity.publicKey) === "ed25519") {
    const previousFingerprint = identity.fingerprint;
    const nextKeys = createP384KeyPair();
    const nextFingerprint = getMeshNodeFingerprint(nextKeys.publicKey);
    const keepLegacy = await hasAnyActivePeersForLegacyRetention(nextFingerprint);
    const legacySigning: StoredLegacyMeshSigningIdentity | undefined = keepLegacy
      ? {
          publicKey: identity.publicKey,
          privateKey: identity.privateKey,
          fingerprint: previousFingerprint,
          migrationProof: createSigningKeyMigrationProof({
            scope: "mesh-node",
            nodeId: identity.nodeId,
            previousPublicKey: identity.publicKey,
            previousPrivateKey: identity.privateKey,
            nextPublicKey: nextKeys.publicKey,
            nextPrivateKey: nextKeys.privateKey,
          }),
        }
      : undefined;
    identity = {
      ...identity,
      publicKey: nextKeys.publicKey,
      privateKey: nextKeys.privateKey,
      fingerprint: nextFingerprint,
      legacySigning,
      updatedAt: new Date().toISOString(),
    };
    changed = true;
    await getSqlExecutor().run(
      "UPDATE ssh_key_sources SET host_fingerprint = $1 WHERE host_fingerprint = $2",
      [nextFingerprint, previousFingerprint],
    );
    log.info("Migrated Mesh signing identity to P-384", {
      nodeId: identity.nodeId,
      fingerprint: nextFingerprint,
      retainedLegacySigningKey: keepLegacy,
    });
  }
  if (getMeshEncryptionKeyAlgorithm(identity.encryptionPublicKey) !== "p384") {
    const keepLegacyEncryption = await hasAnyActivePeersForLegacyRetention(identity.fingerprint);
    const keys = createMeshEncryptionKeyPair();
    identity = {
      ...identity,
      encryptionPublicKey: keys.publicKey,
      encryptionPrivateKey: keys.privateKey,
      ...(keepLegacyEncryption ? {
        legacyEncryption: {
          publicKey: identity.encryptionPublicKey,
          privateKey: identity.encryptionPrivateKey,
        },
      } : {}),
      updatedAt: new Date().toISOString(),
    };
    changed = true;
    log.info("Migrated Mesh encryption identity to P-384", {
      nodeId: identity.nodeId,
      retainedLegacyEncryptionKey: keepLegacyEncryption,
    });
  }
  if (changed) {
    await upsertIdentity(identity);
  }
  return publicIdentity(identity);
}

/**
 * Identity rotation is not supported in the controller-worker model.
 * A revoked worker must be re-enrolled with a fresh identity.
 */

async function setLocalMeshInstanceNameUnlocked(value: string): Promise<MeshNodeIdentity> {
  const instanceName = normalizeMeshInstanceName(value);
  let identity = await readStoredIdentity();
  if (!identity) {
    await ensureLocalMeshNodeIdentityUnlocked();
    identity = await readStoredIdentity();
  }
  if (!identity) {
    throw new DomainError("mesh_node_identity_missing", "The local mesh node identity is unavailable.");
  }
  if (identity.instanceName === instanceName) {
    return publicIdentity(identity);
  }
  const updated: StoredMeshNodeIdentity = {
    ...identity,
    instanceName,
    execution: {
      ...identity.execution,
      name: instanceName,
      revision: identity.execution.revision + 1,
    },
    updatedAt: new Date().toISOString(),
  };
  await upsertIdentity(updated);
  return publicIdentity(updated);
}

export async function setLocalMeshInstanceName(value: string): Promise<MeshNodeIdentity> {
  return await withIdentityMutation(() => setLocalMeshInstanceNameUnlocked(value));
}

async function setLocalMeshEndpointUnlocked(meshEndpoint: string | null, managed: boolean): Promise<MeshNodeIdentity> {
  let identity = await readStoredIdentity();
  if (!identity) {
    await ensureLocalMeshNodeIdentityUnlocked();
    identity = await readStoredIdentity();
  }
  if (!identity) {
    throw new DomainError("mesh_node_identity_missing", "The mesh node identity is unavailable.");
  }
  if (managed && identity.meshEndpoint !== null && identity.managedMeshEndpoint !== identity.meshEndpoint) {
    return publicIdentity(identity);
  }
  const managedMeshEndpoint = managed ? meshEndpoint : null;
  if (identity.meshEndpoint === meshEndpoint && identity.managedMeshEndpoint === managedMeshEndpoint) {
    return publicIdentity(identity);
  }
  const updated: StoredMeshNodeIdentity = {
    ...identity,
    meshEndpoint,
    managedMeshEndpoint,
    execution: {
      ...identity.execution,
      endpoint: meshEndpoint,
      revision: identity.execution.revision + (identity.meshEndpoint === meshEndpoint ? 0 : 1),
    },
    updatedAt: new Date().toISOString(),
  };
  await upsertIdentity(updated);
  return publicIdentity(updated);
}

export async function setLocalMeshEndpoint(value: string): Promise<MeshNodeIdentity> {
  const endpoint = value.trim();
  if (!endpoint) {
    throw new DomainError("mesh_endpoint_invalid", "The Mesh endpoint must not be empty.");
  }
  return await withIdentityMutation(() => setLocalMeshEndpointUnlocked(endpoint, false));
}

export async function reconcileLocalMeshEndpoint(endpoint: string | null): Promise<MeshNodeIdentity> {
  return await withIdentityMutation(() => setLocalMeshEndpointUnlocked(endpoint, true));
}

async function setLocalMeshExecutionConfigurationUnlocked(
  updates: Pick<ExecutionNodeConfiguration, "acceptRemoteExecution" | "repositoriesBasePath">
    & Partial<Pick<ExecutionNodeConfiguration, "preferredModel">>,
  expectedRevision?: number,
): Promise<MeshNodeIdentity> {
  let identity = await readStoredIdentity();
  if (!identity) {
    await ensureLocalMeshNodeIdentityUnlocked();
    identity = await readStoredIdentity();
  }
  if (!identity) {
    throw new DomainError(
      "mesh_node_identity_missing",
      "The mesh node identity is unavailable.",
    );
  }
  if (
    expectedRevision !== undefined
    && identity.execution.revision !== expectedRevision
  ) {
    throw new DomainError(
      "mesh_execution_configuration_stale",
      "The Mesh execution configuration changed before it could be saved.",
    );
  }
  const repositoriesBasePath = updates.repositoriesBasePath?.trim() || null;
  const preferredModel = updates.preferredModel === undefined
    ? identity.execution.preferredModel
    : updates.preferredModel;
  if (
    identity.execution.acceptRemoteExecution === updates.acceptRemoteExecution
    && identity.execution.repositoriesBasePath === repositoriesBasePath
    && JSON.stringify(identity.execution.preferredModel) === JSON.stringify(preferredModel)
  ) {
    return publicIdentity(identity);
  }
  const updated: StoredMeshNodeIdentity = {
    ...identity,
    execution: {
      ...identity.execution,
      acceptRemoteExecution: updates.acceptRemoteExecution,
      repositoriesBasePath,
      preferredModel,
      revision: identity.execution.revision + 1,
    },
    updatedAt: new Date().toISOString(),
  };
  await upsertIdentity(updated);
  return publicIdentity(updated);
}

export async function setLocalMeshExecutionConfiguration(
  updates: Pick<ExecutionNodeConfiguration, "acceptRemoteExecution" | "repositoriesBasePath">
    & Partial<Pick<ExecutionNodeConfiguration, "preferredModel">>,
  expectedRevision?: number,
): Promise<MeshNodeIdentity> {
  return await withIdentityMutation(
    () => setLocalMeshExecutionConfigurationUnlocked(updates, expectedRevision),
  );
}

export async function requireLocalMeshExecutionCapability(
  capability: keyof ExecutionHostCapabilities,
  minimumVersion = 1,
): Promise<ExecutionNodeConfiguration> {
  return await requireLocalMeshExecutionAnyCapability(
    [capability],
    { [capability]: minimumVersion },
  );
}

export async function requireLocalMeshExecutionAnyCapability(
  capabilities: readonly (keyof ExecutionHostCapabilities)[],
  minimumVersions: Partial<Record<keyof ExecutionHostCapabilities, number>> = {},
): Promise<ExecutionNodeConfiguration> {
  const identity = await ensureLocalMeshNodeIdentity();
  const execution = identity.execution;
  const runtimeCapabilities = getDefaultExecutionCapabilities();
  if (!execution?.acceptRemoteExecution) {
    throw new DomainError(
      "mesh_remote_execution_disabled",
      "This Mesh node does not accept remote execution.",
    );
  }
  if (!capabilities.some((capability) => (
    (runtimeCapabilities[capability] ?? 0) >= (minimumVersions[capability] ?? 1)
  ))) {
    const capability = capabilities.join(" or ");
    throw new DomainError(
      "mesh_execution_capability_unavailable",
      `This Mesh node does not provide the ${capability} capability.`,
      {
        details: capabilities.length === 1
          ? {
              capability: capabilities[0],
              minimumVersion: minimumVersions[capabilities[0]!] ?? 1,
            }
          : {
              capabilities,
              minimumVersions,
            },
      },
    );
  }
  return {
    ...execution,
    capabilities: runtimeCapabilities,
  };
}

export async function getLocalMeshSigningMigrationState(): Promise<LocalMeshSigningMigrationState> {
  await ensureLocalMeshNodeIdentity();
  const identity = await readStoredIdentity();
  if (!identity) {
    throw new DomainError("mesh_node_identity_missing", "The local mesh node identity is unavailable.");
  }
  return {
    nodeId: identity.nodeId,
    primary: {
      publicKey: identity.publicKey,
      fingerprint: identity.fingerprint,
      algorithm: getMeshSigningKeyAlgorithm(identity.publicKey),
    },
    legacy: identity.legacySigning
      ? {
          publicKey: identity.legacySigning.publicKey,
          fingerprint: identity.legacySigning.fingerprint,
          algorithm: getMeshSigningKeyAlgorithm(identity.legacySigning.publicKey),
          migrationProof: identity.legacySigning.migrationProof,
        }
      : null,
    encryptionAlgorithm: getMeshEncryptionKeyAlgorithm(identity.encryptionPublicKey),
    legacyEncryption: identity.legacyEncryption
      ? {
          publicKey: identity.legacyEncryption.publicKey,
          algorithm: getMeshEncryptionKeyAlgorithm(identity.legacyEncryption.publicKey),
        }
      : null,
  };
}

/**
 * Retire the retained legacy Ed25519 signing and legacy encryption private keys
 * once every active peer has confirmed the node's P-384 key (or been revoked).
 */
export async function maybeDiscardLocalLegacyMeshSigningKey(): Promise<boolean> {
  return await withIdentityMutation(async () => {
    const identity = await readStoredIdentity();
    if (!identity?.legacySigning && !identity?.legacyEncryption) return false;
    if (await hasAnyActivePeersForLegacyRetention(identity.fingerprint)) {
      return false;
    }
    const {
      legacySigning: _removedSigning,
      legacyEncryption: _removedEncryption,
      ...next
    } = identity;
    const updated: StoredMeshNodeIdentity = {
      ...next,
      updatedAt: new Date().toISOString(),
    };
    await upsertIdentity(updated);
    log.info("Discarded legacy Mesh keys after all active peers confirmed P-384", {
      nodeId: identity.nodeId,
      fingerprint: identity.fingerprint,
    });
    return true;
  });
}

export interface ResolvedMeshSigningCredentials {
  nodeId: string;
  publicKey: string;
  fingerprint: string;
  encryptionPublicKey: string;
  useLegacy: boolean;
  sign(payload: string): Promise<string>;
}

/**
 * Choose primary (P-384) vs retained legacy (Ed25519 / legacy encryption)
 * credentials for a peer based on whether that peer has confirmed our primary key.
 */
export async function resolveMeshSigningCredentials(
  confirmedFingerprint?: string | null,
): Promise<ResolvedMeshSigningCredentials> {
  await ensureLocalMeshNodeIdentity();
  const identity = await readStoredIdentity();
  if (!identity) {
    throw new DomainError("mesh_node_identity_missing", "The local mesh node identity is unavailable.");
  }
  const peerUnconfirmed = confirmedFingerprint !== identity.fingerprint;
  const useLegacy = Boolean(identity.legacySigning && peerUnconfirmed);
  const useLegacyEncryption = Boolean(identity.legacyEncryption && peerUnconfirmed);
  const publicKey = useLegacy ? identity.legacySigning!.publicKey : identity.publicKey;
  const fingerprint = useLegacy ? identity.legacySigning!.fingerprint : identity.fingerprint;
  const encryptionPublicKey = useLegacyEncryption
    ? identity.legacyEncryption!.publicKey
    : identity.encryptionPublicKey;
  return {
    nodeId: identity.nodeId,
    publicKey,
    fingerprint,
    encryptionPublicKey,
    useLegacy,
    sign: (payload: string) => signMeshPayload(payload, { useLegacy }),
  };
}

/**
 * Sign a canonical request payload with the local node private key.
 */
export async function signMeshPayload(
  payload: string,
  options: { useLegacy?: boolean } = {},
): Promise<string> {
  const privateKey = await getLocalMeshSigningKey(options);
  return signPayloadWithKey(payload, privateKey);
}

/**
 * Sign a payload with the retained legacy Ed25519 key when dual-key migration
 * is still active; returns null once the legacy key has been retired.
 */
export async function signMeshPayloadLegacy(payload: string): Promise<string | null> {
  await ensureLocalMeshNodeIdentity();
  const identity = await readStoredIdentity();
  if (!identity?.legacySigning) return null;
  return signPayloadWithKey(payload, createPrivateKey(identity.legacySigning.privateKey));
}

/**
 * Verify a node signature without loading or exposing a local private key.
 */
export function verifyMeshPayloadSignature(
  payload: string,
  signature: string,
  publicKey: string,
): boolean {
  try {
    return verifyPayloadSignatureWithKey(payload, signature, publicKey);
  } catch (error) {
    log.debug("Mesh signature verification failed", { error: String(error) });
    return false;
  }
}

/**
 * Expose the local signing key only to the transport boundary.
 */
export async function getLocalMeshSigningKey(
  options: { useLegacy?: boolean } = {},
): Promise<KeyObject> {
  const identity = await readStoredIdentity();
  if (!identity) {
    await ensureLocalMeshNodeIdentity();
  }
  const resolvedIdentity = identity ?? await readStoredIdentity();
  if (!resolvedIdentity) {
    throw new DomainError("mesh_node_identity_missing", "The local mesh node identity is unavailable.");
  }
  if (options.useLegacy && resolvedIdentity.legacySigning) {
    return createPrivateKey(resolvedIdentity.legacySigning.privateKey);
  }
  return createPrivateKey(resolvedIdentity.privateKey);
}

/**
 * Local cryptographic identity for server-to-server mesh requests.
 *
 * The private key is kept in the data directory and is never returned by the
 * public identity helpers or replicated to another node.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  sign,
  verify,
} from "node:crypto";
import { mkdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createLogger } from "@pablozaiden/webapp/server";
import { DomainError } from "../domain/domain-error";
import { isP256Key } from "../lib/p256";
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
import { getDataDir, getDatabase } from "./database";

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

interface StoredMeshNodeIdentity {
  version: number;
  nodeId: string;
  instanceName: string | null;
  meshEndpoint: string | null;
  managedMeshEndpoint: string | null;
  publicKey: string;
  privateKey: string;
  fingerprint: string;
  encryptionPublicKey: string;
  encryptionPrivateKey: string;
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
  execution_config_json: string | null;
  created_at: string;
  updated_at: string;
}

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

function identityFilePath(): string {
  return join(getDataDir(), "mesh", IDENTITY_FILE_NAME);
}

function asPem(value: string | Buffer): string {
  return typeof value === "string" ? value : value.toString("utf8");
}

function createMeshEncryptionKeyPair(): {
  publicKey: string;
  privateKey: string;
} {
  const encryptionKeys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    publicKey: asPem(encryptionKeys.publicKey.export({ format: "pem", type: "spki" })),
    privateKey: asPem(encryptionKeys.privateKey.export({ format: "pem", type: "pkcs8" })),
  };
}

export function getMeshEncryptionKeyAlgorithm(publicKey: string): "rsa" | "p256" {
  try {
    const key = createPublicKey(publicKey);
    if (isP256Key(key)) return "p256";
    if (key.asymmetricKeyType === "rsa") return "rsa";
    throw new Error("Unsupported Mesh encryption key algorithm.");
  } catch (error) {
    throw new DomainError(
      "mesh_encryption_identity_invalid",
      "The mesh encryption public key is invalid.",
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

  return identity;
}

async function readStoredIdentity(): Promise<StoredMeshNodeIdentity | null> {
  const file = Bun.file(identityFilePath());
  if (!(await file.exists())) {
    return null;
  }
  return parseStoredIdentity(await file.text());
}

async function writeStoredIdentity(identity: StoredMeshNodeIdentity): Promise<void> {
  const path = identityFilePath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(identity, null, 2), { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

function createStoredIdentity(
  instanceName: string | null = null,
  meshEndpoint: string | null = null,
  execution?: ExecutionNodeConfiguration,
): StoredMeshNodeIdentity {
  const signingKeys = generateKeyPairSync("ed25519");
  const encryptionKeys = createMeshEncryptionKeyPair();
  const { publicKey, privateKey } = signingKeys;
  const publicKeyPem = asPem(publicKey.export({ format: "pem", type: "spki" }));
  const privateKeyPem = asPem(privateKey.export({ format: "pem", type: "pkcs8" }));
  const now = new Date().toISOString();
  return {
    version: IDENTITY_FILE_VERSION,
    nodeId: crypto.randomUUID(),
    instanceName,
    meshEndpoint,
    managedMeshEndpoint: null,
    publicKey: publicKeyPem,
    privateKey: privateKeyPem,
    fingerprint: getMeshNodeFingerprint(publicKeyPem),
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

function upsertIdentityRows(identity: StoredMeshNodeIdentity): void {
  const db = getDatabase();
  const now = new Date().toISOString();
  db.run(`
    INSERT INTO mesh_node_identity (
      singleton, node_id, instance_name, mesh_endpoint, public_key, fingerprint,
      encryption_public_key, execution_config_json, created_at, updated_at
    ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(singleton) DO UPDATE SET
      node_id = excluded.node_id,
      instance_name = excluded.instance_name,
      mesh_endpoint = excluded.mesh_endpoint,
      public_key = excluded.public_key,
      fingerprint = excluded.fingerprint,
      encryption_public_key = excluded.encryption_public_key,
      execution_config_json = excluded.execution_config_json,
      updated_at = excluded.updated_at
  `, [
    identity.nodeId,
    identity.instanceName,
    identity.meshEndpoint,
    identity.publicKey,
    identity.fingerprint,
    identity.encryptionPublicKey,
    JSON.stringify(identity.execution),
    identity.createdAt,
    now,
  ]);
}

/**
 * Ensure that this data directory has a durable node identity.
 *
 * If the database row is missing while the identity file remains, remove the
 * stale file and generate a fresh identity.
 */
export async function ensureLocalMeshNodeIdentity(): Promise<MeshNodeIdentity> {
  return await withIdentityMutation(ensureLocalMeshNodeIdentityUnlocked);
}

async function ensureLocalMeshNodeIdentityUnlocked(): Promise<MeshNodeIdentity> {
  const db = getDatabase();
  const row = db.query(`
    SELECT node_id, instance_name, mesh_endpoint, public_key, fingerprint,
      encryption_public_key, execution_config_json, created_at, updated_at
    FROM mesh_node_identity
    WHERE singleton = 1
  `).get() as MeshNodeIdentityRow | null;
  let stored = await readStoredIdentity();

  if (!row && stored) {
    // Post-migration cleanup: DB was cleared, delete stale identity file
    log.info("Clearing stale mesh identity file after migration", {
      nodeId: stored.nodeId,
    });
    try {
      await unlink(identityFilePath());
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        throw new DomainError(
          "mesh_node_identity_reset_failed",
          "The stale Mesh identity could not be removed.",
          { cause: error },
        );
      }
    }
    stored = null;
  } else if (row && !stored) {
    throw new DomainError(
      "mesh_node_identity_missing",
      "The mesh node private identity is missing from the data directory.",
      { details: { nodeId: row.node_id } },
    );
  }

  let identity = stored ?? createStoredIdentity();
  const encryptionAlgorithm = getMeshEncryptionKeyAlgorithm(identity.encryptionPublicKey);
  // The key file is committed first. A restart can finish projecting it into
  // SQLite as long as all of the original signing identity still matches.
  const pendingCurveProjection = encryptionAlgorithm === "p256"
    && Boolean(row?.encryption_public_key && row.encryption_public_key !== identity.encryptionPublicKey
      && getMeshEncryptionKeyAlgorithm(row.encryption_public_key) === "rsa");
  if (row && (
    row.node_id !== identity.nodeId
    || (row.instance_name ?? null) !== identity.instanceName
    || (row.mesh_endpoint ?? null) !== identity.meshEndpoint
    || row.public_key !== identity.publicKey
    || row.fingerprint !== identity.fingerprint
    || (row.encryption_public_key !== null && row.encryption_public_key !== identity.encryptionPublicKey && !pendingCurveProjection)
  )) {
    throw new DomainError(
      "mesh_node_identity_mismatch",
      "The mesh node identity in the database does not match the local private identity.",
      { details: { nodeId: row.node_id } },
    );
  }

  if (!stored) {
    await writeStoredIdentity(identity);
    log.info("Generated local mesh node identity", {
      nodeId: identity.nodeId,
      fingerprint: identity.fingerprint,
    });
  } else if (encryptionAlgorithm === "rsa") {
    const keys = createMeshEncryptionKeyPair();
    identity = {
      ...identity,
      encryptionPublicKey: keys.publicKey,
      encryptionPrivateKey: keys.privateKey,
      updatedAt: new Date().toISOString(),
    };
    await writeStoredIdentity(identity);
    log.info("Migrated Mesh encryption identity to P-256", { nodeId: identity.nodeId });
  }
  upsertIdentityRows(identity);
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
  await writeStoredIdentity(updated);
  upsertIdentityRows(updated);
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
  await writeStoredIdentity(updated);
  upsertIdentityRows(updated);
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
  await writeStoredIdentity(updated);
  upsertIdentityRows(updated);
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

/**
 * Sign a canonical request payload with the local node private key.
 */
export async function signMeshPayload(payload: string): Promise<string> {
  const identity = await readStoredIdentity();
  if (!identity) {
    await ensureLocalMeshNodeIdentity();
  }
  const resolvedIdentity = identity ?? await readStoredIdentity();
  if (!resolvedIdentity) {
    throw new DomainError("mesh_node_identity_missing", "The local mesh node identity is unavailable.");
  }
  const privateKey = createPrivateKey(resolvedIdentity.privateKey);
  return sign(null, Buffer.from(payload, "utf8"), privateKey).toString("base64url");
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
    return verify(
      null,
      Buffer.from(payload, "utf8"),
      createPublicKey(publicKey),
      Buffer.from(signature, "base64url"),
    );
  } catch (error) {
    log.debug("Mesh signature verification failed", { error: String(error) });
    return false;
  }
}

/**
 * Expose the local signing key only to the transport boundary.
 */
export async function getLocalMeshSigningKey(): Promise<KeyObject> {
  const identity = await readStoredIdentity();
  if (!identity) {
    await ensureLocalMeshNodeIdentity();
  }
  const resolvedIdentity = identity ?? await readStoredIdentity();
  if (!resolvedIdentity) {
    throw new DomainError("mesh_node_identity_missing", "The local mesh node identity is unavailable.");
  }
  return createPrivateKey(resolvedIdentity.privateKey);
}

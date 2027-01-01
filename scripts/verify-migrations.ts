/**
 * Verifies SQLite schema migrations against realistic pre-seeded databases
 * with pre-existing account tables, then boots the compiled Clanky binary
 * twice to confirm startup and restart idempotency.
 *
 * Scenarios:
 *   1. Full chain: consolidated baseline (v56) + pre-existing webapp_* tables
 *      + legacy sidecar files -> latest schema.
 *   2. Rich modern populated state: v110 (all post-baseline tables populated
 *      and pre-111 webapp_signing_keys) -> latest schema (111..latest).
 *
 * Usage:
 *   bun run test:migrations
 */

import { Database } from "bun:sqlite";
import { deepStrictEqual } from "node:assert";
import { createCipheriv, createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createBaseSchema } from "../src/persistence/base-schema";
import { migrateControllerRelaySigningKey } from "../src/persistence/controller-relay-pairing";
import { closeDatabase, initializeDatabase } from "../src/persistence/database";
import { listPendingWorkerRevocations } from "../src/persistence/mesh";
import { getMeshNodeFingerprint } from "../src/persistence/mesh-node-identity";
import { MeshManager, PENDING_WORKER_REVOCATION_TTL_MS } from "../src/core/mesh-manager";
import {
  BASELINE_SCHEMA_VERSION,
  getSchemaVersion,
  migrations,
} from "../src/persistence/migrations";
import { assertSchemaInventory } from "../src/persistence/schema-inventory";
import {
  createDefaultExecutionNodeConfiguration,
  createExecutionHostRuntimeSnapshot,
} from "../src/shared/execution-host";
import {
  currentEnvironment,
  findFreeLoopbackPort,
  readProcessDiagnostics,
  startManagedProcess,
  stopManagedProcess,
  waitForHttp,
} from "../tests/e2e/support/process";
import { operationSignal } from "../tests/e2e/support/timeouts";

const ROOT_DIR = resolve(import.meta.dir, "..");
const BINARY_PATH = resolve(ROOT_DIR, "dist", "clanky");
const FROZEN_MODERN_VERSION = 110;
const LATEST_VERSION = migrations.reduce(
  (max, migration) => Math.max(max, migration.version),
  BASELINE_SCHEMA_VERSION,
);
const NOW = "2026-01-15T12:00:00.000Z";
const FUTURE = "2030-01-15T12:00:00.000Z";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Migration verification failed: ${message}`);
  }
}

function generateEd25519KeyPair(): { publicKey: string; privateKey: string; fingerprint: string } {
  const pair = generateKeyPairSync("ed25519");
  const publicKey = pair.publicKey.export({ format: "pem", type: "spki" }).toString();
  const privateKey = pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  return { publicKey, privateKey, fingerprint: getMeshNodeFingerprint(publicKey) };
}

function generateP256KeyPair(): {
  publicKey: string;
  privateKey: string;
  publicJwk: string;
  privateJwk: string;
} {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const publicKey = pair.publicKey.export({ format: "pem", type: "spki" }).toString();
  const privateKey = pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const publicJwk = JSON.stringify(pair.publicKey.export({ format: "jwk" }));
  const privateJwk = JSON.stringify(pair.privateKey.export({ format: "jwk" }));
  return { publicKey, privateKey, publicJwk, privateJwk };
}

function encryptLegacyCredential(key: Buffer, plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString("base64")}.${tag.toString("base64")}.${body.toString("base64")}`;
}

function createPre111AccountTables(db: Database, options: { includePostV56AccountColumns: boolean }): void {
  if (options.includePostV56AccountColumns) {
    db.exec("ALTER TABLE webapp_users ADD COLUMN auth_initialized INTEGER NOT NULL DEFAULT 1");
    db.exec("ALTER TABLE webapp_api_keys ADD COLUMN kind TEXT NOT NULL DEFAULT 'user'");
    db.exec("ALTER TABLE webapp_api_keys ADD COLUMN managed_by TEXT");
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS webapp_preferences (
      key TEXT NOT NULL,
      user_id TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (key, user_id)
    );
    CREATE TABLE IF NOT EXISTS webapp_user_setup_links (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,
      created_by_user_id TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      consumed_at TEXT,
      FOREIGN KEY (user_id) REFERENCES webapp_users(id) ON DELETE CASCADE,
      FOREIGN KEY (created_by_user_id) REFERENCES webapp_users(id) ON DELETE SET NULL
    );
    CREATE TABLE IF NOT EXISTS webapp_audit_events (
      id TEXT PRIMARY KEY,
      event_type TEXT NOT NULL,
      actor_user_id TEXT,
      target_user_id TEXT,
      metadata TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (actor_user_id) REFERENCES webapp_users(id) ON DELETE SET NULL,
      FOREIGN KEY (target_user_id) REFERENCES webapp_users(id) ON DELETE SET NULL
    );
    CREATE TABLE IF NOT EXISTS webapp_passwords (
      user_id TEXT PRIMARY KEY,
      hash TEXT NOT NULL,
      version INTEGER NOT NULL,
      FOREIGN KEY (user_id) REFERENCES webapp_users(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS webapp_signing_keys (
      kid TEXT PRIMARY KEY,
      alg TEXT NOT NULL,
      public_jwk TEXT NOT NULL,
      private_jwk TEXT NOT NULL,
      created_at TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_webapp_signing_keys_active
      ON webapp_signing_keys(active) WHERE active = 1;
    CREATE TABLE IF NOT EXISTS webapp_oauth_authorizations (
      request_hash TEXT PRIMARY KEY,
      code_hash TEXT UNIQUE,
      expires_at REAL NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS webapp_oauth_sessions (
      id TEXT PRIMARY KEY,
      family_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      access_hash TEXT NOT NULL UNIQUE,
      refresh_hash TEXT UNIQUE,
      expires_at REAL NOT NULL,
      data TEXT NOT NULL
    );
  `);
}

function recordHistoricalMigrations(db: Database, maxVersion: number): void {
  const insert = db.query("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)");
  for (const migration of migrations) {
    if (migration.version <= maxVersion) {
      insert.run(migration.version, migration.name, NOW);
    }
  }
}

function buildLegacyNodeIdentityDocument(
  nodeId: string,
  signing: { publicKey: string; privateKey: string; fingerprint: string },
  encryption: { publicKey: string; privateKey: string },
): string {
  const capabilities = createExecutionHostRuntimeSnapshot(
    process.platform,
    process.arch,
  ).capabilities;
  return JSON.stringify({
    version: 1,
    nodeId,
    instanceName: "Migration Test Controller",
    meshEndpoint: null,
    managedMeshEndpoint: null,
    publicKey: signing.publicKey,
    privateKey: signing.privateKey,
    fingerprint: signing.fingerprint,
    encryptionPublicKey: encryption.publicKey,
    encryptionPrivateKey: encryption.privateKey,
    execution: createDefaultExecutionNodeConfiguration(
      "Migration Test Controller",
      null,
      capabilities,
    ),
    createdAt: NOW,
    updatedAt: NOW,
  });
}

function getColumnNames(db: Database, tableName: string): string[] {
  return (db.query(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>).map(
    (row) => row.name,
  );
}

async function bootBinaryAndVerify(
  dataDir: string,
  homeDir: string,
  logsDir: string,
  label: string,
  verifyHttp?: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const port = await findFreeLoopbackPort();
  const baseUrl = `http://127.0.0.1:${String(port)}`;
  const stdoutPath = join(logsDir, `${label}-${String(port)}.stdout.log`);
  const stderrPath = join(logsDir, `${label}-${String(port)}.stderr.log`);
  const env = currentEnvironment({
    CLANKY_DATA_DIR: dataDir,
    CLANKY_DATABASE_URL: undefined,
    CLANKY_DISABLE_PASSKEY: "true",
    CLANKY_HOST: "127.0.0.1",
    CLANKY_PORT: String(port),
    CLANKY_LOG_LEVEL: "warn",
    HOME: homeDir,
    NODE_ENV: "production",
  });
  const proc = startManagedProcess([BINARY_PATH, "serve"], {
    cwd: ROOT_DIR,
    env,
    stdoutPath,
    stderrPath,
  });
  try {
    await waitForHttp(`${baseUrl}/api/health`, proc);
    if (verifyHttp) {
      await verifyHttp(baseUrl);
    }
  } catch (error) {
    const diagnostics = await readProcessDiagnostics(proc);
    throw new Error(`${label} failed:\n${diagnostics}`, { cause: error });
  } finally {
    await stopManagedProcess(proc);
  }
}

function verifyCommonPostUpgradeInvariants(db: Database, label: string): void {
  const version = getSchemaVersion(db);
  assert(
    version === LATEST_VERSION,
    `[${label}] expected schema version ${LATEST_VERSION}, got ${version}`,
  );
  assertSchemaInventory(db);

  const fkViolations = db.query("PRAGMA foreign_key_check").all();
  assert(
    fkViolations.length === 0,
    `[${label}] foreign_key_check returned violations: ${JSON.stringify(fkViolations.slice(0, 5))}`,
  );

  const integrity = db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all();
  assert(
    integrity.length === 1 && integrity[0]?.integrity_check === "ok",
    `[${label}] integrity_check failed: ${JSON.stringify(integrity)}`,
  );

  const signingKeyColumns = getColumnNames(db, "webapp_signing_keys");
  assert(
    signingKeyColumns.includes("retired_at"),
    `[${label}] webapp_signing_keys is missing retired_at column`,
  );

  const protocolRow = db.query<{ current_version: number }, []>(
    "SELECT current_version FROM mesh_protocol_state WHERE singleton = 1",
  ).get();
  assert(
    protocolRow !== null && protocolRow.current_version >= 9,
    `[${label}] expected mesh_protocol_state.current_version >= 9, got ${JSON.stringify(protocolRow)}`,
  );
}

async function runScenario(
  version: number,
  verify: (paths: { dataDir: string; homeDir: string; logsDir: string; workspaceDir: string }) => Promise<void>,
): Promise<void> {
  const startedAt = performance.now();
  const runDir = await mkdtemp(join(tmpdir(), `clanky-migration-v${version}-`));
  const dataDir = join(runDir, "data");
  const homeDir = join(runDir, "home");
  const logsDir = join(runDir, "logs");
  const workspaceDir = join(runDir, "workspace");

  try {
    await Promise.all([
      mkdir(join(dataDir, "mesh"), { recursive: true, mode: 0o700 }),
      mkdir(homeDir, { recursive: true, mode: 0o700 }),
      mkdir(logsDir, { recursive: true, mode: 0o700 }),
      mkdir(workspaceDir, { recursive: true, mode: 0o700 }),
    ]);
    await verify({ dataDir, homeDir, logsDir, workspaceDir });
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
  console.log(`PASS v${version} -> v${LATEST_VERSION} (including restart) in ${Math.round(performance.now() - startedAt)}ms`);
}

async function readVoiceSettings(baseUrl: string, suffix = "") {
  const path = `/api/voice/settings${suffix}`;
  let response: Response | undefined;
  try {
    response = await fetch(`${baseUrl}${path}`, { signal: operationSignal() });
    assert(response.ok, `GET ${path} failed with ${response.status}`);
    return await response.json();
  } catch (cause) {
    throw new Error(`GET ${path} failed (${response?.status ?? "no response"})`, { cause });
  }
}

function insertLegacyMeshPeers(db: Database): void {
  const workerSigning = generateEd25519KeyPair();
  const workerEncryption = generateP256KeyPair();
  const controllerSigning = generateEd25519KeyPair();
  const controllerEncryption = generateP256KeyPair();
  db.run(
    `INSERT INTO mesh_worker_registrations (
       worker_node_id, local_user_id, worker_instance_name, worker_endpoint,
       worker_public_key, worker_fingerprint, worker_encryption_public_key, created_at, updated_at
     ) VALUES ('worker-1', 'owner-1', 'Worker 1', 'https://worker.example.test:8443', ?, ?, ?, ?, ?)`,
    [workerSigning.publicKey, workerSigning.fingerprint, workerEncryption.publicKey, NOW, NOW],
  );
  db.run(
    `INSERT INTO mesh_controller_grants (
       controller_node_id, controller_instance_name, controller_public_key,
       controller_fingerprint, controller_encryption_public_key, created_at, updated_at
     ) VALUES ('controller-1', 'Controller 1', ?, ?, ?, ?, ?)`,
    [controllerSigning.publicKey, controllerSigning.fingerprint, controllerEncryption.publicKey, NOW, NOW],
  );
}

async function runBaselineV56Scenario(): Promise<void> {
  await runScenario(56, async ({ dataDir, homeDir, logsDir, workspaceDir }) => {
    const installationId = crypto.randomUUID();
    const legacyKey = randomBytes(32);
    const voiceSecret = "sk-migration-v56-voice-secret";
    const liveSecret = "sk-migration-v56-live-secret";
    const localSigning = generateEd25519KeyPair();
    const localEncryption = generateP256KeyPair();
    const relaySigning = generateEd25519KeyPair();
    const jwtSigning = generateP256KeyPair();
    const localNodeId = crypto.randomUUID();

    await Promise.all([
      writeFile(join(dataDir, "installation-id"), `${installationId}\n`, { mode: 0o600 }),
      writeFile(join(dataDir, "workspace-execution-target.key"), `${legacyKey.toString("base64")}\n`, {
        mode: 0o600,
      }),
      writeFile(join(dataDir, "config.json"), JSON.stringify({ version: 1 }), { mode: 0o600 }),
      writeFile(
        join(dataDir, "mesh", "node-identity.json"),
        buildLegacyNodeIdentityDocument(localNodeId, localSigning, localEncryption),
        { mode: 0o600 },
      ),
    ]);

    const dbPath = join(dataDir, "clanky.db");
    const db = new Database(dbPath);
    try {
      db.exec("PRAGMA foreign_keys = ON");
      createBaseSchema(db);
      createPre111AccountTables(db, { includePostV56AccountColumns: false });
      recordHistoricalMigrations(db, BASELINE_SCHEMA_VERSION);

      db.run(
        `INSERT INTO webapp_users (id, username, role, auth_version, created_at, updated_at)
         VALUES ('owner-1', 'owner', 'owner', 1, ?, ?)`,
        [NOW, NOW],
      );
      db.run(
        `INSERT INTO webapp_preferences (key, user_id, value, updated_at)
         VALUES ('theme', 'owner-1', '"dark"', ?)`,
        [NOW],
      );
      db.run(
        `INSERT INTO webapp_passwords (user_id, hash, version)
         VALUES ('owner-1', 'scrypt$stub', 1)`,
      );
      db.run(
        `INSERT INTO webapp_api_keys (id, user_id, name, prefix, token_hash, scopes, created_at)
         VALUES ('key-1', 'owner-1', 'Migration Test Key', 'clk_test', ?, '["*"]', ?)`,
        [createHash("sha256").update("v56-api-key").digest("hex"), NOW],
      );
      db.run(
        `INSERT INTO webapp_signing_keys (kid, alg, public_jwk, private_jwk, created_at, active)
         VALUES ('legacy-es256-kid', 'ES256', ?, ?, ?, 1)`,
        [jwtSigning.publicJwk, jwtSigning.privateJwk, NOW],
      );

      db.run(
        `INSERT INTO execution_hosts (id, user_id, kind, source_id, target_key, revision, created_at, updated_at)
         VALUES ('host-local', 'owner-1', 'local', 'local', 'local', 1, ?, ?)`,
        [NOW, NOW],
      );
      db.run(
        `INSERT INTO execution_hosts (id, user_id, kind, source_id, target_key, revision, revoked_at, created_at, updated_at)
         VALUES ('host-orphan-ssh', 'owner-1', 'ssh', 'old-ssh', 'ssh:old', 1, ?, ?, ?)`,
        [NOW, NOW, NOW],
      );
      db.run(
        `INSERT INTO workspaces (
           id, user_id, name, directory, workspace_type, execution_target_revision,
           execution_host_id, execution_host_revision, server_settings, created_at, updated_at
         ) VALUES ('ws-1', 'owner-1', 'Migrated Workspace', ?, 'git', 1, 'host-local', 1, ?, ?, ?)`,
        [workspaceDir, JSON.stringify({ agent: { provider: "copilot", model: "gpt-5" } }), NOW, NOW],
      );
      db.run(
        `INSERT INTO chats (
           id, user_id, name, source_kind, workspace_id, directory,
           created_at, updated_at, execution_host_id, execution_host_revision
         ) VALUES ('chat-1', 'owner-1', 'Migrated Chat', 'workspace', 'ws-1', ?, ?, ?, 'host-local', 1)`,
        [workspaceDir, NOW, NOW],
      );
      db.run(
        `INSERT INTO chat_transcript_entries (
           chat_id, user_id, entry_id, kind, timestamp, sequence, payload, created_at, updated_at, message_role
         ) VALUES ('chat-1', 'owner-1', 'entry-1', 'message', ?, 1, ?, ?, ?, 'user')`,
        [NOW, JSON.stringify({ id: "entry-1", role: "user", content: "hello", timestamp: NOW }), NOW, NOW],
      );
      db.run(
        `INSERT INTO chat_transcript_meta (chat_id, user_id, revision, entry_count, updated_at)
         VALUES ('chat-1', 'owner-1', 'rev-1', 1, ?)`,
        [NOW],
      );

      db.run(
        `INSERT INTO agents (
           id, user_id, name, workspace_id, directory, prompt,
           model_provider_id, model_model_id, schedule_start_at_local, schedule_timezone,
           schedule_interval_value, schedule_interval_unit, schedule_next_run_at,
           created_at, updated_at, status
         ) VALUES (
           'auto-1', 'owner-1', 'Legacy Agent', 'ws-1', ?, 'Check repository status',
           'copilot', 'gpt-5', '2026-01-15T12:00', 'UTC', 1, 'days', ?, ?, ?, 'idle'
         )`,
        [workspaceDir, FUTURE, NOW, NOW],
      );
      db.run(
        `INSERT INTO agent_runs (
           id, user_id, agent_id, status, trigger, scheduled_for, config_snapshot, created_at, updated_at
         ) VALUES ('run-1', 'owner-1', 'auto-1', 'completed', 'manual', ?, '{}', ?, ?)`,
        [NOW, NOW, NOW],
      );
      db.run(
        `INSERT INTO agent_run_transcript_entries (
           agent_run_id, user_id, entry_id, kind, timestamp, sequence, payload, created_at, updated_at, message_role
         ) VALUES ('run-1', 'owner-1', 'run-entry-1', 'message', ?, 1, ?, ?, ?, 'assistant')`,
        [NOW, JSON.stringify({ id: "run-entry-1", role: "assistant", content: "ok", timestamp: NOW }), NOW, NOW],
      );
      db.run(
        `INSERT INTO agent_run_transcript_meta (agent_run_id, user_id, revision, entry_count, updated_at)
         VALUES ('run-1', 'owner-1', 'rev-1', 1, ?)`,
        [NOW],
      );

      db.run(
        `INSERT INTO tasks (
           id, user_id, name, directory, prompt, created_at, updated_at,
           stop_pattern, git_branch_prefix, workspace_id
         ) VALUES ('task-1', 'owner-1', 'Legacy Task', ?, 'Old prompt', ?, ?, 'DONE', 'clanky/', 'ws-1')`,
        [workspaceDir, NOW, NOW],
      );
      db.run(
        `INSERT INTO task_transcript_entries (
           task_id, user_id, entry_id, kind, timestamp, sequence, payload, created_at, updated_at, message_role
         ) VALUES ('task-1', 'owner-1', 'task-entry-1', 'message', ?, 1, ?, ?, ?, 'user')`,
        [NOW, JSON.stringify({ id: "task-entry-1", role: "user", content: "task", timestamp: NOW }), NOW, NOW],
      );
      db.run(
        `INSERT INTO task_transcript_meta (task_id, user_id, revision, entry_count, updated_at)
         VALUES ('task-1', 'owner-1', 'rev-1', 1, ?)`,
        [NOW],
      );
      db.run(
        `INSERT INTO review_comments (id, user_id, task_id, review_cycle, comment_text, created_at)
         VALUES ('rc-1', 'owner-1', 'task-1', 1, 'Legacy review comment', ?)`,
        [NOW],
      );
      db.run(
        `INSERT INTO sessions (backend_name, task_id, session_id, created_at)
         VALUES ('copilot', 'task-1', 'legacy-session-1', ?)`,
        [NOW],
      );

      db.run(
        `INSERT INTO preferences (key, user_id, value) VALUES ('voiceProviderSettings', 'owner-1', ?)`,
        [
          JSON.stringify({
            version: 3,
            baseUrl: "https://api.openai.com/v1",
            apiKeyCiphertext: encryptLegacyCredential(legacyKey, voiceSecret),
            models: { transcription: "gpt-4o-mini-transcribe", text: "gpt-4o-mini" },
            languageHints: ["en"],
            validation: {
              transcription: { state: "valid", checkedAt: NOW, error: null },
              text: { state: "valid", checkedAt: NOW, error: null },
              live: { state: "valid", checkedAt: NOW, error: null },
            },
            live: {
              useVoiceProvider: false,
              baseUrl: "https://api.openai.com/v1",
              apiKeyCiphertext: encryptLegacyCredential(legacyKey, liveSecret),
              model: "gpt-realtime",
              personalInstructions: "",
            },
          }),
        ],
      );

      db.run(
        `INSERT INTO mesh_node_identity (
           singleton, node_id, public_key, fingerprint, created_at, updated_at, encryption_public_key, instance_name
         ) VALUES (1, ?, ?, ?, ?, ?, ?, 'Migration Test Controller')`,
        [localNodeId, localSigning.publicKey, localSigning.fingerprint, NOW, NOW, localEncryption.publicKey],
      );
      insertLegacyMeshPeers(db);
      db.run(
        `INSERT INTO mesh_controller_relay_pairing (
           singleton, relay_url, relay_public_key, relay_fingerprint,
           controller_node_id, controller_fingerprint, paired_at, updated_at
         ) VALUES (1, 'https://relay.example.test', ?, ?, ?, ?, ?, ?)`,
        [relaySigning.publicKey, relaySigning.fingerprint, localNodeId, localSigning.fingerprint, NOW, NOW],
      );
      db.run(
        `INSERT INTO mesh_enrollment_tokens (
           id, user_id, token_hash, name, controller_node_id, controller_fingerprint, created_at, expires_at
         ) VALUES ('tok-1', 'owner-1', ?, 'Token 1', ?, ?, ?, ?)`,
        [createHash("sha256").update("tok-1").digest("hex"), localNodeId, localSigning.fingerprint, NOW, FUTURE],
      );

      db.run(
        `INSERT INTO terminal_sessions (
           id, user_id, name, workspace_id, directory,
           execution_host_id, execution_host_revision, created_at, updated_at
         ) VALUES ('term-1', 'owner-1', 'Shell 1', 'ws-1', ?, 'host-local', 1, ?, ?)`,
        [workspaceDir, NOW, NOW],
      );
      db.run(
        `INSERT INTO preview_sessions (
           id, user_id, target_kind, workspace_id, execution_host_id, execution_host_revision,
           remote_host, remote_port, local_host, local_port, local_url, initial_path, created_at, updated_at
         ) VALUES (
           'prev-1', 'owner-1', 'workspace', 'ws-1', 'host-local', 1,
           '127.0.0.1', 3000, '127.0.0.1', 4000, 'http://127.0.0.1:4000', '/', ?, ?
         )`,
        [NOW, NOW],
      );
      db.run(
        `INSERT INTO provisioning_jobs (
           id, user_id, config_json, state_json, status, workspace_id,
           created_at, updated_at, execution_host_id, execution_host_revision
         ) VALUES ('job-1', 'owner-1', '{}', '{}', 'completed', 'ws-1', ?, ?, 'host-local', 1)`,
        [NOW, NOW],
      );
      db.run(
        `INSERT INTO provisioning_job_logs (id, job_id, source, text, timestamp)
         VALUES ('jlog-1', 'job-1', 'stdout', 'done', ?)`,
        [NOW],
      );
    } finally {
      db.close();
    }

    await bootBinaryAndVerify(dataDir, homeDir, logsDir, "v56-first-boot", async (baseUrl) => {
      const voice = await readVoiceSettings(baseUrl) as {
        apiKeyConfigured?: boolean;
        live?: { apiKeyConfigured?: boolean };
      } & Record<string, unknown>;
      assert(!("apiKey" in voice), "GET /api/voice/settings should omit apiKey");
      assert(voice.apiKeyConfigured === true, "legacy voice apiKeyConfigured should be true");
      assert(voice.live?.apiKeyConfigured === true, "legacy live voice apiKeyConfigured should be true");

      const voiceKey = await readVoiceSettings(baseUrl, "/api-key") as { apiKey?: string | null };
      assert(voiceKey.apiKey === voiceSecret, "legacy voice apiKey was not decrypted and preserved");

      const liveKey = await readVoiceSettings(baseUrl, "/live-api-key") as { apiKey?: string | null };
      assert(liveKey.apiKey === liveSecret, "legacy live voice apiKey was not decrypted and preserved");
    });

    await bootBinaryAndVerify(dataDir, homeDir, logsDir, "v56-second-boot");
    const upgraded = new Database(dbPath, { readonly: true });
    try {
      verifyCommonPostUpgradeInvariants(upgraded, "v56->latest");

      const workspace = upgraded.query<{ name: string }, []>(
        "SELECT name FROM workspaces WHERE id = 'ws-1'",
      ).get();
      assert(workspace?.name === "Migrated Workspace", "workspace row was not preserved");

      const chat = upgraded.query<{ name: string }, []>(
        "SELECT name FROM chats WHERE id = 'chat-1' AND user_id = 'owner-1' AND workspace_id = 'ws-1'",
      ).get();
      assert(chat?.name === "Migrated Chat", "chat row was not preserved");

      const automation = upgraded.query<{ name: string }, []>(
        "SELECT name FROM automations WHERE id = 'auto-1'",
      ).get();
      assert(automation?.name === "Legacy Agent", "legacy agent was not migrated to automations");

      const relay = upgraded.query<{ relay_url: string }, []>(
        "SELECT relay_url FROM mesh_controller_relays WHERE name = 'default'",
      ).get();
      assert(
        relay?.relay_url === "https://relay.example.test",
        "legacy relay pairing was not migrated to mesh_controller_relays",
      );

      const installRow = upgraded.query<{ id: string }, []>(
        "SELECT id FROM installation_identity WHERE singleton = 1",
      ).get();
      assert(installRow?.id === installationId, "legacy installation-id was not preserved");

      const orphanSsh = upgraded.query<{ count: number }, []>(
        "SELECT COUNT(*) AS count FROM execution_hosts WHERE kind = 'ssh'",
      ).get();
      assert(orphanSsh?.count === 0, "orphaned ssh execution_host was not retired");
    } finally {
      upgraded.close();
    }

  });
}

async function runPopulatedV110Scenario(): Promise<void> {
  await runScenario(FROZEN_MODERN_VERSION, async ({ dataDir, homeDir, logsDir, workspaceDir }) => {
    const pending = { id: "pending-1", content: "retry this", createdAt: NOW, clientId: "client-1" };
    const queued = { id: "queued-1", content: "then this", createdAt: NOW };
    const limit = { id: crypto.randomUUID(), kind: "quota" };
    const installationId = crypto.randomUUID();
    const localSigning = generateEd25519KeyPair();
    const localEncryption = generateP256KeyPair();
    const relaySigning = generateEd25519KeyPair();
    const guestSigning = generateEd25519KeyPair();
    const remoteCollabController = generateEd25519KeyPair();
    const localCollabClient = generateEd25519KeyPair();
    const jwtSigning = generateP256KeyPair();
    const localNodeId = crypto.randomUUID();

    await Promise.all([
      writeFile(join(dataDir, "installation-id"), `${installationId}\n`, { mode: 0o600 }),
      writeFile(join(dataDir, "config.json"), JSON.stringify({ version: 1 }), { mode: 0o600 }),
    ]);

    const dbPath = join(dataDir, "clanky.db");
    const db = new Database(dbPath);
    try {
      db.exec("PRAGMA foreign_keys = ON");
      createBaseSchema(db);
      createPre111AccountTables(db, { includePostV56AccountColumns: true });

      const insertMigration = db.query(
        "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
      );
      for (const migration of migrations) {
        if (migration.version > FROZEN_MODERN_VERSION) break;
        if (migration.transactional === false) {
          migration.up(db);
          insertMigration.run(migration.version, migration.name, NOW);
        } else {
          db.transaction(() => {
            migration.up(db);
            insertMigration.run(migration.version, migration.name, NOW);
          })();
        }
      }

      // Seed realistic rows across all modern v110 tables before upgrading 111..LATEST.
      db.run(
        `INSERT INTO webapp_users (id, username, role, auth_version, auth_initialized, created_at, updated_at)
         VALUES ('owner-1', 'owner', 'owner', 1, 1, ?, ?)`,
        [NOW, NOW],
      );
      db.run(
        `INSERT INTO webapp_passwords (user_id, hash, version)
         VALUES ('owner-1', 'scrypt$stub', 1)`,
      );
      db.run(
        `INSERT INTO webapp_api_keys (id, user_id, name, prefix, token_hash, scopes, created_at, kind)
         VALUES ('key-1', 'owner-1', 'Modern Key', 'clk_mod', ?, '["*"]', ?, 'user')`,
        [createHash("sha256").update("v110-api-key").digest("hex"), NOW],
      );
      db.run(
        `INSERT INTO webapp_signing_keys (kid, alg, public_jwk, private_jwk, created_at, active)
         VALUES ('v110-es256-kid', 'ES256', ?, ?, ?, 1)`,
        [jwtSigning.publicJwk, jwtSigning.privateJwk, NOW],
      );
      db.run(
        `INSERT INTO webapp_oauth_clients (issuer, client_id, data, expires_at, authorized)
         VALUES ('https://issuer.example.test', 'client-1', '{}', 4102444800, 1)`,
      );

      db.run(
        `INSERT INTO execution_hosts (id, user_id, kind, source_id, target_key, revision, created_at, updated_at)
         VALUES ('host-local', 'owner-1', 'local', 'local', 'local', 1, ?, ?)`,
        [NOW, NOW],
      );
      db.run(
        `INSERT INTO workspaces (
           id, user_id, name, directory, workspace_type, execution_target_revision,
           execution_host_id, execution_host_revision, server_settings, created_at, updated_at
         ) VALUES ('ws-1', 'owner-1', 'Modern Workspace', ?, 'git', 1, 'host-local', 1, '{}', ?, ?)`,
        [workspaceDir, NOW, NOW],
      );
      db.run(
        `INSERT INTO workspace_icons (workspace_id, user_id, mime_type, content, updated_at)
         VALUES ('ws-1', 'owner-1', 'image/svg+xml', ?, ?)`,
        [Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"), NOW],
      );
      db.run(
        `INSERT INTO chats (
           id, user_id, name, source_kind, workspace_id, directory,
           created_at, updated_at, execution_host_id, execution_host_revision, harness_state_json, queued_messages
         ) VALUES ('chat-1', 'owner-1', 'Modern Chat', 'workspace', 'ws-1', ?, ?, ?, 'host-local', 1, ?, ?)`,
        [workspaceDir, NOW, NOW, JSON.stringify({ providerLimit: { ...limit, pendingInput: pending } }), JSON.stringify([queued])],
      );
      db.run(
        `INSERT INTO chat_transcript_entries (
           chat_id, user_id, entry_id, kind, timestamp, sequence, payload, created_at, updated_at, message_role
         ) VALUES ('chat-1', 'owner-1', 'entry-1', 'message', ?, 1, '{"type":"message","role":"user","content":"hi"}', ?, ?, 'user')`,
        [NOW, NOW, NOW],
      );
      db.run(
        `INSERT INTO chat_transcript_meta (chat_id, user_id, revision, entry_count, updated_at)
         VALUES ('chat-1', 'owner-1', 'rev-1', 1, ?)`,
        [NOW],
      );
      db.run(
        `INSERT INTO conversation_attachment_locations (
           user_id, context_kind, context_id, location_id, execution_host_json, directory
         ) VALUES ('owner-1', 'chat', 'chat-1', 'loc-1', '{"kind":"local"}', ?)`,
        [workspaceDir],
      );

      db.run(
        `INSERT INTO automations (
           id, user_id, name, workspace_id, directory, prompt,
           model_provider_id, model_model_id, schedule_start_at_local, schedule_timezone,
           schedule_interval_value, schedule_interval_unit, schedule_next_run_at,
           created_at, updated_at, status
         ) VALUES (
           'auto-1', 'owner-1', 'Modern Automation', 'ws-1', ?, 'Run checks',
           'copilot', 'gpt-5', '2026-01-15T12:00', 'UTC', 1, 'days', ?, ?, ?, 'idle'
         )`,
        [workspaceDir, FUTURE, NOW, NOW],
      );
      db.run(
        `INSERT INTO automation_runs (
           id, user_id, automation_id, status, trigger, scheduled_for, config_snapshot, created_at, updated_at
         ) VALUES ('run-1', 'owner-1', 'auto-1', 'completed', 'manual', ?, '{}', ?, ?)`,
        [NOW, NOW, NOW],
      );
      db.run(
        `INSERT INTO automation_run_transcript_entries (
           automation_run_id, user_id, entry_id, kind, timestamp, sequence, payload, created_at, updated_at, message_role
         ) VALUES ('run-1', 'owner-1', 'run-entry-1', 'message', ?, 1, ?, ?, ?, 'assistant')`,
        [NOW, JSON.stringify({ id: "run-entry-1", role: "assistant", content: "ok", timestamp: NOW }), NOW, NOW],
      );
      db.run(
        `INSERT INTO automation_run_transcript_meta (automation_run_id, user_id, revision, entry_count, updated_at)
         VALUES ('run-1', 'owner-1', 'rev-1', 1, ?)`,
        [NOW],
      );

      db.run(
        `INSERT INTO mesh_node_identity (
           singleton, node_id, public_key, fingerprint, created_at, updated_at,
           encryption_public_key, instance_name, identity_document
         ) VALUES (1, ?, ?, ?, ?, ?, ?, 'Migration Test Controller', ?)`,
        [
          localNodeId,
          localSigning.publicKey,
          localSigning.fingerprint,
          NOW,
          NOW,
          localEncryption.publicKey,
          buildLegacyNodeIdentityDocument(localNodeId, localSigning, localEncryption),
        ],
      );
      db.run(
        `INSERT INTO mesh_controller_relays (
           name, is_primary, relay_url, relay_public_key, relay_fingerprint,
           controller_node_id, controller_fingerprint, paired_at, updated_at
         ) VALUES ('primary', 1, 'https://relay.example.test', ?, ?, ?, ?, ?, ?)`,
        [relaySigning.publicKey, relaySigning.fingerprint, localNodeId, localSigning.fingerprint, NOW, NOW],
      );
      insertLegacyMeshPeers(db);
      const revokedWorkerSigning = generateEd25519KeyPair();
      const revokedWorkerEncryption = generateP256KeyPair();
      const workerRegistrationRow = db
        .query("SELECT * FROM mesh_worker_registrations WHERE worker_node_id = 'worker-1'")
        .get() as Record<string, unknown>;
      db.run(
        `INSERT INTO mesh_worker_revocations (id, local_user_id, worker_node_id, registration_json)
         VALUES ('rev-1', 'owner-1', 'worker-revoked', ?)`,
        [
          JSON.stringify({
            ...workerRegistrationRow,
            worker_node_id: "worker-revoked",
            worker_instance_name: "Revoked Worker",
            worker_endpoint: "https://revoked.example.test:8443",
            worker_public_key: revokedWorkerSigning.publicKey,
            worker_fingerprint: revokedWorkerSigning.fingerprint,
            worker_encryption_public_key: revokedWorkerEncryption.publicKey,
            grant_status: "revoked",
          }),
        ],
      );
      db.run(
        `INSERT INTO mesh_harness_conversations (adapter, native_id, controller_node_id, workspace_id, owner_id, binding_json)
         VALUES ('copilot', 'native-1', ?, 'ws-1', 'owner-1', '{}')`,
        [localNodeId],
      );

      db.run(
        `INSERT INTO collaboration_invitations (
           id, owner_user_id, token_hash, protocol_version, controller_node_id,
           controller_public_key, controller_fingerprint, name, controller_url,
           created_at, expires_at, workspace_count
         ) VALUES ('inv-1', 'owner-1', ?, 1, ?, ?, ?, 'Invite 1', 'https://controller.example.test', ?, ?, 1)`,
        [
          createHash("sha256").update("inv-1").digest("hex"),
          localNodeId,
          localSigning.publicKey,
          localSigning.fingerprint,
          NOW,
          FUTURE,
        ],
      );
      db.run(
        `INSERT INTO collaboration_invitation_workspaces (invitation_id, owner_user_id, workspace_id, permission)
         VALUES ('inv-1', 'owner-1', 'ws-1', 'work')`,
      );
      db.run(
        `INSERT INTO collaboration_guests (
           id, owner_user_id, node_id, public_key, fingerprint, name, controller_url, created_at
         ) VALUES ('guest-1', 'owner-1', 'guest-node-1', ?, ?, 'Guest 1', 'https://controller.example.test', ?)`,
        [guestSigning.publicKey, guestSigning.fingerprint, NOW],
      );
      db.run(
        `INSERT INTO collaboration_memberships (guest_id, owner_user_id, workspace_id, permission)
         VALUES ('guest-1', 'owner-1', 'ws-1', 'work')`,
      );
      db.run(
        `INSERT INTO collaboration_connections (
           id, local_user_id, protocol_version, name, controller_node_id,
           controller_public_key, controller_fingerprint, relay_url, relay_fingerprint,
           node_id, public_key, fingerprint, private_key, guest_id, status,
           created_at, pending_expires_at
         ) VALUES (
           'conn-1', 'owner-1', 1, 'Remote Collab', 'remote-controller-1',
           ?, ?, 'https://relay.example.test', ?,
           'local-collab-node-1', ?, ?, ?, 'remote-guest-1', 'active', ?, ?
         )`,
        [
          remoteCollabController.publicKey,
          remoteCollabController.fingerprint,
          relaySigning.fingerprint,
          localCollabClient.publicKey,
          localCollabClient.fingerprint,
          localCollabClient.privateKey,
          NOW,
          FUTURE,
        ],
      );
      db.run(
        `INSERT INTO collaboration_authorship (
           resource_kind, resource_id, owner_user_id, workspace_id, creator_kind, creator_id, creator_name
         ) VALUES ('chat', 'chat-1', 'owner-1', 'ws-1', 'user', 'owner-1', 'owner')`,
      );

      db.run(
        `INSERT INTO ssh_key_sources (id, user_id, name, host_json, host_fingerprint, created_at)
         VALUES ('ssh-src-1', 'owner-1', 'Local Agent', '{"kind":"local"}', ?, ?)`,
        [localSigning.fingerprint, NOW],
      );
      db.run(
        `INSERT INTO ssh_public_keys (id, user_id, source_id, public_key, fingerprint, comment, alias, created_at)
         VALUES ('ssh-key-1', 'owner-1', 'ssh-src-1', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest', 'SHA256:test', 'test@local', 'test', ?)`,
        [NOW],
      );
      db.run(
        `INSERT INTO ssh_workspace_key_grants (user_id, scope_id, key_id, enabled)
         VALUES ('owner-1', 'ws-1', 'ssh-key-1', 1)`,
      );

      db.run(
        `INSERT INTO harness_usage (user_id, source_key, chat_id, snapshot_json, status)
         VALUES ('owner-1', 'src-1', 'chat-1', '{}', 'current')`,
      );
      db.run(
        `INSERT INTO harness_subagents (id, user_id, chat_id, source_key, record_json, created_at)
         VALUES ('sub-1', 'owner-1', 'chat-1', 'sub-src-1', '{}', ?)`,
        [NOW],
      );
      db.run(
        `INSERT INTO subagent_transcript_entries (
           subagent_id, user_id, entry_id, kind, timestamp, sequence, payload, created_at, updated_at, message_role
         ) VALUES ('sub-1', 'owner-1', 'sub-e-1', 'message', ?, 1, '{"type":"message","role":"assistant","content":"sub"}', ?, ?, 'assistant')`,
        [NOW, NOW, NOW],
      );
      db.run(
        `INSERT INTO subagent_transcript_meta (subagent_id, user_id, revision, entry_count, updated_at)
         VALUES ('sub-1', 'owner-1', 'rev-1', 1, ?)`,
        [NOW],
      );
      db.run(
        `INSERT INTO html_renders (id, chat_id, user_id, title, height, html, created_at)
         VALUES ('render-1', 'chat-1', 'owner-1', 'Render 1', 200, '<p>ok</p>', ?)`,
        [NOW],
      );
      db.run(
        `INSERT INTO worker_update_jobs (id, user_id, config_json, state_json, status, created_at, updated_at)
         VALUES ('wuj-1', 'owner-1', '{}', '{}', 'completed', ?, ?)`,
        [NOW, NOW],
      );
      db.run(
        `INSERT INTO worker_update_job_logs (id, job_id, source, text, timestamp, step)
         VALUES ('wujl-1', 'wuj-1', 'stdout', 'updated', ?, 'update')`,
        [NOW],
      );
    } finally {
      db.close();
    }

    await bootBinaryAndVerify(dataDir, homeDir, logsDir, "v110-first-boot");
    await bootBinaryAndVerify(dataDir, homeDir, logsDir, "v110-second-boot");

    const upgraded = new Database(dbPath, { readonly: true });
    try {
      verifyCommonPostUpgradeInvariants(upgraded, "v110->latest");

      const expectedColumns: Array<[string, string]> = [
        ["mesh_worker_registrations", "controller_key_confirmed_fingerprint"],
        ["mesh_worker_registrations", "display_name"],
        ["mesh_worker_revocations", "created_at"],
        ["mesh_worker_revocations", "attempts"],
        ["mesh_worker_revocations", "next_attempt_at"],
        ["mesh_controller_grants", "worker_key_confirmed_fingerprint"],
        ["mesh_controller_relays", "controller_key_confirmed_fingerprint"],
        ["collaboration_guests", "controller_key_confirmed_fingerprint"],
        ["collaboration_connections", "local_key_confirmed_fingerprint"],
      ];
      for (const [table, column] of expectedColumns) {
        assert(
          getColumnNames(upgraded, table).includes(column),
          `[v110->latest] ${table} is missing column ${column}`,
        );
      }

      const chat = upgraded.query<{ queued_messages: string; harness_state_json: string; payload: string }, []>(`
        SELECT c.queued_messages, c.harness_state_json, e.payload
        FROM chats c JOIN chat_transcript_entries e ON e.chat_id = c.id AND e.user_id = c.user_id
        WHERE c.id = 'chat-1' AND c.user_id = 'owner-1' AND c.workspace_id = 'ws-1' AND e.entry_id = 'entry-1'
      `).get();
      assert(chat, "original chat and message missing after restart");
      deepStrictEqual(JSON.parse(chat.payload), { type: "message", role: "user", content: "hi" });
      deepStrictEqual(JSON.parse(chat.queued_messages), [pending, queued]);
      deepStrictEqual(JSON.parse(chat.harness_state_json).providerLimit, limit);
      assert(upgraded.query(`
        SELECT 1 FROM worker_update_jobs j JOIN worker_update_job_logs l ON l.job_id = j.id
        WHERE j.id = 'wuj-1' AND j.user_id = 'owner-1' AND j.status = 'completed'
          AND l.id = 'wujl-1' AND l.source = 'stdout' AND l.text = 'updated' AND l.step = 'update'
      `).get(), "worker update job or linked log was not preserved");
      for (const [table, predicate] of [
        ["workspaces", "id = 'ws-1' AND name = 'Modern Workspace' AND automations_enabled = 0"],
        ["automations", "id = 'auto-1' AND prompt = 'Run checks' AND source_json IS NULL"],
        ["automation_runs", "id = 'run-1' AND trace_json IS NULL AND request_key IS NULL"],
        ["automation_run_transcript_entries", "automation_run_id = 'run-1' AND entry_id = 'run-entry-1'"],
        ["collaboration_guests", "id = 'guest-1' AND node_id = 'guest-node-1'"],
        ["collaboration_connections", "id = 'conn-1' AND controller_node_id = 'remote-controller-1'"],
        ["mesh_controller_relays", "name = 'primary' AND relay_url = 'https://relay.example.test'"],
        ["ssh_key_sources", "id = 'ssh-src-1' AND name = 'Local Agent'"],
        ["harness_subagents", "id = 'sub-1' AND chat_id = 'chat-1'"],
        ["html_renders", "id = 'render-1' AND html = '<p>ok</p>'"],
      ]) {
        assert(upgraded.query(`SELECT 1 FROM ${table} WHERE ${predicate}`).get(), `missing original row in ${table}`);
      }
    } finally {
      upgraded.close();
    }

    // Verify the upgraded relay pairing and its collaboration connection rotate together.
    // Pass dataDir and databaseUrl: null explicitly so inherited CLANKY_DATA_DIR or
    // CLANKY_DATABASE_URL cannot redirect this fixture away from the isolated SQLite DB.
    const nextRelayKey = generateKeyPairSync("ec", { namedCurve: "P-384" });
    const nextRelayPublicKey = nextRelayKey.publicKey.export({ format: "pem", type: "spki" }).toString();
    const nextRelayFingerprint = getMeshNodeFingerprint(nextRelayPublicKey);
    {
      await using _connection = { [Symbol.asyncDispose]: closeDatabase };
      await initializeDatabase(dataDir, { databaseUrl: null });
      const migratedRelay = await migrateControllerRelaySigningKey("primary", {
        relayPublicKey: nextRelayPublicKey,
        relayFingerprint: nextRelayFingerprint,
      });
      assert(
        migratedRelay !== null && migratedRelay.relayFingerprint === nextRelayFingerprint,
        "[v110->latest] migrateControllerRelaySigningKey did not persist the new relay fingerprint",
      );

      // Verify pending worker revocation lifecycle: unsupported protocol discard,
      // removed-relay discard, TTL expiry, backoff skipping, and transient relay startup preservation.
      const manager = new MeshManager();
      await manager.retryWorkerRevocations("owner-1");
      assert(
        (await listPendingWorkerRevocations("owner-1")).length === 0,
        "[v110->latest] legacy unsupported-protocol revocation rev-1 should be discarded",
      );

      const seededDb = new Database(dbPath);
      try {
        const baseWorker = seededDb
          .query("SELECT * FROM mesh_worker_registrations WHERE worker_node_id = 'worker-1'")
          .get() as Record<string, unknown>;
        const nowMs = Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const expiredIso = new Date(nowMs - PENDING_WORKER_REVOCATION_TTL_MS - 60_000).toISOString();
        const futureIso = new Date(nowMs + 60 * 60_000).toISOString();
        const validV9 = {
          ...baseWorker,
          worker_supported_protocol_versions_json: "[9,8]",
          worker_preferred_protocol_version: 9,
          worker_negotiated_protocol_version: 9,
          grant_status: "revoked",
        };
        const insertRevocation = seededDb.query(`
          INSERT INTO mesh_worker_revocations (
            id, local_user_id, worker_node_id, registration_json, created_at, attempts, next_attempt_at
          ) VALUES (?, 'owner-1', ?, ?, ?, ?, ?)
        `);
        insertRevocation.run(
          "rev-expired",
          "worker-expired",
          JSON.stringify({ ...validV9, worker_node_id: "worker-expired" }),
          expiredIso,
          3,
          futureIso,
        );
        insertRevocation.run(
          "rev-removed-relay",
          "worker-removed-relay",
          JSON.stringify({
            ...validV9,
            worker_node_id: "worker-removed-relay",
            route_kind: "relay",
            relay_url: "https://removed-relay.example.test",
            relay_fingerprint: "sha256:removed",
          }),
          nowIso,
          1,
          futureIso,
        );
        insertRevocation.run(
          "rev-backed-off",
          "worker-backed-off",
          JSON.stringify({
            ...validV9,
            worker_node_id: "worker-backed-off",
            route_kind: "relay",
            relay_url: "https://relay.example.test",
            relay_fingerprint: nextRelayFingerprint,
          }),
          nowIso,
          2,
          futureIso,
        );
        insertRevocation.run(
          "rev-transient-relay",
          "worker-transient-relay",
          JSON.stringify({
            ...validV9,
            worker_node_id: "worker-transient-relay",
            route_kind: "relay",
            relay_url: "https://relay.example.test",
            relay_fingerprint: nextRelayFingerprint,
          }),
          nowIso,
          0,
          null,
        );
        // Paired relay exists but has not negotiated a current generation yet (startup transient).
        seededDb.run(
          "UPDATE mesh_controller_relays SET relay_negotiated_protocol_version = 7, relay_supported_protocol_versions_json = '[7]' WHERE name = 'primary'",
        );
      } finally {
        seededDb.close();
      }

      const retryNowMs = Date.now();
      await manager.retryWorkerRevocations("owner-1", undefined, retryNowMs);
      const remaining = await listPendingWorkerRevocations("owner-1");
      const remainingIds = remaining.map((item) => item.id).sort();
      deepStrictEqual(remainingIds, ["rev-backed-off", "rev-transient-relay"]);
      const transientNotice = remaining.find((item) => item.id === "rev-transient-relay")!;
      assert(
        transientNotice.attempts === 1 && transientNotice.nextAttemptAt !== null && Date.parse(transientNotice.nextAttemptAt) > retryNowMs,
        "[v110->latest] transient relay startup failure should back off instead of discarding",
      );
      const backedOffNotice = remaining.find((item) => item.id === "rev-backed-off")!;
      assert(
        backedOffNotice.attempts === 2,
        "[v110->latest] backed-off revocation should be skipped before next_attempt_at",
      );
    }

    const rotated = new Database(dbPath, { readonly: true });
    try {
      const connRow = rotated
        .query<{ relay_fingerprint: string | null }, []>(
          "SELECT relay_fingerprint FROM collaboration_connections WHERE id = 'conn-1'",
        )
        .get();
      assert(
        connRow?.relay_fingerprint === nextRelayFingerprint,
        `[v110->latest] collaboration_connections.relay_fingerprint was not rotated (got ${connRow?.relay_fingerprint})`,
      );
    } finally {
      rotated.close();
    }

  });
}

async function main(): Promise<void> {
  assert(
    existsSync(BINARY_PATH),
    `Compiled binary not found at ${BINARY_PATH}. Run "bun run build" first.`,
  );
  await runBaselineV56Scenario();
  await runPopulatedV110Scenario();
}

await main();

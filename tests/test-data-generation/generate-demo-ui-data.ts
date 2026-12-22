/**
 * Materialize the current-schema demo UI seed into a runtime data directory
 * and, unless disabled, apply it to the SQLite database.
 *
 * Usage:
 *   bun tests/test-data-generation/generate-demo-ui-data.ts
 *   bun tests/test-data-generation/generate-demo-ui-data.ts --skip-apply
 *   bun tests/test-data-generation/generate-demo-ui-data.ts --data-dir ./tmp/demo-data
 *
 * Use a disposable directory. Stop the server before refreshing the fixture.
 */

import { existsSync } from "fs";
import { mkdir, stat } from "fs/promises";
import { join, resolve } from "path";
import { createP384KeyPair } from "../../src/lib/key-algorithms";
import { createExecutionHostRuntimeSnapshot } from "../../src/shared/execution-host";
import { MESH_PROTOCOL_PREFERRED_VERSION, MESH_SUPPORTED_PROTOCOL_VERSIONS } from "../../src/shared/mesh-protocol";
import { buildLocalTargetKey, buildMeshTargetKey } from "../../src/persistence/workspace-target-key";

interface CliOptions {
  dataDir: string;
  applySeed: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const repoRoot = resolve(import.meta.dir, "..", "..");
  let dataDir = join(repoRoot, "data");
  let applySeed = true;

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];

    if (arg === "--skip-apply") {
      applySeed = false;
      continue;
    }

    if (arg === "--data-dir") {
      const nextArg = argv[index + 1];
      if (!nextArg) {
        throw new Error("Missing value for --data-dir");
      }
      dataDir = resolve(repoRoot, nextArg);
      index++;
      continue;
    }

    throw new Error(`Unknown argument: ${arg}`);
  }

  return {
    dataDir,
    applySeed,
  };
}

async function prepareStudio(directory: string): Promise<void> {
  const tree = join(directory, ".clanky-worktrees", "demo-downbeat");
  if (existsSync(directory)) {
    // A refresh must not overwrite someone's experiments in the demo worktree.
    await stat(join(tree, ".git"));
    return;
  }
  await mkdir(directory);
  const git = Bun.$.cwd(directory);
  await git`git init -b main`.quiet();
  await Bun.write(join(directory, ".gitignore"), ".clanky-worktrees/\n");
  for (const file of ["index.html", "check.js", "clock.js"]) {
    await Bun.write(join(directory, file), Bun.file(join(import.meta.dir, "studio", file)));
  }
  await git`git add .`.quiet();
  await git`git -c user.name=Loopline -c user.email=studio@example.invalid -c commit.gpgSign=false commit -m "Sequence sixteen steps"`.quiet();
  await git`git worktree add -b fix/downbeat ${tree}`.quiet();
  await Bun.write(join(tree, "clock.js"), Bun.file(join(import.meta.dir, "studio", "fixed-clock.js")));
}

async function writeSeed(dataDir: string, localNode: string, localKey: string): Promise<string> {
  const now = Date.now();
  const runtime = createExecutionHostRuntimeSnapshot(process.platform, process.arch);
  const render = createP384KeyPair();
  const studio = createP384KeyPair();
  const values: Record<string, string | number> = {
    localNode, localKey, os: process.platform, arch: process.arch,
    directory: join(dataDir, "loopline-studio"),
    capabilities: JSON.stringify(runtime.capabilities),
    protocols: JSON.stringify(MESH_SUPPORTED_PROTOCOL_VERSIONS),
    protocol: MESH_PROTOCOL_PREFERRED_VERSION,
    renderKey: buildMeshTargetKey("demo-render"),
    renderPublic: render.publicKey, renderFingerprint: render.fingerprint,
    renderEncryption: createP384KeyPair().publicKey,
    studioKey: buildMeshTargetKey("demo-studio"),
    studioPublic: studio.publicKey, studioFingerprint: studio.fingerprint,
    studioEncryption: createP384KeyPair().publicKey,
  };
  const template = await Bun.file(join(import.meta.dir, "ui-demo-seed.sql")).text();
  const sql = template.replace(/\{\{([^}]+)\}\}/g, (_, key: string) => {
    if (/^-?\d+$/.test(key)) return new Date(now + Number(key) * 60_000).toISOString();
    const value = values[key];
    if (value === undefined) throw new Error(`Unknown seed value: ${key}`);
    return typeof value === "number" ? String(value) : `'${value.replaceAll("'", "''")}'`;
  });
  await Bun.write(join(dataDir, "ui-demo-seed.sql"), sql);
  return sql;
}

async function applySeedToDatabase(dataDir: string): Promise<void> {
  const { closeDatabase, getDatabase, initializeDatabase } = await import("../../src/persistence/database");
  const { getSchemaVersion, migrations } = await import("../../src/persistence/migrations");
  const { ensureLocalMeshNodeIdentity } = await import("../../src/persistence/mesh-node-identity");
  const { ensureLocalInstallationId } = await import("../../src/persistence/installation-identity");
  await initializeDatabase(dataDir, { databaseUrl: null });
  {
    await using _connection = { [Symbol.asyncDispose]: closeDatabase };
    const db = getDatabase();
    if (db.query("SELECT 1 FROM webapp_users WHERE id != 'demo-user' LIMIT 1").get()) {
      throw new Error("Use a disposable data directory without existing users.");
    }
    const identity = await ensureLocalMeshNodeIdentity();
    const sql = await writeSeed(dataDir, identity.nodeId, buildLocalTargetKey(await ensureLocalInstallationId()));
    await prepareStudio(join(dataDir, "loopline-studio"));
    db.exec(sql);

    const foreignKeyFailures = db.query("PRAGMA foreign_key_check").all();
    if (foreignKeyFailures.length > 0) {
      throw new Error(
        `Demo seed left foreign-key violations: ${JSON.stringify(foreignKeyFailures.slice(0, 5))}`,
      );
    }

    const obsoleteTables = db.query<{ name: string }, []>(`
      SELECT name
      FROM sqlite_master
      WHERE type = 'table'
        AND name IN ('ssh_server_sessions', 'port_forwards', 'execution_nodes')
      ORDER BY name
    `).all();
    if (obsoleteTables.length > 0) {
      const names = obsoleteTables.map((row) => row.name);
      throw new Error(`Demo seed requires the consolidated schema; obsolete tables remain: ${names.join(", ")}`);
    }

    const schemaVersion = getSchemaVersion(db);
    const currentSchemaVersion = migrations.at(-1)?.version;
    if (schemaVersion !== currentSchemaVersion) {
      throw new Error(
        `Demo seed requires schema version ${currentSchemaVersion}, got ${schemaVersion}`,
      );
    }

    const requiredDemoRows: Array<[string, string]> = [
      ["webapp_users", "id = 'demo-user'"],
      ["execution_hosts", "user_id = 'demo-user' AND id LIKE 'demo-%'"],
      ["workspaces", "user_id = 'demo-user' AND id LIKE 'demo-%'"],
      ["chats", "user_id = 'demo-user' AND parent_chat_id = 'demo-downbeat' AND scope = 'subagent'"],
      ["automations", "user_id = 'demo-user' AND id LIKE 'demo-%'"],
      ["automation_runs", "user_id = 'demo-user' AND status = 'completed'"],
      ["terminal_sessions", "user_id = 'demo-user' AND id LIKE 'demo-%'"],
      ["preview_sessions", "user_id = 'demo-user' AND id LIKE 'demo-%'"],
      ["provisioning_jobs", "user_id = 'demo-user' AND id LIKE 'demo-%'"],
      ["chat_transcript_entries", "user_id = 'demo-user' AND chat_id LIKE 'demo-%'"],
      ["automation_run_transcript_entries", "user_id = 'demo-user' AND automation_run_id LIKE 'demo-%'"],
    ];
    for (const [table, predicate] of requiredDemoRows) {
      if (!db.query(`SELECT 1 FROM ${table} WHERE ${predicate} LIMIT 1`).get()) {
        throw new Error(`Demo seed did not create required rows in ${table}`);
      }
    }
  }
}

async function main(): Promise<void> {
  process.env["CLANKY_LOG_LEVEL"] ??= "fatal";

  const options = parseArgs(process.argv.slice(2));
  await mkdir(options.dataDir, { recursive: true });

  if (options.applySeed) {
    await applySeedToDatabase(options.dataDir);
  } else {
    await writeSeed(options.dataDir, "demo-local-node", buildLocalTargetKey("demo-local"));
  }

  console.log(`Demo UI artifacts written to ${options.dataDir}`);
  console.log(`SQL seed: ${join(options.dataDir, "ui-demo-seed.sql")}`);
  console.log(options.applySeed ? "Database seed applied." : "Database seed skipped.");
}

await main();

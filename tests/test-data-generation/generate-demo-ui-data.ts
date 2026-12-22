/**
 * Materialize the current-schema demo UI seed into a runtime data directory
 * and, unless disabled, apply it to the SQLite database.
 *
 * Usage:
 *   bun tests/test-data-generation/generate-demo-ui-data.ts
 *   bun tests/test-data-generation/generate-demo-ui-data.ts --skip-apply
 *   bun tests/test-data-generation/generate-demo-ui-data.ts --data-dir ./tmp/demo-data
 *
 * The SQL seed is kept in the current schema and is applied without data
 * rewriting.
 */

import { mkdir } from "fs/promises";
import { join, resolve } from "path";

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

async function writeRuntimeArtifacts(dataDir: string): Promise<{
  sqlPath: string;
}> {
  const sqlSourcePath = join(import.meta.dir, "ui-demo-seed.sql");

  const sqlPath = join(dataDir, "ui-demo-seed.sql");

  await mkdir(dataDir, { recursive: true });
  await Bun.write(sqlPath, Bun.file(sqlSourcePath));

  return {
    sqlPath,
  };
}

async function applySeedToDatabase(dataDir: string, sqlPath: string): Promise<void> {
  const { closeDatabase, getDatabase, initializeDatabase } = await import("../../src/persistence/database");
  const { getSchemaVersion, migrations } = await import("../../src/persistence/migrations");
  await initializeDatabase(dataDir, { databaseUrl: null });
  {
    await using _connection = { [Symbol.asyncDispose]: closeDatabase };
    const sql = await Bun.file(sqlPath).text();
    const db = getDatabase();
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
      ["chats", "user_id = 'demo-user' AND id LIKE 'demo-%'"],
      ["automations", "user_id = 'demo-user' AND id LIKE 'demo-%'"],
      ["automation_runs", "user_id = 'demo-user' AND id LIKE 'demo-%'"],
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
  const { sqlPath } = await writeRuntimeArtifacts(options.dataDir);

  if (options.applySeed) {
    await applySeedToDatabase(options.dataDir, sqlPath);
  }

  console.log(`Demo UI artifacts written to ${options.dataDir}`);
  console.log(`SQL seed: ${sqlPath}`);
  console.log(options.applySeed ? "Database seed applied." : "Database seed skipped.");
}

await main();

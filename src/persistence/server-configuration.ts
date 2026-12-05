import type { Database } from "bun:sqlite";
import { dirname } from "node:path";
import {
  parseWebAppPersistedConfig,
  readWebAppConfig,
  webAppConfigPath,
  type WebAppPersistedConfig,
} from "@pablozaiden/webapp/server";
import {
  closeDatabase, getDataDir, getDatabasePath, getMatchingSqlConnection, initializeDatabase,
  getSqlConnection, isDatabaseReady, readDatabaseIfPresent,
} from "./database";
import { connectControllerPostgres, hasControllerPostgresTable, initializeControllerPostgres, inspectControllerPostgres } from "./controller-postgres";
import type { SqlExecutor } from "./sql-connection";

export type StoredConfiguration = { config: WebAppPersistedConfig; path: string };
const READ_CONFIGURATION = "SELECT document FROM server_configuration WHERE singleton = 1";

function hasConfigurationStore(db: Database): boolean {
  return db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'server_configuration'").get() !== null;
}

export function readServerConfiguration(db: Database): WebAppPersistedConfig {
  const row = db.query<{ document: string }, []>(READ_CONFIGURATION).get();
  return parseStoredConfiguration(row);
}

function parseStoredConfiguration(row: { document: string } | null): WebAppPersistedConfig {
  if (!row) throw new Error("The database is missing its server configuration.");
  try {
    return parseWebAppPersistedConfig(JSON.parse(row.document));
  } catch {
    throw new Error("The database contains invalid server configuration.");
  }
}

export async function readStoredServerConfiguration(
  dataDir = getDataDir(), databaseUrl: string | null | undefined = process.env["CLANKY_DATABASE_URL"],
): Promise<StoredConfiguration> {
  const current = getMatchingSqlConnection(dataDir, databaseUrl ?? undefined);
  if (databaseUrl != null) {
    const config = current
      ? parseStoredConfiguration(await current.get<{ document: string }>(READ_CONFIGURATION))
      : await inspectControllerPostgres(databaseUrl, async (db) => {
        return await hasControllerPostgresTable(db, "server_configuration")
          ? parseStoredConfiguration(await db.get<{ document: string }>(READ_CONFIGURATION))
          : parseWebAppPersistedConfig({ version: 1 });
      });
    return { config, path: "PostgreSQL" };
  }
  if (current) {
    const row = await current.get<{ document: string }>(READ_CONFIGURATION);
    return { config: parseStoredConfiguration(row), path: getDatabasePath(dataDir) };
  }
  return readLocalServerConfiguration(dataDir);
}

export function readLocalServerConfiguration(dataDir = getDataDir()): StoredConfiguration {
  const config = readDatabaseIfPresent(dataDir, (db) => hasConfigurationStore(db) ? readServerConfiguration(db) : undefined);
  return config
    ? { config, path: getDatabasePath(dataDir) }
    : { config: readWebAppConfig(dataDir), path: webAppConfigPath(dataDir) };
}

export function initializeServerConfiguration(db: Database, config: WebAppPersistedConfig): void {
  db.exec(`CREATE TABLE server_configuration (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    document TEXT NOT NULL
  )`);
  db.run("INSERT INTO server_configuration (singleton, document) VALUES (1, ?)", [JSON.stringify(config)]);
}

export function migrateServerConfiguration(db: Database): void {
  if (!hasConfigurationStore(db)) initializeServerConfiguration(db, readWebAppConfig(dirname(db.filename)));
}

export async function updateLocalServerConfiguration(
  dataDir: string,
  update: (config: WebAppPersistedConfig, transaction: SqlExecutor) => Promise<WebAppPersistedConfig | undefined> | WebAppPersistedConfig | undefined,
  databaseUrl: string | null | undefined = process.env["CLANKY_DATABASE_URL"],
): Promise<void> {
  const offline = !isDatabaseReady();
  const postgres = offline && databaseUrl != null ? await connectControllerPostgres(databaseUrl) : undefined;
  if (offline && !postgres) await initializeDatabase(dataDir, { databaseUrl: null });
  if (!offline && !getMatchingSqlConnection(dataDir, databaseUrl ?? undefined)) {
    throw new Error("Cannot change server configuration for a different database.");
  }
  try {
    const sql = postgres ?? getSqlConnection();
    if (postgres) await initializeControllerPostgres(postgres);
    await sql.transaction(async (db) => {
      const current = parseStoredConfiguration(await db.get<{ document: string }>(READ_CONFIGURATION));
      const next = await update(current, db);
      if (!next) return;
      await db.run("UPDATE server_configuration SET document = $1 WHERE singleton = 1", [
        JSON.stringify(parseWebAppPersistedConfig(next)),
      ]);
    });
  } finally {
    if (postgres) await postgres.close();
    else if (offline) await closeDatabase();
  }
}

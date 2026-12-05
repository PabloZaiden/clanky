/**
 * Controller and worker database lifecycle.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { mkdir, rm, unlink } from "fs/promises";
import { join } from "path";
import { createLogger, ensurePrivateDirectory, securePrivateFile } from "@pablozaiden/webapp/server";
import { resolveAppDataDir } from "@/platform/server/runtime-config";
import type { ClankyAccountStore } from "@/platform/server/auth/store";
import { createAccountStore } from "./accounts/store";
import { DatabaseNotInitializedError } from "./errors";
import { clearChatMetadataCache } from "./chats/metadata-cache";
import { initializeInstallationIdentityStore, readInstallationId } from "./installation-identity";
import { initializeMeshTlsStore, readMeshTlsIdentityDocuments } from "./mesh-tls-store";
import { initializeServerConfiguration, readServerConfiguration } from "./server-configuration";
import { connectControllerPostgres, initializeControllerPostgres, resetControllerPostgres } from "./controller-postgres";
import { initializeSqliteSchema } from "./sqlite-schema";
import { createSqliteConnectionForDatabase, type SqlConnection } from "./sql-connection";

const log = createLogger("database");

let db: Database | null = null;
let accounts: ClankyAccountStore | undefined;
let activeDatabaseUrl: string | undefined;
let executor: SqlConnection | undefined;
let boot: Promise<void> | undefined;

function currentAccountStore(): ClankyAccountStore {
  if (!accounts) throw new DatabaseNotInitializedError();
  return accounts;
}

// Account services outlive an explicit full reset, while its database does not.
const oauthStore = new Proxy({} as NonNullable<ClankyAccountStore["oauth"]>, {
  get(_target, property) {
    const oauth = currentAccountStore().oauth;
    if (!oauth) throw new Error("OAuth persistence is unavailable");
    return Reflect.get(oauth, property);
  },
});
const accountStore = new Proxy({} as ClankyAccountStore, {
  get(_target, property) {
    return property === "oauth" ? oauthStore : Reflect.get(currentAccountStore(), property);
  },
});

export function getAccountStore(): ClankyAccountStore {
  currentAccountStore();
  return accountStore;
}

export function getDataDir(): string {
  return resolveAppDataDir({
    envPrefix: "CLANKY",
    appDirectoryName: ".clanky",
  });
}

export function getDatabasePath(dataDir = getDataDir()): string {
  return join(dataDir, "clanky.db");
}

export function getDatabase(): Database {
  if (!db) {
    throw new DatabaseNotInitializedError();
  }
  return db;
}

export function getSqlConnection(): SqlConnection {
  if (!executor) throw new DatabaseNotInitializedError();
  return executor;
}
export const getSqlExecutor = getSqlConnection;

export function getMatchingSqlConnection(dataDir: string, databaseUrl: string | undefined): SqlConnection | undefined {
  if (databaseUrl !== undefined) return activeDatabaseUrl === databaseUrl ? executor : undefined;
  return db?.filename === getDatabasePath(dataDir) ? executor : undefined;
}

export function readDatabaseIfPresent<T>(dataDir: string | undefined, read: (database: Database) => T): T | undefined {
  const path = getDatabasePath(dataDir);
  if (db?.filename === path) return read(db);
  if (!existsSync(path)) return undefined;
  const database = new Database(path, { readonly: true });
  try {
    database.exec("PRAGMA busy_timeout = 5000");
    return database.transaction(() => read(database))();
  } finally {
    database.close();
  }
}

export async function initializeDatabase(dataDir = getDataDir(), options: {
  meshWorker?: boolean;
  onSessionLost?: () => void;
  databaseUrl?: string | null;
} = {}): Promise<void> {
  const databaseUrl = options.databaseUrl === undefined ? process.env["CLANKY_DATABASE_URL"] : options.databaseUrl ?? undefined;
  if (options.meshWorker && databaseUrl !== undefined) {
    throw new Error("Mesh workers require SQLite; unset CLANKY_DATABASE_URL.");
  }
  if (executor) {
    if (getMatchingSqlConnection(dataDir, databaseUrl)) return;
    throw new Error("The database is already initialized with different settings.");
  }
  if (!boot) {
    boot = (databaseUrl === undefined ? openDatabase(dataDir) : openPostgres(databaseUrl, options.onSessionLost))
      .finally(() => { boot = undefined; });
  }
  await boot;
  if (!getMatchingSqlConnection(dataDir, databaseUrl)) throw new Error("The database initialized with different settings.");
}

async function openPostgres(databaseUrl: string, onSessionLost?: () => void): Promise<void> {
  const sql = await connectControllerPostgres(databaseUrl, onSessionLost);
  try {
    await initializeControllerPostgres(sql);
    accounts = createAccountStore(sql);
    activeDatabaseUrl = databaseUrl;
    executor = sql;
    log.info("PostgreSQL Controller database initialized");
  } catch (error) {
    await sql.close();
    throw error;
  }
}

async function openDatabase(dataDir: string, preserved?: {
  installationId: string | undefined;
  tlsIdentities: ReturnType<typeof readMeshTlsIdentityDocuments>;
  serverConfiguration: ReturnType<typeof readServerConfiguration>;
}): Promise<void> {
  const dbPath = getDatabasePath(dataDir);
  log.debug("Initializing database", { path: dbPath });

  await mkdir(dataDir, { recursive: true });
  ensurePrivateDirectory(dataDir);
  if (existsSync(dbPath)) securePrivateFile(dbPath);

  const nextDatabase = new Database(dbPath);
  db = nextDatabase;

  try {
    securePrivateFile(dbPath);
    nextDatabase.run("PRAGMA busy_timeout = 5000");
    nextDatabase.run("PRAGMA foreign_keys = ON");
    nextDatabase.run("PRAGMA journal_mode = WAL");

    initializeSqliteSchema(nextDatabase, preserved ? (database) => {
      initializeInstallationIdentityStore(database, preserved.installationId);
      initializeMeshTlsStore(database, preserved.tlsIdentities);
      initializeServerConfiguration(database, preserved.serverConfiguration);
    } : undefined);
    executor = createSqliteConnectionForDatabase(nextDatabase);
    accounts = createAccountStore(executor);

    log.info("Database initialized", { path: dbPath });
  } catch (error) {
    nextDatabase.close();
    db = null;
    accounts = undefined;
    executor = undefined;
    throw error;
  }
}

export async function closeDatabase(): Promise<void> {
  if (!executor) return;
  log.debug("Closing database connection");
  const sql = executor;
  clearChatMetadataCache(sql);
  db = null;
  activeDatabaseUrl = undefined;
  accounts = undefined;
  executor = undefined;
  await sql.close();
  log.info("Database connection closed");
}

export function isDatabaseReady(): boolean {
  return executor !== undefined;
}

export async function deleteAndReinitializeDatabase(): Promise<void> {
  const sql = getSqlConnection();
  if (sql.dialect === "postgres") {
    await resetControllerPostgres(sql);
    clearChatMetadataCache(sql);
    return;
  }
  const dbPath = getDatabasePath();
  const installationId = readInstallationId(getDatabase());
  const tlsIdentities = readMeshTlsIdentityDocuments(getDatabase());
  const serverConfiguration = readServerConfiguration(getDatabase());
  log.warn("Deleting database file and reinitializing", { path: dbPath });

  await closeDatabase();

  for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      await unlink(path);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }

  // Retired transport secrets are removed only during an explicit full reset.
  await rm(join(getDataDir(), "ssh-server-keys"), { recursive: true, force: true });
  try {
    await unlink(join(getDataDir(), "workspace-execution-target.key"));
  } catch {
    // The workspace target key may not exist on older installations.
  }

  await openDatabase(getDataDir(), { installationId, tlsIdentities, serverConfiguration });
  log.info("Database deleted and reinitialized");
}

import { Database } from "bun:sqlite";
import { closeSync, existsSync, openSync } from "node:fs";
import { join } from "node:path";
import { ensurePrivateDirectory, resolveAppDataDir, securePrivateFile } from "@pablozaiden/webapp/server";
import { assertSchemaBaseline, ensureMigrationsTable } from "../migrations";
import { connectControllerPostgres, initializeControllerPostgres, inspectControllerPostgres } from "../controller-postgres";
import { createSqliteConnectionForDatabase, type SqlConnection } from "../sql-connection";
import { initializeSqliteAccounts } from "./sqlite-store";
import { createAccountStore } from "./store";

export interface LocalOwnerAuthStatus {
  ownerExists: boolean;
  authInitialized: boolean;
  passwordConfigured: boolean;
}

const EMPTY_STATUS: LocalOwnerAuthStatus = { ownerExists: false, authInitialized: false, passwordConfigured: false };

function localDataDir(): string {
  return resolveAppDataDir({ envPrefix: "CLANKY", appDirectoryName: ".clanky" });
}

async function readOwnerAuthStatus(connection: SqlConnection): Promise<LocalOwnerAuthStatus> {
  return await connection.transaction(async (db) => {
    const tables = await db.all<{ name: string }>({
      sqlite: "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('webapp_users', 'webapp_passwords')",
      postgres: `SELECT relname AS name FROM pg_catalog.pg_class WHERE
        relnamespace = (SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = current_schema())
        AND relkind IN ('r', 'p') AND relname IN ('webapp_users', 'webapp_passwords')`,
    });
    if (!tables.some(({ name }) => name === "webapp_users")) return EMPTY_STATUS;
    // Older SQLite accounts will be marked initialized by the idempotent account migration.
    const legacy = db.dialect === "sqlite" && !(await db.all<{ name: string }>("PRAGMA table_info(webapp_users)"))
      .some(({ name }) => name === "auth_initialized");
    const initialization = legacy ? "1 AS auth_initialized" : "auth_initialized";
    const owner = await db.get<{ id: string; auth_initialized: number }>(`
      SELECT id, ${initialization} FROM webapp_users WHERE role = 'owner' ORDER BY created_at ASC LIMIT 1
    `);
    if (!owner) return EMPTY_STATUS;
    return {
      ownerExists: true,
      authInitialized: owner.auth_initialized === 1,
      passwordConfigured: tables.some(({ name }) => name === "webapp_passwords")
        && Boolean(await db.get("SELECT 1 FROM webapp_passwords WHERE user_id = $1", [owner.id])),
    };
  });
}

export async function readLocalOwnerAuthStatus(dataDir?: string): Promise<LocalOwnerAuthStatus> {
  const databaseUrl = process.env["CLANKY_DATABASE_URL"];
  if (databaseUrl !== undefined) return inspectControllerPostgres(databaseUrl, readOwnerAuthStatus);
  const path = join(dataDir ?? localDataDir(), "clanky.db");
  if (!existsSync(path)) return EMPTY_STATUS;
  const connection = createSqliteConnectionForDatabase(new Database(path, { readonly: true, strict: true }), { readOnly: true });
  try {
    return await readOwnerAuthStatus(connection);
  } finally {
    await connection.close();
  }
}

export async function openLocalAccountStore(dataDir?: string) {
  const databaseUrl = process.env["CLANKY_DATABASE_URL"];
  if (databaseUrl !== undefined) {
    const connection = await connectControllerPostgres(databaseUrl);
    try {
      await initializeControllerPostgres(connection);
      return { store: createAccountStore(connection), close: () => connection.close() };
    } catch (error) {
      await connection.close();
      throw error;
    }
  }
  const directory = dataDir ?? localDataDir();
  ensurePrivateDirectory(directory);
  const path = join(directory, "clanky.db");
  if (!existsSync(path)) {
    try {
      closeSync(openSync(path, "wx", 0o600));
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
  }
  securePrivateFile(path);
  const db = new Database(path, { strict: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    db.run("PRAGMA foreign_keys = ON");
    db.run("PRAGMA journal_mode = WAL");
    db.transaction(() => {
      assertSchemaBaseline(db);
      ensureMigrationsTable(db);
    }).immediate();
    initializeSqliteAccounts(db);
    const connection = createSqliteConnectionForDatabase(db);
    return { store: createAccountStore(connection), close: () => connection.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}

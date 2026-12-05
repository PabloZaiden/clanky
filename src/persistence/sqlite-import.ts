import { Database } from "bun:sqlite";
import { chmod, copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertControllerPostgresVersion, assertEmptyControllerPostgresSchema, connectControllerPostgres } from "./controller-postgres";
import { getDatabasePath } from "./database";
import { applyControllerPostgresSchema } from "./postgres-schema";
import { getFreshSchemaTableNames } from "./schema-inventory";
import { initializeSqliteSchema } from "./sqlite-schema";
import type { SqlExecutor, SqlParameter } from "./sql-connection";

const LEGACY_FILES = [
  "clanky.db-wal", "config.json", "installation-id", "workspace-execution-target.key",
  "mesh/node-identity.json", "mesh/controller-tls.json", "mesh/worker-tls.json",
] as const;
const MAX_BATCH_PARAMETERS = 1_000;
const MAX_BATCH_BYTES = 4 * 1024 * 1024;
const MIGRATIONS_TABLE = "schema_migrations";

async function copySourceFile(source: string, destination: string, optional = false): Promise<void> {
  try {
    await copyFile(source, destination);
  } catch (error) {
    if (optional && error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw new Error(`Could not copy the SQLite import file: ${source}`, { cause: error });
  }
  await chmod(destination, 0o600);
}

function identifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function parameterSize(value: SqlParameter): number {
  return typeof value === "string" ? Buffer.byteLength(value)
    : value instanceof Uint8Array ? value.byteLength
    : 8;
}

type PostgresColumn = { table_name: string; column_name: string; is_identity: "YES" | "NO" };

async function copyTable(
  sqlite: Database,
  postgres: SqlExecutor,
  name: string,
  targetColumns: readonly PostgresColumn[],
): Promise<bigint | undefined> {
  const table = identifier(name);
  const sourceColumns = sqlite.query<{ name: string }, [string]>(
    "SELECT name FROM pragma_table_info(?) ORDER BY cid",
  ).all(name).map(({ name }) => name);
  const targetNames = new Set(targetColumns.map(({ column_name }) => column_name));
  const preserveRowId = targetColumns.some((column) => column.column_name === "rowid" && column.is_identity === "YES")
    && !sourceColumns.includes("rowid");
  if (preserveRowId) sourceColumns.push("rowid");
  if (sourceColumns.length !== targetNames.size || sourceColumns.some((column) => !targetNames.has(column))) {
    throw new Error(`The SQLite and PostgreSQL columns do not match for ${name}.`);
  }
  const selected = sourceColumns.map(identifier).join(", ");
  const source = sqlite.query<Record<string, SqlParameter>, []>(`SELECT ${selected} FROM ${table}`);
  const base = `INSERT INTO ${table} (${selected})${preserveRowId ? " OVERRIDING SYSTEM VALUE" : ""} VALUES `;
  const sourceRowId = preserveRowId ? sourceColumns.indexOf("rowid") : -1;
  let maxRowId = 0n;
  let count = 0;
  let batches: string[] = [];
  let parameters: SqlParameter[] = [];
  let batchBytes = 0;

  async function flush(): Promise<void> {
    if (batches.length === 0) return;
    const written = await postgres.run(base + batches.join(", "), parameters);
    if (written.changes !== batches.length) throw new Error("PostgreSQL did not insert the complete batch.");
    count += written.changes;
    parameters = [];
    batches = [];
    batchBytes = 0;
  }

  for (const row of source.iterate()) {
    const values = sourceColumns.map((column) => {
      const value = row[column];
      if (value === undefined) throw new Error("The SQLite import row is missing a column.");
      return value;
    });
    const bytes = values.reduce<number>((total, value) => total + parameterSize(value), 0);
    if (batchBytes + bytes > MAX_BATCH_BYTES || parameters.length + values.length > MAX_BATCH_PARAMETERS) {
      await flush();
    }
    if (preserveRowId) {
      const rowId = values[sourceRowId];
      if (typeof rowId !== "bigint") throw new Error("SQLite import did not preserve the row order.");
      if (rowId > maxRowId) maxRowId = rowId;
    }
    batches.push(`(${values.map((_, index) => `$${parameters.length + index + 1}`).join(", ")})`);
    parameters.push(...values);
    batchBytes += bytes;
  }
  await flush();

  const imported = await postgres.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`);
  if (imported?.count !== count) throw new Error("PostgreSQL did not retain the complete import.");
  if (preserveRowId) {
    if (maxRowId === 9223372036854775807n) throw new Error("SQLite row order cannot be extended in PostgreSQL.");
    return maxRowId + 1n;
  }
}

/**
 * Import an offline copy, including the matching legacy identity and credential
 * files. The source copy is unchanged and the target schema/data commit together.
 */
export async function importSqliteDatabase(
  sourceDirectory: string,
  databaseUrl: string,
): Promise<void> {
  const staging = await mkdtemp(join(tmpdir(), "clanky-sqlite-import-"));
  const path = getDatabasePath(staging);
  try {
    await mkdir(join(staging, "mesh"), { mode: 0o700 });
    await copySourceFile(getDatabasePath(sourceDirectory), path);
    for (const file of LEGACY_FILES) {
      await copySourceFile(join(sourceDirectory, file), join(staging, file), true);
    }
    {
      using database = new Database(path);
      database.exec("PRAGMA foreign_keys = ON");
      initializeSqliteSchema(database);
      const foreignKeyFailure = database.query("PRAGMA foreign_key_check").get();
      if (foreignKeyFailure) throw new Error("The upgraded SQLite import copy has a foreign key violation.");
    }

    using sqlite = new Database(path, { readonly: true, safeIntegers: true });
    const postgres = await connectControllerPostgres(databaseUrl);
    try {
      await postgres.transaction(async (transaction) => {
        await assertControllerPostgresVersion(transaction);
        await assertEmptyControllerPostgresSchema(transaction);
        await applyControllerPostgresSchema(transaction, { seed: false });
        await transaction.run("SET CONSTRAINTS ALL DEFERRED");
        const columns = await transaction.all<PostgresColumn>(`
          SELECT table_name, column_name, is_identity FROM information_schema.columns
          WHERE table_schema = current_schema()
        `);
        const identities = new Map<string, bigint>();
        for (const table of getFreshSchemaTableNames()) {
          if (table === MIGRATIONS_TABLE) continue;
          try {
            const nextRowId = await copyTable(
              sqlite, transaction, table, columns.filter(({ table_name }) => table_name === table),
            );
            if (nextRowId !== undefined) identities.set(table, nextRowId);
          } catch {
            // Neither driver errors nor rejected values belong in import logs.
            throw new Error(`Could not import ${table}. The PostgreSQL import was rolled back.`);
          }
        }
        try {
          await transaction.run("SET CONSTRAINTS ALL IMMEDIATE");
        } catch {
          throw new Error("The imported relations failed PostgreSQL constraint validation. The import was rolled back.");
        }
        for (const [table, nextRowId] of identities) {
          await transaction.run(`ALTER TABLE ${identifier(table)} ALTER COLUMN rowid RESTART WITH ${nextRowId}`);
        }
      });
    } finally {
      await postgres.close();
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

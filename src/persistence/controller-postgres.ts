import { MESH_PROTOCOL_VERSION } from "@/shared/mesh-protocol";
import {
  applyControllerPostgresSchema,
  CONTROLLER_POSTGRES_SCHEMA_VERSION,
  upgradeControllerPostgresFrom110,
  upgradeControllerPostgresFrom111,
  upgradeControllerPostgresFrom112,
  upgradeControllerPostgresFrom113,
  upgradeControllerPostgresFrom114,
  upgradeControllerPostgresFrom115,
  upgradeControllerPostgresFrom116,
  upgradeControllerPostgresFrom117,
  upgradeControllerPostgresFrom118,
  upgradeControllerPostgresFrom119,
} from "./postgres-schema";
import { getFreshSchemaTableNames, getResettableTableNames } from "./schema-inventory";
import {
  createSqlConnection, openExclusivePostgresConnection, parsePostgresDatabaseUrl, type SqlConnection, type SqlExecutor,
} from "./sql-connection";

const CONTROLLER_DATABASE_LOCK = 0x434c414e4b59;
const CURRENT_SCHEMA_OID = "(SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = current_schema())";

export function connectControllerPostgres(databaseUrl: string, onSessionLost?: () => void): Promise<SqlConnection> {
  return openExclusivePostgresConnection(parsePostgresDatabaseUrl(databaseUrl).href, CONTROLLER_DATABASE_LOCK, onSessionLost);
}

export async function inspectControllerPostgres<T>(databaseUrl: string, read: (sql: SqlConnection) => Promise<T>): Promise<T> {
  const url = parsePostgresDatabaseUrl(databaseUrl);
  const sql = createSqlConnection({ dialect: "postgres", url: url.href });
  try {
    return await read(sql);
  } catch {
    throw new Error("Could not read the PostgreSQL Controller database. Check CLANKY_DATABASE_URL and database availability.");
  } finally {
    await sql.close();
  }
}

export async function hasControllerPostgresTable(sql: SqlExecutor, name: string): Promise<boolean> {
  return await sql.get(`
    SELECT 1 FROM pg_catalog.pg_class
    WHERE relnamespace = ${CURRENT_SCHEMA_OID} AND relname = $1 AND relkind IN ('r', 'p')
  `, [name]) !== null;
}

export async function resetControllerPostgres(connection: SqlConnection): Promise<void> {
  const resettable = new Set(getResettableTableNames());
  const tables = getFreshSchemaTableNames().filter((name) =>
    resettable.has(name) && name !== "schema_migrations" && name !== "mesh_protocol_state",
  );
  await connection.transaction(async (transaction) => {
    // RESTRICT refuses to touch tables outside the Clanky inventory.
    await transaction.run(`TRUNCATE TABLE ${tables.join(", ")} RESTART IDENTITY RESTRICT`);
    await transaction.run("UPDATE mesh_protocol_state SET current_version = $1, updated_at = $2 WHERE singleton = 1", [
      MESH_PROTOCOL_VERSION, new Date().toISOString(),
    ]);
  });
}

export async function assertEmptyControllerPostgresSchema(transaction: SqlExecutor): Promise<void> {
  const state = await transaction.get<{ selected: boolean; populated: boolean }>(`
    SELECT current_schema() IS NOT NULL AS selected,
      (EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE relnamespace = ${CURRENT_SCHEMA_OID})
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc WHERE pronamespace = ${CURRENT_SCHEMA_OID})
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_type WHERE typnamespace = ${CURRENT_SCHEMA_OID})) AS populated
  `);
  if (!state?.selected) throw new Error("The PostgreSQL connection has no selected schema.");
  if (state.populated) throw new Error("Controller database initialization requires an empty PostgreSQL schema.");
}

export async function assertControllerPostgresVersion(transaction: SqlExecutor): Promise<void> {
  const version = await transaction.get<{ supported: boolean }>(
    "SELECT CAST(current_setting('server_version_num') AS INTEGER) >= 160000 AS supported",
  );
  if (!version?.supported) throw new Error("The Clanky Controller requires PostgreSQL 16 or newer.");
}

export async function initializeControllerPostgres(connection: SqlConnection): Promise<void> {
  await connection.transaction(async (transaction) => {
    await assertControllerPostgresVersion(transaction);
    const tables = await transaction.all<{ name: string }>(`
      SELECT relname AS name FROM pg_catalog.pg_class
      WHERE relnamespace = ${CURRENT_SCHEMA_OID} AND relkind IN ('r', 'p')
    `);
    const tableNames = new Set(tables.map(({ name }) => name));
    if (!tableNames.has("schema_migrations")) {
      await assertEmptyControllerPostgresSchema(transaction);
      await applyControllerPostgresSchema(transaction);
      return;
    }

    const marker = await transaction.get<{ version: number; name: string }>(`
      SELECT version, name FROM schema_migrations ORDER BY version DESC LIMIT 1
    `);
    if (marker?.version === 110 && marker.name === "controller_postgres_baseline") {
      await upgradeControllerPostgresFrom110(transaction);
      await upgradeControllerPostgresFrom111(transaction);
      await upgradeControllerPostgresFrom112(transaction);
      await upgradeControllerPostgresFrom113(transaction);
      await upgradeControllerPostgresFrom114(transaction);
      await upgradeControllerPostgresFrom115(transaction);
      await upgradeControllerPostgresFrom116(transaction);
      await upgradeControllerPostgresFrom117(transaction);
      await upgradeControllerPostgresFrom118(transaction);
      await upgradeControllerPostgresFrom119(transaction);
      tableNames.add("workspace_mcp_servers");
      tableNames.add("attachment_blobs");
      tableNames.add("attachment_blob_chunks");
      tableNames.add("attachment_blob_refs");
    } else if (marker?.version === 111 && marker.name === "controller_postgres_baseline") {
      await upgradeControllerPostgresFrom111(transaction);
      await upgradeControllerPostgresFrom112(transaction);
      await upgradeControllerPostgresFrom113(transaction);
      await upgradeControllerPostgresFrom114(transaction);
      await upgradeControllerPostgresFrom115(transaction);
      await upgradeControllerPostgresFrom116(transaction);
      await upgradeControllerPostgresFrom117(transaction);
      await upgradeControllerPostgresFrom118(transaction);
      await upgradeControllerPostgresFrom119(transaction);
      tableNames.add("workspace_mcp_servers");
      tableNames.add("attachment_blobs");
      tableNames.add("attachment_blob_chunks");
      tableNames.add("attachment_blob_refs");
    } else if (marker?.version === 112 && marker.name === "controller_postgres_baseline") {
      await upgradeControllerPostgresFrom112(transaction);
      await upgradeControllerPostgresFrom113(transaction);
      await upgradeControllerPostgresFrom114(transaction);
      await upgradeControllerPostgresFrom115(transaction);
      await upgradeControllerPostgresFrom116(transaction);
      await upgradeControllerPostgresFrom117(transaction);
      await upgradeControllerPostgresFrom118(transaction);
      await upgradeControllerPostgresFrom119(transaction);
      tableNames.add("attachment_blobs");
      tableNames.add("attachment_blob_chunks");
      tableNames.add("attachment_blob_refs");
    } else if (marker?.version === 113 && marker.name === "controller_postgres_baseline") {
      await upgradeControllerPostgresFrom113(transaction);
      await upgradeControllerPostgresFrom114(transaction);
      await upgradeControllerPostgresFrom115(transaction);
      await upgradeControllerPostgresFrom116(transaction);
      await upgradeControllerPostgresFrom117(transaction);
      await upgradeControllerPostgresFrom118(transaction);
      await upgradeControllerPostgresFrom119(transaction);
      tableNames.add("attachment_blobs");
      tableNames.add("attachment_blob_chunks");
      tableNames.add("attachment_blob_refs");
    } else if (marker?.version === 114 && marker.name === "controller_postgres_baseline") {
      await upgradeControllerPostgresFrom114(transaction);
      await upgradeControllerPostgresFrom115(transaction);
      await upgradeControllerPostgresFrom116(transaction);
      await upgradeControllerPostgresFrom117(transaction);
      await upgradeControllerPostgresFrom118(transaction);
      await upgradeControllerPostgresFrom119(transaction);
      tableNames.add("attachment_blobs");
      tableNames.add("attachment_blob_chunks");
      tableNames.add("attachment_blob_refs");
    } else if (marker?.version === 115 && marker.name === "controller_postgres_baseline") {
      await upgradeControllerPostgresFrom115(transaction);
      await upgradeControllerPostgresFrom116(transaction);
      await upgradeControllerPostgresFrom117(transaction);
      await upgradeControllerPostgresFrom118(transaction);
      await upgradeControllerPostgresFrom119(transaction);
    } else if (marker?.version === 116 && marker.name === "controller_postgres_baseline") {
      await upgradeControllerPostgresFrom116(transaction);
      await upgradeControllerPostgresFrom117(transaction);
      await upgradeControllerPostgresFrom118(transaction);
      await upgradeControllerPostgresFrom119(transaction);
    } else if (marker?.version === 117 && marker.name === "controller_postgres_baseline") {
      await upgradeControllerPostgresFrom117(transaction);
      await upgradeControllerPostgresFrom118(transaction);
      await upgradeControllerPostgresFrom119(transaction);
    } else if (marker?.version === 118 && marker.name === "controller_postgres_baseline") {
      await upgradeControllerPostgresFrom118(transaction);
      await upgradeControllerPostgresFrom119(transaction);
    } else if (marker?.version === 119 && marker.name === "controller_postgres_baseline") {
      await upgradeControllerPostgresFrom119(transaction);
    } else if (marker?.version !== CONTROLLER_POSTGRES_SCHEMA_VERSION || marker.name !== "controller_postgres_baseline") {
      throw new Error("The PostgreSQL Controller schema version is unsupported.");
    }
    const expected = getFreshSchemaTableNames();
    const missing = expected.filter((name) => !tableNames.has(name));
    if (missing.length) {
      throw new Error(`The PostgreSQL Controller schema is missing tables: ${missing.join(", ")}.`);
    }
    if (tableNames.size !== expected.length) {
      throw new Error("The PostgreSQL Controller schema has unexpected tables. Use a dedicated schema.");
    }
  });
}

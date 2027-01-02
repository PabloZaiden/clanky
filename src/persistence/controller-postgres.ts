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
  upgradeControllerPostgresFrom120,
  upgradeControllerPostgresFrom121,
  upgradeControllerPostgresFrom122,
  upgradeControllerPostgresFrom123,
  upgradeControllerPostgresFrom124,
  upgradeControllerPostgresFrom125,
  upgradeControllerPostgresFrom126,
  upgradeControllerPostgresFrom127,
  upgradeControllerPostgresFrom128,
  upgradeControllerPostgresFrom129,
  upgradeControllerPostgresFrom130,
  upgradeControllerPostgresFrom131,
  upgradeControllerPostgresFrom132,
  upgradeControllerPostgresFrom133,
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
    if (marker?.name === "controller_postgres_baseline" && marker.version >= 110 && marker.version < CONTROLLER_POSTGRES_SCHEMA_VERSION) {
      const upgrades: Array<{ from: number; run: (tx: SqlExecutor) => Promise<void>; tables?: string[] }> = [
        { from: 110, run: upgradeControllerPostgresFrom110 },
        { from: 111, run: upgradeControllerPostgresFrom111, tables: ["workspace_mcp_servers"] },
        { from: 112, run: upgradeControllerPostgresFrom112 },
        { from: 113, run: upgradeControllerPostgresFrom113 },
        { from: 114, run: upgradeControllerPostgresFrom114, tables: ["attachment_blobs", "attachment_blob_chunks", "attachment_blob_refs"] },
        { from: 115, run: upgradeControllerPostgresFrom115 },
        { from: 116, run: upgradeControllerPostgresFrom116 },
        { from: 117, run: upgradeControllerPostgresFrom117 },
        { from: 118, run: upgradeControllerPostgresFrom118 },
        { from: 119, run: upgradeControllerPostgresFrom119 },
        { from: 120, run: upgradeControllerPostgresFrom120, tables: ["workspace_secrets"] },
        { from: 121, run: upgradeControllerPostgresFrom121, tables: ["retained_chats", "retained_chat_entries", "chat_turn_stats"] },
        { from: 122, run: upgradeControllerPostgresFrom122 },
        { from: 123, run: upgradeControllerPostgresFrom123, tables: ["automation_snapshots", "automation_run_chats"] },
        { from: 124, run: upgradeControllerPostgresFrom124, tables: ["chat_agent_bundles"] },
        { from: 125, run: upgradeControllerPostgresFrom125, tables: ["home_dispatches"] },
        { from: 126, run: upgradeControllerPostgresFrom126 },
        { from: 127, run: upgradeControllerPostgresFrom127, tables: ["live_voice_contexts"] },
        { from: 128, run: upgradeControllerPostgresFrom128 },
        { from: 129, run: upgradeControllerPostgresFrom129 },
        { from: 130, run: upgradeControllerPostgresFrom130 },
        { from: 131, run: upgradeControllerPostgresFrom131 },
        { from: 132, run: upgradeControllerPostgresFrom132 },
        { from: 133, run: upgradeControllerPostgresFrom133 },
      ];
      for (const step of upgrades) {
        if (marker.version <= step.from) {
          await step.run(transaction);
          for (const added of step.tables ?? []) {
            tableNames.add(added);
          }
        }
      }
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

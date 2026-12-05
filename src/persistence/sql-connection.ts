import { SQL, type ReservedSQL } from "bun";
import { Database } from "bun:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";

type Dialect = "sqlite" | "postgres";
export type SqlParameter = string | number | bigint | Uint8Array | null;
export type SqlStatement = string | { sqlite: string; postgres: string };

export interface SqlExecutor {
  readonly dialect: Dialect;
  get<Row>(statement: SqlStatement, parameters?: readonly SqlParameter[]): Promise<Row | null>;
  all<Row>(statement: SqlStatement, parameters?: readonly SqlParameter[]): Promise<Row[]>;
  run(statement: SqlStatement, parameters?: readonly SqlParameter[]): Promise<{ changes: number }>;
}

export interface SqlConnection extends SqlExecutor {
  transaction<T>(operation: (transaction: SqlExecutor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function parsePostgresDatabaseUrl(value: string): URL {
  const url = URL.parse(value);
  if (
    !url || (url.protocol !== "postgres:" && url.protocol !== "postgresql:")
    || !url.hostname || !url.username || url.pathname.length < 2 || url.hash
  ) {
    throw new Error("CLANKY_DATABASE_URL must be a PostgreSQL URL with an explicit host, database and user.");
  }
  return url;
}

export function createSqliteExecutor(database: Database): SqlExecutor {
  const query = <Row>(statement: SqlStatement) => database.query<Row, [Record<string, SqlParameter>]>(
    typeof statement === "string" ? statement : statement.sqlite,
  );
  // SQLite's positional API binds $n by appearance, not by number.
  const bindings = (parameters: readonly SqlParameter[]) =>
    Object.fromEntries(parameters.map((value, index) => [`$${index + 1}`, value]));
  return {
    dialect: "sqlite",
    async get<Row>(statement: SqlStatement, parameters: readonly SqlParameter[] = []) {
      return query<Row>(statement).get(bindings(parameters));
    },
    async all<Row>(statement: SqlStatement, parameters: readonly SqlParameter[] = []) {
      return query<Row>(statement).all(bindings(parameters));
    },
    async run(statement, parameters = []) {
      return { changes: query(statement).run(bindings(parameters)).changes };
    },
  };
}

function readPostgresRow<Row>(row: Row): Row {
  if (row !== null && typeof row === "object") {
    for (const [column, value] of Object.entries(row)) {
      if (typeof value !== "bigint") continue;
      const integer = Number(value);
      if (!Number.isSafeInteger(integer)) throw new RangeError(`SQL integer in ${column} is out of range`);
      Object.defineProperty(row, column, { value: integer });
    }
  }
  return row;
}

function createPostgresExecutor(client: SQL): SqlExecutor {
  function query<Row>(statement: SqlStatement, parameters: readonly SqlParameter[]) {
    const text = typeof statement === "string" ? statement : statement.postgres;
    return client.unsafe<Row[]>(text, [...parameters]);
  }
  return {
    dialect: "postgres",
    async get<Row>(statement: SqlStatement, parameters: readonly SqlParameter[] = []) {
      const [row] = await query<Row>(statement, parameters);
      return row === undefined ? null : readPostgresRow(row);
    },
    async all<Row>(statement: SqlStatement, parameters: readonly SqlParameter[] = []) {
      return (await query<Row>(statement, parameters)).map(readPostgresRow);
    },
    async run(statement, parameters = []) {
      const result = await query(statement, parameters);
      return { changes: result.affectedRows };
    },
  };
}

function scheduleExecutor(
  executor: SqlExecutor,
  schedule: <T>(operation: () => Promise<T>) => Promise<T>,
): SqlExecutor {
  return {
    dialect: executor.dialect,
    get: <Row>(statement: SqlStatement, parameters?: readonly SqlParameter[]) =>
      schedule(() => executor.get<Row>(statement, parameters)),
    all: <Row>(statement: SqlStatement, parameters?: readonly SqlParameter[]) =>
      schedule(() => executor.all<Row>(statement, parameters)),
    run: (statement, parameters) => schedule(() => executor.run(statement, parameters)),
  };
}

export function createSqliteConnectionForDatabase(database: Database, options: { readOnly?: boolean } = {}): SqlConnection {
  const executor = createSqliteExecutor(database);
  return guardConnection({
    ...executor,
    async transaction(operation) {
      database.exec(options.readOnly ? "BEGIN" : "BEGIN IMMEDIATE");
      try {
        const result = await operation(executor);
        database.exec("COMMIT");
        return result;
      } catch (error) {
        if (database.inTransaction) {
          try {
            database.exec("ROLLBACK");
          } catch (rollbackError) {
            throw new AggregateError([error, rollbackError], "SQLite transaction and rollback failed.");
          }
        }
        throw error;
      }
    },
    async close() {
      database.close();
    },
  }, true);
}

function postgresDriver(client: SQL, close: () => Promise<void>): SqlConnection {
  return {
    ...createPostgresExecutor(client),
    async transaction(operation) {
      return await client.begin("ISOLATION LEVEL SERIALIZABLE", (transaction) =>
        operation(createPostgresExecutor(transaction)));
    },
    close,
  };
}

function postgresClient(url: string, options: { max?: number; idleTimeout?: number; maxLifetime?: number; onclose?: () => void } = {}): SQL {
  return new SQL({ ...options, adapter: "postgres", url, connectionTimeout: 10, bigint: true });
}

export async function openExclusivePostgresConnection(url: string, lockKey: number, onSessionLost?: () => void): Promise<SqlConnection> {
  let pool: SQL | undefined;
  let reserved: ReservedSQL | undefined;
  let acquired = false;
  const dispose = async () => {
    acquired = false;
    try {
      try {
        await reserved?.close({ timeout: 10 });
      } finally {
        await pool?.close({ timeout: 10 });
      }
    } catch {
      throw new Error("Could not close the exclusive PostgreSQL connection.");
    }
  };
  try {
    const client = postgresClient(url, {
      max: 1, idleTimeout: 0, maxLifetime: 0,
      onclose: () => { if (acquired) onSessionLost?.(); },
    });
    pool = client;
    // Every query must use the session holding the lock, not a reconnecting pool.
    const session = await pool.reserve();
    reserved = session;
    const executor = createPostgresExecutor(session);
    const deadline = performance.now() + 5_000;
    do {
      const lock = await executor.get<{ acquired: boolean }>(
        "SELECT pg_try_advisory_lock(CAST($1 AS BIGINT)) AS acquired", [lockKey],
      );
      if (lock?.acquired) {
        acquired = true;
        return guardConnection(postgresDriver(session, dispose), true);
      }
      await Bun.sleep(200);
    } while (performance.now() < deadline);
  } catch {
    throw new Error("Could not acquire the PostgreSQL session. Check the connection settings and database availability.");
  } finally {
    if (!acquired) await dispose();
  }
  throw new Error("Another Clanky Controller or database import holds the PostgreSQL database. Stop it and try again.");
}

export function createSqlConnection(options:
  | { dialect: "sqlite"; filename: string }
  | { dialect: "postgres"; url: string }
): SqlConnection {
  if (options.dialect === "sqlite") {
    return createSqliteConnectionForDatabase(new Database(options.filename, { strict: true }));
  }
  const client = postgresClient(options.url);
  return guardConnection(postgresDriver(client, () => client.close({ timeout: 10 })));
}

function guardConnection(driver: SqlConnection, serialize = false): SqlConnection {
  const context = new AsyncLocalStorage<{ active: boolean }>();
  let pending = Promise.resolve();
  let closing: Promise<void> | undefined;

  async function schedule<T>(operation: () => Promise<T>): Promise<T> {
    if (context.getStore()?.active) throw new Error("Use the transaction executor for SQL within a transaction.");
    if (closing) throw new Error("The SQL connection is closing.");
    if (!serialize) return await operation();
    // Keep unrelated queries off the shared session until its transaction ends.
    const result = pending.then(operation);
    pending = result.then(() => undefined, () => undefined);
    return await result;
  }

  return {
    ...scheduleExecutor(driver, schedule),
    async transaction(operation) {
      return await schedule(() => driver.transaction(async (transaction) => {
        const scope = { active: true };
        const executor = scheduleExecutor(transaction, async (run) => {
          if (!scope.active) throw new Error("The SQL transaction has ended.");
          return await run();
        });
        try {
          return await context.run(scope, () => operation(executor));
        } finally {
          scope.active = false;
        }
      }));
    },
    close() {
      if (context.getStore()?.active) return Promise.reject(new Error("Cannot close a SQL connection from its transaction."));
      return closing ??= pending.then(() => driver.close());
    },
  };
}

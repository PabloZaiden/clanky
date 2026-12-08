import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { createSqlConnection, parsePostgresDatabaseUrl, type SqlConnection } from "./sql-connection";

async function openRelayIdentityDatabase(dataDir: string, databaseUrl: string | undefined): Promise<SqlConnection> {
  if (databaseUrl !== undefined) {
    const url = parsePostgresDatabaseUrl(databaseUrl);
    return await relayDatabaseOperation(databaseUrl, async () =>
      createSqlConnection({ dialect: "postgres", url: url.href }),
    );
  }

  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const filename = join(dataDir, "relay.sqlite");
  const file = await open(filename, "a", 0o600);
  try {
    await file.chmod(0o600);
  } finally {
    await file.close();
  }
  return await relayDatabaseOperation(undefined, async () => createSqlConnection({ dialect: "sqlite", filename }));
}

async function relayDatabaseOperation<T>(
  databaseUrl: string | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch {
    // Driver diagnostics may include parts of the connection URL.
    const hint = databaseUrl === undefined
      ? "Check relay.sqlite and the relay data directory permissions."
      : "Check CLANKY_DATABASE_URL, PostgreSQL connectivity and relay database permissions.";
    throw new Error(`Could not access the relay identity database. ${hint}`);
  }
}

export async function loadRelayIdentityDocument(
  dataDir: string,
  databaseUrl: string | undefined,
  initialize: () => Promise<string>,
): Promise<string> {
  const sql = await openRelayIdentityDatabase(dataDir, databaseUrl);
  const read = async (): Promise<string | undefined> => {
    const row = await sql.get<{ document: string }>(
      "SELECT document FROM clanky_relay_identity WHERE singleton = 1",
    );
    return row?.document;
  };
  try {
    const existing = await relayDatabaseOperation(databaseUrl, async () => {
      await sql.run(`
        CREATE TABLE IF NOT EXISTS clanky_relay_identity (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          document TEXT NOT NULL
        )
      `);
      return await read();
    });
    if (existing !== undefined) return existing;

    const document = await initialize();
    return await relayDatabaseOperation(databaseUrl, async () => {
      await sql.run(`
        INSERT INTO clanky_relay_identity (singleton, document)
        VALUES (1, $1)
        ON CONFLICT (singleton) DO NOTHING
      `, [document]);
      const stored = await read();
      if (stored === undefined) throw new Error("Relay identity row was not persisted.");
      return stored;
    });
  } finally {
    await relayDatabaseOperation(databaseUrl, () => sql.close());
  }
}

export async function saveRelayIdentityDocument(
  dataDir: string,
  databaseUrl: string | undefined,
  document: string,
): Promise<void> {
  const sql = await openRelayIdentityDatabase(dataDir, databaseUrl);
  try {
    await relayDatabaseOperation(databaseUrl, async () => {
      await sql.run(`
        CREATE TABLE IF NOT EXISTS clanky_relay_identity (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          document TEXT NOT NULL
        )
      `);
      await sql.run(`
        INSERT INTO clanky_relay_identity (singleton, document)
        VALUES (1, $1)
        ON CONFLICT (singleton) DO UPDATE SET document = excluded.document
      `, [document]);
    });
  } finally {
    await relayDatabaseOperation(databaseUrl, () => sql.close());
  }
}

export async function loadRelayControllerTrustDocument(
  dataDir: string,
  databaseUrl: string | undefined,
): Promise<string | undefined> {
  const sql = await openRelayIdentityDatabase(dataDir, databaseUrl);
  try {
    return await relayDatabaseOperation(databaseUrl, async () => {
      await sql.run(`
        CREATE TABLE IF NOT EXISTS clanky_relay_controller_trust (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          document TEXT NOT NULL
        )
      `);
      const row = await sql.get<{ document: string }>(
        "SELECT document FROM clanky_relay_controller_trust WHERE singleton = 1",
      );
      return row?.document;
    });
  } finally {
    await relayDatabaseOperation(databaseUrl, () => sql.close());
  }
}

export async function saveRelayControllerTrustDocument(
  dataDir: string,
  databaseUrl: string | undefined,
  document: string,
): Promise<void> {
  const sql = await openRelayIdentityDatabase(dataDir, databaseUrl);
  try {
    await relayDatabaseOperation(databaseUrl, async () => {
      await sql.run(`
        CREATE TABLE IF NOT EXISTS clanky_relay_controller_trust (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          document TEXT NOT NULL
        )
      `);
      await sql.run(`
        INSERT INTO clanky_relay_controller_trust (singleton, document)
        VALUES (1, $1)
        ON CONFLICT (singleton) DO UPDATE SET document = excluded.document
      `, [document]);
    });
  } finally {
    await relayDatabaseOperation(databaseUrl, () => sql.close());
  }
}

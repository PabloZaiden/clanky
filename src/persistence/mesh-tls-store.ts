import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readWebAppConfig } from "@pablozaiden/webapp/server";
import { getDataDir, getDatabase, getDatabasePath, getSqlConnection, isDatabaseReady, readDatabaseIfPresent } from "./database";
import { hasControllerPostgresTable, inspectControllerPostgres } from "./controller-postgres";
import type { SqlExecutor } from "./sql-connection";

type TlsOwner = "controller" | "worker";
type TlsIdentityDocument = { owner: TlsOwner; document: string };
const owners = ["controller", "worker"] as const;
const READ_IDENTITY = "SELECT document FROM mesh_tls_identities WHERE owner = $1";

function hasTlsStore(db: Database): boolean {
  return db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'mesh_tls_identities'").get() !== null;
}

function readLegacyIdentity(dataDir: string, owner: TlsOwner): string | null {
  const file = join(dataDir, "mesh", `${owner}-tls.json`);
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw new Error(`Could not read the legacy Mesh ${owner} TLS identity. Check ${file}.`, { cause: error });
  }
}

export async function readMeshTlsIdentity(owner: TlsOwner, dataDir = getDataDir()): Promise<string | null> {
  const current = isDatabaseReady() ? getSqlConnection() : undefined;
  const read = async (db: SqlExecutor) => (await db.get<{ document: string }>(READ_IDENTITY, [owner]))?.document ?? null;
  if (owner === "controller" && process.env["CLANKY_DATABASE_URL"] !== undefined) {
    if (current?.dialect === "postgres") return read(current);
    return inspectControllerPostgres(process.env["CLANKY_DATABASE_URL"], async (db) =>
      await hasControllerPostgresTable(db, "mesh_tls_identities") ? read(db) : null,
    );
  }
  if (current?.dialect === "sqlite" && getDatabase().filename === getDatabasePath(dataDir)) {
    return read(current);
  }
  const document = readDatabaseIfPresent(dataDir, (db) => {
    if (!hasTlsStore(db)) return undefined;
    return db.query<{ document: string }, [TlsOwner]>(
      "SELECT document FROM mesh_tls_identities WHERE owner = ?",
    ).get(owner)?.document ?? null;
  });
  return document === undefined ? readLegacyIdentity(dataDir, owner) : document;
}

export async function writeMeshTlsIdentity(owner: TlsOwner, document: string, replace: boolean, db: SqlExecutor = getSqlConnection()): Promise<void> {
  await db.run(`INSERT INTO mesh_tls_identities (owner, document) VALUES ($1, $2)
    ${replace ? "ON CONFLICT (owner) DO UPDATE SET document = excluded.document" : ""}`, [owner, document]);
}

export function readMeshTlsIdentityDocuments(db: Database): TlsIdentityDocument[] {
  return db.query<TlsIdentityDocument, []>("SELECT owner, document FROM mesh_tls_identities").all();
}

export function initializeMeshTlsStore(db: Database, identities: readonly TlsIdentityDocument[]): void {
  db.exec(`CREATE TABLE mesh_tls_identities (
    owner TEXT PRIMARY KEY NOT NULL CHECK (owner IN ('controller', 'worker')),
    document TEXT NOT NULL
  )`);
  for (const { owner, document } of identities) {
    db.run("INSERT INTO mesh_tls_identities (owner, document) VALUES (?, ?)", [owner, document]);
  }
}

export function migrateMeshTlsIdentities(db: Database): void {
  if (hasTlsStore(db)) return;
  const dataDir = dirname(db.filename);
  const identities = owners.flatMap((owner) => {
    const document = readLegacyIdentity(dataDir, owner);
    return document === null ? [] : [{ owner, document }];
  });
  const options = readWebAppConfig(dataDir).serve?.options;
  if (
    options?.["mesh-worker"] === true && options["relay-only"] !== true
    && !identities.some(({ owner }) => owner === "worker")
    && db.query("SELECT 1 FROM mesh_node_identity WHERE singleton = 1 AND mesh_endpoint IS NOT NULL").get()
  ) {
    throw new Error("Restore the original mesh/worker-tls.json alongside clanky.db to migrate the worker TLS identity.");
  }
  initializeMeshTlsStore(db, identities);
}

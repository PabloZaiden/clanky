/**
 * Owner-scoped persistence for canonical execution-host identities.
 */

import { createLogger } from "@pablozaiden/webapp/server";
import type {
  ExecutionHostBinding,
  ExecutionHostKind,
  ExecutionHostRef,
  ExecutionHostRuntimeSnapshot,
} from "@/shared";
import {
  executionHostRefFromParts,
  getExecutionHostSourceId,
  parseExecutionHostRuntimeSnapshot,
} from "@/shared";
import { getSqlConnection } from "./database";
import type { SqlExecutor } from "./sql-connection";
import { invalidateChatMetadataForUser } from "./chats/metadata-cache";

const log = createLogger("persistence:execution-hosts");

export interface PersistedExecutionHost {
  id: string;
  userId: string;
  ref: ExecutionHostRef;
  targetKey: string;
  runtime: ExecutionHostRuntimeSnapshot;
  revision: number;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface ExecutionHostRow {
  id: string;
  user_id: string;
  kind: ExecutionHostKind;
  source_id: string;
  target_key: string;
  platform_os: string | null;
  platform_architecture: string | null;
  capabilities_json: string;
  revision: number;
  revoked_at: string | null;
  created_at: string;
  updated_at: string;
}

function parseRuntimeSnapshot(row: ExecutionHostRow): ExecutionHostRuntimeSnapshot {
  try {
    const runtime = parseExecutionHostRuntimeSnapshot(
      {
        os: row.platform_os,
        architecture: row.platform_architecture,
      },
      JSON.parse(row.capabilities_json) as unknown,
    );
    if (!runtime) {
      throw new Error("platform and capabilities must form a valid runtime snapshot");
    }
    return runtime;
  } catch (error) {
    log.warn("Invalid execution host runtime snapshot", {
      hostId: row.id,
      error: String(error),
    });
    return {
      platform: null,
      capabilities: {},
    };
  }
}

function refFromParts(kind: ExecutionHostKind, sourceId: string): ExecutionHostRef {
  const ref = executionHostRefFromParts(kind, sourceId);
  if (!ref) {
    throw new Error(`Unsupported execution host reference: ${kind}:${sourceId}`);
  }
  return ref;
}

function rowToExecutionHost(row: ExecutionHostRow): PersistedExecutionHost {
  return {
    id: row.id,
    userId: row.user_id,
    ref: refFromParts(row.kind, row.source_id),
    targetKey: row.target_key,
    runtime: parseRuntimeSnapshot(row),
    revision: Math.max(1, Math.floor(row.revision)),
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function selectExecutionHost(
  whereClause: string,
  values: Array<string>,
  db: SqlExecutor,
): Promise<PersistedExecutionHost | null> {
  const row = await db.get<ExecutionHostRow>(`
    SELECT
      id, user_id, kind, source_id, target_key,
      platform_os, platform_architecture, capabilities_json, revision,
      revoked_at, created_at, updated_at
    FROM execution_hosts
    WHERE ${whereClause}
    ORDER BY revoked_at IS NULL DESC, created_at DESC
    LIMIT 1
  `, values);
  return row ? rowToExecutionHost(row) : null;
}

export function getExecutionHostById(
  userId: string,
  hostId: string,
  db: SqlExecutor = getSqlConnection(),
): Promise<PersistedExecutionHost | null> {
  return selectExecutionHost("id = $1 AND user_id = $2", [hostId, userId], db);
}

export async function getExecutionHostRefsByIds(
  userId: string,
  hostIds: readonly string[],
  db: SqlExecutor = getSqlConnection(),
): Promise<Map<string, ExecutionHostRef>> {
  if (!hostIds.length) return new Map();
  const rows = await db.all<Pick<ExecutionHostRow, "id" | "kind" | "source_id">>(`
    SELECT id, kind, source_id FROM execution_hosts
    WHERE user_id = $1 AND id IN (${hostIds.map((_, i) => `$${i + 2}`).join(", ")})
  `, [userId, ...hostIds]);
  return new Map(rows.map((row) => [row.id, refFromParts(row.kind, row.source_id)]));
}

export function getExecutionHostByRef(
  userId: string,
  ref: ExecutionHostRef,
  db: SqlExecutor = getSqlConnection(),
): Promise<PersistedExecutionHost | null> {
  return selectExecutionHost(
    "user_id = $1 AND kind = $2 AND source_id = $3",
    [userId, ref.kind, getExecutionHostSourceId(ref)], db,
  );
}

export function getExecutionHostByTargetKey(
  userId: string,
  targetKey: string,
  db: SqlExecutor = getSqlConnection(),
): Promise<PersistedExecutionHost | null> {
  return selectExecutionHost(
    "user_id = $1 AND target_key = $2",
    [userId, targetKey], db,
  );
}

export async function listExecutionHosts(userId: string): Promise<PersistedExecutionHost[]> {
  const rows = await getSqlConnection().all<ExecutionHostRow>(`
    SELECT
      id, user_id, kind, source_id, target_key,
      platform_os, platform_architecture, capabilities_json, revision,
      revoked_at, created_at, updated_at
    FROM execution_hosts
    WHERE user_id = $1
    ORDER BY created_at ASC, id ASC
  `, [userId]);
  return rows.map(rowToExecutionHost);
}

export async function ensureExecutionHost(
  userId: string,
  ref: ExecutionHostRef,
  targetKey: string,
  options: {
    forceRevision?: boolean;
    runtime?: ExecutionHostRuntimeSnapshot;
  } = {},
  transaction?: SqlExecutor,
): Promise<PersistedExecutionHost> {
  if (!transaction) {
    return getSqlConnection().transaction((tx) => ensureExecutionHost(userId, ref, targetKey, options, tx));
  }
  const db = transaction;
  const sourceId = getExecutionHostSourceId(ref);
  const existing = await getExecutionHostByRef(userId, ref, db);
  if (existing) {
    const runtimeChanged = options.runtime !== undefined
      && JSON.stringify(existing.runtime) !== JSON.stringify(options.runtime);
    if (
      existing.targetKey === targetKey
      && existing.revokedAt === null
      && options.forceRevision !== true
      && !runtimeChanged
    ) {
      return existing;
    }
    const updatedAt = new Date().toISOString();
    const targetChanged =
      existing.targetKey !== targetKey
      || existing.revokedAt !== null
      || options.forceRevision === true;
    if (targetChanged) invalidateChatMetadataForUser(getSqlConnection(), userId);
    let updated: ExecutionHostRow | null;
    if (options.runtime) {
      updated = await db.get<ExecutionHostRow>(`
        UPDATE execution_hosts
        SET target_key = $1,
            platform_os = $2,
            platform_architecture = $3,
            capabilities_json = $4,
            revoked_at = NULL,
            revision = revision + $5,
            updated_at = $6
        WHERE id = $7 AND user_id = $8
        RETURNING *
      `, [
        targetKey,
        options.runtime.platform?.os ?? null,
        options.runtime.platform?.architecture ?? null,
        JSON.stringify(options.runtime.capabilities),
        targetChanged ? 1 : 0,
        updatedAt,
        existing.id,
        userId,
      ]);
    } else {
      updated = await db.get<ExecutionHostRow>(`
        UPDATE execution_hosts
        SET target_key = $1, revoked_at = NULL, revision = revision + 1, updated_at = $2
        WHERE id = $3 AND user_id = $4
        RETURNING *
      `, [targetKey, updatedAt, existing.id, userId]);
    }
    if (!updated) throw new Error("The execution host could not be updated.");
    return rowToExecutionHost(updated);
  }

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const runtime = options.runtime ?? { platform: null, capabilities: {} };
  const row = await db.get<ExecutionHostRow>(`
    INSERT INTO execution_hosts (
      id, user_id, kind, source_id, target_key,
      platform_os, platform_architecture, capabilities_json, revision,
      revoked_at, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, NULL, $9, $9)
    RETURNING *
  `, [
    id,
    userId,
    ref.kind,
    sourceId,
    targetKey,
    runtime.platform?.os ?? null,
    runtime.platform?.architecture ?? null,
    JSON.stringify(runtime.capabilities),
    now,
  ]);
  if (!row) throw new Error("The execution host could not be created.");
  return rowToExecutionHost(row);
}

export async function updateExecutionHostRuntimeSnapshot(
  userId: string,
  ref: ExecutionHostRef,
  runtime: ExecutionHostRuntimeSnapshot,
  db: SqlExecutor = getSqlConnection(),
): Promise<PersistedExecutionHost | null> {
  const existing = await getExecutionHostByRef(userId, ref, db);
  if (!existing || JSON.stringify(existing.runtime) === JSON.stringify(runtime)) {
    return existing;
  }
  const now = new Date().toISOString();
  const row = await db.get<ExecutionHostRow>(`
    UPDATE execution_hosts
    SET platform_os = $1,
        platform_architecture = $2,
        capabilities_json = $3,
        updated_at = $4
    WHERE id = $5 AND user_id = $6
    RETURNING *
  `, [
    runtime.platform?.os ?? null,
    runtime.platform?.architecture ?? null,
    JSON.stringify(runtime.capabilities),
    now,
    existing.id,
    userId,
  ]);
  return row ? rowToExecutionHost(row) : null;
}

export async function resolveExecutionHostBindingId(
  userId: string,
  binding: ExecutionHostBinding,
  db: SqlExecutor = getSqlConnection(),
): Promise<string> {
  const host = await getExecutionHostByRef(userId, binding.host, db);
  if (!host) {
    throw new Error(
      `Execution host is not registered: ${binding.host.kind}:${getExecutionHostSourceId(binding.host)}`,
    );
  }
  return host.id;
}

export function toExecutionHostBinding(
  host: PersistedExecutionHost,
): ExecutionHostBinding {
  return {
    host: host.ref,
    targetKey: host.targetKey,
    revision: host.revision,
  };
}

export async function revokeExecutionHost(userId: string, hostId: string, db: SqlExecutor = getSqlConnection()): Promise<boolean> {
  const now = new Date().toISOString();
  invalidateChatMetadataForUser(getSqlConnection(), userId);
  const result = await db.run(`
    UPDATE execution_hosts
    SET revoked_at = $1, revision = revision + 1, updated_at = $1
    WHERE id = $2 AND user_id = $3 AND revoked_at IS NULL
  `, [now, hostId, userId]);
  return result.changes > 0;
}

export async function deleteExecutionHost(userId: string, hostId: string, transaction?: SqlExecutor): Promise<boolean> {
  if (!transaction) return getSqlConnection().transaction((tx) => deleteExecutionHost(userId, hostId, tx));
  const hasProvisioningHistory = await transaction.get(
    "SELECT 1 FROM provisioning_jobs WHERE execution_host_id = $1 AND user_id = $2 LIMIT 1", [hostId, userId],
  ) !== null;
  const hasOwnedPreviewResources = await transaction.get(
    "SELECT 1 FROM preview_sessions WHERE execution_host_id = $1 AND user_id = $2 AND code_cleanup_json IS NOT NULL LIMIT 1", [hostId, userId],
  ) !== null;
  if (hasProvisioningHistory || hasOwnedPreviewResources) {
    await revokeExecutionHost(userId, hostId, transaction);
    return false;
  }
  invalidateChatMetadataForUser(getSqlConnection(), userId);
  const result = await transaction.run(
    "DELETE FROM execution_hosts WHERE id = $1 AND user_id = $2", [hostId, userId],
  );
  return result.changes > 0;
}

export function executionHostBindingFromRow(
  row: Record<string, unknown>,
  prefix = "execution_host",
): ExecutionHostBinding | null {
  const kind = row[`${prefix}_kind`];
  const sourceId = row[`${prefix}_source_id`];
  const targetKey = row[`${prefix}_target_key`];
  const revision = row[`${prefix}_revision`];
  if (
    (kind !== "local" && kind !== "mesh")
    || typeof sourceId !== "string"
    || typeof targetKey !== "string"
    || typeof revision !== "number"
  ) {
    return null;
  }
  return {
    host: refFromParts(kind, sourceId),
    targetKey,
    revision: Math.max(1, Math.floor(revision)),
  };
}

export const EXECUTION_HOST_JOIN_COLUMNS = `
  execution_host.kind AS execution_host_kind,
  execution_host.source_id AS execution_host_source_id,
  execution_host.target_key AS execution_host_target_key
`;

export const PROVISIONING_HOST_JOIN_COLUMNS = `
  provisioning_host.kind AS provisioning_host_kind,
  provisioning_host.source_id AS provisioning_host_source_id,
  provisioning_host.target_key AS provisioning_host_target_key
`;

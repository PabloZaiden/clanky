import type { SshKeySource, SshPublicKey, WorkspaceSshKeyGrant } from "@/shared/ssh-key-access";
import { getSqlConnection } from "./database";
import type { SqlExecutor } from "./sql-connection";

export interface StoredSshKeySource extends SshKeySource {
  hostFingerprint: string;
}
interface SourceRow {
  id: string;
  name: string;
  host_json: string;
  host_fingerprint: string;
  created_at: string;
}
interface KeyRow {
  id: string;
  source_id: string;
  public_key: string;
  fingerprint: string;
  comment: string;
  alias: string;
  created_at: string;
}
export async function listSshKeySources(userId: string): Promise<StoredSshKeySource[]> {
  const rows = await getSqlConnection().all<SourceRow>(
    "SELECT * FROM ssh_key_sources WHERE user_id = $1 ORDER BY created_at, id", [userId],
  );
  return rows.map((row) => ({
    id: row.id, name: row.name, host: JSON.parse(row.host_json) as SshKeySource["host"],
    hostFingerprint: row.host_fingerprint, createdAt: row.created_at,
  }));
}
export async function saveSshKeySource(userId: string, source: StoredSshKeySource): Promise<void> {
  await getSqlConnection().run("INSERT INTO ssh_key_sources (id, user_id, name, host_json, host_fingerprint, created_at) VALUES ($1, $2, $3, $4, $5, $6)",
    [source.id, userId, source.name, JSON.stringify(source.host), source.hostFingerprint, source.createdAt]);
}
export async function deleteSshKeySource(userId: string, sourceId: string): Promise<void> {
  await getSqlConnection().run("DELETE FROM ssh_key_sources WHERE id = $1 AND user_id = $2", [sourceId, userId]);
}
export async function listSshPublicKeys(userId: string): Promise<SshPublicKey[]> {
  const rows = await getSqlConnection().all<KeyRow>(
    "SELECT * FROM ssh_public_keys WHERE user_id = $1 ORDER BY created_at, id", [userId],
  );
  return rows.map(publicKeyFromRow);
}
export async function listGrantedSshPublicKeys(userId: string, scopeId: string): Promise<SshPublicKey[]> {
  const rows = await getSqlConnection().all<KeyRow>(`
    SELECT key.* FROM ssh_public_keys key
    INNER JOIN ssh_workspace_key_grants grant_row
      ON grant_row.user_id = key.user_id AND grant_row.key_id = key.id
    WHERE key.user_id = $1 AND grant_row.scope_id = $2 AND grant_row.enabled = 1
    ORDER BY key.created_at, key.id
  `, [userId, scopeId]);
  return rows.map(publicKeyFromRow);
}
function publicKeyFromRow(row: KeyRow): SshPublicKey {
  return {
    id: row.id, sourceId: row.source_id, publicKey: row.public_key, fingerprint: row.fingerprint,
    comment: row.comment, alias: row.alias, createdAt: row.created_at,
  };
}
export async function saveSshPublicKey(userId: string, key: SshPublicKey): Promise<SshPublicKey> {
  const row = await getSqlConnection().get<KeyRow>(`
    INSERT INTO ssh_public_keys (id, user_id, source_id, public_key, fingerprint, comment, alias, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    ON CONFLICT(source_id, fingerprint) DO UPDATE SET alias = excluded.alias, comment = excluded.comment
    RETURNING *
  `, [key.id, userId, key.sourceId, key.publicKey, key.fingerprint, key.comment, key.alias, key.createdAt]);
  if (!row) throw new Error("Could not save an SSH public key.");
  return publicKeyFromRow(row);
}
export async function listSshKeyGrants(userId: string, scopeId: string): Promise<WorkspaceSshKeyGrant[]> {
  const rows = await getSqlConnection().all<{ key_id: string; enabled: number }>(
    "SELECT key_id, enabled FROM ssh_workspace_key_grants WHERE user_id = $1 AND scope_id = $2 ORDER BY key_id",
    [userId, scopeId],
  );
  return rows.map((row) => ({ keyId: row.key_id, enabled: row.enabled === 1 }));
}
export async function setSshKeyGrant(
  userId: string, scopeId: string, keyId: string, enabled: boolean, db: SqlExecutor = getSqlConnection(),
): Promise<void> {
  await db.run(`
    INSERT INTO ssh_workspace_key_grants (user_id, scope_id, key_id, enabled) VALUES ($1, $2, $3, $4)
    ON CONFLICT(user_id, scope_id, key_id) DO UPDATE SET enabled = excluded.enabled
  `, [userId, scopeId, keyId, enabled ? 1 : 0]);
}
export async function transferSshKeyGrants(userId: string, fromScopeId: string, toScopeId: string): Promise<void> {
  if (fromScopeId === toScopeId) return;
  await getSqlConnection().transaction(async (transaction) => {
    await transaction.run(`
      INSERT INTO ssh_workspace_key_grants (user_id, scope_id, key_id, enabled)
      SELECT user_id, $1, key_id, enabled FROM ssh_workspace_key_grants
      WHERE user_id = $2 AND scope_id = $3
      ON CONFLICT(user_id, scope_id, key_id) DO UPDATE SET enabled = excluded.enabled
    `, [toScopeId, userId, fromScopeId]);
    await deleteSshScopeGrants(userId, fromScopeId, transaction);
  });
}
export async function replaceProvisioningSshKeyGrants(userId: string, scopeId: string, keyIds: readonly string[]): Promise<void> {
  await getSqlConnection().transaction(async (transaction) => {
    await deleteSshScopeGrants(userId, scopeId, transaction);
    for (const keyId of keyIds) await setSshKeyGrant(userId, scopeId, keyId, true, transaction);
  });
}
export async function deleteSshScopeGrants(
  userId: string, scopeId: string, db: SqlExecutor = getSqlConnection(),
): Promise<void> {
  await db.run("DELETE FROM ssh_workspace_key_grants WHERE user_id = $1 AND scope_id = $2", [userId, scopeId]);
}

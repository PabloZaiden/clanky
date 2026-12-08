import type { SqlConnection, SqlExecutor } from "../sql-connection";
import type {
  AccountDisableResult,
  ApiKeyRecord,
  AuditEventRecord,
  DeviceAuthExchangeCandidate,
  DeviceAuthApprovalResult,
  DeviceAuthDenialResult,
  DeviceAuthExchangeResult,
  DeviceAuthRequestRecord,
  PasskeyPersistenceResult,
  RefreshSessionRecord,
  RefreshSessionRotationResult,
  SetupLinkCompletionResult,
  SigningKeyRecord,
  StoredPasskey,
  StoredPassword,
  UserRecord,
  UserSetupLinkRecord,
  ClankyAccountStore,
} from "@/platform/server/auth/store";
import type { ApiKeyKind, LogLevelName, ThemePreference, WebAppUserRole } from "@/platform/contracts";
import { createOAuthQueries } from "./oauth-store";

type Row = Record<string, unknown>;

function nowIso(): string {
  return new Date().toISOString();
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function json<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string") {
    return fallback;
  }
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function createAccountStore(connection: SqlConnection): ClankyAccountStore {
  const db = connection;

  async function transaction<T>(operation: (db: SqlExecutor) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await connection.transaction(operation);
      } catch (error) {
        // A rolled-back serialization conflict must re-read the credential or grant before deciding the CAS result.
        if (connection.dialect !== "postgres" || attempt >= 3 || !(error instanceof Error)
          || !("errno" in error) || !["40001", "40P01"].includes(String(error.errno))) throw error;
      }
    }
  }

  async function countUsers(db: SqlExecutor): Promise<number> {
    const row = await db.get<{ count: number }>("SELECT COUNT(*) AS count FROM webapp_users");
    return Number(row?.count ?? 0);
  }
  async function readPreference(db: SqlExecutor, key: string, userId?: string): Promise<string | undefined> {
    const row = await db.get<Row>("SELECT value FROM webapp_preferences WHERE key = $1 AND user_id = $2", [key, userId ?? ""]);
    return optionalText(row?.["value"]);
  }

  const getPreference = (key: string, userId?: string) => readPreference(db, key, userId);

  async function setPreference(key: string, value: string, userId?: string): Promise<void> {
    await db.run(`
      INSERT INTO webapp_preferences (key, user_id, value, updated_at) VALUES ($1, $2, $3, $4)
      ON CONFLICT(key, user_id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `, [key, userId ?? "", value, nowIso()]);
  }

  async function deletePreference(key: string, userId?: string): Promise<void> {
    if (userId) {
      await db.run("DELETE FROM webapp_preferences WHERE key = $1 AND user_id = $2", [key, userId]);
      return;
    }
    await db.run("DELETE FROM webapp_preferences WHERE key = $1 AND user_id = ''", [key]);
  }

  function mapUser(row: Row): UserRecord {
    return {
      id: text(row["id"]),
      username: text(row["username"]),
      role: text(row["role"]) as WebAppUserRole,
      authVersion: Number(row["auth_version"] ?? 0),
      authInitialized: Number(row["auth_initialized"] ?? 0) === 1,
      passkeyConfigured: Number(row["passkey_configured"] ?? 0) > 0,
      createdAt: text(row["created_at"]),
      updatedAt: text(row["updated_at"]),
      lastLoginAt: optionalText(row["last_login_at"]),
      disabledAt: optionalText(row["disabled_at"]),
    };
  }

  function mapSetupLink(row: Row): UserSetupLinkRecord {
    return {
      id: text(row["id"]),
      userId: text(row["user_id"]),
      tokenHash: text(row["token_hash"]),
      kind: text(row["kind"]) as UserSetupLinkRecord["kind"],
      createdByUserId: optionalText(row["created_by_user_id"]),
      createdAt: text(row["created_at"]),
      expiresAt: text(row["expires_at"]),
      consumedAt: optionalText(row["consumed_at"]),
    };
  }

  function mapAudit(row: Row): AuditEventRecord {
    return {
      id: text(row["id"]),
      eventType: text(row["event_type"]),
      actorUserId: optionalText(row["actor_user_id"]),
      targetUserId: optionalText(row["target_user_id"]),
      metadata: json<Record<string, unknown>>(row["metadata"], {}),
      createdAt: text(row["created_at"]),
    };
  }

  function mapPasskey(row: Row): StoredPasskey {
    return {
      id: text(row["id"]),
      userId: text(row["user_id"]),
      name: text(row["name"]),
      credentialId: text(row["credential_id"]),
      publicKey: new Uint8Array(row["public_key"] as ArrayBuffer) as Uint8Array<ArrayBuffer>,
      counter: Number(row["counter"] ?? 0),
      deviceType: text(row["device_type"]),
      backedUp: Number(row["backed_up"] ?? 0) === 1,
      transports: json<string[]>(row["transports"], []),
      createdAt: text(row["created_at"]),
      updatedAt: text(row["updated_at"]),
      lastUsedAt: optionalText(row["last_used_at"]),
    };
  }

  function mapApiKey(row: Row): ApiKeyRecord {
    const kind: ApiKeyKind = row["kind"] === "managed" ? "managed" : "user";
    return {
      id: text(row["id"]),
      userId: text(row["user_id"]),
      name: text(row["name"]),
      prefix: text(row["prefix"]),
      tokenHash: text(row["token_hash"]),
      scopes: json<string[]>(row["scopes"], []),
      createdAt: text(row["created_at"]),
      lastUsedAt: optionalText(row["last_used_at"]),
      expiresAt: optionalText(row["expires_at"]),
      kind,
      managedBy: optionalText(row["managed_by"]),
    };
  }

  function mapDevice(row: Row): DeviceAuthRequestRecord {
    return {
      deviceCodeHash: text(row["device_code_hash"]),
      userCode: text(row["user_code"]),
      clientId: text(row["client_id"]),
      scope: text(row["scope"]),
      status: text(row["status"]) as DeviceAuthRequestRecord["status"],
      approvedByUserId: optionalText(row["approved_by_user_id"]),
      createdAt: text(row["created_at"]),
      updatedAt: text(row["updated_at"]),
      expiresAt: text(row["expires_at"]),
    };
  }

  function mapRefresh(row: Row): RefreshSessionRecord {
    return {
      id: text(row["id"]),
      userId: text(row["user_id"]),
      familyId: text(row["family_id"]),
      clientId: text(row["client_id"]),
      scope: text(row["scope"]),
      refreshTokenHash: text(row["refresh_token_hash"]),
      createdAt: text(row["created_at"]),
      updatedAt: text(row["updated_at"]),
      expiresAt: text(row["expires_at"]),
      lastUsedAt: optionalText(row["last_used_at"]),
      revokedAt: optionalText(row["revoked_at"]),
    };
  }

  function mapSigningKey(row: Row): SigningKeyRecord {
    return {
      alg: text(row["alg"]),
      kid: text(row["kid"]),
      publicJwk: json<Record<string, unknown>>(row["public_jwk"], {}),
      privateJwk: json<Record<string, unknown>>(row["private_jwk"], {}),
      createdAt: text(row["created_at"]),
      active: Number(row["active"] ?? 1) === 1,
      retiredAt: optionalText(row["retired_at"]),
    };
  }

  function userSelect(): string {
    return `
      SELECT u.*,
        CASE WHEN p.id IS NULL THEN 0 ELSE 1 END AS passkey_configured
      FROM webapp_users u
      LEFT JOIN webapp_passkeys p ON p.user_id = u.id
    `;
  }

  async function readUserById(db: SqlExecutor, id: string): Promise<UserRecord | undefined> {
    const row = await db.get<Row>(`${userSelect()} WHERE u.id = $1`, [id]);
    return row ? mapUser(row) : undefined;
  }

  async function readUserByUsername(db: SqlExecutor, username: string): Promise<UserRecord | undefined> {
    const row = await db.get<Row>(`${userSelect()} WHERE lower(u.username) = $1`, [username.replace(/[A-Z]/g, letter => letter.toLowerCase())]);
    return row ? mapUser(row) : undefined;
  }

  async function readOwnerUser(db: SqlExecutor): Promise<UserRecord | undefined> {
    const row = await db.get<Row>(`${userSelect()} WHERE u.role = 'owner' ORDER BY u.created_at ASC LIMIT 1`);
    return row ? mapUser(row) : undefined;
  }

  async function readPasskeyByUserId(db: SqlExecutor, userId: string): Promise<StoredPasskey | undefined> {
    const row = await db.get<Row>("SELECT * FROM webapp_passkeys WHERE user_id = $1", [userId]);
    return row ? mapPasskey(row) : undefined;
  }

  async function savePasskeyRecord(db: SqlExecutor, passkey: StoredPasskey): Promise<void> {
    await db.run(`
      INSERT INTO webapp_passkeys
      (id, user_id, name, credential_id, public_key, counter, device_type, backed_up, transports, created_at, updated_at, last_used_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      ON CONFLICT(user_id) DO UPDATE SET
        id = excluded.id,
        name = excluded.name,
        credential_id = excluded.credential_id,
        public_key = excluded.public_key,
        counter = excluded.counter,
        device_type = excluded.device_type,
        backed_up = excluded.backed_up,
        transports = excluded.transports,
        updated_at = excluded.updated_at,
        last_used_at = excluded.last_used_at
    `, [
      passkey.id,
      passkey.userId,
      passkey.name,
      passkey.credentialId,
      passkey.publicKey,
      passkey.counter,
      passkey.deviceType,
      passkey.backedUp ? 1 : 0,
      JSON.stringify(passkey.transports),
      passkey.createdAt,
      passkey.updatedAt,
      passkey.lastUsedAt ?? null,
    ]);
    await db.run("UPDATE webapp_users SET auth_initialized = 1 WHERE id = $1", [passkey.userId]);
  }

  async function passkeyCredentialOwner(db: SqlExecutor, credentialId: string): Promise<string | undefined> {
    const row = await db.get<Row>("SELECT user_id FROM webapp_passkeys WHERE credential_id = $1", [credentialId]);
    return optionalText(row?.["user_id"]);
  }

  async function savePasskeyAndIncrementUserAuthVersion(passkey: StoredPasskey, updatedAt: string, expectedAuthVersion?: number, requireUninitialized = false): Promise<PasskeyPersistenceResult> {
    return transaction(async (db) => {
      const existing = await readUserById(db, passkey.userId);
      if (!existing || existing.disabledAt) {
        return { kind: "missing_user" };
      }
      if ((requireUninitialized && existing.authInitialized) || (expectedAuthVersion !== undefined && existing.authVersion !== expectedAuthVersion)) {
        return { kind: "conflict" };
      }
      const credentialOwner = await passkeyCredentialOwner(db, passkey.credentialId);
      if (credentialOwner && credentialOwner !== passkey.userId) {
        return { kind: "credential_conflict" };
      }
      await savePasskeyRecord(db, passkey);
      const result = await db.run("UPDATE webapp_users SET auth_version = auth_version + 1, updated_at = $1 WHERE id = $2", [updatedAt, passkey.userId]);
      if (result.changes === 0) {
        return { kind: "conflict" };
      }
      const user = await readUserById(db, passkey.userId);
      return user ? { kind: "saved", user } : { kind: "conflict" };
    });
  }

  async function insertUser(db: SqlExecutor, user: UserRecord): Promise<boolean> {
    const result = await db.run(`
      INSERT INTO webapp_users (id, username, role, auth_version, auth_initialized, created_at, updated_at, last_login_at, disabled_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      ON CONFLICT(username) DO NOTHING
    `, [user.id, user.username, user.role, user.authVersion, user.authInitialized ? 1 : 0, user.createdAt, user.updatedAt, user.lastLoginAt ?? null, user.disabledAt ?? null]);
    return result.changes > 0;
  }

  async function createUser(db: SqlExecutor, user: UserRecord): Promise<void> {
    if (!await insertUser(db, user)) throw new Error("Username already exists");
  }

  async function createSetupLink(db: SqlExecutor, record: UserSetupLinkRecord): Promise<void> {
    await db.run(`
      INSERT INTO webapp_user_setup_links
      (id, user_id, token_hash, kind, created_by_user_id, created_at, expires_at, consumed_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `, [record.id, record.userId, record.tokenHash, record.kind, record.createdByUserId ?? null, record.createdAt, record.expiresAt, record.consumedAt ?? null]);
  }

  async function saveRefreshSession(db: SqlExecutor, session: RefreshSessionRecord): Promise<void> {
    await db.run(`
      INSERT INTO webapp_refresh_sessions
      (id, user_id, family_id, client_id, scope, refresh_token_hash, created_at, updated_at, expires_at, last_used_at, revoked_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    `, [session.id, session.userId, session.familyId, session.clientId, session.scope, session.refreshTokenHash, session.createdAt, session.updatedAt, session.expiresAt, session.lastUsedAt ?? null, session.revokedAt ?? null]);
  }

  async function getPassword(db: SqlExecutor, userId: string): Promise<StoredPassword | undefined> {
    const row = await db.get<Row>("SELECT * FROM webapp_passwords WHERE user_id = $1", [userId]);
    return row ? { identityId: text(row["user_id"]), hash: text(row["hash"]), version: Number(row["version"]) } : undefined;
  }

  async function setPassword(db: SqlExecutor, userId: string, expectedVersion: number | undefined, credential: Omit<StoredPassword, "identityId">, expectedAuthVersion: number): Promise<boolean> {
    const user = await readUserById(db, userId);
    if (!user || user.disabledAt || user.authVersion !== expectedAuthVersion || (await getPassword(db, userId))?.version !== expectedVersion) return false;
    await db.run(`
      INSERT INTO webapp_passwords (user_id, hash, version) VALUES ($1, $2, $3)
      ON CONFLICT(user_id) DO UPDATE SET hash = excluded.hash, version = excluded.version
    `, [userId, credential.hash, credential.version]);
    await db.run("UPDATE webapp_users SET auth_version = auth_version + 1, auth_initialized = 1, updated_at = $1 WHERE id = $2", [nowIso(), userId]);
    return true;
  }

  async function createOwnerWithCredential(user: UserRecord, credential: StoredPassword | StoredPasskey): Promise<boolean> {
    return transaction(async (db) => {
      if (user.role !== "owner" || user.disabledAt || await countUsers(db) > 0) return false;
      if (("identityId" in credential ? credential.identityId : credential.userId) !== user.id) return false;
      if (!await insertUser(db, user)) return false;
      if ("identityId" in credential) {
        if (!await setPassword(db, user.id, undefined, credential, user.authVersion)) throw new Error("Owner password initialization failed");
      } else {
        await savePasskeyRecord(db, credential);
        await db.run("UPDATE webapp_users SET auth_version = auth_version + 1, updated_at = $1 WHERE id = $2", [credential.updatedAt, user.id]);
      }
      return true;
    });
  }

  async function completeSetupLink(
    tokenHash: string,
    userId: string,
    passkey: StoredPasskey,
    completedAt: string,
  ): Promise<SetupLinkCompletionResult> {
    return transaction(async (db) => {
      const linkRow = await db.get<Row>("SELECT * FROM webapp_user_setup_links WHERE token_hash = $1", [tokenHash]);
      if (!linkRow) {
        return { kind: "not_found" };
      }
      const link = mapSetupLink(linkRow);
      if (link.consumedAt) {
        return { kind: "consumed" };
      }
      if (link.expiresAt <= completedAt) {
        return { kind: "expired" };
      }
      if (link.userId !== userId || passkey.userId !== link.userId) {
        return { kind: "user_mismatch" };
      }
      const currentUser = await readUserById(db, link.userId);
      if (!currentUser || currentUser.disabledAt) {
        return { kind: "not_found" };
      }
      const credentialOwner = await passkeyCredentialOwner(db, passkey.credentialId);
      if (credentialOwner && credentialOwner !== passkey.userId) {
        return { kind: "conflict" };
      }
      const claimed = await db.run(`
        UPDATE webapp_user_setup_links
        SET consumed_at = $1
        WHERE token_hash = $2 AND consumed_at IS NULL AND expires_at > $3
      `, [completedAt, tokenHash, completedAt]);
      if (claimed.changes === 0) {
        const current = await db.get<Row>("SELECT * FROM webapp_user_setup_links WHERE token_hash = $1", [tokenHash]);
        if (!current) {
          return { kind: "not_found" };
        }
        const currentLink = mapSetupLink(current);
        return currentLink.consumedAt
          ? { kind: "consumed" }
          : currentLink.expiresAt <= completedAt
            ? { kind: "expired" }
            : { kind: "conflict" };
      }
      await savePasskeyRecord(db, passkey);
      const authVersionUpdate = await db.run("UPDATE webapp_users SET auth_version = auth_version + 1, updated_at = $1 WHERE id = $2", [completedAt, link.userId]);
      if (authVersionUpdate.changes === 0) {
        return { kind: "conflict" };
      }
      const user = await readUserById(db, link.userId);
      if (!user) {
        return { kind: "conflict" };
      }
      return {
        kind: "completed",
        link: { ...link, consumedAt: completedAt },
        user,
      };
    });
  }

  async function approveDeviceAuth(userCode: string, userId: string, updatedAt: string): Promise<DeviceAuthApprovalResult> {
    return transaction(async (db) => {
      const row = await db.get<Row>("SELECT * FROM webapp_device_auth_requests WHERE user_code = $1", [userCode]);
      if (!row) {
        return { kind: "not_found" };
      }
      const record = mapDevice(row);
      if (record.expiresAt <= updatedAt) {
        return { kind: "expired" };
      }
      if (record.status === "approved") {
        return record.approvedByUserId === userId
          ? { kind: "already_approved", record }
          : { kind: "conflict" };
      }
      if (record.status !== "pending") {
        return { kind: record.status };
      }
      const result = await db.run(`
        UPDATE webapp_device_auth_requests
        SET status = 'approved', approved_by_user_id = $1, updated_at = $2
        WHERE user_code = $3 AND status = 'pending' AND expires_at > $4
      `, [userId, updatedAt, userCode, updatedAt]);
      if (result.changes === 0) {
        return { kind: "conflict" };
      }
      return {
        kind: "approved",
        record: { ...record, status: "approved", approvedByUserId: userId, updatedAt },
      };
    });
  }

  async function denyDeviceAuth(userCode: string, updatedAt: string): Promise<DeviceAuthDenialResult> {
    return transaction(async (db) => {
      const row = await db.get<Row>("SELECT * FROM webapp_device_auth_requests WHERE user_code = $1", [userCode]);
      if (!row) {
        return { kind: "not_found" };
      }
      const record = mapDevice(row);
      if (record.expiresAt <= updatedAt) {
        return { kind: "expired" };
      }
      if (record.status === "denied") {
        return { kind: "already_denied", record };
      }
      if (record.status !== "pending") {
        return { kind: record.status };
      }
      const result = await db.run(`
        UPDATE webapp_device_auth_requests
        SET status = 'denied', updated_at = $1
        WHERE user_code = $2 AND status = 'pending' AND expires_at > $3
      `, [updatedAt, userCode, updatedAt]);
      if (result.changes === 0) {
        return { kind: "conflict" };
      }
      return { kind: "denied", record: { ...record, status: "denied", updatedAt } };
    });
  }

  async function exchangeDeviceAuth(
    deviceCodeHash: string,
    clientId: string | undefined,
    next: DeviceAuthExchangeCandidate,
    now: string,
  ): Promise<DeviceAuthExchangeResult> {
    return transaction(async (db) => {
      const row = await db.get<Row>("SELECT * FROM webapp_device_auth_requests WHERE device_code_hash = $1", [deviceCodeHash]);
      if (!row) {
        return { kind: "not_found" };
      }
      const record = mapDevice(row);
      if (record.expiresAt <= now) {
        return { kind: "expired" };
      }
      if (clientId && record.clientId !== clientId) {
        return { kind: "client_mismatch" };
      }
      if (record.status !== "approved") {
        return { kind: record.status === "pending" ? "pending" : record.status };
      }
      if (!record.approvedByUserId) {
        return { kind: "conflict" };
      }
      const user = await readUserById(db, record.approvedByUserId);
      if (!user) {
        return { kind: "missing_user" };
      }
      if (user.disabledAt) {
        return { kind: "disabled_user" };
      }
      if ((next.userId && next.userId !== user.id) || next.clientId !== record.clientId || next.scope !== record.scope) {
        return { kind: "conflict" };
      }
      const session: RefreshSessionRecord = { ...next, userId: user.id };
      const claimed = await db.run(`
        UPDATE webapp_device_auth_requests
        SET status = 'consumed', updated_at = $1
        WHERE device_code_hash = $2 AND status = 'approved' AND expires_at > $3
      `, [now, deviceCodeHash, now]);
      if (claimed.changes === 0) {
        return { kind: "conflict" };
      }
      await db.run(`
        UPDATE webapp_refresh_sessions
        SET revoked_at = $1, updated_at = $2
        WHERE user_id = $3 AND client_id = $4 AND revoked_at IS NULL AND expires_at > $5
      `, [now, now, user.id, record.clientId, now]);
      await saveRefreshSession(db, session);
      return {
        kind: "exchanged",
        request: { ...record, status: "consumed", updatedAt: now },
        user,
        session,
      };
    });
  }

  async function rotateRefreshSession(
    oldHash: string,
    next: RefreshSessionRecord,
    now: string,
    clientId?: string,
    resumable = false,
  ): Promise<RefreshSessionRotationResult> {
    return transaction(async (db) => {
      const row = await db.get<Row>("SELECT * FROM webapp_refresh_sessions WHERE refresh_token_hash = $1", [oldHash]);
      if (!row) {
        return { kind: "not_found" };
      }
      const previous = mapRefresh(row);
      if (previous.revokedAt) {
        if (resumable && clientId === previous.clientId) {
          const successor = await db.get<Row>(`
            SELECT * FROM webapp_refresh_sessions
            WHERE refresh_token_hash = $1 AND family_id = $2 AND user_id = $3 AND client_id = $4 AND scope = $5
          `, [next.refreshTokenHash, previous.familyId, previous.userId, previous.clientId, previous.scope]);
          if (successor) {
            const session = mapRefresh(successor);
            const user = await readUserById(db, previous.userId);
            if (user && !user.disabledAt && !session.revokedAt && session.expiresAt > now) {
              return { kind: "rotated", previous, session, user };
            }
            return { kind: "replayed", familyId: previous.familyId, userId: previous.userId };
          }
        }
        await db.run("UPDATE webapp_refresh_sessions SET revoked_at = $1, updated_at = $2 WHERE family_id = $3 AND revoked_at IS NULL", [now, now, previous.familyId]);
        return { kind: "replayed", familyId: previous.familyId, userId: previous.userId };
      }
      if (previous.expiresAt <= now) {
        return { kind: "expired" };
      }
      if (clientId && previous.clientId !== clientId) {
        return { kind: "client_mismatch" };
      }
      const user = await readUserById(db, previous.userId);
      if (!user) {
        await db.run("UPDATE webapp_refresh_sessions SET revoked_at = $1, updated_at = $2 WHERE family_id = $3 AND revoked_at IS NULL", [now, now, previous.familyId]);
        return { kind: "missing_user", familyId: previous.familyId, userId: previous.userId };
      }
      if (user.disabledAt) {
        await db.run("UPDATE webapp_refresh_sessions SET revoked_at = $1, updated_at = $2 WHERE family_id = $3 AND revoked_at IS NULL", [now, now, previous.familyId]);
        return { kind: "disabled_user", familyId: previous.familyId, userId: previous.userId };
      }
      if (next.userId !== previous.userId || next.familyId !== previous.familyId || next.clientId !== previous.clientId || next.scope !== previous.scope) {
        return { kind: "conflict" };
      }
      const conflicting = await db.get<Row>(`
        SELECT 1
        FROM webapp_refresh_sessions
        WHERE id = $1 OR refresh_token_hash = $2
        LIMIT 1
      `, [next.id, next.refreshTokenHash]);
      if (conflicting) {
        return { kind: "conflict" };
      }
      const revoked = await db.run(`
        UPDATE webapp_refresh_sessions
        SET revoked_at = $1, updated_at = $2
        WHERE refresh_token_hash = $3 AND revoked_at IS NULL AND expires_at > $4
      `, [now, now, oldHash, now]);
      if (revoked.changes === 0) {
        return { kind: "conflict" };
      }
      await saveRefreshSession(db, next);
      return { kind: "rotated", previous, session: next, user };
    });
  }

  async function disableUser(id: string, disabledAt: string): Promise<AccountDisableResult> {
    return transaction(async (db) => {
      const existing = await readUserById(db, id);
      if (!existing) {
        return { kind: "not_found" };
      }
      if (existing.role === "owner") {
        return { kind: "owner_immutable" };
      }
      if (existing.disabledAt) {
        return { kind: "already_disabled", user: existing };
      }
      const result = await db.run(`
        UPDATE webapp_users
        SET disabled_at = $1, auth_version = auth_version + 1, updated_at = $2
        WHERE id = $3 AND disabled_at IS NULL AND role != 'owner'
      `, [disabledAt, disabledAt, id]);
      if (result.changes === 0) {
        return { kind: "conflict" };
      }
      await db.run("UPDATE webapp_refresh_sessions SET revoked_at = $1, updated_at = $2 WHERE user_id = $3 AND revoked_at IS NULL", [disabledAt, disabledAt, id]);
      const user = await readUserById(db, id);
      return user ? { kind: "disabled", user } : { kind: "conflict" };
    });
  }

  const oauth = createOAuthQueries(db);
  return {
    oauth: {
      getClient: oauth.getClient,
      getAuthorization: oauth.getAuthorization,
      getSessionByTokenHash: oauth.getSessionByTokenHash,
      transaction: (operation) => transaction((db) => operation({
        ...createOAuthQueries(db),
        accounts: {
          getUserById: (id) => readUserById(db, id),
          getOwnerUser: () => readOwnerUser(db),
          getPreference: (key, userId) => readPreference(db, key, userId),
          getPasskeyByUserId: (id) => readPasskeyByUserId(db, id),
        },
      })),
    },
    getPreference,
    async getOrCreateGlobalPreference(key, candidate) {
      await db.run(`
        INSERT INTO webapp_preferences (key, user_id, value, updated_at) VALUES ($1, '', $2, $3)
        ON CONFLICT(key, user_id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        WHERE webapp_preferences.value = ''
      `, [key, candidate, nowIso()]);
      const value = await getPreference(key);
      if (!value) throw new Error("Global account preference initialization failed");
      return value;
    },
    setPreference,
    deletePreference,
    getThemePreference: async (userId) => await getPreference("theme", userId) as ThemePreference | undefined,
    setThemePreference: (value, userId) => setPreference("theme", value, userId),
    getLogLevelPreference: async () => await getPreference("logLevel") as LogLevelName | undefined,
    setLogLevelPreference: (value) => setPreference("logLevel", value),
    getServerLogsEnabledPreference: async () => {
      const value = await getPreference("serverLogsEnabled");
      return value === "true" ? true : value === "false" ? false : undefined;
    },
    setServerLogsEnabledPreference: (value) => setPreference("serverLogsEnabled", String(value)),

    countUsers: () => countUsers(db),
    listUsers: async () => (await db.all<Row>(`${userSelect()} ORDER BY u.created_at ASC`)).map(mapUser),
    createUser: (input) => createUser(db, input),
    inviteUser: (user, link) => transaction(async (db) => {
      if (await readUserByUsername(db, user.username)) return false;
      if (!await insertUser(db, user)) return false;
      await createSetupLink(db, link);
      return true;
    }),
    createOwnerWithCredential,
    getUserById: (id) => readUserById(db, id),
    getUserByUsername: (username) => readUserByUsername(db, username),
    getOwnerUser: () => readOwnerUser(db),
    getOrCreateDisabledAuthOwner: (candidate) => transaction(async (db) => {
      const owner = await readOwnerUser(db);
      if (owner) return owner;
      await createUser(db, candidate);
      return candidate;
    }),
    setUserRole: async (id, role, updatedAt) => {
      const result = await db.run("UPDATE webapp_users SET role = $1, updated_at = $2 WHERE id = $3 AND role != 'owner'", [role, updatedAt, id]);
      return result.changes > 0;
    },
    markUserLogin: async (id, lastLoginAt) => {
      await db.run("UPDATE webapp_users SET last_login_at = $1, updated_at = $2 WHERE id = $3", [lastLoginAt, lastLoginAt, id]);
    },
    incrementUserAuthVersion: async (id, updatedAt) => {
      await db.run("UPDATE webapp_users SET auth_version = auth_version + 1, updated_at = $1 WHERE id = $2", [updatedAt, id]);
    },
    resetUserCredentials: (id, link) => transaction(async (db) => {
      const timestamp = link.createdAt;
      const result = await db.run(`
        UPDATE webapp_users SET auth_version = auth_version + 1, updated_at = $1 WHERE id = $2 AND role != 'owner'
      `, [timestamp, id]);
      if (!result.changes) return undefined;
      await db.run("UPDATE webapp_user_setup_links SET consumed_at = $1 WHERE user_id = $2 AND consumed_at IS NULL", [timestamp, id]);
      await db.run("DELETE FROM webapp_passkeys WHERE user_id = $1", [id]);
      await db.run("DELETE FROM webapp_passwords WHERE user_id = $1", [id]);
      await db.run("DELETE FROM webapp_api_keys WHERE user_id = $1", [id]);
      await db.run("UPDATE webapp_refresh_sessions SET revoked_at = $1, updated_at = $1 WHERE user_id = $2 AND revoked_at IS NULL", [timestamp, id]);
      await createSetupLink(db, link);
      return readUserById(db, id);
    }),
    deleteUser: async (id) => {
      const result = await db.run("DELETE FROM webapp_users WHERE id = $1 AND role != 'owner'", [id]);
      return result.changes > 0;
    },

    getSetupLinkByTokenHash: async (tokenHash) => {
      const row = await db.get<Row>("SELECT * FROM webapp_user_setup_links WHERE token_hash = $1", [tokenHash]);
      return row ? mapSetupLink(row) : undefined;
    },
    completeSetupLink,
    deletePendingSetupLinksForUser: async (userId, now) => {
      await db.run("UPDATE webapp_user_setup_links SET consumed_at = $1 WHERE user_id = $2 AND consumed_at IS NULL", [now, userId]);
    },

    saveAuditEvent: async (record) => {
      await db.run(`
        INSERT INTO webapp_audit_events (id, event_type, actor_user_id, target_user_id, metadata, created_at)
        VALUES ($1, $2, $3, $4, $5, $6)
      `, [record.id, record.eventType, record.actorUserId ?? null, record.targetUserId ?? null, JSON.stringify(record.metadata), record.createdAt]);
    },
    listAuditEvents: async (limit = 100) => (await db.all<Row>("SELECT * FROM webapp_audit_events ORDER BY created_at DESC LIMIT $1", [limit])).map(mapAudit),

    listPasskeys: async (userId) => {
      const rows = userId
        ? (await db.all<Row>("SELECT * FROM webapp_passkeys WHERE user_id = $1 ORDER BY created_at ASC", [userId]))
        : (await db.all<Row>("SELECT * FROM webapp_passkeys ORDER BY created_at ASC"));
      return rows.map(mapPasskey);
    },
    getPasskeyByUserId: (id) => readPasskeyByUserId(db, id),
    getPasskeyByCredentialId: async (credentialId) => {
      const row = await db.get<Row>("SELECT * FROM webapp_passkeys WHERE credential_id = $1", [credentialId]);
      return row ? mapPasskey(row) : undefined;
    },
    savePasskey: (passkey) => transaction((db) => savePasskeyRecord(db, passkey)),
    savePasskeyAndIncrementUserAuthVersion,
    recordPasskeyLogin: (passkey, expectedAuthVersion, counter, lastUsedAt) => transaction(async (db) => {
      const updated = await db.run(`
        UPDATE webapp_passkeys SET counter = $1, last_used_at = $2, updated_at = $2
        WHERE id = $3 AND credential_id = $4 AND user_id = $5 AND counter = $6
          AND EXISTS (SELECT 1 FROM webapp_users WHERE id = $5 AND auth_version = $7 AND disabled_at IS NULL)
      `, [counter, lastUsedAt, passkey.id, passkey.credentialId, passkey.userId, passkey.counter, expectedAuthVersion]);
      if (!updated.changes) return false;
      await db.run("UPDATE webapp_users SET last_login_at = $1, updated_at = $1 WHERE id = $2", [lastUsedAt, passkey.userId]);
      return true;
    }),
    deletePasskeysForUser: async (userId) => {
      await db.run("DELETE FROM webapp_passkeys WHERE user_id = $1", [userId]);
    },
    deletePasskeyAndRevokeSessions: (userId, timestamp) => transaction(async (db) => {
      await db.run("DELETE FROM webapp_passkeys WHERE user_id = $1", [userId]);
      await db.run("UPDATE webapp_users SET auth_version = auth_version + 1, updated_at = $1 WHERE id = $2", [timestamp, userId]);
      await db.run("UPDATE webapp_refresh_sessions SET revoked_at = $1, updated_at = $1 WHERE user_id = $2 AND revoked_at IS NULL", [timestamp, userId]);
    }),
    getPassword: (input) => getPassword(db, input),
    setPassword: (userId, expectedVersion, credential, expectedAuthVersion) =>
      transaction((db) => setPassword(db, userId, expectedVersion, credential, expectedAuthVersion)),
    listApiKeys: async (userId) => {
      // Date values have millisecond precision; use insertion order for ties.
      const rows = userId
        ? (await db.all<Row>("SELECT * FROM webapp_api_keys WHERE user_id = $1 ORDER BY created_at DESC, rowid DESC", [userId]))
        : (await db.all<Row>("SELECT * FROM webapp_api_keys ORDER BY created_at DESC, rowid DESC"));
      return rows.map(mapApiKey);
    },
    getApiKeyByHash: async (tokenHash) => {
      const row = await db.get<Row>("SELECT * FROM webapp_api_keys WHERE token_hash = $1", [tokenHash]);
      return row ? mapApiKey(row) : undefined;
    },
    saveApiKey: (record, maxActive) => transaction(async (db) => {
      if (maxActive !== undefined) {
        const records = await db.all<{ expires_at: string | null }>(`
          SELECT expires_at FROM webapp_api_keys
          WHERE user_id = $1 AND kind = $2 AND (managed_by = $3 OR (managed_by IS NULL AND $3 IS NULL))
        `, [record.userId, record.kind, record.managedBy ?? null]);
        const now = Date.now();
        const expired = records.filter(({ expires_at }) => expires_at !== null && Date.parse(expires_at) <= now);
        if (records.length - expired.length >= maxActive) return false;
      }
      await db.run(`
        INSERT INTO webapp_api_keys
        (id, user_id, name, prefix, token_hash, scopes, created_at, last_used_at, expires_at, kind, managed_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      `, [
        record.id,
        record.userId,
        record.name,
        record.prefix,
        record.tokenHash,
        JSON.stringify(record.scopes),
        record.createdAt,
        record.lastUsedAt ?? null,
        record.expiresAt ?? null,
        record.kind,
        record.managedBy ?? null,
      ]);
      await db.run("UPDATE webapp_users SET auth_initialized = 1 WHERE id = $1", [record.userId]);
      return true;
    }),
    touchApiKey: async (id, lastUsedAt) => {
      return (await db.run("UPDATE webapp_api_keys SET last_used_at = $1 WHERE id = $2", [lastUsedAt, id])).changes > 0;
    },
    deleteApiKey: async (id, userId) => {
      const result = userId
        ? await db.run("DELETE FROM webapp_api_keys WHERE id = $1 AND user_id = $2", [id, userId])
        : await db.run("DELETE FROM webapp_api_keys WHERE id = $1", [id]);
      return result.changes > 0;
    },
    deleteApiKeysForUser: async (userId) => {
      await db.run("DELETE FROM webapp_api_keys WHERE user_id = $1", [userId]);
    },
    deleteExpiredApiKeys: async (now) => {
      // Extended ISO years do not sort chronologically as text.
      const cutoff = Date.parse(now);
      await transaction(async (db) => {
        const records = await db.all<{ id: string; expires_at: string }>(
          "SELECT id, expires_at FROM webapp_api_keys WHERE expires_at IS NOT NULL",
        );
        for (const record of records) {
          if (Date.parse(record.expires_at) <= cutoff) await db.run("DELETE FROM webapp_api_keys WHERE id = $1", [record.id]);
        }
      });
    },

    saveDeviceAuthRequest: async (record) => {
      const result = await db.run(`
        INSERT INTO webapp_device_auth_requests
        (device_code_hash, user_code, client_id, scope, status, approved_by_user_id, created_at, updated_at, expires_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT(user_code) DO NOTHING
      `, [record.deviceCodeHash, record.userCode, record.clientId, record.scope, record.status, record.approvedByUserId ?? null, record.createdAt, record.updatedAt, record.expiresAt]);
      return result.changes > 0;
    },
    getDeviceAuthByUserCode: async (userCode) => {
      const row = await db.get<Row>("SELECT * FROM webapp_device_auth_requests WHERE user_code = $1", [userCode]);
      return row ? mapDevice(row) : undefined;
    },
    getDeviceAuthByDeviceCodeHash: async (deviceCodeHash) => {
      const row = await db.get<Row>("SELECT * FROM webapp_device_auth_requests WHERE device_code_hash = $1", [deviceCodeHash]);
      return row ? mapDevice(row) : undefined;
    },
    approveDeviceAuth,
    denyDeviceAuth,
    exchangeDeviceAuth,
    deleteExpiredDeviceAuthRequests: async (now) => {
      await db.run("DELETE FROM webapp_device_auth_requests WHERE expires_at <= $1", [now]);
    },

    getSigningKey: async () => {
      const row = await db.get<Row>("SELECT * FROM webapp_signing_keys WHERE active = 1 ORDER BY created_at DESC, rowid ASC LIMIT 1");
      return row ? mapSigningKey(row) : undefined;
    },
    listSigningKeys: async () => {
      const rows = await db.all<Row>("SELECT * FROM webapp_signing_keys ORDER BY active DESC, created_at DESC, rowid ASC");
      return rows.map(mapSigningKey);
    },
    getOrCreateSigningKey: (candidate) => transaction(async (db) => {
      const existing = await db.get<Row>("SELECT * FROM webapp_signing_keys WHERE active = 1 ORDER BY created_at DESC, rowid ASC LIMIT 1");
      if (existing) {
        return mapSigningKey(existing);
      }
      await db.run(`
        INSERT INTO webapp_signing_keys (kid, alg, public_jwk, private_jwk, created_at, active, retired_at)
        VALUES ($1, $2, $3, $4, $5, 1, NULL)
        ON CONFLICT DO NOTHING
      `, [candidate.kid, candidate.alg, JSON.stringify(candidate.publicJwk), JSON.stringify(candidate.privateJwk), candidate.createdAt]);
      const winner = await db.get<Row>("SELECT * FROM webapp_signing_keys WHERE active = 1 ORDER BY created_at DESC, rowid ASC LIMIT 1");
      if (!winner) {
        throw new Error("Signing-key initialization did not produce an active key");
      }
      return mapSigningKey(winner);
    }),
    rotateSigningKey: (expectedActiveKid, candidate, retiredAt) => transaction(async (db) => {
      const existing = await db.get<Row>("SELECT * FROM webapp_signing_keys WHERE active = 1 ORDER BY created_at DESC, rowid ASC LIMIT 1");
      if (!existing) {
        await db.run(`
          INSERT INTO webapp_signing_keys (kid, alg, public_jwk, private_jwk, created_at, active, retired_at)
          VALUES ($1, $2, $3, $4, $5, 1, NULL)
          ON CONFLICT DO NOTHING
        `, [candidate.kid, candidate.alg, JSON.stringify(candidate.publicJwk), JSON.stringify(candidate.privateJwk), candidate.createdAt]);
      } else if (text(existing["kid"]) === expectedActiveKid) {
        await db.run(
          "UPDATE webapp_signing_keys SET active = 0, retired_at = $1 WHERE kid = $2 AND active = 1",
          [retiredAt, expectedActiveKid],
        );
        await db.run(`
          INSERT INTO webapp_signing_keys (kid, alg, public_jwk, private_jwk, created_at, active, retired_at)
          VALUES ($1, $2, $3, $4, $5, 1, NULL)
          ON CONFLICT DO NOTHING
        `, [candidate.kid, candidate.alg, JSON.stringify(candidate.publicJwk), JSON.stringify(candidate.privateJwk), candidate.createdAt]);
      }
      const winner = await db.get<Row>("SELECT * FROM webapp_signing_keys WHERE active = 1 ORDER BY created_at DESC, rowid ASC LIMIT 1");
      if (!winner) {
        throw new Error("Signing-key rotation did not produce an active key");
      }
      return mapSigningKey(winner);
    }),
    pruneRetiredSigningKeys: async (retiredBeforeIso) => {
      const cutoff = Date.parse(retiredBeforeIso);
      return await transaction(async (db) => {
        const rows = await db.all<{ kid: string; retired_at: string | null }>(
          "SELECT kid, retired_at FROM webapp_signing_keys WHERE active = 0",
        );
        let removed = 0;
        for (const row of rows) {
          if (!row.retired_at || Date.parse(row.retired_at) <= cutoff) {
            const result = await db.run("DELETE FROM webapp_signing_keys WHERE kid = $1 AND active = 0", [row.kid]);
            removed += result.changes;
          }
        }
        return removed;
      });
    },

    saveRefreshSession: (record) => saveRefreshSession(db, record),
    getRefreshSession: async (id, userId) => {
      const row = await db.get<Row>("SELECT * FROM webapp_refresh_sessions WHERE id = $1 AND user_id = $2", [id, userId]);
      return row ? mapRefresh(row) : undefined;
    },
    getRefreshSessionByHash: async (refreshTokenHash) => {
      const row = await db.get<Row>("SELECT * FROM webapp_refresh_sessions WHERE refresh_token_hash = $1", [refreshTokenHash]);
      return row ? mapRefresh(row) : undefined;
    },
    hasActiveRefreshFamily: async (userId, familyId, nowIso) => (await db.get<Row>(`
      SELECT 1 FROM webapp_refresh_sessions
      WHERE user_id = $1 AND family_id = $2 AND revoked_at IS NULL AND expires_at > $3
      LIMIT 1
    `, [userId, familyId, nowIso])) !== null,
    listRefreshSessions: async (userId) => {
      const rows = userId
        ? (await db.all<Row>("SELECT * FROM webapp_refresh_sessions WHERE user_id = $1 ORDER BY created_at DESC", [userId]))
        : (await db.all<Row>("SELECT * FROM webapp_refresh_sessions ORDER BY created_at DESC"));
      return rows.map(mapRefresh);
    },
    rotateRefreshSession,
    revokeRefreshSession: async (id, revokedAt, userId) => {
      const result = userId
        ? await db.run("UPDATE webapp_refresh_sessions SET revoked_at = $1, updated_at = $2 WHERE id = $3 AND user_id = $4 AND revoked_at IS NULL", [revokedAt, revokedAt, id, userId])
        : await db.run("UPDATE webapp_refresh_sessions SET revoked_at = $1, updated_at = $2 WHERE id = $3 AND revoked_at IS NULL", [revokedAt, revokedAt, id]);
      return result.changes > 0;
    },
    revokeRefreshFamily: async (familyId, revokedAt) => {
      await db.run("UPDATE webapp_refresh_sessions SET revoked_at = $1, updated_at = $2 WHERE family_id = $3 AND revoked_at IS NULL", [revokedAt, revokedAt, familyId]);
    },
    revokeRefreshSessionsForUser: async (userId, revokedAt) => {
      await db.run("UPDATE webapp_refresh_sessions SET revoked_at = $1, updated_at = $2 WHERE user_id = $3 AND revoked_at IS NULL", [revokedAt, revokedAt, userId]);
    },
    deleteExpiredRefreshSessions: async (now) => {
      await db.run("DELETE FROM webapp_refresh_sessions WHERE expires_at <= $1", [now]);
    },
    disableUser,
  };
}

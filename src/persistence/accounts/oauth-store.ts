import type { SqlExecutor } from "../sql-connection";
import {
  oauthClientSchema, oauthAuthorizationSchema, oauthSessionSchema,
  type OAuthAuthorizationRecord, type OAuthSessionRecord, type OAuthTransaction,
} from "@/platform/server/auth/oauth-types";

type DataRow = { data: string };

function readAuthorization(row: DataRow | null): OAuthAuthorizationRecord | undefined {
  return row ? oauthAuthorizationSchema.parse(JSON.parse(row.data) as unknown) : undefined;
}

function readSession(row: DataRow): OAuthSessionRecord {
  return oauthSessionSchema.parse(JSON.parse(row.data) as unknown);
}

export function createOAuthQueries(db: SqlExecutor): Omit<OAuthTransaction, "accounts"> {
  async function retainClient(issuer: string, clientId: string, expiresAt: number, authorized = false): Promise<void> {
    await db.run(`UPDATE webapp_oauth_clients SET
      expires_at = CASE WHEN expires_at < $1 THEN $1 ELSE expires_at END,
      authorized = CASE WHEN $2 = 1 THEN 1 ELSE authorized END
      WHERE issuer = $3 AND client_id = $4`, [expiresAt, authorized ? 1 : 0, issuer, clientId]);
  }

  async function saveSession(record: OAuthSessionRecord): Promise<void> {
    const parsed = oauthSessionSchema.parse(record);
    await db.run(`INSERT INTO webapp_oauth_sessions (id, family_id, user_id, access_hash, refresh_hash, expires_at, data)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
    [parsed.id, parsed.familyId, parsed.userId, parsed.accessHash, parsed.refreshHash ?? null, parsed.expiresAt, JSON.stringify(parsed)]);
    await retainClient(parsed.issuer, parsed.clientId, parsed.expiresAt, true);
  }

  return {
    async getClient(issuer, clientId, now) {
      const row = await db.get<DataRow>(
        "SELECT data FROM webapp_oauth_clients WHERE issuer = $1 AND client_id = $2 AND expires_at > $3", [issuer, clientId, now],
      );
      return row ? oauthClientSchema.parse(JSON.parse(row.data) as unknown) : undefined;
    },
    async countUnapprovedClients(issuer) {
      const row = await db.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM webapp_oauth_clients WHERE issuer = $1 AND authorized = 0", [issuer],
      );
      if (!row) throw new Error("Unable to count pending OAuth clients");
      return Number(row.count);
    },
    async saveClient(issuer, client, expiresAt) {
      const parsed = oauthClientSchema.parse(client);
      await db.run("INSERT INTO webapp_oauth_clients (issuer, client_id, data, expires_at) VALUES ($1, $2, $3, $4)",
        [issuer, parsed.clientId, JSON.stringify(parsed), expiresAt]);
    },
    async getAuthorization(hash) {
      return readAuthorization(await db.get<DataRow>("SELECT data FROM webapp_oauth_authorizations WHERE request_hash = $1", [hash]));
    },
    async getAuthorizationByCode(hash) {
      return readAuthorization(await db.get<DataRow>("SELECT data FROM webapp_oauth_authorizations WHERE code_hash = $1", [hash]));
    },
    async saveAuthorization(record) {
      const parsed = oauthAuthorizationSchema.parse(record);
      await db.run(`INSERT INTO webapp_oauth_authorizations (request_hash, code_hash, expires_at, data) VALUES ($1, $2, $3, $4)
        ON CONFLICT(request_hash) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, data = excluded.data`,
      [parsed.requestHash, parsed.codeHash ?? null, parsed.expiresAt, JSON.stringify(parsed)]);
      await retainClient(parsed.issuer, parsed.clientId, parsed.expiresAt);
    },
    async getSessionByTokenHash(hash) {
      const row = await db.get<DataRow>("SELECT data FROM webapp_oauth_sessions WHERE access_hash = $1 OR refresh_hash = $1", [hash]);
      return row ? readSession(row) : undefined;
    },
    saveSession,
    async listSessions(userId) {
      return (await db.all<DataRow>("SELECT data FROM webapp_oauth_sessions WHERE user_id = $1", [userId])).map(readSession);
    },
    async revokeFamily(familyId, revokedAt) {
      const records = await db.all<DataRow>("SELECT data FROM webapp_oauth_sessions WHERE family_id = $1", [familyId]);
      for (const row of records) {
        const record = readSession(row);
        if (record.revokedAt === undefined) await saveSession({ ...record, revokedAt });
      }
    },
    async deleteExpired(now) {
      await db.run("DELETE FROM webapp_oauth_authorizations WHERE expires_at <= $1", [now]);
      await db.run("DELETE FROM webapp_oauth_sessions WHERE expires_at <= $1", [now]);
      await db.run("DELETE FROM webapp_oauth_clients WHERE expires_at <= $1", [now]);
    },
  };
}

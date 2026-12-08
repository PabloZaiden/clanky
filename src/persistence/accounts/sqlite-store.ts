import type { Database } from "bun:sqlite";
import { createUserRecord } from "@/platform/server/auth/users";

type Row = Record<string, unknown>;

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function initializeSqliteAccounts(db: Database): void {
  function immediateTransaction<T>(callback: () => T): T {
    return db.transaction(callback).immediate();
  }

  function tableExists(table: string): boolean {
    const row = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as Row | null;
    return Boolean(row);
  }

  function tableColumns(table: string): string[] {
    return (db.query(`PRAGMA table_info(${table})`).all() as Row[]).map((row) => text(row["name"]));
  }

  function hasColumn(table: string, column: string): boolean {
    return tableExists(table) && tableColumns(table).includes(column);
  }

  function countRows(table: string, where = ""): number {
    if (!tableExists(table)) {
      return 0;
    }
    const row = db.query(`SELECT COUNT(*) AS count FROM ${table}${where}`).get() as Row | null;
    return Number(row?.["count"] ?? 0);
  }

  function createSchema(): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS webapp_users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL,
        auth_version INTEGER NOT NULL,
        auth_initialized INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_login_at TEXT,
        disabled_at TEXT
      );
      CREATE TABLE IF NOT EXISTS webapp_preferences (
        key TEXT NOT NULL,
        user_id TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (key, user_id)
      );
      CREATE TABLE IF NOT EXISTS webapp_user_setup_links (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        created_by_user_id TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        consumed_at TEXT,
        FOREIGN KEY (user_id) REFERENCES webapp_users(id) ON DELETE CASCADE,
        FOREIGN KEY (created_by_user_id) REFERENCES webapp_users(id) ON DELETE SET NULL
      );
      CREATE TABLE IF NOT EXISTS webapp_audit_events (
        id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        actor_user_id TEXT,
        target_user_id TEXT,
        metadata TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (actor_user_id) REFERENCES webapp_users(id) ON DELETE SET NULL,
        FOREIGN KEY (target_user_id) REFERENCES webapp_users(id) ON DELETE SET NULL
      );
      CREATE TABLE IF NOT EXISTS webapp_passkeys (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        credential_id TEXT NOT NULL UNIQUE,
        public_key BLOB NOT NULL,
        counter INTEGER NOT NULL,
        device_type TEXT NOT NULL,
        backed_up INTEGER NOT NULL,
        transports TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_used_at TEXT,
        FOREIGN KEY (user_id) REFERENCES webapp_users(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS webapp_api_keys (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        prefix TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        scopes TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        expires_at TEXT,
        kind TEXT NOT NULL DEFAULT 'user',
        managed_by TEXT,
        FOREIGN KEY (user_id) REFERENCES webapp_users(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS webapp_passwords (
        user_id TEXT PRIMARY KEY,
        hash TEXT NOT NULL,
        version INTEGER NOT NULL,
        FOREIGN KEY (user_id) REFERENCES webapp_users(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS webapp_device_auth_requests (
        device_code_hash TEXT PRIMARY KEY,
        user_code TEXT NOT NULL UNIQUE,
        client_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        status TEXT NOT NULL,
        approved_by_user_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        FOREIGN KEY (approved_by_user_id) REFERENCES webapp_users(id) ON DELETE SET NULL
      );
      CREATE TABLE IF NOT EXISTS webapp_signing_keys (
        kid TEXT PRIMARY KEY,
        alg TEXT NOT NULL,
        public_jwk TEXT NOT NULL,
        private_jwk TEXT NOT NULL,
        created_at TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        retired_at TEXT
      );
      CREATE TABLE IF NOT EXISTS webapp_refresh_sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        family_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        refresh_token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT,
        FOREIGN KEY (user_id) REFERENCES webapp_users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_webapp_users_username ON webapp_users(username);
      CREATE INDEX IF NOT EXISTS idx_webapp_passkeys_user ON webapp_passkeys(user_id);
      CREATE INDEX IF NOT EXISTS idx_webapp_api_keys_user ON webapp_api_keys(user_id);
      CREATE INDEX IF NOT EXISTS idx_webapp_refresh_user ON webapp_refresh_sessions(user_id);
      CREATE INDEX IF NOT EXISTS idx_webapp_audit_created ON webapp_audit_events(created_at);
    `);
  }

  function migrateApiKeySchema(): void {
    if (!tableExists("webapp_api_keys")) {
      return;
    }
    if (!hasColumn("webapp_api_keys", "kind")) {
      db.exec("ALTER TABLE webapp_api_keys ADD COLUMN kind TEXT NOT NULL DEFAULT 'user';");
    }
    if (!hasColumn("webapp_api_keys", "managed_by")) {
      db.exec("ALTER TABLE webapp_api_keys ADD COLUMN managed_by TEXT;");
    }
    db.exec("CREATE INDEX IF NOT EXISTS idx_webapp_api_keys_managed ON webapp_api_keys(user_id, kind, managed_by);");
  }

  function migrateSigningKeySchema(): void {
    if (!tableExists("webapp_signing_keys")) {
      return;
    }
    immediateTransaction(() => {
      if (!hasColumn("webapp_signing_keys", "active")) {
        db.exec("ALTER TABLE webapp_signing_keys ADD COLUMN active INTEGER NOT NULL DEFAULT 1;");
      }
      if (!hasColumn("webapp_signing_keys", "retired_at")) {
        db.exec("ALTER TABLE webapp_signing_keys ADD COLUMN retired_at TEXT;");
      }
      const activeRows = db.query("SELECT kid FROM webapp_signing_keys WHERE active = 1").all() as Row[];
      if (activeRows.length !== 1) {
        db.query("UPDATE webapp_signing_keys SET active = 0").run();
        const winner = db.query(`
          SELECT kid
          FROM webapp_signing_keys
          ORDER BY created_at DESC, rowid ASC
          LIMIT 1
        `).get() as Row | null;
        if (winner) {
          db.query("UPDATE webapp_signing_keys SET active = 1 WHERE kid = ?").run(text(winner["kid"]));
        }
      }
      db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_webapp_signing_keys_active ON webapp_signing_keys(active) WHERE active = 1;");
    });
  }

  function migrateSingleUserSchema(): void {
    const legacySources = [
      ["webapp_preferences", tableExists("webapp_preferences") && !hasColumn("webapp_preferences", "user_id")],
      ["webapp_passkeys", tableExists("webapp_passkeys") && !hasColumn("webapp_passkeys", "user_id")],
      ["webapp_api_keys", tableExists("webapp_api_keys") && !hasColumn("webapp_api_keys", "user_id")],
      ["webapp_device_auth_requests", tableExists("webapp_device_auth_requests") && !hasColumn("webapp_device_auth_requests", "approved_by_user_id")],
      ["webapp_refresh_sessions", tableExists("webapp_refresh_sessions") && !hasColumn("webapp_refresh_sessions", "user_id")],
    ] as const;
    const legacyTables = legacySources.filter(([, legacy]) => legacy).map(([table]) => table);
    if (legacyTables.length === 0) {
      return;
    }

    const legacyName = (table: string) => `${table}_legacy_single_user`;
    const transaction = db.transaction(() => {
      for (const table of legacyTables) {
        db.exec(`DROP TABLE IF EXISTS ${legacyName(table)};`);
        db.exec(`ALTER TABLE ${table} RENAME TO ${legacyName(table)};`);
      }

      createSchema();

      const legacyPasskeys = legacyName("webapp_passkeys");
      const legacyApiKeys = legacyName("webapp_api_keys");
      const legacyDeviceRequests = legacyName("webapp_device_auth_requests");
      const legacyRefreshSessions = legacyName("webapp_refresh_sessions");
      const hasOwnerData =
        countRows(legacyPasskeys) > 0 ||
        countRows(legacyApiKeys) > 0 ||
        countRows(legacyRefreshSessions) > 0 ||
        countRows(legacyDeviceRequests, " WHERE status IN ('approved', 'consumed')") > 0;
      const owner = hasOwnerData ? createUserRecord({ username: "owner", role: "owner" }) : undefined;
      if (owner) {
        db.query(`
          INSERT INTO webapp_users (id, username, role, auth_version, created_at, updated_at, last_login_at, disabled_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(owner.id, owner.username, owner.role, owner.authVersion, owner.createdAt, owner.updatedAt, owner.lastLoginAt ?? null, owner.disabledAt ?? null);
        db.query("UPDATE webapp_users SET auth_initialized = 1 WHERE id = ?").run(owner.id);
      }

      if (tableExists(legacyName("webapp_preferences"))) {
        db.exec(`
          INSERT INTO webapp_preferences (key, user_id, value, updated_at)
          SELECT key, '', value, updated_at FROM ${legacyName("webapp_preferences")}
        `);
        if (owner) {
          db.query(`
            INSERT OR IGNORE INTO webapp_preferences (key, user_id, value, updated_at)
            SELECT key, ?, value, updated_at FROM ${legacyName("webapp_preferences")} WHERE key = 'theme'
          `).run(owner.id);
        }
      }

      if (owner && tableExists(legacyPasskeys)) {
        db.query(`
          INSERT INTO webapp_passkeys
          (id, user_id, name, credential_id, public_key, counter, device_type, backed_up, transports, created_at, updated_at, last_used_at)
          SELECT id, ?, name, credential_id, public_key, counter, device_type, backed_up, transports, created_at, updated_at, last_used_at
          FROM ${legacyPasskeys}
          ORDER BY created_at ASC
          LIMIT 1
        `).run(owner.id);
      }

      if (owner && tableExists(legacyApiKeys)) {
        db.query(`
          INSERT INTO webapp_api_keys (id, user_id, name, prefix, token_hash, scopes, created_at, last_used_at, expires_at)
          SELECT id, ?, name, prefix, token_hash, scopes, created_at, last_used_at, expires_at FROM ${legacyApiKeys}
        `).run(owner.id);
      }

      if (tableExists(legacyDeviceRequests)) {
        db.query(`
          INSERT INTO webapp_device_auth_requests
          (device_code_hash, user_code, client_id, scope, status, approved_by_user_id, created_at, updated_at, expires_at)
          SELECT device_code_hash, user_code, client_id, scope, status,
            CASE WHEN status IN ('approved', 'consumed') THEN ? ELSE NULL END,
            created_at, updated_at, expires_at
          FROM ${legacyDeviceRequests}
        `).run(owner?.id ?? null);
      }

      if (owner && tableExists(legacyRefreshSessions)) {
        db.query(`
          INSERT INTO webapp_refresh_sessions
          (id, user_id, family_id, client_id, scope, refresh_token_hash, created_at, updated_at, expires_at, last_used_at, revoked_at)
          SELECT id, ?, family_id, client_id, scope, refresh_token_hash, created_at, updated_at, expires_at, last_used_at, revoked_at
          FROM ${legacyRefreshSessions}
        `).run(owner.id);
      }

      for (const table of legacyTables) {
        db.exec(`DROP TABLE IF EXISTS ${legacyName(table)};`);
      }
    });

    db.exec("PRAGMA foreign_keys = OFF;");
    transaction();
  }

  migrateSingleUserSchema();
  createSchema();
  immediateTransaction(() => {
    if (!hasColumn("webapp_users", "auth_initialized")) {
      db.exec("ALTER TABLE webapp_users ADD COLUMN auth_initialized INTEGER NOT NULL DEFAULT 0;");
      // Existing accounts must never become anonymously claimable after credential removal.
      db.exec("UPDATE webapp_users SET auth_initialized = 1;");
    }
  });
  migrateApiKeySchema();
  migrateSigningKeySchema();
  db.exec(`
    CREATE TABLE IF NOT EXISTS webapp_oauth_authorizations (
      request_hash TEXT PRIMARY KEY, code_hash TEXT UNIQUE, expires_at REAL NOT NULL, data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS webapp_oauth_sessions (
      id TEXT PRIMARY KEY, family_id TEXT NOT NULL, user_id TEXT NOT NULL,
      access_hash TEXT NOT NULL UNIQUE, refresh_hash TEXT UNIQUE,
      expires_at REAL NOT NULL, data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS webapp_oauth_sessions_family ON webapp_oauth_sessions(family_id);
    CREATE INDEX IF NOT EXISTS webapp_oauth_sessions_user ON webapp_oauth_sessions(user_id);
    CREATE INDEX IF NOT EXISTS webapp_oauth_authorizations_expiry ON webapp_oauth_authorizations(expires_at);
    CREATE INDEX IF NOT EXISTS webapp_oauth_sessions_expiry ON webapp_oauth_sessions(expires_at);
  `);
  db.exec("PRAGMA foreign_keys = ON;");
}

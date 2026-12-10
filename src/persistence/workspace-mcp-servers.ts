/**
 * Shared SQL persistence for workspace-scoped remote MCP servers.
 */

import type {
  WorkspaceMcpAuthMode,
  WorkspaceMcpOAuthConfig,
  WorkspaceMcpServer,
  WorkspaceMcpStatus,
  WorkspaceMcpStdioConfig,
  WorkspaceMcpStoredCredentials,
  WorkspaceMcpToolSummary,
  WorkspaceMcpTransport,
} from "@/shared/workspace-mcp";
import { getSqlConnection } from "./database";
import type { SqlExecutor, SqlParameter } from "./sql-connection";

export interface StoredWorkspaceMcpStdioConfig {
  command: string;
  args?: string[];
  cwd?: string;
}

export interface StoredWorkspaceMcpServer {
  id: string;
  workspaceId: string;
  userId: string;
  name: string;
  transport: WorkspaceMcpTransport;
  url: string;
  stdioConfig?: StoredWorkspaceMcpStdioConfig;
  enabled: boolean;
  authMode: WorkspaceMcpAuthMode;
  oauthConfig?: WorkspaceMcpOAuthConfig;
  credentials?: WorkspaceMcpStoredCredentials;
  tokenVersion: number;
  tokenExpiresAt?: string;
  status: WorkspaceMcpStatus;
  lastError?: string;
  lastVerifiedAt?: string;
  tools: WorkspaceMcpToolSummary[];
  createdAt: string;
  updatedAt: string;
}

interface WorkspaceMcpRow {
  id: string;
  workspace_id: string;
  user_id: string;
  name: string;
  transport: WorkspaceMcpTransport | null;
  url: string;
  stdio_config_json: string | null;
  enabled: number;
  auth_mode: WorkspaceMcpAuthMode;
  oauth_config_json: string | null;
  credentials_json: string | null;
  token_version: number | string;
  token_expires_at: string | null;
  status: WorkspaceMcpStatus;
  last_error: string | null;
  last_verified_at: string | null;
  tools_json: string;
  created_at: string;
  updated_at: string;
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToStored(row: WorkspaceMcpRow): StoredWorkspaceMcpServer {
  const oauthConfig = parseJson<WorkspaceMcpOAuthConfig | undefined>(row.oauth_config_json, undefined);
  const stdioConfig = parseJson<StoredWorkspaceMcpStdioConfig | undefined>(row.stdio_config_json, undefined);
  const credentials = parseJson<WorkspaceMcpStoredCredentials | undefined>(row.credentials_json, undefined);
  const tools = parseJson<WorkspaceMcpToolSummary[]>(row.tools_json, []);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    userId: row.user_id,
    name: row.name,
    transport: row.transport === "stdio" ? "stdio" : "http",
    url: row.url,
    stdioConfig,
    enabled: Number(row.enabled) === 1,
    authMode: row.auth_mode,
    oauthConfig,
    credentials,
    tokenVersion: Number(row.token_version),
    tokenExpiresAt: row.token_expires_at ?? undefined,
    status: row.status,
    lastError: row.last_error ?? undefined,
    lastVerifiedAt: row.last_verified_at ?? undefined,
    tools: Array.isArray(tools) ? tools : [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function projectWorkspaceMcpServer(stored: StoredWorkspaceMcpServer): WorkspaceMcpServer {
  const creds = stored.credentials;
  let hasCredentials = false;
  let customHeaderNames: string[] | undefined;
  let envVarNames: string[] | undefined;
  let basicUsername: string | undefined;
  let hasClientSecret: boolean | undefined;

  if (creds) {
    if (creds.kind === "bearer") {
      hasCredentials = creds.token.length > 0;
    } else if (creds.kind === "basic_pat") {
      hasCredentials = creds.pat.length > 0;
      basicUsername = creds.username;
    } else if (creds.kind === "custom_headers") {
      const names = Object.keys(creds.headers);
      hasCredentials = names.length > 0;
      customHeaderNames = names;
    } else if (creds.kind === "stdio_env") {
      const names = Object.keys(creds.env);
      hasCredentials = names.length > 0;
      envVarNames = names;
    } else if (creds.kind === "oauth") {
      hasCredentials = Boolean(creds.accessToken || creds.refreshToken);
      hasClientSecret = Boolean(creds.clientSecret);
    }
  }

  const oauth = stored.oauthConfig
    ? {
        ...stored.oauthConfig,
        ...(hasClientSecret !== undefined ? { hasClientSecret } : {}),
      }
    : undefined;

  const stdio: WorkspaceMcpStdioConfig | undefined = stored.transport === "stdio" && stored.stdioConfig
    ? {
        command: stored.stdioConfig.command,
        ...(stored.stdioConfig.args && stored.stdioConfig.args.length > 0 ? { args: stored.stdioConfig.args } : {}),
        ...(stored.stdioConfig.cwd ? { cwd: stored.stdioConfig.cwd } : {}),
        ...(envVarNames && envVarNames.length > 0 ? { envVarNames } : {}),
      }
    : undefined;

  return {
    id: stored.id,
    workspaceId: stored.workspaceId,
    name: stored.name,
    transport: stored.transport,
    url: stored.url,
    ...(stdio ? { stdio } : {}),
    enabled: stored.enabled,
    authMode: stored.authMode,
    ...(oauth ? { oauth } : {}),
    hasCredentials,
    ...(customHeaderNames ? { customHeaderNames } : {}),
    ...(basicUsername !== undefined ? { basicUsername } : {}),
    status: stored.status,
    ...(stored.lastError ? { lastError: stored.lastError } : {}),
    ...(stored.lastVerifiedAt ? { lastVerifiedAt: stored.lastVerifiedAt } : {}),
    ...(stored.tokenExpiresAt ? { tokenExpiresAt: stored.tokenExpiresAt } : {}),
    tools: stored.tools,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
  };
}

export async function listWorkspaceMcpServers(
  userId: string,
  workspaceId: string,
  db: SqlExecutor = getSqlConnection(),
): Promise<StoredWorkspaceMcpServer[]> {
  const rows = await db.all<WorkspaceMcpRow>(
    `SELECT * FROM workspace_mcp_servers
     WHERE user_id = $1 AND workspace_id = $2
     ORDER BY created_at ASC, id ASC`,
    [userId, workspaceId],
  );
  return rows.map(rowToStored);
}

export async function getWorkspaceMcpServer(
  userId: string,
  workspaceId: string,
  serverId: string,
  db: SqlExecutor = getSqlConnection(),
): Promise<StoredWorkspaceMcpServer | null> {
  const row = await db.get<WorkspaceMcpRow>(
    `SELECT * FROM workspace_mcp_servers
     WHERE id = $1 AND workspace_id = $2 AND user_id = $3`,
    [serverId, workspaceId, userId],
  );
  return row ? rowToStored(row) : null;
}

export async function createWorkspaceMcpServer(
  record: StoredWorkspaceMcpServer,
  db: SqlExecutor = getSqlConnection(),
): Promise<StoredWorkspaceMcpServer> {
  const row = await db.get<WorkspaceMcpRow>(
    `INSERT INTO workspace_mcp_servers (
      id, workspace_id, user_id, name, transport, url, stdio_config_json, enabled, auth_mode,
      oauth_config_json, credentials_json, token_version, token_expires_at,
      status, last_error, last_verified_at, tools_json, created_at, updated_at
    ) VALUES (
      $1, $2, $3, $4, $5, $6, $7, $8, $9,
      $10, $11, $12, $13,
      $14, $15, $16, $17, $18, $19
    ) RETURNING *`,
    [
      record.id,
      record.workspaceId,
      record.userId,
      record.name,
      record.transport,
      record.url,
      record.stdioConfig ? JSON.stringify(record.stdioConfig) : null,
      record.enabled ? 1 : 0,
      record.authMode,
      record.oauthConfig ? JSON.stringify(record.oauthConfig) : null,
      record.credentials ? JSON.stringify(record.credentials) : null,
      record.tokenVersion,
      record.tokenExpiresAt ?? null,
      record.status,
      record.lastError ?? null,
      record.lastVerifiedAt ?? null,
      JSON.stringify(record.tools),
      record.createdAt,
      record.updatedAt,
    ],
  );
  if (!row) throw new Error("Failed to insert workspace MCP server.");
  return rowToStored(row);
}

/**
 * Update non-credential server metadata without touching stored credentials,
 * token_version, or token_expires_at.
 */
export async function updateWorkspaceMcpServerMetadata(params: {
  userId: string;
  workspaceId: string;
  serverId: string;
  name: string;
  transport: WorkspaceMcpTransport;
  url: string;
  stdioConfig?: StoredWorkspaceMcpStdioConfig;
  enabled: boolean;
  oauthConfig?: WorkspaceMcpOAuthConfig;
  updatedAt: string;
}, db: SqlExecutor = getSqlConnection()): Promise<StoredWorkspaceMcpServer | null> {
  const row = await db.get<WorkspaceMcpRow>(
    `UPDATE workspace_mcp_servers SET
      name = $1,
      transport = $2,
      url = $3,
      stdio_config_json = $4,
      enabled = $5,
      oauth_config_json = $6,
      updated_at = $7
     WHERE id = $8 AND workspace_id = $9 AND user_id = $10
     RETURNING *`,
    [
      params.name,
      params.transport,
      params.url,
      params.stdioConfig ? JSON.stringify(params.stdioConfig) : null,
      params.enabled ? 1 : 0,
      params.oauthConfig ? JSON.stringify(params.oauthConfig) : null,
      params.updatedAt,
      params.serverId,
      params.workspaceId,
      params.userId,
    ],
  );
  return row ? rowToStored(row) : null;
}

/**
 * Update only the OAuth discovery/configuration JSON without touching credentials or token_version.
 */
export async function updateWorkspaceMcpServerOAuthConfig(params: {
  userId: string;
  workspaceId: string;
  serverId: string;
  oauthConfig?: WorkspaceMcpOAuthConfig;
  updatedAt: string;
}, db: SqlExecutor = getSqlConnection()): Promise<StoredWorkspaceMcpServer | null> {
  const row = await db.get<WorkspaceMcpRow>(
    `UPDATE workspace_mcp_servers SET
      oauth_config_json = $1,
      updated_at = $2
     WHERE id = $3 AND workspace_id = $4 AND user_id = $5
     RETURNING *`,
    [
      params.oauthConfig ? JSON.stringify(params.oauthConfig) : null,
      params.updatedAt,
      params.serverId,
      params.workspaceId,
      params.userId,
    ],
  );
  return row ? rowToStored(row) : null;
}

/**
 * Update verification/connection status and tools without touching stored credentials
 * or token_version. When expectedTokenVersion is supplied, the update is skipped if
 * credentials have concurrently advanced.
 */
export async function updateWorkspaceMcpServerStatus(params: {
  userId: string;
  workspaceId: string;
  serverId: string;
  status: WorkspaceMcpStatus;
  lastError?: string;
  lastVerifiedAt?: string;
  tools?: WorkspaceMcpToolSummary[];
  expectedTokenVersion?: number;
  updatedAt: string;
}, db: SqlExecutor = getSqlConnection()): Promise<StoredWorkspaceMcpServer | null> {
  const setClauses = [
    "status = $1",
    "last_error = $2",
    "updated_at = $3",
  ];
  const values: SqlParameter[] = [
    params.status,
    params.lastError ?? null,
    params.updatedAt,
  ];
  if (params.lastVerifiedAt !== undefined) {
    values.push(params.lastVerifiedAt);
    setClauses.push(`last_verified_at = $${values.length}`);
  }
  if (params.tools !== undefined) {
    values.push(JSON.stringify(params.tools));
    setClauses.push(`tools_json = $${values.length}`);
  }
  values.push(params.serverId, params.workspaceId, params.userId);
  const idParam = values.length - 2;
  const wsParam = values.length - 1;
  const userParam = values.length;
  let where = `id = $${idParam} AND workspace_id = $${wsParam} AND user_id = $${userParam}`;
  if (params.expectedTokenVersion !== undefined) {
    values.push(params.expectedTokenVersion);
    where += ` AND token_version = $${values.length}`;
  }
  const row = await db.get<WorkspaceMcpRow>(
    `UPDATE workspace_mcp_servers SET ${setClauses.join(", ")} WHERE ${where} RETURNING *`,
    values,
  );
  return row ? rowToStored(row) : null;
}

/**
 * Optimistically persist a credential-bearing server update only if token_version still matches.
 */
export async function saveWorkspaceMcpServerWithVersionCheck(
  record: StoredWorkspaceMcpServer,
  expectedTokenVersion: number,
  db: SqlExecutor = getSqlConnection(),
): Promise<StoredWorkspaceMcpServer | null> {
  const row = await db.get<WorkspaceMcpRow>(
    `UPDATE workspace_mcp_servers SET
      name = $1,
      transport = $2,
      url = $3,
      stdio_config_json = $4,
      enabled = $5,
      auth_mode = $6,
      oauth_config_json = $7,
      credentials_json = $8,
      token_version = $9,
      token_expires_at = $10,
      status = $11,
      last_error = $12,
      last_verified_at = $13,
      tools_json = $14,
      updated_at = $15
     WHERE id = $16 AND workspace_id = $17 AND user_id = $18 AND token_version = $19
     RETURNING *`,
    [
      record.name,
      record.transport,
      record.url,
      record.stdioConfig ? JSON.stringify(record.stdioConfig) : null,
      record.enabled ? 1 : 0,
      record.authMode,
      record.oauthConfig ? JSON.stringify(record.oauthConfig) : null,
      record.credentials ? JSON.stringify(record.credentials) : null,
      record.tokenVersion,
      record.tokenExpiresAt ?? null,
      record.status,
      record.lastError ?? null,
      record.lastVerifiedAt ?? null,
      JSON.stringify(record.tools),
      record.updatedAt,
      record.id,
      record.workspaceId,
      record.userId,
      expectedTokenVersion,
    ],
  );
  return row ? rowToStored(row) : null;
}

/**
 * Optimistically update rotated OAuth tokens only if token_version still matches.
 */
export async function compareAndSwapWorkspaceMcpTokens(params: {
  userId: string;
  workspaceId: string;
  serverId: string;
  expectedTokenVersion: number;
  credentials: WorkspaceMcpStoredCredentials;
  tokenExpiresAt?: string;
  status: WorkspaceMcpStatus;
  lastError?: string;
  updatedAt: string;
}, db: SqlExecutor = getSqlConnection()): Promise<StoredWorkspaceMcpServer | null> {
  const row = await db.get<WorkspaceMcpRow>(
    `UPDATE workspace_mcp_servers SET
      credentials_json = $1,
      token_version = token_version + 1,
      token_expires_at = $2,
      status = $3,
      last_error = $4,
      updated_at = $5
     WHERE id = $6 AND workspace_id = $7 AND user_id = $8 AND token_version = $9
     RETURNING *`,
    [
      JSON.stringify(params.credentials),
      params.tokenExpiresAt ?? null,
      params.status,
      params.lastError ?? null,
      params.updatedAt,
      params.serverId,
      params.workspaceId,
      params.userId,
      params.expectedTokenVersion,
    ],
  );
  return row ? rowToStored(row) : null;
}

export async function deleteWorkspaceMcpServer(
  userId: string,
  workspaceId: string,
  serverId: string,
  db: SqlExecutor = getSqlConnection(),
): Promise<boolean> {
  const result = await db.run(
    `DELETE FROM workspace_mcp_servers
     WHERE id = $1 AND workspace_id = $2 AND user_id = $3`,
    [serverId, workspaceId, userId],
  );
  return result.changes > 0;
}

/**
 * Workspace-scoped remote MCP server types and shared helpers.
 */

export const WORKSPACE_MCP_AUTH_MODES = [
  "none",
  "bearer",
  "basic_pat",
  "custom_headers",
  "oauth",
] as const;
export type WorkspaceMcpAuthMode = typeof WORKSPACE_MCP_AUTH_MODES[number];

export const WORKSPACE_MCP_STATUSES = [
  "disconnected",
  "pending_auth",
  "connected",
  "auth_required",
  "error",
] as const;
export type WorkspaceMcpStatus = typeof WORKSPACE_MCP_STATUSES[number];

export const WORKSPACE_MCP_OAUTH_MODES = [
  "authorization_code",
  "device_code",
] as const;
export type WorkspaceMcpOAuthMode = typeof WORKSPACE_MCP_OAUTH_MODES[number];

export const WORKSPACE_MCP_TRANSACTION_STATES = [
  "pending",
  "awaiting_confirmation",
  "completed",
  "failed",
  "expired",
  "cancelled",
] as const;
export type WorkspaceMcpTransactionState = typeof WORKSPACE_MCP_TRANSACTION_STATES[number];

export interface WorkspaceMcpToolSummary {
  name: string;
  description?: string;
}

export interface WorkspaceMcpOAuthConfig {
  issuer?: string;
  tenantId?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  deviceAuthorizationEndpoint?: string;
  registrationEndpoint?: string;
  resource?: string;
  clientId?: string;
  hasClientSecret?: boolean;
  scopes?: string[];
  redirectUri?: string;
  supportsDeviceCode?: boolean;
  supportsDynamicRegistration?: boolean;
}

export interface WorkspaceMcpServer {
  id: string;
  workspaceId: string;
  name: string;
  url: string;
  enabled: boolean;
  authMode: WorkspaceMcpAuthMode;
  oauth?: WorkspaceMcpOAuthConfig;
  hasCredentials: boolean;
  customHeaderNames?: string[];
  basicUsername?: string;
  status: WorkspaceMcpStatus;
  lastError?: string;
  lastVerifiedAt?: string;
  tokenExpiresAt?: string;
  tools: WorkspaceMcpToolSummary[];
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceMcpDiscoveryResult {
  reachable: boolean;
  authRequired: boolean;
  recommendedAuthMode: WorkspaceMcpAuthMode;
  resource?: string;
  issuer?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  deviceAuthorizationEndpoint?: string;
  registrationEndpoint?: string;
  scopesSupported?: string[];
  supportsDynamicRegistration: boolean;
  supportsDeviceCode: boolean;
  tools?: WorkspaceMcpToolSummary[];
  error?: string;
}

export interface WorkspaceMcpOAuthStartResult {
  transactionId: string;
  serverId: string;
  workspaceId: string;
  mode: WorkspaceMcpOAuthMode;
  authorizationUrl?: string;
  redirectUri?: string;
  verificationUri?: string;
  verificationUriComplete?: string;
  userCode?: string;
  intervalSeconds?: number;
  expiresAt: string;
}

export interface WorkspaceMcpOAuthTransactionStatus {
  transactionId: string;
  serverId: string;
  workspaceId: string;
  mode: WorkspaceMcpOAuthMode;
  state: WorkspaceMcpTransactionState;
  confirmationCode?: string;
  error?: string;
  expiresAt: string;
  server?: WorkspaceMcpServer;
}

/**
 * Runtime-only proxy endpoint specification handed to a harness backend inside the worker.
 * Never carries upstream OAuth tokens or PATs.
 */
export interface HarnessMcpProxyEndpoint {
  serverId: string;
  serverKey: string;
  name: string;
  url: string;
  headers: Record<string, string>;
}

/**
 * Internal credentials payload persisted in controller storage (never serialized to UI responses).
 */
export type WorkspaceMcpStoredCredentials =
  | { kind: "none" }
  | { kind: "bearer"; token: string }
  | { kind: "basic_pat"; username: string; pat: string }
  | { kind: "custom_headers"; headers: Record<string, string> }
  | {
      kind: "oauth";
      grantId?: string;
      accessToken?: string;
      refreshToken?: string;
      tokenType?: string;
      scope?: string;
      clientSecret?: string;
    };

/**
 * Derive standard Microsoft Entra ID v2.0 endpoints when a tenant ID is supplied.
 */
export function resolveEntraOAuthEndpoints(tenantId: string): {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  deviceAuthorizationEndpoint: string;
} {
  const normalized = encodeURIComponent(tenantId.trim());
  const base = `https://login.microsoftonline.com/${normalized}/oauth2/v2.0`;
  return {
    issuer: `https://login.microsoftonline.com/${normalized}/v2.0`,
    authorizationEndpoint: `${base}/authorize`,
    tokenEndpoint: `${base}/token`,
    deviceAuthorizationEndpoint: `${base}/devicecode`,
  };
}

/**
 * Resolve effective OAuth endpoints from explicit values or an Entra ID tenant ID.
 */
export function resolveEffectiveOAuthEndpoints(
  config: WorkspaceMcpOAuthConfig | undefined,
): {
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  deviceAuthorizationEndpoint?: string;
  registrationEndpoint?: string;
  issuer?: string;
} {
  const tenant = config?.tenantId?.trim();
  const entra = tenant ? resolveEntraOAuthEndpoints(tenant) : undefined;
  return {
    issuer: config?.issuer?.trim() || entra?.issuer,
    authorizationEndpoint: config?.authorizationEndpoint?.trim() || entra?.authorizationEndpoint,
    tokenEndpoint: config?.tokenEndpoint?.trim() || entra?.tokenEndpoint,
    deviceAuthorizationEndpoint: config?.deviceAuthorizationEndpoint?.trim() || entra?.deviceAuthorizationEndpoint,
    registrationEndpoint: config?.registrationEndpoint?.trim() || undefined,
  };
}

/**
 * Normalize a workspace MCP server name to a safe harness server key.
 */
export function normalizeMcpServerKey(name: string, fallbackId: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (!slug || slug === "clanky") {
    return `mcp-${fallbackId.slice(0, 8)}`;
  }
  return slug;
}

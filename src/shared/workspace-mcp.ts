/**
 * Workspace-scoped remote (HTTP) and local (stdio) MCP server types and shared helpers.
 */

export const WORKSPACE_MCP_TRANSPORTS = [
  "http",
  "stdio",
] as const;
export type WorkspaceMcpTransport = typeof WORKSPACE_MCP_TRANSPORTS[number];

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

export interface WorkspaceMcpStdioConfig {
  command: string;
  args?: string[];
  cwd?: string;
  envVarNames?: string[];
}

export interface WorkspaceMcpServer {
  id: string;
  workspaceId: string;
  name: string;
  transport: WorkspaceMcpTransport;
  url: string;
  stdio?: WorkspaceMcpStdioConfig;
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
  supportsDeviceCode?: boolean;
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
 * Runtime-only MCP server specification handed to a harness backend inside the worker.
 * Remote HTTP servers go through the ephemeral worker proxy (never carrying upstream tokens/PATs);
 * local stdio servers are launched directly by the harness on the workspace execution host.
 */
export interface HarnessMcpHttpEndpoint {
  transport?: "http";
  serverId: string;
  serverKey: string;
  name: string;
  url: string;
  headers: Record<string, string>;
}

export interface HarnessMcpStdioEndpoint {
  transport: "stdio";
  serverId: string;
  serverKey: string;
  name: string;
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, string>;
}

export type HarnessMcpProxyEndpoint = HarnessMcpHttpEndpoint | HarnessMcpStdioEndpoint;

/**
 * Internal credentials payload persisted in controller storage (never serialized to UI responses).
 */
export type WorkspaceMcpStoredCredentials =
  | { kind: "none" }
  | { kind: "bearer"; token: string }
  | { kind: "basic_pat"; username: string; pat: string }
  | { kind: "custom_headers"; headers: Record<string, string> }
  | { kind: "stdio_env"; env: Record<string, string> }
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
 * Compute a deterministic runtime signature for enabled workspace MCP targets.
 * Used by both controller and Mesh worker runtimes to detect when an idle chat
 * runtime must be recycled to load updated MCP servers or verification state.
 */
export function computeWorkspaceMcpSignature(
  targets: ReadonlyArray<{
    serverId: string;
    serverKey: string;
    url: string;
    authEpoch?: string;
  }>,
  stdioTargets: ReadonlyArray<{
    serverId: string;
    serverKey: string;
    command: string;
    args: readonly string[];
    cwd?: string;
    authEpoch?: string;
  }>,
): string {
  return [
    ...targets.map((target) => `http:${target.serverId}:${target.serverKey}:${target.url}:${target.authEpoch ?? ""}`),
    ...stdioTargets.map((target) => `stdio:${target.serverId}:${target.serverKey}:${target.command}:${JSON.stringify(target.args)}:${target.cwd ?? ""}:${target.authEpoch ?? ""}`),
  ].join("|");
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

/**
 * Wrap a stdio MCP command so harnesses without a native per-server `cwd`
 * option still launch the server from its configured working directory.
 * All arguments are passed positionally without shell interpolation.
 */
export function resolveStdioCommandWithCwd(
  command: string,
  args: readonly string[],
  cwd?: string,
  platform: NodeJS.Platform = typeof process !== "undefined" ? process.platform : "linux",
  bunExecPath: string = typeof process !== "undefined" ? process.execPath : "bun",
): { command: string; args: string[] } {
  const trimmedCwd = cwd?.trim();
  if (!trimmedCwd) {
    return { command, args: [...args] };
  }
  if (platform === "win32") {
    return {
      command: bunExecPath,
      args: [
        "-e",
        'const [cwd, cmd, ...rest] = process.argv.slice(1); const child = Bun.spawn([cmd, ...rest], { cwd, stdin: "inherit", stdout: "inherit", stderr: "inherit" }); process.exit(await child.exited);',
        trimmedCwd,
        command,
        ...args,
      ],
    };
  }
  return {
    command: "/bin/sh",
    args: ["-c", 'cd -- "$1" && shift && exec "$@"', "_", trimmedCwd, command, ...args],
  };
}

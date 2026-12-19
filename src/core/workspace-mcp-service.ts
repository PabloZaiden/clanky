/**
 * Controller service for workspace-scoped remote MCP servers.
 *
 * Persists configuration and credentials strictly per workspace in the
 * controller database, dispatches all remote MCP and OAuth HTTP requests to the
 * workspace's execution host, coordinates OAuth PKCE / Device Code transactions,
 * and serializes token refresh across concurrent worker MCP proxies.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type {
  CreateWorkspaceMcpServerRequest,
  UpdateWorkspaceMcpServerRequest,
  CompleteWorkspaceMcpOAuthRequest,
  StartWorkspaceMcpOAuthRequest,
  WorkerMcpOperation,
  WorkerMcpStdioTarget,
} from "@/contracts/schemas/workspace-mcp";
import {
  normalizeMcpServerKey,
  resolveEffectiveOAuthEndpoints,
  type WorkspaceMcpDiscoveryResult,
  type WorkspaceMcpOAuthConfig,
  type WorkspaceMcpOAuthStartResult,
  type WorkspaceMcpOAuthTransactionStatus,
  type WorkspaceMcpServer,
  type WorkspaceMcpStoredCredentials,
} from "@/shared/workspace-mcp";
import {
  executionHostRefsEqual,
  supportsExecutionHostCapability,
  WORKSPACE_MCP_BASE_VERSION,
  WORKSPACE_MCP_STDIO_VERSION,
} from "@/shared/execution-host";
import {
  compareAndSwapWorkspaceMcpTokens,
  createWorkspaceMcpServer,
  deleteWorkspaceMcpServer,
  getWorkspaceMcpServer,
  listWorkspaceMcpServers,
  projectWorkspaceMcpServer,
  saveWorkspaceMcpServerWithVersionCheck,
  updateWorkspaceMcpServerMetadata,
  updateWorkspaceMcpServerOAuthConfig,
  updateWorkspaceMcpServerStatus,
  type StoredWorkspaceMcpServer,
  type StoredWorkspaceMcpStdioConfig,
} from "@/persistence/workspace-mcp-servers";
import { getWorkspace } from "@/persistence/workspaces";
import { DomainError } from "@/domain/domain-error";
import { getCurrentUser, runWithExecutionOwner, requireResourceOwnerUserId } from "@/context/user-context";
import type { CurrentUser } from "@/platform/contracts";
import { executionHostService } from "./execution-host-service";
import { meshHealthService } from "./mesh-health-service";
import { closeCommandExecutor } from "./command-executor";
import { workspaceMcpEventEmitter } from "./event-emitter";
import { createLogger } from "@pablozaiden/webapp/server";
import type {
  WorkerMcpOperationResult,
  WorkerMcpPollDeviceTokenResult,
  WorkerMcpRegisterClientError,
  WorkerMcpRegisterClientResult,
  WorkerMcpStartDeviceAuthError,
  WorkerMcpStartDeviceAuthResult,
  WorkerMcpTokenErrorResponse,
  WorkerMcpTokenResponse,
  WorkerMcpVerifyToolsError,
  WorkerMcpVerifyToolsResult,
} from "./worker-mcp-operations";

const log = createLogger("workspace-mcp-service");

const OAUTH_TX_TTL_MS = 10 * 60 * 1000;
const CONFIRMATION_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export interface WorkspaceMcpProxyTarget {
  serverId: string;
  serverKey: string;
  name: string;
  url: string;
  authMode: WorkspaceMcpServer["authMode"];
  headers: Record<string, string>;
  tokenVersion: number;
  tokenExpiresAt: string | null;
  authEpoch?: string;
  canRefresh?: boolean;
  status: WorkspaceMcpServer["status"];
}

export type WorkspaceMcpProxyRefreshResult =
  | {
      ok: true;
      headers: Record<string, string>;
      tokenVersion: number;
      tokenExpiresAt: string | null;
      canRefresh?: boolean;
    }
  | {
      ok: false;
      authRequired: boolean;
      error: string;
    };

export interface WorkspaceMcpExecutionHostStatus {
  available: boolean;
  supportsWorkspaceMcp: boolean;
  reason: string | null;
}

interface OAuthTransaction {
  id: string;
  workspaceId: string;
  serverId: string;
  userId: string;
  flow: "authorization_code" | "device_code";
  oauthState: string;
  codeVerifier: string | null;
  redirectUri: string | null;
  clientId: string;
  clientSecret: string | null;
  tokenEndpoint: string;
  resource: string | null;
  scope: string | null;
  // Authorization code callback state
  pendingAuthorizationCode: string | null;
  confirmationCode: string | null;
  // Device code state
  deviceCode: string | null;
  userCode: string | null;
  verificationUri: string | null;
  verificationUriComplete: string | null;
  pollIntervalMs: number;
  pollTimer: ReturnType<typeof setTimeout> | null;
  cancelled: boolean;
  // Lifecycle
  state: WorkspaceMcpOAuthTransactionStatus["state"];
  error: string | null;
  completedServer?: WorkspaceMcpServer;
  createdAt: number;
  expiresAt: number;
}

export interface PublicOAuthCallbackOutcome {
  kind: "completed" | "confirmation_required" | "error";
  serverName?: string;
  confirmationCode?: string;
  errorTitle?: string;
  errorMessage?: string;
}

function base64Url(buffer: Buffer): string {
  return buffer
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function generatePkcePair(): { verifier: string; challenge: string } {
  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

function generateConfirmationCode(): string {
  const bytes = randomBytes(8);
  let raw = "";
  for (let i = 0; i < 8; i += 1) {
    raw += CONFIRMATION_ALPHABET[bytes[i]! % CONFIRMATION_ALPHABET.length];
  }
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
}

function normalizeConfirmationCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function buildOwnerContextUser(userId: string): CurrentUser {
  const current = getCurrentUser();
  if (current && current.id === userId) {
    return current;
  }
  return {
    id: userId,
    username: userId,
    role: "owner",
    isOwner: true,
    isAdmin: true,
  };
}

const MICROSOFT_IDENTITY_HOSTS = new Set([
  "login.microsoftonline.com",
  "login.microsoftonline.us",
  "login.chinacloudapi.cn",
]);

function isMicrosoftIdentityV2Url(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    return MICROSOFT_IDENTITY_HOSTS.has(parsed.hostname.toLowerCase())
      && /\/v2\.0(?:\/|$)/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

export function shouldOmitOAuthResourceIndicator(
  oauth: WorkspaceMcpOAuthConfig,
  endpoints: {
    issuer?: string;
    authorizationEndpoint?: string;
    tokenEndpoint?: string;
    deviceAuthorizationEndpoint?: string;
  },
): boolean {
  // Microsoft identity platform v2.0 encodes target resources in v2 scopes and
  // rejects RFC 8707 `resource` parameters with AADSTS9010010.
  return Boolean(oauth.tenantId)
    || isMicrosoftIdentityV2Url(endpoints.issuer)
    || isMicrosoftIdentityV2Url(endpoints.authorizationEndpoint)
    || isMicrosoftIdentityV2Url(endpoints.tokenEndpoint)
    || isMicrosoftIdentityV2Url(endpoints.deviceAuthorizationEndpoint);
}

function ensureEntraOfflineAccessScope(
  oauth: WorkspaceMcpOAuthConfig,
  scopes: string[],
  endpoints?: {
    issuer?: string;
    authorizationEndpoint?: string;
    tokenEndpoint?: string;
    deviceAuthorizationEndpoint?: string;
  },
): string[] {
  const cleaned = scopes.map((s) => s.trim()).filter((s) => s.length > 0);
  const isMicrosoftV2 = shouldOmitOAuthResourceIndicator(oauth, endpoints ?? oauth);
  if (isMicrosoftV2 && cleaned.length > 0 && !cleaned.includes("offline_access")) {
    return [...cleaned, "offline_access"];
  }
  return cleaned;
}

export function buildUpstreamAuthHeaders(
  record: StoredWorkspaceMcpServer,
): Record<string, string> {
  const headers: Record<string, string> = {};
  const creds = record.credentials;
  if (!creds) return headers;
  switch (record.authMode) {
    case "none":
      return headers;
    case "bearer":
      if (creds.kind === "bearer" && creds.token) {
        headers["Authorization"] = `Bearer ${creds.token}`;
      }
      return headers;
    case "basic_pat":
      if (creds.kind === "basic_pat" && creds.pat) {
        const encoded = Buffer.from(`${creds.username}:${creds.pat}`, "utf8").toString("base64");
        headers["Authorization"] = `Basic ${encoded}`;
      }
      return headers;
    case "custom_headers":
      if (creds.kind === "custom_headers") {
        for (const [k, v] of Object.entries(creds.headers)) {
          if (k.trim().length > 0 && v.length > 0) {
            headers[k.trim()] = v;
          }
        }
      }
      return headers;
    case "oauth":
      if (creds.kind === "oauth" && creds.accessToken) {
        headers["Authorization"] = `Bearer ${creds.accessToken}`;
      }
      return headers;
  }
}

function computeInitialStatus(
  transport: WorkspaceMcpServer["transport"],
  authMode: WorkspaceMcpServer["authMode"],
  credentials: WorkspaceMcpStoredCredentials | undefined,
): WorkspaceMcpServer["status"] {
  if (transport === "stdio") {
    return "disconnected";
  }
  switch (authMode) {
    case "none":
      return "connected";
    case "bearer":
      return credentials?.kind === "bearer" && credentials.token ? "connected" : "disconnected";
    case "basic_pat":
      return credentials?.kind === "basic_pat" && credentials.pat ? "connected" : "disconnected";
    case "custom_headers":
      return credentials?.kind === "custom_headers" && Object.keys(credentials.headers).length > 0
        ? "connected"
        : "disconnected";
    case "oauth":
      return credentials?.kind === "oauth" && credentials.accessToken ? "connected" : "disconnected";
  }
}

function normalizeStdioConfig(
  stdio: CreateWorkspaceMcpServerRequest["stdio"],
): StoredWorkspaceMcpStdioConfig | undefined {
  if (!stdio?.command) return undefined;
  const args = stdio.args ? [...stdio.args] : undefined;
  const cwd = stdio.cwd?.trim();
  return {
    command: stdio.command.trim(),
    ...(args && args.length > 0 ? { args } : {}),
    ...(cwd ? { cwd } : {}),
  };
}

function mergeStdioConfigOnUpdate(
  existing: StoredWorkspaceMcpStdioConfig | undefined,
  stdioInput: UpdateWorkspaceMcpServerRequest["stdio"],
): StoredWorkspaceMcpStdioConfig | undefined {
  if (stdioInput === undefined) return existing;
  if (stdioInput === null) return undefined;
  const command = stdioInput.command !== undefined ? stdioInput.command.trim() : (existing?.command ?? "");
  if (!command) return undefined;
  const nextArgs = stdioInput.args === null
    ? undefined
    : stdioInput.args !== undefined
      ? [...stdioInput.args]
      : existing?.args;
  const nextCwd = stdioInput.cwd === null
    ? undefined
    : stdioInput.cwd !== undefined
      ? stdioInput.cwd.trim() || undefined
      : existing?.cwd;
  return {
    command,
    ...(nextArgs && nextArgs.length > 0 ? { args: nextArgs } : {}),
    ...(nextCwd ? { cwd: nextCwd } : {}),
  };
}

function buildStdioCredentialsFromCreateInput(
  credentialsInput: CreateWorkspaceMcpServerRequest["credentials"],
): WorkspaceMcpStoredCredentials {
  const env: Record<string, string> = {};
  if (credentialsInput?.env) {
    for (const [key, value] of Object.entries(credentialsInput.env)) {
      const trimmedKey = key.trim();
      if (trimmedKey.length > 0) {
        env[trimmedKey] = value;
      }
    }
  }
  return Object.keys(env).length > 0 ? { kind: "stdio_env", env } : { kind: "none" };
}

function mergeStdioCredentialsOnUpdate(
  existing: WorkspaceMcpStoredCredentials | undefined,
  credentialsInput: UpdateWorkspaceMcpServerRequest["credentials"],
  transportChanged: boolean,
  clearCredentials?: boolean,
): WorkspaceMcpStoredCredentials {
  if (clearCredentials) {
    return { kind: "none" };
  }
  const nextEnv: Record<string, string> = !transportChanged && existing?.kind === "stdio_env"
    ? { ...existing.env }
    : {};
  if (credentialsInput?.removeEnvVarNames) {
    for (const name of credentialsInput.removeEnvVarNames) {
      delete nextEnv[name];
    }
  }
  if (credentialsInput?.env) {
    for (const [key, value] of Object.entries(credentialsInput.env)) {
      const trimmedKey = key.trim();
      if (trimmedKey.length > 0) {
        nextEnv[trimmedKey] = value;
      }
    }
  }
  return Object.keys(nextEnv).length > 0 ? { kind: "stdio_env", env: nextEnv } : { kind: "none" };
}

function buildCredentialsFromCreateInput(
  authMode: WorkspaceMcpServer["authMode"],
  credentialsInput: CreateWorkspaceMcpServerRequest["credentials"],
  oauthInput: CreateWorkspaceMcpServerRequest["oauth"],
): WorkspaceMcpStoredCredentials {
  switch (authMode) {
    case "none":
      return { kind: "none" };
    case "bearer":
      return { kind: "bearer", token: credentialsInput?.bearerToken ?? "" };
    case "basic_pat":
      return {
        kind: "basic_pat",
        username: credentialsInput?.basicUsername ?? "",
        pat: credentialsInput?.pat ?? "",
      };
    case "custom_headers":
      return { kind: "custom_headers", headers: credentialsInput?.headers ?? {} };
    case "oauth":
      return {
        kind: "oauth",
        ...(oauthInput?.clientSecret ? { clientSecret: oauthInput.clientSecret } : {}),
      };
  }
}

function stripClientSecretFromCreateOAuthConfig(
  oauthInput: CreateWorkspaceMcpServerRequest["oauth"],
): WorkspaceMcpOAuthConfig | undefined {
  if (!oauthInput) return undefined;
  const { clientSecret: _ignored, ...rest } = oauthInput;
  return rest;
}

function mergeOAuthConfigOnUpdate(
  existing: WorkspaceMcpOAuthConfig | undefined,
  oauthInput: UpdateWorkspaceMcpServerRequest["oauth"],
): WorkspaceMcpOAuthConfig | undefined {
  if (oauthInput === undefined) return existing;
  if (oauthInput === null) return undefined;
  const next: WorkspaceMcpOAuthConfig = { ...(existing ?? {}) };
  const assignField = <K extends keyof WorkspaceMcpOAuthConfig>(
    key: K,
    value: WorkspaceMcpOAuthConfig[K] | null | undefined,
  ): void => {
    if (value === null) {
      delete next[key];
    } else if (value !== undefined) {
      next[key] = value;
    }
  };
  assignField("issuer", oauthInput.issuer);
  assignField("tenantId", oauthInput.tenantId);
  assignField("authorizationEndpoint", oauthInput.authorizationEndpoint);
  assignField("tokenEndpoint", oauthInput.tokenEndpoint);
  assignField("deviceAuthorizationEndpoint", oauthInput.deviceAuthorizationEndpoint);
  assignField("registrationEndpoint", oauthInput.registrationEndpoint);
  assignField("resource", oauthInput.resource);
  assignField("clientId", oauthInput.clientId);
  assignField("scopes", oauthInput.scopes);
  assignField("redirectUri", oauthInput.redirectUri);
  assignField("supportsDeviceCode", oauthInput.supportsDeviceCode);
  assignField("supportsDynamicRegistration", oauthInput.supportsDynamicRegistration);
  return Object.keys(next).length > 0 ? next : undefined;
}

function mergeCredentialsOnUpdate(
  existing: WorkspaceMcpStoredCredentials | undefined,
  credentialsInput: UpdateWorkspaceMcpServerRequest["credentials"],
  oauthInput: UpdateWorkspaceMcpServerRequest["oauth"],
  authMode: WorkspaceMcpServer["authMode"],
  authModeChanged: boolean,
  clearCredentials?: boolean,
): WorkspaceMcpStoredCredentials {
  if (clearCredentials) {
    return buildCredentialsFromCreateInput(authMode, undefined, undefined);
  }
  switch (authMode) {
    case "none":
      return { kind: "none" };
    case "bearer": {
      const prev = !authModeChanged && existing?.kind === "bearer" ? existing.token : "";
      return {
        kind: "bearer",
        token: credentialsInput?.bearerToken !== undefined ? credentialsInput.bearerToken : prev,
      };
    }
    case "basic_pat": {
      const prevUser = !authModeChanged && existing?.kind === "basic_pat" ? existing.username : "";
      const prevPat = !authModeChanged && existing?.kind === "basic_pat" ? existing.pat : "";
      return {
        kind: "basic_pat",
        username: credentialsInput?.basicUsername !== undefined ? credentialsInput.basicUsername : prevUser,
        pat: credentialsInput?.pat !== undefined ? credentialsInput.pat : prevPat,
      };
    }
    case "custom_headers": {
      const nextHeaders: Record<string, string> = !authModeChanged && existing?.kind === "custom_headers"
        ? { ...existing.headers }
        : {};
      if (credentialsInput?.removeHeaderNames) {
        for (const name of credentialsInput.removeHeaderNames) {
          delete nextHeaders[name];
        }
      }
      if (credentialsInput?.headers) {
        for (const [key, value] of Object.entries(credentialsInput.headers)) {
          const trimmedKey = key.trim();
          if (trimmedKey.length > 0 && value.length > 0) {
            nextHeaders[trimmedKey] = value;
          }
        }
      }
      return {
        kind: "custom_headers",
        headers: nextHeaders,
      };
    }
    case "oauth": {
      const prev = !authModeChanged && existing?.kind === "oauth"
        ? { ...existing }
        : { kind: "oauth" as const };
      if (oauthInput && "clientSecret" in oauthInput) {
        if (oauthInput.clientSecret) {
          prev.clientSecret = oauthInput.clientSecret;
        } else {
          delete prev.clientSecret;
        }
      }
      return prev;
    }
  }
}

class WorkspaceMcpService {
  private readonly transactions = new Map<string, OAuthTransaction>();
  private readonly stateIndex = new Map<string, string>();
  private readonly refreshLocks = new Map<string, Promise<WorkspaceMcpProxyRefreshResult>>();
  private readonly serverLocks = new Map<string, Promise<void>>();

  private async withServerLock<T>(
    workspaceId: string,
    serverId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = `${workspaceId}:${serverId}`;
    const prev = this.serverLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => current);
    this.serverLocks.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.serverLocks.get(key) === tail) {
        this.serverLocks.delete(key);
      }
    }
  }

  private async mutateWithVersionRetry(
    userId: string,
    workspaceId: string,
    serverId: string,
    buildNext: (existing: StoredWorkspaceMcpServer) => StoredWorkspaceMcpServer,
  ): Promise<StoredWorkspaceMcpServer> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const existing = await getWorkspaceMcpServer(userId, workspaceId, serverId);
      if (!existing) {
        throw new DomainError("mcp_server_not_found", "MCP server not found.");
      }
      const next = buildNext(existing);
      const saved = await saveWorkspaceMcpServerWithVersionCheck(next, existing.tokenVersion);
      if (saved) {
        return saved;
      }
    }
    throw new DomainError(
      "mcp_server_conflict",
      "MCP server credentials changed concurrently. Retry the operation.",
    );
  }

  private emitChanged(
    workspaceId: string,
    serverId: string | undefined,
    userId: string,
    options?: { credentialInvalidated?: boolean },
  ): void {
    workspaceMcpEventEmitter.emit(
      {
        type: "workspace-mcp.changed",
        workspaceId,
        ...(serverId ? { serverId } : {}),
        ...(options?.credentialInvalidated ? { credentialInvalidated: true } : {}),
        timestamp: new Date().toISOString(),
      },
      { userId },
    );
  }

  private pruneExpiredTransactions(): void {
    const now = Date.now();
    for (const [id, tx] of this.transactions) {
      if (tx.expiresAt <= now && tx.state !== "completed" && tx.state !== "failed") {
        tx.state = "expired";
        tx.error = "Sign-in session expired. Start sign-in again.";
        this.stopDevicePoll(tx);
      }
      if (now - tx.expiresAt > 5 * 60 * 1000) {
        this.stopDevicePoll(tx);
        this.stateIndex.delete(tx.oauthState);
        this.transactions.delete(id);
      }
    }
  }

  private stopDevicePoll(tx: OAuthTransaction): void {
    tx.cancelled = true;
    if (tx.pollTimer) {
      clearTimeout(tx.pollTimer);
      tx.pollTimer = null;
    }
  }

  private async runOnWorkspaceExecutionHost<T extends WorkerMcpOperationResult>(
    workspaceId: string,
    ownerUserId: string,
    operation: WorkerMcpOperation,
    signal?: AbortSignal,
  ): Promise<T> {
    return await runWithExecutionOwner(buildOwnerContextUser(ownerUserId), async () => {
      const workspace = await getWorkspace(workspaceId);
      if (!workspace) {
        throw new DomainError("workspace_not_found", "Workspace not found.");
      }
      const persisted = await executionHostService.validateBinding(
        workspace.executionHostBinding,
        ownerUserId,
      );
      const minimumVersion = operation.operation === "verifyStdioTools"
        ? WORKSPACE_MCP_STDIO_VERSION
        : WORKSPACE_MCP_BASE_VERSION;
      if (
        workspace.executionHostBinding.host.kind === "mesh"
        && !supportsExecutionHostCapability(persisted.runtime.capabilities, "workspaceMcp", minimumVersion)
      ) {
        try {
          await meshHealthService.refreshWorker(
            ownerUserId,
            workspace.executionHostBinding.host.nodeId,
            signal,
          );
        } catch (error) {
          log.warn("Mesh worker capability refresh failed before MCP operation", {
            workspaceId,
            workerNodeId: workspace.executionHostBinding.host.nodeId,
            operation: operation.operation,
            error: String(error),
          });
        }
      }
      const executor = await executionHostService.getCommandExecutor(
        workspace.executionHostBinding,
        {
          operationId: `workspace-mcp:${workspace.id}:${operation.operation}`,
          directory: workspace.directory,
          localUserId: ownerUserId,
        },
      );
      try {
        return (await executor.executeWorkspaceMcpOperation(operation, signal)) as T;
      } finally {
        closeCommandExecutor(executor);
      }
    });
  }

  async getExecutionHostStatus(
    workspaceId: string,
    ownerUserId?: string,
  ): Promise<WorkspaceMcpExecutionHostStatus> {
    const userId = ownerUserId ?? requireResourceOwnerUserId(workspaceId);
    const workspace = await getWorkspace(workspaceId);
    if (!workspace) {
      throw new DomainError("workspace_not_found", "Workspace not found.");
    }
    const hostRef = workspace.executionHostBinding.host;
    try {
      await executionHostService.validateBinding(workspace.executionHostBinding, userId);
      const descriptor = (await executionHostService.listHosts("all", { userId })).find((host) =>
        executionHostRefsEqual(host.ref, hostRef),
      );
      if (!descriptor || !descriptor.acceptRemoteExecution) {
        return {
          available: false,
          supportsWorkspaceMcp: false,
          reason: "The workspace execution host is offline. Connect the worker to discover, test, or authenticate MCP servers.",
        };
      }
      const supports = supportsExecutionHostCapability(
        descriptor.capabilities,
        "workspaceMcp",
        WORKSPACE_MCP_BASE_VERSION,
      );
      if (!supports) {
        return {
          available: true,
          supportsWorkspaceMcp: false,
          reason: "The workspace execution host does not support workspace MCP servers. Update the Mesh worker.",
        };
      }
      return { available: true, supportsWorkspaceMcp: true, reason: null };
    } catch (error) {
      return {
        available: false,
        supportsWorkspaceMcp: false,
        reason: error instanceof Error ? error.message : "Execution host is unavailable.",
      };
    }
  }

  /**
   * Ensure a Mesh workspace's execution host advertises stdio MCP support
   * (`workspaceMcp >= 2`) before opening a chat session with local stdio targets.
   */
  async assertExecutionHostSupportsStdio(
    workspaceId: string,
    ownerUserId?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const userId = ownerUserId ?? requireResourceOwnerUserId(workspaceId);
    const workspace = await getWorkspace(workspaceId);
    if (!workspace || workspace.executionHostBinding.host.kind !== "mesh") {
      return;
    }
    let persisted = await executionHostService.validateBinding(
      workspace.executionHostBinding,
      userId,
    );
    if (!supportsExecutionHostCapability(persisted.runtime.capabilities, "workspaceMcp", WORKSPACE_MCP_STDIO_VERSION)) {
      try {
        await meshHealthService.refreshWorker(
          userId,
          workspace.executionHostBinding.host.nodeId,
          signal,
        );
        persisted = await executionHostService.validateBinding(
          workspace.executionHostBinding,
          userId,
        );
      } catch (error) {
        log.warn("Mesh worker capability refresh failed before stdio MCP session", {
          workspaceId,
          workerNodeId: workspace.executionHostBinding.host.nodeId,
          error: String(error),
        });
      }
    }
    if (!supportsExecutionHostCapability(persisted.runtime.capabilities, "workspaceMcp", WORKSPACE_MCP_STDIO_VERSION)) {
      throw new DomainError(
        "execution_host_capability_unavailable",
        "The selected Mesh execution host does not support local (stdio) MCP servers. Update the worker to enable local MCP servers.",
        { details: { capability: "workspaceMcp", minimumVersion: WORKSPACE_MCP_STDIO_VERSION } },
      );
    }
  }

  async listServers(workspaceId: string, ownerUserId?: string): Promise<WorkspaceMcpServer[]> {
    const userId = ownerUserId ?? requireResourceOwnerUserId(workspaceId);
    const records = await listWorkspaceMcpServers(userId, workspaceId);
    return records.map(projectWorkspaceMcpServer);
  }

  async getServer(
    workspaceId: string,
    serverId: string,
    ownerUserId?: string,
  ): Promise<WorkspaceMcpServer | null> {
    const userId = ownerUserId ?? requireResourceOwnerUserId(workspaceId);
    const record = await getWorkspaceMcpServer(userId, workspaceId, serverId);
    return record ? projectWorkspaceMcpServer(record) : null;
  }

  async getServerCredentials(
    workspaceId: string,
    serverId: string,
    ownerUserId?: string,
  ): Promise<{
    authMode: WorkspaceMcpServer["authMode"];
    transport: WorkspaceMcpServer["transport"];
    credentials: WorkspaceMcpStoredCredentials | null;
  } | null> {
    const userId = ownerUserId ?? requireResourceOwnerUserId(workspaceId);
    const record = await getWorkspaceMcpServer(userId, workspaceId, serverId);
    if (!record) return null;
    return {
      authMode: record.authMode,
      transport: record.transport,
      credentials: record.credentials ?? null,
    };
  }

  async discoverServer(
    workspaceId: string,
    url: string,
    ownerUserId?: string,
  ): Promise<WorkspaceMcpDiscoveryResult> {
    const userId = ownerUserId ?? requireResourceOwnerUserId(workspaceId);
    const result = await this.runOnWorkspaceExecutionHost<WorkspaceMcpDiscoveryResult>(
      workspaceId,
      userId,
      { operation: "discover", url },
    );
    if (!result.reachable) {
      log.warn("Workspace MCP discovery unreachable", {
        workspaceId,
        url,
        error: result.error,
      });
    }
    return result;
  }

  async createServer(
    workspaceId: string,
    input: CreateWorkspaceMcpServerRequest,
    ownerUserId?: string,
  ): Promise<WorkspaceMcpServer> {
    const userId = ownerUserId ?? requireResourceOwnerUserId(workspaceId);
    const transport = input.transport ?? "http";
    const authMode = transport === "stdio" ? "none" : (input.authMode ?? "none");
    const stdioConfig = transport === "stdio" ? normalizeStdioConfig(input.stdio) : undefined;
    if (transport === "stdio" && !stdioConfig?.command) {
      throw new DomainError("mcp_stdio_invalid", "Command is required for local stdio MCP servers.");
    }
    const url = transport === "stdio" ? "" : (input.url ?? "");
    if (transport === "http" && !url) {
      throw new DomainError("mcp_url_required", "Server URL is required for remote HTTP MCP servers.");
    }
    const credentials = transport === "stdio"
      ? buildStdioCredentialsFromCreateInput(input.credentials)
      : buildCredentialsFromCreateInput(authMode, input.credentials, input.oauth);
    const status = computeInitialStatus(transport, authMode, credentials);
    const nowIso = new Date().toISOString();
    const created = await createWorkspaceMcpServer({
      id: crypto.randomUUID(),
      workspaceId,
      userId,
      name: input.name,
      transport,
      url,
      stdioConfig,
      enabled: input.enabled ?? true,
      authMode,
      oauthConfig: transport === "http" && authMode === "oauth"
        ? stripClientSecretFromCreateOAuthConfig(input.oauth)
        : undefined,
      credentials,
      tokenVersion: 1,
      tokenExpiresAt: undefined,
      status,
      lastError: undefined,
      lastVerifiedAt: undefined,
      tools: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    this.emitChanged(workspaceId, created.id, userId);
    return projectWorkspaceMcpServer(created);
  }

  async updateServer(
    workspaceId: string,
    serverId: string,
    input: UpdateWorkspaceMcpServerRequest,
    ownerUserId?: string,
  ): Promise<WorkspaceMcpServer> {
    const userId = ownerUserId ?? requireResourceOwnerUserId(workspaceId);
    const initial = await getWorkspaceMcpServer(userId, workspaceId, serverId);
    if (!initial) {
      throw new DomainError("mcp_server_not_found", "MCP server not found.");
    }

    const nextTransport = input.transport ?? initial.transport;
    const transportChanged = nextTransport !== initial.transport;
    const nextAuthMode = nextTransport === "stdio" ? "none" : (input.authMode ?? initial.authMode);
    const authModeChanged = nextAuthMode !== initial.authMode;
    const credentialsMutated = transportChanged
      || authModeChanged
      || input.credentials !== undefined
      || Boolean(input.clearCredentials)
      || Boolean(input.oauth && "clientSecret" in input.oauth);

    if (!credentialsMutated) {
      const nextStdio = nextTransport === "stdio"
        ? mergeStdioConfigOnUpdate(initial.stdioConfig, input.stdio)
        : undefined;
      if (nextTransport === "stdio" && !nextStdio?.command) {
        throw new DomainError("mcp_stdio_invalid", "Command is required for local stdio MCP servers.");
      }
      const nextUrl = nextTransport === "stdio" ? "" : (input.url ?? initial.url);
      if (nextTransport === "http" && !nextUrl) {
        throw new DomainError("mcp_url_required", "Server URL is required for remote HTTP MCP servers.");
      }
      const nextOAuth = nextTransport === "http" && nextAuthMode === "oauth"
        ? mergeOAuthConfigOnUpdate(initial.oauthConfig, input.oauth)
        : undefined;
      const updated = await updateWorkspaceMcpServerMetadata({
        userId,
        workspaceId,
        serverId,
        name: input.name ?? initial.name,
        transport: nextTransport,
        url: nextUrl,
        stdioConfig: nextStdio,
        enabled: input.enabled ?? initial.enabled,
        oauthConfig: nextOAuth,
        updatedAt: new Date().toISOString(),
      });
      if (!updated) {
        throw new DomainError("mcp_server_not_found", "MCP server not found.");
      }
      this.emitChanged(workspaceId, serverId, userId);
      return projectWorkspaceMcpServer(updated);
    }

    const updated = await this.withServerLock(workspaceId, serverId, () =>
      this.mutateWithVersionRetry(userId, workspaceId, serverId, (existing) => {
        const resolvedTransport = input.transport ?? existing.transport;
        const resolvedTransportChanged = resolvedTransport !== existing.transport;
        const resolvedAuthMode = resolvedTransport === "stdio"
          ? "none"
          : (input.authMode ?? existing.authMode);
        const resolvedAuthModeChanged = resolvedAuthMode !== existing.authMode;
        const nextStdio = resolvedTransport === "stdio"
          ? mergeStdioConfigOnUpdate(existing.stdioConfig, input.stdio)
          : undefined;
        if (resolvedTransport === "stdio" && !nextStdio?.command) {
          throw new DomainError("mcp_stdio_invalid", "Command is required for local stdio MCP servers.");
        }
        const nextUrl = resolvedTransport === "stdio" ? "" : (input.url ?? existing.url);
        if (resolvedTransport === "http" && !nextUrl) {
          throw new DomainError("mcp_url_required", "Server URL is required for remote HTTP MCP servers.");
        }
        const nextCredentials = resolvedTransport === "stdio"
          ? mergeStdioCredentialsOnUpdate(
              existing.credentials,
              input.credentials,
              resolvedTransportChanged,
              input.clearCredentials,
            )
          : mergeCredentialsOnUpdate(
              existing.credentials,
              input.credentials,
              input.oauth,
              resolvedAuthMode,
              resolvedTransportChanged || resolvedAuthModeChanged,
              input.clearCredentials,
            );
        const nextOAuth = resolvedTransport === "http" && resolvedAuthMode === "oauth"
          ? mergeOAuthConfigOnUpdate(existing.oauthConfig, input.oauth)
          : undefined;
        const nextStatus = computeInitialStatus(resolvedTransport, resolvedAuthMode, nextCredentials);
        const nextTokenExpiresAt = resolvedTransportChanged || resolvedAuthModeChanged || input.clearCredentials
          ? undefined
          : existing.tokenExpiresAt;
        return {
          ...existing,
          name: input.name ?? existing.name,
          transport: resolvedTransport,
          url: nextUrl,
          stdioConfig: nextStdio,
          enabled: input.enabled ?? existing.enabled,
          authMode: resolvedAuthMode,
          oauthConfig: nextOAuth,
          credentials: nextCredentials,
          status: nextStatus,
          lastError: undefined,
          tokenExpiresAt: nextTokenExpiresAt,
          tokenVersion: existing.tokenVersion + 1,
          updatedAt: new Date().toISOString(),
        };
      }),
    );
    this.emitChanged(workspaceId, serverId, userId, { credentialInvalidated: true });
    return projectWorkspaceMcpServer(updated);
  }

  async deleteServer(
    workspaceId: string,
    serverId: string,
    ownerUserId?: string,
  ): Promise<boolean> {
    const userId = ownerUserId ?? requireResourceOwnerUserId(workspaceId);
    for (const tx of this.transactions.values()) {
      if (tx.workspaceId === workspaceId && tx.serverId === serverId) {
        this.stopDevicePoll(tx);
        this.stateIndex.delete(tx.oauthState);
        this.transactions.delete(tx.id);
      }
    }
    const deleted = await deleteWorkspaceMcpServer(userId, workspaceId, serverId);
    if (deleted) {
      this.emitChanged(workspaceId, serverId, userId, { credentialInvalidated: true });
    }
    return deleted;
  }

  async verifyServer(
    workspaceId: string,
    serverId: string,
    ownerUserId?: string,
  ): Promise<WorkspaceMcpServer> {
    const userId = ownerUserId ?? requireResourceOwnerUserId(workspaceId);
    let record = await getWorkspaceMcpServer(userId, workspaceId, serverId);
    if (!record) {
      throw new DomainError("mcp_server_not_found", "MCP server not found.");
    }

    if (record.transport === "stdio") {
      const stdio = record.stdioConfig;
      if (!stdio?.command) {
        throw new DomainError("mcp_stdio_invalid", "Local stdio MCP server has no command configured.");
      }
      const workspace = await runWithExecutionOwner(
        buildOwnerContextUser(userId),
        () => getWorkspace(workspaceId),
      );
      const env = record.credentials?.kind === "stdio_env" ? { ...record.credentials.env } : {};
      const result = await this.runOnWorkspaceExecutionHost<
        WorkerMcpVerifyToolsResult | WorkerMcpVerifyToolsError
      >(workspaceId, userId, {
        operation: "verifyStdioTools",
        command: stdio.command,
        args: stdio.args ?? [],
        cwd: stdio.cwd ?? workspace?.directory,
        env,
      });
      const nowIso = new Date().toISOString();
      if (result.ok) {
        const updated = await updateWorkspaceMcpServerStatus({
          userId,
          workspaceId,
          serverId,
          status: "connected",
          tools: result.tools,
          lastError: undefined,
          lastVerifiedAt: nowIso,
          updatedAt: nowIso,
        });
        this.emitChanged(workspaceId, serverId, userId);
        const latest = updated ?? (await getWorkspaceMcpServer(userId, workspaceId, serverId)) ?? record;
        return projectWorkspaceMcpServer(latest);
      }
      log.warn("Workspace local stdio MCP verification failed", {
        workspaceId,
        serverId,
        command: stdio.command,
        error: result.error,
      });
      const updated = await updateWorkspaceMcpServerStatus({
        userId,
        workspaceId,
        serverId,
        status: "error",
        lastError: result.error,
        updatedAt: nowIso,
      });
      this.emitChanged(workspaceId, serverId, userId);
      const latest = updated ?? (await getWorkspaceMcpServer(userId, workspaceId, serverId)) ?? record;
      return projectWorkspaceMcpServer(latest);
    }

    const oauthCreds = record.credentials?.kind === "oauth" ? record.credentials : undefined;
    if (
      record.authMode === "oauth"
      && oauthCreds?.refreshToken
      && (!oauthCreds.accessToken
        || !record.tokenExpiresAt
        || Date.parse(record.tokenExpiresAt) - Date.now() < 60_000)
    ) {
      const refreshed = await this.refreshForProxy(
        workspaceId,
        serverId,
        record.tokenVersion,
        false,
        userId,
      );
      if (refreshed.ok) {
        record = (await getWorkspaceMcpServer(userId, workspaceId, serverId)) ?? record;
      }
    }

    const freshOAuthCreds = record.credentials?.kind === "oauth" ? record.credentials : undefined;
    if (record.authMode === "oauth" && !freshOAuthCreds?.accessToken) {
      const updated = await updateWorkspaceMcpServerStatus({
        userId,
        workspaceId,
        serverId,
        status: "auth_required",
        lastError: "Sign in required before verifying tools.",
        expectedTokenVersion: record.tokenVersion,
        updatedAt: new Date().toISOString(),
      });
      this.emitChanged(workspaceId, serverId, userId);
      const latest = updated ?? (await getWorkspaceMcpServer(userId, workspaceId, serverId)) ?? record;
      return projectWorkspaceMcpServer(latest);
    }

    const headers = buildUpstreamAuthHeaders(record);
    let result = await this.runOnWorkspaceExecutionHost<
      WorkerMcpVerifyToolsResult | WorkerMcpVerifyToolsError
    >(workspaceId, userId, {
      operation: "verifyTools",
      url: record.url,
      headers,
    });

    if (
      !result.ok
      && result.authRequired
      && record.authMode === "oauth"
      && freshOAuthCreds?.refreshToken
    ) {
      const refreshed = await this.refreshForProxy(
        workspaceId,
        serverId,
        record.tokenVersion,
        true,
        userId,
      );
      if (refreshed.ok) {
        record = (await getWorkspaceMcpServer(userId, workspaceId, serverId)) ?? record;
        result = await this.runOnWorkspaceExecutionHost<
          WorkerMcpVerifyToolsResult | WorkerMcpVerifyToolsError
        >(workspaceId, userId, {
          operation: "verifyTools",
          url: record.url,
          headers: refreshed.headers,
        });
      }
    }

    const nowIso = new Date().toISOString();
    if (result.ok) {
      const updated = await updateWorkspaceMcpServerStatus({
        userId,
        workspaceId,
        serverId,
        status: "connected",
        tools: result.tools,
        lastError: undefined,
        lastVerifiedAt: nowIso,
        updatedAt: nowIso,
      });
      this.emitChanged(workspaceId, serverId, userId);
      const latest = updated ?? (await getWorkspaceMcpServer(userId, workspaceId, serverId)) ?? record;
      return projectWorkspaceMcpServer(latest);
    }

    const updated = await updateWorkspaceMcpServerStatus({
      userId,
      workspaceId,
      serverId,
      status: result.authRequired ? "auth_required" : "error",
      lastError: result.error,
      expectedTokenVersion: result.authRequired ? record.tokenVersion : undefined,
      updatedAt: nowIso,
    });
    this.emitChanged(workspaceId, serverId, userId);
    const latest = updated ?? (await getWorkspaceMcpServer(userId, workspaceId, serverId)) ?? record;
    return projectWorkspaceMcpServer(latest);
  }

  async disconnectOAuth(
    workspaceId: string,
    serverId: string,
    ownerUserId?: string,
  ): Promise<WorkspaceMcpServer> {
    const userId = ownerUserId ?? requireResourceOwnerUserId(workspaceId);
    const updated = await this.withServerLock(workspaceId, serverId, () =>
      this.mutateWithVersionRetry(userId, workspaceId, serverId, (record) => {
        if (record.transport !== "http" || record.authMode !== "oauth") {
          throw new DomainError(
            "mcp_oauth_not_configured",
            "This MCP server is not configured for OAuth authentication.",
          );
        }
        const clientSecret = record.credentials?.kind === "oauth" ? record.credentials.clientSecret : undefined;
        const nextCreds: WorkspaceMcpStoredCredentials = {
          kind: "oauth",
          ...(clientSecret ? { clientSecret } : {}),
        };
        return {
          ...record,
          credentials: nextCreds,
          tokenExpiresAt: undefined,
          tokenVersion: record.tokenVersion + 1,
          status: "disconnected",
          lastError: undefined,
          updatedAt: new Date().toISOString(),
        };
      }),
    );
    this.emitChanged(workspaceId, serverId, userId, { credentialInvalidated: true });
    return projectWorkspaceMcpServer(updated);
  }

  async startOAuth(
    workspaceId: string,
    serverId: string,
    userId: string,
    requestOrigin: string,
    options: StartWorkspaceMcpOAuthRequest = {},
  ): Promise<WorkspaceMcpOAuthStartResult> {
    this.pruneExpiredTransactions();
    const record = await getWorkspaceMcpServer(userId, workspaceId, serverId);
    if (!record) {
      throw new DomainError("mcp_server_not_found", "MCP server not found.");
    }
    if (record.transport !== "http" || record.authMode !== "oauth") {
      throw new DomainError(
        "mcp_oauth_not_configured",
        "This MCP server is not configured for OAuth authentication.",
      );
    }

    let oauth: WorkspaceMcpOAuthConfig = { ...(record.oauthConfig ?? {}) };
    let endpoints = resolveEffectiveOAuthEndpoints(oauth);

    // Run worker-side auto-discovery if endpoints are missing and no tenantId is configured
    if (!endpoints.authorizationEndpoint || !endpoints.tokenEndpoint) {
      const discovery = await this.discoverServer(workspaceId, record.url, userId);
      if (!discovery.reachable) {
        throw new DomainError(
          "mcp_discovery_failed",
          discovery.error ?? "MCP server is unreachable from the execution host.",
        );
      }
      oauth = {
        ...oauth,
        issuer: oauth.issuer ?? discovery.issuer,
        authorizationEndpoint: oauth.authorizationEndpoint ?? discovery.authorizationEndpoint,
        tokenEndpoint: oauth.tokenEndpoint ?? discovery.tokenEndpoint,
        deviceAuthorizationEndpoint:
          oauth.deviceAuthorizationEndpoint ?? discovery.deviceAuthorizationEndpoint,
        registrationEndpoint: oauth.registrationEndpoint ?? discovery.registrationEndpoint,
        resource: oauth.resource ?? discovery.resource ?? record.url,
        scopes: oauth.scopes?.length ? oauth.scopes : discovery.scopesSupported,
        supportsDeviceCode: oauth.supportsDeviceCode ?? discovery.supportsDeviceCode,
        supportsDynamicRegistration: oauth.supportsDynamicRegistration ?? discovery.supportsDynamicRegistration,
      };
      endpoints = resolveEffectiveOAuthEndpoints(oauth);
      await updateWorkspaceMcpServerOAuthConfig({
        userId,
        workspaceId,
        serverId,
        oauthConfig: oauth,
        updatedAt: new Date().toISOString(),
      });
    }

    const mode = options.mode ?? "authorization_code";
    const defaultCallbackUrl = `${requestOrigin.replace(/\/+$/, "")}/api/mcp/oauth/callback`;
    const redirectUri = options.redirectUri?.trim() || oauth.redirectUri?.trim() || defaultCallbackUrl;

    let clientId = oauth.clientId?.trim() || "";
    const existingOAuthCreds = record.credentials?.kind === "oauth" ? record.credentials : { kind: "oauth" as const };
    let clientSecret = existingOAuthCreds.clientSecret ?? null;

    // Dynamic Client Registration if no clientId and registrationEndpoint is available
    if (!clientId && oauth.registrationEndpoint) {
      const regResult = await this.runOnWorkspaceExecutionHost<
        WorkerMcpRegisterClientResult | WorkerMcpRegisterClientError
      >(workspaceId, userId, {
        operation: "registerClient",
        registrationEndpoint: oauth.registrationEndpoint,
        redirectUri,
        clientName: `Clanky (${record.name})`,
      });
      if (!regResult.ok) {
        log.warn("Workspace MCP dynamic client registration failed", {
          workspaceId,
          serverId,
          statusCode: regResult.statusCode,
          error: regResult.error,
        });
        throw new DomainError(
          "mcp_oauth_registration_failed",
          regResult.error,
        );
      }
      clientId = regResult.clientId;
      if (regResult.clientSecret) {
        clientSecret = regResult.clientSecret;
      }
      oauth = { ...oauth, clientId };
      const registeredClientSecret = regResult.clientSecret;
      if (registeredClientSecret) {
        await this.withServerLock(workspaceId, serverId, () =>
          this.mutateWithVersionRetry(userId, workspaceId, serverId, (latest) => {
            const latestOAuthCreds = latest.credentials?.kind === "oauth"
              ? latest.credentials
              : { kind: "oauth" as const };
            return {
              ...latest,
              oauthConfig: { ...(latest.oauthConfig ?? {}), ...oauth },
              credentials: {
                ...latestOAuthCreds,
                clientSecret: registeredClientSecret,
              },
              tokenVersion: latest.tokenVersion + 1,
              updatedAt: new Date().toISOString(),
            };
          }),
        );
      } else {
        await updateWorkspaceMcpServerOAuthConfig({
          userId,
          workspaceId,
          serverId,
          oauthConfig: oauth,
          updatedAt: new Date().toISOString(),
        });
      }
    }

    if (!clientId) {
      log.warn("Workspace MCP OAuth requires explicit client ID", {
        workspaceId,
        serverId,
        issuer: endpoints.issuer,
      });
      throw new DomainError(
        "mcp_oauth_client_id_required",
        "Client ID is required because this OAuth server does not advertise Dynamic Client Registration.",
      );
    }

    if (!endpoints.tokenEndpoint) {
      throw new DomainError(
        "mcp_oauth_endpoints_missing",
        "OAuth token endpoint could not be determined. Run Discover or configure custom OAuth endpoints.",
      );
    }

    const effectiveScopes = ensureEntraOfflineAccessScope(oauth, oauth.scopes ?? [], endpoints);
    const scopeString = effectiveScopes.length > 0 ? effectiveScopes.join(" ") : null;
    const rawResource = oauth.resource?.trim() || null;
    const resource = rawResource && !shouldOmitOAuthResourceIndicator(oauth, endpoints)
      ? rawResource
      : null;

    if (mode === "device_code") {
      if (!endpoints.deviceAuthorizationEndpoint) {
        throw new DomainError(
          "mcp_device_code_unsupported",
          "This OAuth provider does not expose a Device Authorization Endpoint.",
        );
      }
      const startResult = await this.runOnWorkspaceExecutionHost<
        WorkerMcpStartDeviceAuthResult | WorkerMcpStartDeviceAuthError
      >(workspaceId, userId, {
        operation: "startDeviceAuth",
        deviceAuthorizationEndpoint: endpoints.deviceAuthorizationEndpoint,
        clientId,
        ...(effectiveScopes.length > 0 ? { scopes: effectiveScopes } : {}),
        ...(resource ? { resource } : {}),
      });
      if (!startResult.ok) {
        log.warn("Workspace MCP device authorization failed", {
          workspaceId,
          serverId,
          statusCode: startResult.statusCode,
          error: startResult.error,
        });
        throw new DomainError("mcp_device_code_failed", startResult.error);
      }

      const txId = crypto.randomUUID();
      const oauthState = base64Url(randomBytes(24));
      const now = Date.now();
      const expiresAt = now + Math.min(startResult.expiresIn * 1000, 15 * 60 * 1000);
      const tx: OAuthTransaction = {
        id: txId,
        workspaceId,
        serverId,
        userId,
        flow: "device_code",
        oauthState,
        codeVerifier: null,
        redirectUri: null,
        clientId,
        clientSecret,
        tokenEndpoint: endpoints.tokenEndpoint,
        resource,
        scope: scopeString,
        pendingAuthorizationCode: null,
        confirmationCode: null,
        deviceCode: startResult.deviceCode,
        userCode: startResult.userCode,
        verificationUri: startResult.verificationUri,
        verificationUriComplete: startResult.verificationUriComplete ?? null,
        pollIntervalMs: Math.max(2_000, startResult.interval * 1000),
        pollTimer: null,
        cancelled: false,
        state: "pending",
        error: null,
        createdAt: now,
        expiresAt,
      };
      this.transactions.set(txId, tx);
      this.stateIndex.set(oauthState, txId);
      this.scheduleDeviceCodePoll(tx);

      return {
        transactionId: txId,
        serverId,
        workspaceId,
        mode: "device_code",
        expiresAt: new Date(expiresAt).toISOString(),
        userCode: startResult.userCode,
        verificationUri: startResult.verificationUri,
        ...(startResult.verificationUriComplete ? { verificationUriComplete: startResult.verificationUriComplete } : {}),
        intervalSeconds: startResult.interval,
        supportsDeviceCode: true,
      };
    }

    // Authorization Code + PKCE flow
    if (!endpoints.authorizationEndpoint) {
      throw new DomainError(
        "mcp_oauth_endpoints_missing",
        "OAuth authorization endpoint could not be determined. Run Discover or configure custom OAuth endpoints.",
      );
    }

    const pkce = generatePkcePair();
    const oauthState = base64Url(randomBytes(24));
    const authorizeUrl = new URL(endpoints.authorizationEndpoint);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("client_id", clientId);
    authorizeUrl.searchParams.set("redirect_uri", redirectUri);
    authorizeUrl.searchParams.set("state", oauthState);
    authorizeUrl.searchParams.set("code_challenge", pkce.challenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
    if (scopeString) authorizeUrl.searchParams.set("scope", scopeString);
    if (resource) authorizeUrl.searchParams.set("resource", resource);

    const txId = crypto.randomUUID();
    const now = Date.now();
    const expiresAt = now + OAUTH_TX_TTL_MS;
    const tx: OAuthTransaction = {
      id: txId,
      workspaceId,
      serverId,
      userId,
      flow: "authorization_code",
      oauthState,
      codeVerifier: pkce.verifier,
      redirectUri,
      clientId,
      clientSecret,
      tokenEndpoint: endpoints.tokenEndpoint,
      resource,
      scope: scopeString,
      pendingAuthorizationCode: null,
      confirmationCode: null,
      deviceCode: null,
      userCode: null,
      verificationUri: null,
      verificationUriComplete: null,
      pollIntervalMs: 0,
      pollTimer: null,
      cancelled: false,
      state: "pending",
      error: null,
      createdAt: now,
      expiresAt,
    };
    this.transactions.set(txId, tx);
    this.stateIndex.set(oauthState, txId);

    return {
      transactionId: txId,
      serverId,
      workspaceId,
      mode: "authorization_code",
      expiresAt: new Date(expiresAt).toISOString(),
      authorizationUrl: authorizeUrl.toString(),
      redirectUri,
      supportsDeviceCode: Boolean(endpoints.deviceAuthorizationEndpoint),
    };
  }

  private scheduleDeviceCodePoll(tx: OAuthTransaction): void {
    if (tx.cancelled || tx.state !== "pending") return;
    if (Date.now() >= tx.expiresAt) {
      tx.state = "expired";
      tx.error = "Device sign-in code expired. Start sign-in again.";
      return;
    }
    tx.pollTimer = setTimeout(() => {
      void this.runDeviceCodePollOnce(tx);
    }, tx.pollIntervalMs);
  }

  private async runDeviceCodePollOnce(tx: OAuthTransaction): Promise<void> {
    tx.pollTimer = null;
    if (tx.cancelled || tx.state !== "pending" || !tx.deviceCode) return;
    if (Date.now() >= tx.expiresAt) {
      tx.state = "expired";
      tx.error = "Device sign-in code expired. Start sign-in again.";
      return;
    }
    try {
      const result = await this.runOnWorkspaceExecutionHost<WorkerMcpPollDeviceTokenResult>(
        tx.workspaceId,
        tx.userId,
        {
          operation: "pollDeviceToken",
          tokenEndpoint: tx.tokenEndpoint,
          deviceCode: tx.deviceCode,
          clientId: tx.clientId,
          ...(tx.clientSecret ? { clientSecret: tx.clientSecret } : {}),
          ...(tx.resource ? { resource: tx.resource } : {}),
        },
      );
      if (tx.cancelled) return;
      switch (result.status) {
        case "authorized":
          await this.persistOAuthTokenAndVerify(tx, result.token);
          return;
        case "pending":
          this.scheduleDeviceCodePoll(tx);
          return;
        case "slow_down":
          tx.pollIntervalMs += result.intervalIncrementSeconds * 1000;
          this.scheduleDeviceCodePoll(tx);
          return;
        case "expired":
          log.warn("Workspace MCP device code expired", {
            workspaceId: tx.workspaceId,
            serverId: tx.serverId,
            error: result.error,
          });
          tx.state = "expired";
          tx.error = result.error;
          return;
        case "denied":
        case "error":
          log.warn("Workspace MCP device code poll failed", {
            workspaceId: tx.workspaceId,
            serverId: tx.serverId,
            status: result.status,
            error: result.error,
          });
          tx.state = "failed";
          tx.error = result.error;
          return;
      }
    } catch (error) {
      if (tx.cancelled) return;
      log.warn("Workspace MCP device code poll threw", {
        workspaceId: tx.workspaceId,
        serverId: tx.serverId,
        error: error instanceof Error ? error.message : String(error),
      });
      tx.state = "failed";
      tx.error = error instanceof Error ? error.message : String(error);
    }
  }

  private async persistOAuthTokenAndVerify(
    tx: OAuthTransaction,
    token: WorkerMcpTokenResponse,
  ): Promise<WorkspaceMcpServer> {
    return await runWithExecutionOwner(buildOwnerContextUser(tx.userId), async () => {
      const expiresAt = token.expiresIn
        ? new Date(Date.now() + token.expiresIn * 1000).toISOString()
        : undefined;
      const grantId = crypto.randomUUID();
      let savedRecord: StoredWorkspaceMcpServer;
      try {
        savedRecord = await this.withServerLock(tx.workspaceId, tx.serverId, () =>
          this.mutateWithVersionRetry(tx.userId, tx.workspaceId, tx.serverId, (existing) => {
            const prevOAuth = existing.credentials?.kind === "oauth"
              ? existing.credentials
              : { kind: "oauth" as const };
            const nextCredentials: WorkspaceMcpStoredCredentials = {
              kind: "oauth",
              grantId,
              accessToken: token.accessToken,
              ...(token.refreshToken ? { refreshToken: token.refreshToken } : {}),
              tokenType: token.tokenType ?? "Bearer",
              ...(token.scope ? { scope: token.scope } : {}),
              ...(prevOAuth.clientSecret ? { clientSecret: prevOAuth.clientSecret } : {}),
            };
            return {
              ...existing,
              credentials: nextCredentials,
              tokenExpiresAt: expiresAt,
              tokenVersion: existing.tokenVersion + 1,
              status: "connected",
              lastError: undefined,
              updatedAt: new Date().toISOString(),
            };
          }),
        );
      } catch (error) {
        if (error instanceof DomainError && error.code === "mcp_server_not_found") {
          tx.state = "failed";
          tx.error = "MCP server was deleted during sign-in.";
          throw new DomainError("mcp_server_not_found", tx.error);
        }
        throw error;
      }

      let server: WorkspaceMcpServer;
      try {
        server = await this.verifyServer(tx.workspaceId, tx.serverId, tx.userId);
      } catch (error) {
        log.warn("Post-OAuth verify failed; token was saved", {
          workspaceId: tx.workspaceId,
          serverId: tx.serverId,
          error: String(error),
        });
        const refreshedRecord = await getWorkspaceMcpServer(tx.userId, tx.workspaceId, tx.serverId);
        server = refreshedRecord
          ? projectWorkspaceMcpServer(refreshedRecord)
          : projectWorkspaceMcpServer(savedRecord);
      }

      tx.state = "completed";
      tx.completedServer = server;
      tx.pendingAuthorizationCode = null;
      tx.confirmationCode = null;
      tx.error = null;
      this.stopDevicePoll(tx);
      this.emitChanged(tx.workspaceId, tx.serverId, tx.userId, { credentialInvalidated: true });
      return server;
    });
  }

  private async exchangeCodeForTransaction(
    tx: OAuthTransaction,
    authorizationCode: string,
  ): Promise<WorkspaceMcpServer> {
    if (!tx.codeVerifier || !tx.redirectUri) {
      throw new DomainError("mcp_oauth_invalid_transaction", "Invalid OAuth transaction state.");
    }
    const tokenRes = await this.runOnWorkspaceExecutionHost<
      WorkerMcpTokenResponse | WorkerMcpTokenErrorResponse
    >(tx.workspaceId, tx.userId, {
      operation: "exchangeCode",
      tokenEndpoint: tx.tokenEndpoint,
      code: authorizationCode,
      codeVerifier: tx.codeVerifier,
      redirectUri: tx.redirectUri,
      clientId: tx.clientId,
      ...(tx.clientSecret ? { clientSecret: tx.clientSecret } : {}),
      ...(tx.resource ? { resource: tx.resource } : {}),
    });
    if (!tokenRes.ok) {
      log.warn("Workspace MCP OAuth token exchange failed", {
        workspaceId: tx.workspaceId,
        serverId: tx.serverId,
        errorCode: tokenRes.errorCode,
        statusCode: tokenRes.statusCode,
        error: tokenRes.errorDescription,
      });
      tx.state = "failed";
      tx.error = tokenRes.errorDescription;
      throw new DomainError("mcp_oauth_exchange_failed", tokenRes.errorDescription);
    }
    return await this.persistOAuthTokenAndVerify(tx, tokenRes);
  }

  async handlePublicOAuthCallback(
    params: { code?: string | null; state?: string | null; error?: string | null; errorDescription?: string | null },
    authenticatedUserId?: string | null,
  ): Promise<PublicOAuthCallbackOutcome> {
    this.pruneExpiredTransactions();
    const oauthState = params.state?.trim() ?? "";
    if (!oauthState) {
      return {
        kind: "error",
        errorTitle: "Missing sign-in state",
        errorMessage: "The callback URL did not include a valid state parameter.",
      };
    }
    const txId = this.stateIndex.get(oauthState);
    const tx = txId ? this.transactions.get(txId) : undefined;
    if (!tx || tx.flow !== "authorization_code") {
      return {
        kind: "error",
        errorTitle: "Sign-in session not found",
        errorMessage: "This sign-in link has expired or was already used. Start sign-in again from Clanky.",
      };
    }
    if (Date.now() >= tx.expiresAt) {
      tx.state = "expired";
      tx.error = "Sign-in session expired.";
      return {
        kind: "error",
        errorTitle: "Sign-in session expired",
        errorMessage: "Start sign-in again from Clanky.",
      };
    }
    if (params.error) {
      tx.state = "failed";
      tx.error = params.errorDescription || params.error;
      log.warn("Workspace MCP OAuth callback rejected by provider", {
        workspaceId: tx.workspaceId,
        serverId: tx.serverId,
        error: tx.error,
      });
      return {
        kind: "error",
        errorTitle: "Sign-in rejected",
        errorMessage: tx.error,
      };
    }
    const code = params.code?.trim() ?? "";
    if (!code) {
      return {
        kind: "error",
        errorTitle: "Missing authorization code",
        errorMessage: "The identity provider did not return an authorization code.",
      };
    }

    if (authenticatedUserId && authenticatedUserId === tx.userId) {
      try {
        const server = await this.exchangeCodeForTransaction(tx, code);
        return {
          kind: "completed",
          serverName: server.name,
        };
      } catch (error) {
        return {
          kind: "error",
          errorTitle: "Token exchange failed",
          errorMessage: error instanceof Error ? error.message : String(error),
        };
      }
    }

    const confirmationCode = generateConfirmationCode();
    tx.pendingAuthorizationCode = code;
    tx.confirmationCode = confirmationCode;
    tx.state = "awaiting_confirmation";
    return {
      kind: "confirmation_required",
      confirmationCode,
    };
  }

  async completeOAuth(
    workspaceId: string,
    serverId: string,
    userId: string,
    input: CompleteWorkspaceMcpOAuthRequest,
  ): Promise<WorkspaceMcpServer> {
    this.pruneExpiredTransactions();
    const tx = this.transactions.get(input.transactionId);
    if (
      !tx
      || tx.workspaceId !== workspaceId
      || tx.serverId !== serverId
      || tx.userId !== userId
    ) {
      throw new DomainError(
        "mcp_oauth_transaction_not_found",
        "Sign-in session not found or expired. Start sign-in again.",
      );
    }
    if (Date.now() >= tx.expiresAt) {
      tx.state = "expired";
      throw new DomainError(
        "mcp_oauth_transaction_expired",
        "Sign-in session expired. Start sign-in again.",
      );
    }

    let authorizationCode: string | null = null;
    if (input.confirmationCode) {
      if (tx.state !== "awaiting_confirmation" || !tx.pendingAuthorizationCode || !tx.confirmationCode) {
        throw new DomainError(
          "mcp_oauth_confirmation_not_ready",
          "No callback waiting for confirmation. Complete sign-in in the browser first.",
        );
      }
      const expected = normalizeConfirmationCode(tx.confirmationCode);
      const actual = normalizeConfirmationCode(input.confirmationCode);
      if (!constantTimeEquals(expected, actual)) {
        throw new DomainError(
          "mcp_oauth_confirmation_mismatch",
          "Confirmation code does not match. Check the code shown in the sign-in browser.",
        );
      }
      authorizationCode = tx.pendingAuthorizationCode;
    } else if (input.pastedCallbackUrl) {
      const parsed = parsePastedOAuthCallback(input.pastedCallbackUrl);
      if (parsed.error) {
        throw new DomainError("mcp_oauth_provider_error", parsed.error);
      }
      if (parsed.state && !constantTimeEquals(parsed.state, tx.oauthState)) {
        throw new DomainError(
          "mcp_oauth_state_mismatch",
          "The pasted redirect URL belongs to a different sign-in attempt.",
        );
      }
      if (!parsed.code) {
        throw new DomainError(
          "mcp_oauth_code_missing",
          "Could not find an authorization code in the pasted URL.",
        );
      }
      authorizationCode = parsed.code;
    } else if (input.authorizationCode) {
      authorizationCode = input.authorizationCode.trim();
    }

    if (!authorizationCode) {
      throw new DomainError(
        "mcp_oauth_code_missing",
        "Provide a confirmation code, pasted redirect URL, or authorization code.",
      );
    }

    return await this.exchangeCodeForTransaction(tx, authorizationCode);
  }

  getOAuthTransactionStatus(
    workspaceId: string,
    serverId: string,
    transactionId: string,
    userId: string,
  ): WorkspaceMcpOAuthTransactionStatus {
    this.pruneExpiredTransactions();
    const tx = this.transactions.get(transactionId);
    if (
      !tx
      || tx.workspaceId !== workspaceId
      || tx.serverId !== serverId
      || tx.userId !== userId
    ) {
      throw new DomainError("mcp_oauth_transaction_not_found", "Sign-in session not found.");
    }
    return {
      transactionId: tx.id,
      serverId: tx.serverId,
      workspaceId: tx.workspaceId,
      mode: tx.flow,
      state: tx.state,
      expiresAt: new Date(tx.expiresAt).toISOString(),
      ...(tx.error ? { error: tx.error } : {}),
      ...(tx.completedServer ? { server: tx.completedServer } : {}),
    };
  }

  cancelOAuthTransaction(
    workspaceId: string,
    serverId: string,
    transactionId: string,
    userId: string,
  ): void {
    const tx = this.transactions.get(transactionId);
    if (
      !tx
      || tx.workspaceId !== workspaceId
      || tx.serverId !== serverId
      || tx.userId !== userId
    ) {
      return;
    }
    this.stopDevicePoll(tx);
    this.stateIndex.delete(tx.oauthState);
    this.transactions.delete(tx.id);
  }

  async getRuntimeTargetsForWorkspace(
    workspaceId: string,
    ownerUserId?: string,
  ): Promise<{
    targets: WorkspaceMcpProxyTarget[];
    stdioTargets: WorkerMcpStdioTarget[];
  }> {
    const userId = ownerUserId ?? requireResourceOwnerUserId(workspaceId);
    const records = await listWorkspaceMcpServers(userId, workspaceId);
    const usedKeys = new Set<string>();
    const targets: WorkspaceMcpProxyTarget[] = [];
    const stdioTargets: WorkerMcpStdioTarget[] = [];
    for (const record of records) {
      if (!record.enabled) continue;
      let serverKey = normalizeMcpServerKey(record.name, record.id);
      if (usedKeys.has(serverKey)) {
        serverKey = `${serverKey}_${record.id.slice(0, 6)}`;
      }
      usedKeys.add(serverKey);
      if (record.transport === "stdio") {
        if (!record.stdioConfig?.command) continue;
        const env = record.credentials?.kind === "stdio_env" ? { ...record.credentials.env } : {};
        const authEpoch = record.lastVerifiedAt
          ? `${record.tokenVersion}:${record.status}:${record.lastVerifiedAt}`
          : `${record.tokenVersion}:${record.status}`;
        stdioTargets.push({
          serverId: record.id,
          serverKey,
          name: record.name,
          command: record.stdioConfig.command,
          args: record.stdioConfig.args ?? [],
          ...(record.stdioConfig.cwd ? { cwd: record.stdioConfig.cwd } : {}),
          env,
          authEpoch,
        });
        continue;
      }
      const oauthCreds = record.credentials?.kind === "oauth" ? record.credentials : undefined;
      const baseAuthEpoch = record.authMode === "oauth"
        ? (oauthCreds?.grantId ?? (oauthCreds?.accessToken ? "legacy" : "disconnected"))
        : String(record.tokenVersion);
      const authEpoch = record.lastVerifiedAt
        ? `${baseAuthEpoch}:${record.status}:${record.lastVerifiedAt}`
        : `${baseAuthEpoch}:${record.status}`;
      targets.push({
        serverId: record.id,
        serverKey,
        name: record.name,
        url: record.url,
        authMode: record.authMode,
        headers: buildUpstreamAuthHeaders(record),
        tokenVersion: record.tokenVersion,
        tokenExpiresAt: record.tokenExpiresAt ?? null,
        authEpoch,
        canRefresh: record.authMode === "oauth" ? Boolean(oauthCreds?.refreshToken) : false,
        status: record.status,
      });
    }
    return { targets, stdioTargets };
  }

  async getProxyTargetsForWorkspace(
    workspaceId: string,
    ownerUserId?: string,
  ): Promise<WorkspaceMcpProxyTarget[]> {
    const runtime = await this.getRuntimeTargetsForWorkspace(workspaceId, ownerUserId);
    return runtime.targets;
  }

  async hasEnabledServers(workspaceId: string, ownerUserId?: string): Promise<boolean> {
    const userId = ownerUserId ?? requireResourceOwnerUserId(workspaceId);
    const records = await listWorkspaceMcpServers(userId, workspaceId);
    return records.some((r) => r.enabled);
  }

  async refreshProxyTarget(params: {
    workspaceId: string;
    ownerUserId?: string;
    serverId: string;
    expectedTokenVersion: number;
    forceRefresh?: boolean;
  }): Promise<WorkspaceMcpProxyRefreshResult> {
    return await this.refreshForProxy(
      params.workspaceId,
      params.serverId,
      params.expectedTokenVersion,
      params.forceRefresh ?? false,
      params.ownerUserId,
    );
  }

  async refreshForProxy(
    workspaceId: string,
    serverId: string,
    expectedTokenVersion: number,
    forceRefresh = false,
    ownerUserId?: string,
  ): Promise<WorkspaceMcpProxyRefreshResult> {
    const lockKey = `${workspaceId}:${serverId}`;
    const existing = this.refreshLocks.get(lockKey);
    if (existing) {
      return await existing;
    }
    const promise = this.withServerLock(workspaceId, serverId, () =>
      this.performSerializedRefresh(
        workspaceId,
        serverId,
        expectedTokenVersion,
        forceRefresh,
        ownerUserId,
      ),
    ).finally(() => {
      if (this.refreshLocks.get(lockKey) === promise) {
        this.refreshLocks.delete(lockKey);
      }
    });
    this.refreshLocks.set(lockKey, promise);
    return await promise;
  }

  private async performSerializedRefresh(
    workspaceId: string,
    serverId: string,
    expectedTokenVersion: number,
    forceRefresh: boolean,
    ownerUserId?: string,
  ): Promise<WorkspaceMcpProxyRefreshResult> {
    const userId = ownerUserId ?? requireResourceOwnerUserId(workspaceId);
    const record = await getWorkspaceMcpServer(userId, workspaceId, serverId);
    if (!record) {
      return { ok: false, authRequired: false, error: "MCP server no longer exists." };
    }

    const oauthCreds = record.credentials?.kind === "oauth" ? record.credentials : undefined;

    if (record.tokenVersion > expectedTokenVersion) {
      const headers = buildUpstreamAuthHeaders(record);
      if (record.authMode !== "oauth" || oauthCreds?.accessToken) {
        return {
          ok: true,
          headers,
          tokenVersion: record.tokenVersion,
          tokenExpiresAt: record.tokenExpiresAt ?? null,
          canRefresh: record.authMode === "oauth" ? Boolean(oauthCreds?.refreshToken) : false,
        };
      }
    }

    if (record.authMode !== "oauth") {
      if (forceRefresh) {
        await updateWorkspaceMcpServerStatus({
          userId,
          workspaceId,
          serverId,
          status: "auth_required",
          lastError: `MCP server "${record.name}" rejected the configured credentials (HTTP 401).`,
          expectedTokenVersion: record.tokenVersion,
          updatedAt: new Date().toISOString(),
        });
        this.emitChanged(workspaceId, serverId, userId);
        return {
          ok: false,
          authRequired: true,
          error: `Credentials for MCP server "${record.name}" were rejected. Update credentials in Workspace Settings.`,
        };
      }
      return {
        ok: true,
        headers: buildUpstreamAuthHeaders(record),
        tokenVersion: record.tokenVersion,
        tokenExpiresAt: record.tokenExpiresAt ?? null,
        canRefresh: false,
      };
    }

    const expiresMs = record.tokenExpiresAt ? Date.parse(record.tokenExpiresAt) : NaN;
    const isUnexpired = !Number.isFinite(expiresMs) || expiresMs > Date.now();
    const outsideProactiveWindow = !Number.isFinite(expiresMs) || expiresMs - Date.now() > 90_000;

    if (!forceRefresh && oauthCreds?.accessToken && outsideProactiveWindow) {
      return {
        ok: true,
        headers: buildUpstreamAuthHeaders(record),
        tokenVersion: record.tokenVersion,
        tokenExpiresAt: record.tokenExpiresAt ?? null,
        canRefresh: Boolean(oauthCreds.refreshToken),
      };
    }

    const oauth = record.oauthConfig;
    const endpoints = oauth ? resolveEffectiveOAuthEndpoints(oauth) : null;
    if (!oauthCreds?.refreshToken || !oauth?.clientId || !endpoints?.tokenEndpoint) {
      // If a soft/proactive refresh was requested while an access token without a refresh
      // token is still unexpired, keep using the valid access token until it actually expires.
      if (!forceRefresh && oauthCreds?.accessToken && isUnexpired) {
        return {
          ok: true,
          headers: buildUpstreamAuthHeaders(record),
          tokenVersion: record.tokenVersion,
          tokenExpiresAt: record.tokenExpiresAt ?? null,
          canRefresh: false,
        };
      }
      await updateWorkspaceMcpServerStatus({
        userId,
        workspaceId,
        serverId,
        status: "auth_required",
        lastError: `Sign in required for MCP server "${record.name}".`,
        expectedTokenVersion: record.tokenVersion,
        updatedAt: new Date().toISOString(),
      });
      this.emitChanged(workspaceId, serverId, userId);
      return {
        ok: false,
        authRequired: true,
        error: `Authentication required for MCP server "${record.name}". Sign in from Workspace Settings or the re-authentication prompt in Clanky.`,
      };
    }

    const effectiveScopes = ensureEntraOfflineAccessScope(oauth, oauth.scopes ?? [], endpoints);
    const rawRefreshResource = oauth.resource?.trim() || null;
    const refreshResource = rawRefreshResource && !shouldOmitOAuthResourceIndicator(oauth, endpoints)
      ? rawRefreshResource
      : null;
    const refreshRes = await this.runOnWorkspaceExecutionHost<
      WorkerMcpTokenResponse | WorkerMcpTokenErrorResponse
    >(workspaceId, userId, {
      operation: "refreshToken",
      tokenEndpoint: endpoints.tokenEndpoint,
      refreshToken: oauthCreds.refreshToken,
      clientId: oauth.clientId,
      ...(oauthCreds.clientSecret ? { clientSecret: oauthCreds.clientSecret } : {}),
      ...(effectiveScopes.length > 0 ? { scopes: effectiveScopes } : {}),
      ...(refreshResource ? { resource: refreshResource } : {}),
    });

    if (!refreshRes.ok) {
      log.warn("Workspace MCP OAuth token refresh failed", {
        workspaceId,
        serverId,
        errorCode: refreshRes.errorCode,
        statusCode: refreshRes.statusCode,
        authRequired: Boolean(refreshRes.authRequired),
        error: refreshRes.errorDescription,
      });
      if (refreshRes.authRequired) {
        await updateWorkspaceMcpServerStatus({
          userId,
          workspaceId,
          serverId,
          status: "auth_required",
          lastError: `Session expired for "${record.name}": ${refreshRes.errorDescription}`,
          expectedTokenVersion: record.tokenVersion,
          updatedAt: new Date().toISOString(),
        });
        this.emitChanged(workspaceId, serverId, userId);
      }
      return {
        ok: false,
        authRequired: Boolean(refreshRes.authRequired),
        error: refreshRes.authRequired
          ? `Session expired for MCP server "${record.name}". Sign in again from Clanky.`
          : `Failed to refresh token for "${record.name}": ${refreshRes.errorDescription}`,
      };
    }

    const nextExpiresAt = refreshRes.expiresIn
      ? new Date(Date.now() + refreshRes.expiresIn * 1000).toISOString()
      : undefined;
    const nextCredentials: WorkspaceMcpStoredCredentials = {
      ...oauthCreds,
      accessToken: refreshRes.accessToken,
      refreshToken: refreshRes.refreshToken ?? oauthCreds.refreshToken,
      tokenType: refreshRes.tokenType ?? oauthCreds.tokenType ?? "Bearer",
      scope: refreshRes.scope ?? oauthCreds.scope,
    };

    const casRecord = await compareAndSwapWorkspaceMcpTokens({
      userId,
      workspaceId,
      serverId,
      expectedTokenVersion: record.tokenVersion,
      credentials: nextCredentials,
      tokenExpiresAt: nextExpiresAt,
      status: "connected",
      lastError: undefined,
      updatedAt: new Date().toISOString(),
    });
    const finalRecord = casRecord ?? (await getWorkspaceMcpServer(userId, workspaceId, serverId));
    if (!finalRecord) {
      return { ok: false, authRequired: false, error: "MCP server no longer exists." };
    }
    const finalOAuth = finalRecord.credentials?.kind === "oauth" ? finalRecord.credentials : undefined;
    this.emitChanged(workspaceId, serverId, userId);
    return {
      ok: true,
      headers: buildUpstreamAuthHeaders(finalRecord),
      tokenVersion: finalRecord.tokenVersion,
      tokenExpiresAt: finalRecord.tokenExpiresAt ?? null,
      canRefresh: finalRecord.authMode === "oauth" ? Boolean(finalOAuth?.refreshToken) : false,
    };
  }
}

export function parsePastedOAuthCallback(input: string): {
  code: string | null;
  state: string | null;
  error: string | null;
} {
  const trimmed = input.trim();
  let params: URLSearchParams | null = null;
  try {
    const parsedUrl = new URL(trimmed);
    params = parsedUrl.searchParams;
    if (!params.get("code") && parsedUrl.hash) {
      const hashParams = new URLSearchParams(parsedUrl.hash.replace(/^#/, ""));
      if (hashParams.get("code") || hashParams.get("error")) {
        params = hashParams;
      }
    }
  } catch {
    const queryIdx = trimmed.indexOf("?");
    const queryStr = queryIdx >= 0 ? trimmed.slice(queryIdx + 1) : trimmed;
    if (queryStr.includes("=") && (queryStr.includes("code=") || queryStr.includes("error="))) {
      params = new URLSearchParams(queryStr);
    }
  }
  if (!params) {
    return { code: null, state: null, error: null };
  }
  const error = params.get("error");
  if (error) {
    const desc = params.get("error_description");
    return { code: null, state: params.get("state"), error: desc ? `${error}: ${desc}` : error };
  }
  return {
    code: params.get("code")?.trim() || null,
    state: params.get("state")?.trim() || null,
    error: null,
  };
}

export const workspaceMcpService = new WorkspaceMcpService();

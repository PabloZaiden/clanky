import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { z } from "zod";
import { E2EApplication } from "./support/application";
import { createGitFixture } from "./support/git";
import {
  compiledClankyCommand,
  meshJsonRequest,
  meshNodeDiagnostics,
  restartMeshNode,
  startMeshNode,
  stopMeshNode,
  type ManagedMeshNode,
} from "./support/mesh-cluster";
import { bootstrapOwner, CookieJar, requestWithCookies } from "./support/passkey";
import { pollUntil } from "./support/polling";
import { currentEnvironment, findFreeLoopbackPort, requireCommand } from "./support/process";
import { installExternalNativeCopilotProvider } from "./support/provider";
import { MESH_OPERATION_TIMEOUT_MS, OPERATION_TIMEOUT_MS, operationSignal } from "./support/timeouts";

interface McpServerView {
  id: string;
  workspaceId: string;
  name: string;
  transport: "http" | "stdio";
  url: string;
  stdio?: {
    command: string;
    args: string[];
    cwd?: string;
    envVarNames?: string[];
  };
  enabled: boolean;
  authMode: string;
  hasCredentials: boolean;
  basicUsername?: string;
  customHeaderNames?: string[];
  status: string;
  lastError?: string;
  tools: Array<{ name: string; description?: string }>;
  oauth?: {
    clientId?: string;
    redirectUri?: string;
    supportsDeviceCode?: boolean;
    supportsDynamicRegistration?: boolean;
    authorizationEndpoint?: string;
    tokenEndpoint?: string;
    deviceAuthorizationEndpoint?: string;
  };
}

interface MockOAuthMcpState {
  baseUrl: string;
  expectedPatBasic: string;
  activeAccessTokens: Set<string>;
  activeRefreshTokens: Set<string>;
  refreshCallCount: number;
  issuedCodes: Map<string, { codeChallenge: string; redirectUri: string; clientId: string }>;
  deviceCodes: Map<string, { userCode: string; approved: boolean; clientId: string }>;
  revokeAllTokens(): void;
  expireAccessTokensOnly(): void;
  approveDeviceCode(userCode: string): void;
  stop(): Promise<void>;
}

function sha256Base64Url(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("base64url");
}

function startMockRemoteMcpAndIdp(): MockOAuthMcpState {
  const expectedPat = "azdo-pat-test-secret-123";
  const expectedPatBasic = `Basic ${Buffer.from(`:${expectedPat}`).toString("base64")}`;
  const activeAccessTokens = new Set<string>();
  const activeRefreshTokens = new Set<string>();
  const issuedCodes = new Map<string, { codeChallenge: string; redirectUri: string; clientId: string }>();
  const deviceCodes = new Map<string, { userCode: string; approved: boolean; clientId: string }>();
  const mcpSessions = new Map<string, { transport: WebStandardStreamableHTTPServerTransport; server: McpServer }>();
  let tokenCounter = 0;
  let refreshCallCount = 0;

  function createRealMcpServer(): McpServer {
    const mcp = new McpServer({ name: "real-azdo-mcp", version: "1.0.0" });
    mcp.registerTool(
      "wit_get_work_item",
      {
        title: "Get Work Item",
        description: "Fetch an Azure DevOps work item",
        inputSchema: { id: z.number().int().positive() },
      },
      async ({ id }) => ({
        content: [{ type: "text", text: JSON.stringify({ id, state: "Active" }) }],
      }),
    );
    mcp.registerTool(
      "git_list_pull_requests",
      {
        title: "List Pull Requests",
        description: "List pull requests",
        inputSchema: { repo: z.string().optional() },
      },
      async ({ repo }) => ({
        content: [{ type: "text", text: JSON.stringify({ repo: repo ?? "default", pullRequests: [] }) }],
      }),
    );
    return mcp;
  }

  function issueTokenPair(): { access_token: string; refresh_token: string; token_type: string; expires_in: number; scope: string } {
    tokenCounter += 1;
    const accessToken = `access-token-${tokenCounter}`;
    const refreshToken = `refresh-token-${tokenCounter}`;
    activeAccessTokens.add(accessToken);
    activeRefreshTokens.add(refreshToken);
    return {
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: "Bearer",
      expires_in: 3600,
      scope: "vso.work offline_access",
    };
  }

  let baseUrl = "";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);

      if (url.pathname === "/.well-known/oauth-protected-resource") {
        return Response.json({
          resource: `${baseUrl}/mcp`,
          authorization_servers: [baseUrl],
          scopes_supported: ["vso.work"],
        });
      }

      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: baseUrl,
          authorization_endpoint: `${baseUrl}/oauth/authorize`,
          token_endpoint: `${baseUrl}/oauth/token`,
          device_authorization_endpoint: `${baseUrl}/oauth/devicecode`,
          registration_endpoint: `${baseUrl}/oauth/register`,
          scopes_supported: ["openid", "profile", "email", "offline_access"],
          response_types_supported: ["code"],
          grant_types_supported: [
            "authorization_code",
            "refresh_token",
            "urn:ietf:params:oauth:grant-type:device_code",
          ],
          code_challenge_methods_supported: ["S256"],
        });
      }

      if (url.pathname === "/oauth/register" && request.method === "POST") {
        return Response.json({
          client_id: "dynamic-client-id-1",
          token_endpoint_auth_method: "none",
        }, { status: 201 });
      }

      if (url.pathname === "/oauth/authorize" && request.method === "GET") {
        const redirectUri = url.searchParams.get("redirect_uri") ?? "";
        const state = url.searchParams.get("state") ?? "";
        const codeChallenge = url.searchParams.get("code_challenge") ?? "";
        const clientId = url.searchParams.get("client_id") ?? "";
        const code = `auth-code-${crypto.randomUUID()}`;
        issuedCodes.set(code, { codeChallenge, redirectUri, clientId });
        const target = new URL(redirectUri);
        target.searchParams.set("code", code);
        target.searchParams.set("state", state);
        return Response.redirect(target.toString(), 302);
      }

      if (url.pathname === "/oauth/devicecode" && request.method === "POST") {
        const body = new URLSearchParams(await request.text());
        const clientId = body.get("client_id") ?? "";
        const deviceCode = `device-${crypto.randomUUID()}`;
        const userCode = "WXYZ-1234";
        deviceCodes.set(deviceCode, { userCode, approved: false, clientId });
        return Response.json({
          device_code: deviceCode,
          user_code: userCode,
          verification_uri: `${baseUrl}/device`,
          verification_uri_complete: `${baseUrl}/device?user_code=${userCode}`,
          expires_in: 600,
          interval: 1,
        });
      }

      if (url.pathname === "/oauth/token" && request.method === "POST") {
        const body = new URLSearchParams(await request.text());
        const grantType = body.get("grant_type");

        if (grantType === "authorization_code") {
          const code = body.get("code") ?? "";
          const codeVerifier = body.get("code_verifier") ?? "";
          const redirectUri = body.get("redirect_uri") ?? "";
          const record = issuedCodes.get(code);
          if (!record) {
            return Response.json({ error: "invalid_grant", error_description: "Unknown code" }, { status: 400 });
          }
          if (record.redirectUri !== redirectUri) {
            return Response.json({ error: "invalid_grant", error_description: "Redirect URI mismatch" }, { status: 400 });
          }
          if (sha256Base64Url(codeVerifier) !== record.codeChallenge) {
            return Response.json({ error: "invalid_grant", error_description: "PKCE verification failed" }, { status: 400 });
          }
          issuedCodes.delete(code);
          return Response.json(issueTokenPair());
        }

        if (grantType === "urn:ietf:params:oauth:grant-type:device_code") {
          const deviceCode = body.get("device_code") ?? "";
          const entry = deviceCodes.get(deviceCode);
          if (!entry) {
            return Response.json({ error: "expired_token" }, { status: 400 });
          }
          if (!entry.approved) {
            return Response.json({ error: "authorization_pending" }, { status: 400 });
          }
          deviceCodes.delete(deviceCode);
          return Response.json(issueTokenPair());
        }

        if (grantType === "refresh_token") {
          refreshCallCount += 1;
          const refreshToken = body.get("refresh_token") ?? "";
          // Simulate brief latency to exercise concurrent single-flight locking.
          await Bun.sleep(60);
          if (!activeRefreshTokens.has(refreshToken)) {
            return Response.json({ error: "invalid_grant", error_description: "Refresh token already used or revoked" }, { status: 400 });
          }
          // Single-use rotating refresh token: invalidate old one immediately.
          activeRefreshTokens.delete(refreshToken);
          return Response.json(issueTokenPair());
        }

        return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
      }

      if (url.pathname === "/html-200") {
        return new Response("<html><body>Not an MCP server</body></html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        });
      }

      if (url.pathname === "/mcp-custom-headers") {
        const headerA = request.headers.get("x-header-a");
        const headerB = request.headers.get("x-header-b");
        const headerC = request.headers.get("x-header-c");
        if (headerA !== "alpha-v2" || headerB !== "beta-1" || headerC !== null) {
          return new Response(JSON.stringify({ error: "header_mismatch", headerA, headerB, headerC }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          });
        }
        const sessionId = request.headers.get("mcp-session-id");
        let session = sessionId ? mcpSessions.get(sessionId) : undefined;
        if (!session) {
          const transport = new WebStandardStreamableHTTPServerTransport({
            sessionIdGenerator: () => crypto.randomUUID(),
            onsessioninitialized: (sid) => {
              mcpSessions.set(sid, { transport, server: mcp });
            },
          });
          const mcp = createRealMcpServer();
          await mcp.connect(transport);
          session = { transport, server: mcp };
        }
        return await session.transport.handleRequest(request);
      }

      if (url.pathname === "/mcp") {
        const authHeader = request.headers.get("authorization") ?? "";
        const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
        const expectedUpdatedBasic = `Basic ${Buffer.from(`bob:${expectedPat}`).toString("base64")}`;
        const authorized =
          authHeader === expectedPatBasic
          || authHeader === expectedUpdatedBasic
          || (bearerMatch !== null && activeAccessTokens.has(bearerMatch[1]!));

        if (!authorized) {
          return new Response(JSON.stringify({ error: "unauthorized" }), {
            status: 401,
            headers: {
              "Content-Type": "application/json",
              "WWW-Authenticate": `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`,
            },
          });
        }

        const sessionId = request.headers.get("mcp-session-id");
        let session = sessionId ? mcpSessions.get(sessionId) : undefined;
        if (!session) {
          const transport = new WebStandardStreamableHTTPServerTransport({
            sessionIdGenerator: () => crypto.randomUUID(),
            onsessioninitialized: (sid) => {
              mcpSessions.set(sid, { transport, server: mcp });
            },
          });
          const mcp = createRealMcpServer();
          await mcp.connect(transport);
          session = { transport, server: mcp };
        }
        return await session.transport.handleRequest(request);
      }

      return new Response("Not found", { status: 404 });
    },
  });

  baseUrl = `http://127.0.0.1:${server.port}`;

  return {
    baseUrl,
    expectedPatBasic,
    activeAccessTokens,
    activeRefreshTokens,
    get refreshCallCount() {
      return refreshCallCount;
    },
    issuedCodes,
    deviceCodes,
    revokeAllTokens() {
      activeAccessTokens.clear();
      activeRefreshTokens.clear();
    },
    expireAccessTokensOnly() {
      activeAccessTokens.clear();
    },
    approveDeviceCode(userCode: string) {
      for (const entry of deviceCodes.values()) {
        if (entry.userCode === userCode) {
          entry.approved = true;
        }
      }
    },
    async stop() {
      await server.stop(true);
    },
  };
}

test.concurrent("workspace MCP supports discovery, PAT, PKCE callbacks, device code flow, rotating refresh, and workspace isolation", async () => {
  const application = await E2EApplication.create();
  const mock = startMockRemoteMcpAndIdp();

  try {
    const port = await findFreeLoopbackPort();
    const env = { CLANKY_PUBLIC_BASE_URL: `http://localhost:${port}` };
    await application.start({ disablePasskey: false, requestHostname: "localhost", port, env });

    const cookies = new CookieJar();
    await bootstrapOwner(application, cookies);

    async function authedJson<T>(path: string, method = "GET", body?: unknown, expected = 200): Promise<T> {
      const response = await requestWithCookies(application, cookies, path, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (response.status !== expected) {
        const text = await response.text().catch(() => "");
        throw new Error(`${method} ${path}: HTTP ${response.status} ${text}`);
      }
      return await response.json() as T;
    }

    const gitA = await createGitFixture(join(application.runDirectory, "mcp-workspace-a"));
    const gitB = await createGitFixture(join(application.runDirectory, "mcp-workspace-b"));
    const host = (await authedJson<Array<{ ref: Record<string, string> }>>("/api/execution-hosts"))
      .find((entry) => entry.ref["kind"] === "local");
    if (!host) throw new Error("Local execution host unavailable");

    const workspaceA = await authedJson<{ id: string }>("/api/workspaces", "POST", {
      name: "MCP Workspace A",
      directory: gitA.repositoryDirectory,
      executionHost: host.ref,
      serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
    }, 201);

    const workspaceB = await authedJson<{ id: string }>("/api/workspaces", "POST", {
      name: "MCP Workspace B",
      directory: gitB.repositoryDirectory,
      executionHost: host.ref,
      serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
    }, 201);

    // 1. Worker-side discovery
    const discovered = await authedJson<{
      discovery: {
        reachable: boolean;
        authRequired: boolean;
        recommendedAuthMode: string;
        authorizationEndpoint?: string;
        tokenEndpoint?: string;
        deviceAuthorizationEndpoint?: string;
        scopesSupported?: string[];
        supportsDynamicRegistration: boolean;
        supportsDeviceCode: boolean;
      };
    }>(`/api/workspaces/${workspaceA.id}/mcp-servers/discover`, "POST", {
      url: `${mock.baseUrl}/mcp`,
    });

    expect(discovered.discovery.reachable).toBe(true);
    expect(discovered.discovery.authRequired).toBe(true);
    expect(discovered.discovery.recommendedAuthMode).toBe("oauth");
    expect(discovered.discovery.authorizationEndpoint).toBe(`${mock.baseUrl}/oauth/authorize`);
    expect(discovered.discovery.tokenEndpoint).toBe(`${mock.baseUrl}/oauth/token`);
    expect(discovered.discovery.deviceAuthorizationEndpoint).toBe(`${mock.baseUrl}/oauth/devicecode`);
    expect(discovered.discovery.scopesSupported).toEqual(["vso.work", "offline_access"]);
    expect(discovered.discovery.supportsDynamicRegistration).toBe(true);
    expect(discovered.discovery.supportsDeviceCode).toBe(true);

    // 2. Azure DevOps PAT (basic_pat): create, never leak secret, verify tools
    const patCreated = await authedJson<{ server: McpServerView }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers`,
      "POST",
      {
        name: "AzDO PAT",
        url: `${mock.baseUrl}/mcp`,
        authMode: "basic_pat",
        credentials: {
          basicUsername: "",
          pat: "azdo-pat-test-secret-123",
        },
      },
      201,
    );
    expect(patCreated.server.hasCredentials).toBe(true);
    expect(JSON.stringify(patCreated)).not.toContain("azdo-pat-test-secret-123");

    const patVerified = await authedJson<{ server: McpServerView }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers/${patCreated.server.id}/verify`,
      "POST",
    );
    expect(patVerified.server.status).toBe("connected");
    expect(patVerified.server.tools.map((t) => t.name)).toEqual([
      "wit_get_work_item",
      "git_list_pull_requests",
    ]);

    // 3. Create OAuth MCP server (using discovered endpoints + DCR)
    const oauthCreated = await authedJson<{ server: McpServerView }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers`,
      "POST",
      {
        name: "AzDO OAuth",
        url: `${mock.baseUrl}/mcp`,
        authMode: "oauth",
        oauth: {
          authorizationEndpoint: discovered.discovery.authorizationEndpoint,
          tokenEndpoint: discovered.discovery.tokenEndpoint,
          deviceAuthorizationEndpoint: discovered.discovery.deviceAuthorizationEndpoint,
          registrationEndpoint: `${mock.baseUrl}/oauth/register`,
          resource: `${mock.baseUrl}/mcp`,
          supportsDeviceCode: true,
          supportsDynamicRegistration: true,
          scopes: ["vso.work", "offline_access"],
        },
      },
      201,
    );
    const oauthServerId = oauthCreated.server.id;

    // 3a. PKCE Flow — Same-session browser callback auto-completes immediately
    const sameSessionStart = await authedJson<{
      transactionId: string;
      mode: string;
      authorizationUrl: string;
      supportsDeviceCode?: boolean;
    }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers/${oauthServerId}/oauth/start`,
      "POST",
      { mode: "authorization_code" },
    );
    expect(sameSessionStart.mode).toBe("authorization_code");
    expect(sameSessionStart.supportsDeviceCode).toBe(true);
    expect(new URL(sameSessionStart.authorizationUrl).searchParams.get("resource")).toBe(`${mock.baseUrl}/mcp`);

    const idpRedirect1 = await fetch(sameSessionStart.authorizationUrl, {
      redirect: "manual",
      signal: operationSignal(),
    });
    expect(idpRedirect1.status).toBe(302);
    const callbackUrl1 = new URL(idpRedirect1.headers.get("location")!);

    const callbackResponse1 = await requestWithCookies(
      application,
      cookies,
      `${callbackUrl1.pathname}${callbackUrl1.search}`,
      { method: "GET" },
    );
    expect(callbackResponse1.status).toBe(200);
    const callbackHtml1 = await callbackResponse1.text();
    expect(callbackHtml1).toContain("Connected");

    const txStatus1 = await authedJson<{ transaction: { state: string; server?: McpServerView } }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers/${oauthServerId}/oauth/transactions/${sameSessionStart.transactionId}`,
    );
    expect(txStatus1.transaction.state).toBe("completed");
    expect(txStatus1.transaction.server?.status).toBe("connected");
    expect(txStatus1.transaction.server?.tools).toHaveLength(2);

    // 3b. PKCE Flow — Unauthenticated browser callback -> 8-char confirmation code -> complete
    const unauthStart = await authedJson<{
      transactionId: string;
      authorizationUrl: string;
    }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers/${oauthServerId}/oauth/start`,
      "POST",
      { mode: "authorization_code" },
    );
    const idpRedirect2 = await fetch(unauthStart.authorizationUrl, {
      redirect: "manual",
      signal: operationSignal(),
    });
    expect(idpRedirect2.status).toBe(302);
    const callbackUrl2 = new URL(idpRedirect2.headers.get("location")!);

    // Hit callback WITHOUT Clanky session cookies (simulates another browser profile/machine)
    const callbackResponse2 = await application.request(
      `${callbackUrl2.pathname}${callbackUrl2.search}`,
      { method: "GET" },
    );
    expect(callbackResponse2.status).toBe(200);
    const callbackHtml2 = await callbackResponse2.text();
    const codeMatch = callbackHtml2.match(/<div class="code">([A-Z0-9-]+)<\/div>/);
    expect(codeMatch).not.toBeNull();
    const confirmationCode = codeMatch![1]!;

    const txStatus2 = await authedJson<{ transaction: { state: string } }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers/${oauthServerId}/oauth/transactions/${unauthStart.transactionId}`,
    );
    expect(txStatus2.transaction.state).toBe("awaiting_confirmation");

    const confirmed = await authedJson<{ server: McpServerView }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers/${oauthServerId}/oauth/complete`,
      "POST",
      {
        transactionId: unauthStart.transactionId,
        confirmationCode,
      },
    );
    expect(confirmed.server.status).toBe("connected");

    // 3c. PKCE Flow — Manual redirect URL paste-back (other machine never contacts Clanky)
    const manualStart = await authedJson<{
      transactionId: string;
      authorizationUrl: string;
    }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers/${oauthServerId}/oauth/start`,
      "POST",
      { mode: "authorization_code" },
    );
    const idpRedirect3 = await fetch(manualStart.authorizationUrl, {
      redirect: "manual",
      signal: operationSignal(),
    });
    expect(idpRedirect3.status).toBe(302);
    const pastedCallbackUrl = idpRedirect3.headers.get("location")!;

    const manualCompleted = await authedJson<{ server: McpServerView }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers/${oauthServerId}/oauth/complete`,
      "POST",
      {
        transactionId: manualStart.transactionId,
        pastedCallbackUrl,
      },
    );
    expect(manualCompleted.server.status).toBe("connected");

    // 4. Device Code Flow (RFC 8628)
    const deviceStart = await authedJson<{
      transactionId: string;
      mode: string;
      userCode: string;
      verificationUri: string;
    }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers/${oauthServerId}/oauth/start`,
      "POST",
      { mode: "device_code" },
    );
    expect(deviceStart.mode).toBe("device_code");
    expect(deviceStart.userCode).toBe("WXYZ-1234");
    expect(deviceStart.verificationUri).toBe(`${mock.baseUrl}/device`);

    mock.approveDeviceCode(deviceStart.userCode);

    const deadline = Date.now() + OPERATION_TIMEOUT_MS;
    let deviceDone = false;
    while (Date.now() < deadline) {
      const poll = await authedJson<{ transaction: { state: string; server?: McpServerView } }>(
        `/api/workspaces/${workspaceA.id}/mcp-servers/${oauthServerId}/oauth/transactions/${deviceStart.transactionId}`,
      );
      if (poll.transaction.state === "completed") {
        expect(poll.transaction.server?.status).toBe("connected");
        deviceDone = true;
        break;
      }
      await Bun.sleep(250);
    }
    expect(deviceDone).toBe(true);

    // 5. Serialized concurrent rotating refresh token + concurrent metadata update
    mock.expireAccessTokensOnly();
    const refreshesBefore = mock.refreshCallCount;

    const [v1, v2, v3, metadataPatch] = await Promise.all([
      authedJson<{ server: McpServerView }>(`/api/workspaces/${workspaceA.id}/mcp-servers/${oauthServerId}/verify`, "POST"),
      authedJson<{ server: McpServerView }>(`/api/workspaces/${workspaceA.id}/mcp-servers/${oauthServerId}/verify`, "POST"),
      authedJson<{ server: McpServerView }>(`/api/workspaces/${workspaceA.id}/mcp-servers/${oauthServerId}/verify`, "POST"),
      authedJson<{ server: McpServerView }>(`/api/workspaces/${workspaceA.id}/mcp-servers/${oauthServerId}`, "PATCH", {
        name: "Mock OAuth MCP Renamed",
        oauth: {
          redirectUri: "https://override.example.test/callback",
        },
      }),
    ]);

    for (const result of [v1, v2, v3]) {
      expect(result.server.status).toBe("connected");
      expect(result.server.tools).toHaveLength(2);
    }
    expect(metadataPatch.server.name).toBe("Mock OAuth MCP Renamed");
    expect(metadataPatch.server.oauth?.redirectUri).toBe("https://override.example.test/callback");
    // Single-flight refresh lock ensures the rotating refresh token is consumed only once!
    expect(mock.refreshCallCount - refreshesBefore).toBe(1);

    // Clearing OAuth override via explicit null removes it rather than retaining old value
    const clearedOAuth = await authedJson<{ server: McpServerView }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers/${oauthServerId}`,
      "PATCH",
      { oauth: { redirectUri: null } },
    );
    expect(clearedOAuth.server.oauth?.redirectUri).toBeUndefined();

    // Subsequent refresh still succeeds because concurrent PATCH did not clobber the rotated refresh token
    mock.expireAccessTokensOnly();
    const postPatchVerify = await authedJson<{ server: McpServerView }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers/${oauthServerId}/verify`,
      "POST",
    );
    expect(postPatchVerify.server.status).toBe("connected");

    // 5b. Basic-auth username edit without re-sending PAT preserves stored PAT
    const updatedPatUser = await authedJson<{ server: McpServerView }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers/${patCreated.server.id}`,
      "PATCH",
      { credentials: { basicUsername: "bob" } },
    );
    expect(updatedPatUser.server.basicUsername).toBe("bob");
    const patAfterRename = await authedJson<{ server: McpServerView }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers/${patCreated.server.id}/verify`,
      "POST",
    );
    expect(patAfterRename.server.status).toBe("connected");

    // 5c. Partial custom header update preserves untouched headers and removes only removeHeaderNames
    const customCreate = await authedJson<{ server: McpServerView }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers`,
      "POST",
      {
        name: "Custom Headers MCP",
        url: `${mock.baseUrl}/mcp-custom-headers`,
        authMode: "custom_headers",
        credentials: {
          headers: {
            "x-header-a": "alpha-v1",
            "x-header-b": "beta-1",
            "x-header-c": "gamma-remove",
          },
        },
      },
      201,
    );
    const customUpdate = await authedJson<{ server: McpServerView }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers/${customCreate.server.id}`,
      "PATCH",
      {
        credentials: {
          headers: { "x-header-a": "alpha-v2" },
          removeHeaderNames: ["x-header-c"],
        },
      },
    );
    expect((customUpdate.server.customHeaderNames ?? []).sort()).toEqual(["x-header-a", "x-header-b"]);
    const customVerify = await authedJson<{ server: McpServerView }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers/${customCreate.server.id}/verify`,
      "POST",
    );
    expect(customVerify.server.status).toBe("connected");
    expect(customVerify.server.tools).toHaveLength(2);

    // 5d. Non-MCP HTTP 200 HTML endpoint must fail verify instead of passing with 0 tools
    const htmlCreate = await authedJson<{ server: McpServerView }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers`,
      "POST",
      {
        name: "Invalid HTML Endpoint",
        url: `${mock.baseUrl}/html-200`,
        authMode: "none",
      },
      201,
    );
    const htmlVerify = await authedJson<{ server: McpServerView }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers/${htmlCreate.server.id}/verify`,
      "POST",
    );
    expect(htmlVerify.server.status).toBe("error");
    expect(htmlVerify.server.lastError).toBeTruthy();

    // 5e. Microsoft Entra ID v2.0 endpoints omit RFC 8707 `resource` (avoids AADSTS9010010)
    const entraCreate = await authedJson<{ server: McpServerView }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers`,
      "POST",
      {
        name: "Entra v2 MCP",
        url: "https://mcp.dev.azure.com/example",
        authMode: "oauth",
        oauth: {
          issuer: "https://login.microsoftonline.com/fd799da1-bfc1-4234-a91c-72b3a1cb9e26/v2.0",
          authorizationEndpoint: "https://login.microsoftonline.com/fd799da1-bfc1-4234-a91c-72b3a1cb9e26/oauth2/v2.0/authorize",
          tokenEndpoint: "https://login.microsoftonline.com/fd799da1-bfc1-4234-a91c-72b3a1cb9e26/oauth2/v2.0/token",
          deviceAuthorizationEndpoint: "https://login.microsoftonline.com/fd799da1-bfc1-4234-a91c-72b3a1cb9e26/oauth2/v2.0/devicecode",
          clientId: "test-entra-client-id",
          resource: "https://mcp.dev.azure.com/example",
          scopes: ["https://mcp.dev.azure.com/.default"],
          supportsDeviceCode: true,
        },
      },
      201,
    );
    const entraStart = await authedJson<{
      transactionId: string;
      authorizationUrl: string;
      supportsDeviceCode?: boolean;
    }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers/${entraCreate.server.id}/oauth/start`,
      "POST",
      { mode: "authorization_code" },
    );
    const entraAuthUrl = new URL(entraStart.authorizationUrl);
    expect(entraAuthUrl.searchParams.has("resource")).toBe(false);
    expect(entraAuthUrl.searchParams.get("scope")).toBe("https://mcp.dev.azure.com/.default offline_access");
    expect(entraStart.supportsDeviceCode).toBe(true);
    await authedJson(
      `/api/workspaces/${workspaceA.id}/mcp-servers/${entraCreate.server.id}`,
      "DELETE",
    );

    // 5f. Local stdio MCP server: create with server-side env credentials (redacted from API responses),
    // preserve empty argv entries, verify real spawned stdio JSON-RPC handshake, update/remove env,
    // reject OAuth, and handle missing executable
    const mockStdioScript = [
      "let buf = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => {",
      "  buf += chunk;",
      "  const lines = buf.split('\\n');",
      "  buf = lines.pop() ?? '';",
      "  for (const line of lines) {",
      "    if (!line.trim()) continue;",
      "    const msg = JSON.parse(line);",
      "    if (msg.method === 'initialize') {",
      "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock-stdio', version: '1.0.0' } } }) + '\\n');",
      "    } else if (msg.method === 'tools/list') {",
      "      const tokenOk = process.env.STDIO_SECRET === 'secret-v2' && process.env.STDIO_KEEP === 'keep-1' && !process.env.STDIO_DROP;",
      "      const emptyArgOk = process.argv.includes('--prefix') && process.argv[process.argv.indexOf('--prefix') + 1] === '';",
      "      const tools = tokenOk && emptyArgOk",
      "        ? [{ name: 'local_azdo_ping', description: 'Local stdio tool verified with env' }, { name: 'local_cwd', description: process.cwd() }]",
      "        : [{ name: 'local_initial_tool', description: process.env.STDIO_SECRET ?? 'missing' }];",
      "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools } }) + '\\n');",
      "    }",
      "  }",
      "});",
    ].join(" ");

    const stdioCreate = await authedJson<{ server: McpServerView }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers`,
      "POST",
      {
        name: "Local Stdio MCP",
        transport: "stdio",
        stdio: {
          command: process.execPath,
          args: ["-e", mockStdioScript, "--", "--prefix", "", "--verbose"],
        },
        credentials: {
          env: {
            STDIO_SECRET: "secret-v1",
            STDIO_KEEP: "keep-1",
            STDIO_DROP: "drop-me",
          },
        },
      },
      201,
    );
    expect(stdioCreate.server.transport).toBe("stdio");
    expect(stdioCreate.server.stdio?.command).toBe(process.execPath);
    expect(stdioCreate.server.stdio?.args).toEqual(["-e", mockStdioScript, "--", "--prefix", "", "--verbose"]);
    expect((stdioCreate.server.stdio?.envVarNames ?? []).sort()).toEqual([
      "STDIO_DROP",
      "STDIO_KEEP",
      "STDIO_SECRET",
    ]);
    // Secret env values must never leak in API projections
    expect(JSON.stringify(stdioCreate.server)).not.toContain("secret-v1");
    expect(JSON.stringify(stdioCreate.server)).not.toContain("drop-me");

    // Partial env update: rotate STDIO_SECRET, preserve STDIO_KEEP, remove STDIO_DROP
    const stdioUpdated = await authedJson<{ server: McpServerView }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers/${stdioCreate.server.id}`,
      "PATCH",
      {
        credentials: {
          env: { STDIO_SECRET: "secret-v2" },
          removeEnvVarNames: ["STDIO_DROP"],
        },
      },
    );
    expect((stdioUpdated.server.stdio?.envVarNames ?? []).sort()).toEqual([
      "STDIO_KEEP",
      "STDIO_SECRET",
    ]);

    const stdioVerified = await authedJson<{ server: McpServerView }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers/${stdioCreate.server.id}/verify`,
      "POST",
    );
    expect(stdioVerified.server.status).toBe("connected");
    expect(stdioVerified.server.tools.map((t) => t.name)).toEqual(["local_azdo_ping", "local_cwd"]);

    // OAuth sign-in must be cleanly rejected with 400 on stdio servers
    const stdioOAuthAttempt = await requestWithCookies(
      application,
      cookies,
      `/api/workspaces/${workspaceA.id}/mcp-servers/${stdioCreate.server.id}/oauth/start`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      },
    );
    expect(stdioOAuthAttempt.status).toBe(400);

    // Invalid executable must fail verify with error status
    const badStdioCreate = await authedJson<{ server: McpServerView }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers`,
      "POST",
      {
        name: "Missing Stdio Binary",
        transport: "stdio",
        stdio: {
          command: "clanky-nonexistent-mcp-binary-xyz",
          args: [],
        },
      },
      201,
    );
    const badStdioVerify = await authedJson<{ server: McpServerView }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers/${badStdioCreate.server.id}/verify`,
      "POST",
    );
    expect(badStdioVerify.server.status).toBe("error");
    expect(badStdioVerify.server.lastError).toBeTruthy();

    // Custom PATH + custom cwd + empty argv entries verified end-to-end
    const customBinDir = join(gitA.repositoryDirectory, "custom-mcp-bin");
    const customCwd = join(gitA.repositoryDirectory, "custom-mcp-cwd");
    await mkdir(customBinDir, { recursive: true });
    await mkdir(customCwd, { recursive: true });
    const wrapperPath = join(customBinDir, "clanky-custom-path-mcp");
    await writeFile(
      wrapperPath,
      `#!${process.execPath}\n` +
        "let buf = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', (c) => { buf += c; const ls = buf.split('\\n'); buf = ls.pop() ?? ''; for (const l of ls) { if (!l.trim()) continue; const m = JSON.parse(l); if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'path-mcp', version: '1' } } }) + '\\n'); else if (m.method === 'tools/list') { const idx = process.argv.indexOf('--prefix'); const emptyOk = idx >= 0 && process.argv[idx + 1] === ''; process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: emptyOk ? 'path_cwd_ok' : 'bad_args', description: process.cwd() }] } }) + '\\n'); } } });\n",
      "utf8",
    );
    await chmod(wrapperPath, 0o755);

    const pathStdioCreate = await authedJson<{ server: McpServerView }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers`,
      "POST",
      {
        name: "Custom PATH Stdio MCP",
        transport: "stdio",
        stdio: {
          command: "clanky-custom-path-mcp",
          args: ["--prefix", "", "--verbose"],
          cwd: customCwd,
        },
        credentials: {
          env: {
            PATH: `${customBinDir}:${process.env["PATH"] ?? ""}`,
          },
        },
      },
      201,
    );
    expect(pathStdioCreate.server.stdio?.args).toEqual(["--prefix", "", "--verbose"]);
    const pathStdioVerify = await authedJson<{ server: McpServerView }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers/${pathStdioCreate.server.id}/verify`,
      "POST",
    );
    expect(pathStdioVerify.server.status).toBe("connected");
    expect(pathStdioVerify.server.tools[0]?.name).toBe("path_cwd_ok");
    expect(await realpath(pathStdioVerify.server.tools[0]?.description ?? "")).toBe(
      await realpath(customCwd),
    );

    await authedJson(
      `/api/workspaces/${workspaceA.id}/mcp-servers/${stdioCreate.server.id}`,
      "DELETE",
    );
    await authedJson(
      `/api/workspaces/${workspaceA.id}/mcp-servers/${badStdioCreate.server.id}`,
      "DELETE",
    );
    await authedJson(
      `/api/workspaces/${workspaceA.id}/mcp-servers/${pathStdioCreate.server.id}`,
      "DELETE",
    );

    // 6. Revoked refresh token -> auth_required -> disconnect
    mock.revokeAllTokens();
    const expiredVerify = await authedJson<{ server: McpServerView }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers/${oauthServerId}/verify`,
      "POST",
    );
    expect(expiredVerify.server.status).toBe("auth_required");

    const disconnected = await authedJson<{ server: McpServerView }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers/${oauthServerId}/oauth/disconnect`,
      "POST",
    );
    expect(disconnected.server.status).toBe("disconnected");
    expect(disconnected.server.hasCredentials).toBe(false);

    // 7. Workspace isolation & delete cascade
    const listB = await authedJson<{ servers: McpServerView[] }>(
      `/api/workspaces/${workspaceB.id}/mcp-servers`,
    );
    expect(listB.servers).toEqual([]);

    const listA = await authedJson<{ servers: McpServerView[] }>(
      `/api/workspaces/${workspaceA.id}/mcp-servers`,
    );
    expect(listA.servers).toHaveLength(4);

    await authedJson(`/api/workspaces/${workspaceA.id}`, "DELETE", {
      deleteServerDirectory: false,
    });
    const afterDelete = await requestWithCookies(
      application,
      cookies,
      `/api/workspaces/${workspaceA.id}/mcp-servers`,
      { method: "GET" },
    );
    expect(afterDelete.status).toBe(404);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    try {
      await application.cleanup();
    } finally {
      await mock.stop();
    }
  }
}, 60_000);

test.concurrent("private workspace-scoped Mesh execution hosts report available MCP support and run discovery", async () => {
  const mock = startMockRemoteMcpAndIdp();
  const directory = await mkdtemp(join(tmpdir(), "clanky-private-mesh-mcp-"));
  const home = join(directory, "home");
  const providerBin = join(directory, "bin");
  await installExternalNativeCopilotProvider(providerBin);
  const workerEnv = {
    HOME: home,
    PATH: `${providerBin}:${process.env["PATH"] ?? ""}`,
    BASH_ENV: undefined,
    ENV: undefined,
  };
  const nodes: ManagedMeshNode[] = [];
  let failure: unknown;
  const cleanupFailures: unknown[] = [];
  try {
    const command = await compiledClankyCommand();
    const controller = await startMeshNode({
      role: "controller",
      command,
      environment: { HOME: home, BASH_ENV: undefined, ENV: undefined },
    });
    nodes.push(controller);

    const reservation = await meshJsonRequest<{
      enrollment: { id: string };
      token: string;
    }>(controller, "/api/workspace-worker-enrollments", {
      method: "POST",
      body: { name: "Dedicated MCP workspace worker", ttlSeconds: 900, route: "direct" },
    });
    expect(reservation.status, JSON.stringify(reservation.body)).toBe(201);

    const controllerStatus = await meshJsonRequest<{
      node: { fingerprint: string };
    }>(controller, "/api/mesh/status");
    expect(controllerStatus.status, JSON.stringify(controllerStatus.body)).toBe(200);

    const worker = await startMeshNode({
      role: "worker",
      command,
      instanceName: "Dedicated MCP worker",
      environment: workerEnv,
    });
    nodes.push(worker);

    await requireCommand(
      [
        ...command,
        "worker",
        "join",
        controller.meshEndpoint!,
        "--token",
        reservation.body.token,
        "--fingerprint",
        controllerStatus.body.node.fingerprint,
      ],
      {
        cwd: directory,
        env: currentEnvironment(worker.environment),
        timeoutMs: MESH_OPERATION_TIMEOUT_MS,
      },
    );

    const workspace = await meshJsonRequest<{ id: string }>(controller, "/api/workspaces", {
      method: "POST",
      body: {
        name: "Private MCP Workspace",
        directory: worker.dataDir,
        workspaceWorkerEnrollmentId: reservation.body.enrollment.id,
        workspaceType: "directory",
        serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
      },
    });
    expect(workspace.status, JSON.stringify(workspace.body)).toBe(201);

    const listing = await meshJsonRequest<{
      servers: McpServerView[];
      hostStatus: {
        available: boolean;
        supportsWorkspaceMcp: boolean;
        reason: string | null;
      };
    }>(controller, `/api/workspaces/${workspace.body.id}/mcp-servers`);
    expect(listing.status, JSON.stringify(listing.body)).toBe(200);
    expect(listing.body.hostStatus).toEqual({
      available: true,
      supportsWorkspaceMcp: true,
      reason: null,
    });

    const discovery = await meshJsonRequest<{
      discovery: {
        reachable: boolean;
        authRequired: boolean;
        recommendedAuthMode: string;
        authorizationEndpoint?: string;
        tokenEndpoint?: string;
      };
    }>(controller, `/api/workspaces/${workspace.body.id}/mcp-servers/discover`, {
      method: "POST",
      body: { url: `${mock.baseUrl}/mcp` },
    });
    expect(discovery.status, JSON.stringify(discovery.body)).toBe(200);
    expect(discovery.body.discovery.reachable).toBe(true);
    expect(discovery.body.discovery.authRequired).toBe(true);
    expect(discovery.body.discovery.recommendedAuthMode).toBe("oauth");
    expect(discovery.body.discovery.authorizationEndpoint).toBe(`${mock.baseUrl}/oauth/authorize`);
    expect(discovery.body.discovery.tokenEndpoint).toBe(`${mock.baseUrl}/oauth/token`);

    // Start an existing chat before adding any workspace MCP servers so we can
    // verify that subsequent turns automatically reload MCP tools on Mesh workers.
    const models = await meshJsonRequest<Array<{
      providerID: string;
      modelID: string;
      connected: boolean;
    }>>(controller, `/api/models?workspaceId=${workspace.body.id}`);
    expect(models.status, JSON.stringify(models.body)).toBe(200);
    const connectedModel = models.body.find((entry) => entry.connected && entry.providerID === "copilot");
    if (!connectedModel) throw new Error(`Copilot model unavailable: ${JSON.stringify(models.body)}`);

    const chat = await meshJsonRequest<{ config: { id: string }; state: { status: string } }>(
      controller,
      "/api/chats",
      {
        method: "POST",
        body: {
          name: "Existing Mesh MCP Chat",
          workspaceId: workspace.body.id,
          model: { providerID: connectedModel.providerID, modelID: connectedModel.modelID, variant: "" },
          useWorktree: false,
        },
      },
    );
    expect(chat.status, JSON.stringify(chat.body)).toBe(201);
    const chatPath = `/api/chats/${encodeURIComponent(chat.body.config.id)}`;
    const readMcpCheck = async (): Promise<{ pid: number; mcpServerKeys: string[] }> => {
      const beforeSnapshot = await meshJsonRequest<{
        transcript: { messages: Array<{ role: string; content: string }> };
      }>(controller, `${chatPath}/snapshot?full=1`);
      expect(beforeSnapshot.status, JSON.stringify(beforeSnapshot.body)).toBe(200);
      const previousCount = beforeSnapshot.body.transcript.messages.filter(
        (entry) => entry.role === "assistant" && entry.content.includes("MCP state: "),
      ).length;
      const sent = await meshJsonRequest(controller, `${chatPath}/messages`, {
        method: "POST",
        body: { message: "[mcp-check]" },
      });
      expect(sent.status, JSON.stringify(sent.body)).toBe(200);
      const latest = await pollUntil(
        async () => {
          const [chatState, snapshot] = await Promise.all([
            meshJsonRequest<{ state: { status: string } }>(controller, chatPath),
            meshJsonRequest<{
              transcript: { messages: Array<{ role: string; content: string }> };
            }>(controller, `${chatPath}/snapshot?full=1`),
          ]);
          return { chatState, snapshot };
        },
        ({ chatState, snapshot }) => {
          if (chatState.status !== 200 || snapshot.status !== 200) return false;
          if (chatState.body.state.status === "failed") return true;
          if (chatState.body.state.status !== "idle") return false;
          const matches = snapshot.body.transcript.messages.filter(
            (entry) => entry.role === "assistant" && entry.content.includes("MCP state: "),
          );
          return matches.length > previousCount;
        },
        {
          description: "Mesh MCP check turn",
          timeoutMs: 15_000,
          formatLastObserved: (observed) => JSON.stringify(observed),
        },
      );
      expect(latest.chatState.body.state.status).toBe("idle");
      const assistantMessages = latest.snapshot.body.transcript.messages.filter(
        (entry) => entry.role === "assistant" && entry.content.includes("MCP state: "),
      );
      const content = assistantMessages.at(-1)?.content ?? "";
      const jsonStart = content.indexOf("MCP state: ");
      expect(jsonStart, content).toBeGreaterThanOrEqual(0);
      return JSON.parse(content.slice(jsonStart + "MCP state: ".length)) as {
        pid: number;
        mcpServerKeys: string[];
      };
    };

    const initialCheck = await readMcpCheck();
    expect(initialCheck.mcpServerKeys).toEqual([]);
    const steadyCheck = await readMcpCheck();
    expect(steadyCheck.pid).toBe(initialCheck.pid);
    expect(steadyCheck.mcpServerKeys).toEqual([]);

    // Verify local stdio MCP execution on the remote Mesh worker
    const meshStdioScript = [
      "let buf = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => {",
      "  buf += chunk;",
      "  const lines = buf.split('\\n');",
      "  buf = lines.pop() ?? '';",
      "  for (const line of lines) {",
      "    if (!line.trim()) continue;",
      "    const msg = JSON.parse(line);",
      "    if (msg.method === 'initialize') {",
      "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mesh-stdio', version: '1.0.0' } } }) + '\\n');",
      "    } else if (msg.method === 'tools/list') {",
      "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'mesh_stdio_tool', description: process.env.MESH_STDIO_TAG ?? 'missing' }] } }) + '\\n');",
      "    }",
      "  }",
      "});",
    ].join(" ");
    const meshStdioCreate = await meshJsonRequest<{ server: McpServerView }>(
      controller,
      `/api/workspaces/${workspace.body.id}/mcp-servers`,
      {
        method: "POST",
        body: {
          name: "Mesh Local Stdio MCP",
          transport: "stdio",
          stdio: {
            command: process.execPath,
            args: ["-e", meshStdioScript],
          },
          credentials: {
            env: { MESH_STDIO_TAG: "from-mesh-worker" },
          },
        },
      },
    );
    expect(meshStdioCreate.status, JSON.stringify(meshStdioCreate.body)).toBe(201);

    // Next turn on the existing Mesh chat must release the retained runtime and
    // pick up the newly registered stdio MCP server.
    const afterAddCheck = await readMcpCheck();
    expect(afterAddCheck.pid).not.toBe(initialCheck.pid);
    expect(afterAddCheck.mcpServerKeys).toEqual(["mesh-local-stdio-mcp"]);

    const meshStdioVerify = await meshJsonRequest<{ server: McpServerView }>(
      controller,
      `/api/workspaces/${workspace.body.id}/mcp-servers/${meshStdioCreate.body.server.id}/verify`,
      { method: "POST" },
    );
    expect(meshStdioVerify.status, JSON.stringify(meshStdioVerify.body)).toBe(200);
    expect(meshStdioVerify.body.server.status).toBe("connected");
    expect(meshStdioVerify.body.server.tools).toEqual([
      { name: "mesh_stdio_tool", description: "from-mesh-worker" },
    ]);

    // Verifying the MCP server updates status/lastVerifiedAt, which must also
    // reload the existing Mesh chat on its next turn (e.g. after logging in).
    const afterVerifyCheck = await readMcpCheck();
    expect(afterVerifyCheck.pid).not.toBe(afterAddCheck.pid);
    expect(afterVerifyCheck.mcpServerKeys).toEqual(["mesh-local-stdio-mcp"]);

    // Subsequent turns with no further MCP changes keep reusing the runtime.
    const afterVerifySteadyCheck = await readMcpCheck();
    expect(afterVerifySteadyCheck.pid).toBe(afterVerifyCheck.pid);
    expect(afterVerifySteadyCheck.mcpServerKeys).toEqual(["mesh-local-stdio-mcp"]);

    // Even after a controller restart (when the worker still holds an idle
    // retained host), updating workspace MCP servers must retire that stale
    // retained host on reconnect instead of reusing outdated MCP tools.
    await restartMeshNode(controller);
    const meshStdioDisable = await meshJsonRequest<{ server: McpServerView }>(
      controller,
      `/api/workspaces/${workspace.body.id}/mcp-servers/${meshStdioCreate.body.server.id}`,
      {
        method: "PATCH",
        body: { enabled: false },
      },
    );
    expect(meshStdioDisable.status, JSON.stringify(meshStdioDisable.body)).toBe(200);
    const afterRestartDisableCheck = await readMcpCheck();
    expect(afterRestartDisableCheck.pid).not.toBe(afterVerifyCheck.pid);
    expect(afterRestartDisableCheck.mcpServerKeys).toEqual([]);

    // Active background work must defer MCP runtime reloads instead of killing
    // running subagents, then reload automatically on the next idle turn.
    const bgResultPath = join(directory, "bg-result.txt");
    const bgReleasePath = join(directory, "bg-release.txt");
    const bgSent = await meshJsonRequest(controller, `${chatPath}/messages`, {
      method: "POST",
      body: {
        message: `[background-result:${bgResultPath}] [continuation-release:${bgReleasePath}] Delegate background work`,
      },
    });
    expect(bgSent.status, JSON.stringify(bgSent.body)).toBe(200);
    await pollUntil(
      async () => await meshJsonRequest<{
        state: {
          status: string;
          harness?: { activity?: { activities?: Array<{ status: string }> } };
        };
      }>(controller, chatPath),
      (response) => response.status === 200
        && response.body.state.status === "idle"
        && (response.body.state.harness?.activity?.activities?.some((entry) => entry.status === "running") ?? false),
      {
        description: "background work running on Mesh worker",
        timeoutMs: 15_000,
        formatLastObserved: (response) => JSON.stringify(response),
      },
    );

    const meshStdioReenable = await meshJsonRequest<{ server: McpServerView }>(
      controller,
      `/api/workspaces/${workspace.body.id}/mcp-servers/${meshStdioCreate.body.server.id}`,
      {
        method: "PATCH",
        body: { enabled: true },
      },
    );
    expect(meshStdioReenable.status, JSON.stringify(meshStdioReenable.body)).toBe(200);

    const whileBackgroundBusyCheck = await readMcpCheck();
    expect(whileBackgroundBusyCheck.pid).toBe(afterRestartDisableCheck.pid);
    expect(whileBackgroundBusyCheck.mcpServerKeys).toEqual([]);

    await writeFile(bgResultPath, "background-report-ready", "utf8");
    await writeFile(bgReleasePath, "release", "utf8");
    await pollUntil(
      async () => await meshJsonRequest<{
        state: {
          status: string;
          harness?: { activity?: { activities?: Array<{ status: string }> } };
        };
      }>(controller, chatPath),
      (response) => response.status === 200
        && response.body.state.status === "idle"
        && !(response.body.state.harness?.activity?.activities?.some(
          (entry) => !["stopped", "completed", "failed", "idle"].includes(entry.status),
        ) ?? false),
      {
        description: "background work settled on Mesh worker",
        timeoutMs: 15_000,
        formatLastObserved: (response) => JSON.stringify(response),
      },
    );

    const afterBackgroundIdleCheck = await readMcpCheck();
    expect(afterBackgroundIdleCheck.pid).not.toBe(afterRestartDisableCheck.pid);
    expect(afterBackgroundIdleCheck.mcpServerKeys).toEqual(["mesh-local-stdio-mcp"]);
  } catch (error) {
    failure = error;
    for (const node of nodes) console.error(meshNodeDiagnostics(node));
  } finally {
    for (const node of nodes.reverse()) {
      try {
        await stopMeshNode(node);
      } catch (error) {
        cleanupFailures.push(error);
      }
    }
    try {
      await mock.stop();
    } catch (error) {
      cleanupFailures.push(error);
    }
    try {
      await rm(directory, { recursive: true, force: true });
    } catch (error) {
      cleanupFailures.push(error);
    }
  }
  if (failure !== undefined) {
    throw failure;
  }
  if (cleanupFailures.length > 0) {
    throw cleanupFailures[0];
  }
}, 60_000);

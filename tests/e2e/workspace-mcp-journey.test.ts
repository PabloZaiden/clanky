import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { z } from "zod";
import { E2EApplication } from "./support/application";
import {
  compiledClankyCommand,
  meshJsonRequest,
  meshNodeDiagnostics,
  startMeshNode,
  stopMeshNode,
  type ManagedMeshNode,
} from "./support/mesh-cluster";
import { bootstrapOwner, CookieJar, requestWithCookies } from "./support/passkey";
import { pollUntil } from "./support/polling";
import { currentEnvironment, findFreeLoopbackPort, requireCommand } from "./support/process";
import { installExternalNativeCopilotProvider } from "./support/provider";
import { LIFECYCLE_TIMEOUT_MS, MESH_OPERATION_TIMEOUT_MS, OPERATION_TIMEOUT_MS, operationSignal } from "./support/timeouts";

interface McpServerView {
  id: string;
  hasCredentials: boolean;
  status: string;
  tools: Array<{ name: string; description?: string }>;
}

interface Discovery {
  reachable: boolean;
  authRequired: boolean;
  recommendedAuthMode: string;
  issuer?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  deviceAuthorizationEndpoint?: string;
  registrationEndpoint?: string;
  resource?: string;
  scopesSupported?: string[];
  supportsDynamicRegistration: boolean;
  supportsDeviceCode: boolean;
}

const PAT = "azdo-pat-test-secret-123";

function startMockRemoteMcpAndIdp() {
  const expectedPatBasic = `Basic ${Buffer.from(`:${PAT}`).toString("base64")}`;
  const activeAccessTokens = new Set<string>();
  const activeRefreshTokens = new Set<string>();
  const issuedCodes = new Map<string, { codeChallenge: string; redirectUri: string }>();
  const deviceCodes = new Map<string, { userCode: string; approved: boolean }>();
  const mcpSessions = new Map<string, WebStandardStreamableHTTPServerTransport>();

  function issueTokenPair() {
    const accessToken = crypto.randomUUID();
    const refreshToken = crypto.randomUUID();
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
          scopes_supported: ["openid", "offline_access"],
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:device_code"],
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (url.pathname === "/oauth/register" && request.method === "POST") {
        return Response.json({ client_id: "dynamic-client-id-1", token_endpoint_auth_method: "none" }, { status: 201 });
      }
      if (url.pathname === "/oauth/authorize" && request.method === "GET") {
        const redirectUri = url.searchParams.get("redirect_uri") ?? "";
        const codeChallenge = url.searchParams.get("code_challenge") ?? "";
        const code = crypto.randomUUID();
        issuedCodes.set(code, { codeChallenge, redirectUri });
        const target = new URL(redirectUri);
        target.searchParams.set("code", code);
        target.searchParams.set("state", url.searchParams.get("state") ?? "");
        return Response.redirect(target.toString(), 302);
      }
      if (url.pathname === "/oauth/devicecode" && request.method === "POST") {
        const deviceCode = crypto.randomUUID();
        const userCode = "WXYZ-1234";
        deviceCodes.set(deviceCode, { userCode, approved: false });
        return Response.json({
          device_code: deviceCode,
          user_code: userCode,
          verification_uri: `${baseUrl}/device`,
          verification_uri_complete: `${baseUrl}/device?user_code=${userCode}`,
          expires_in: 600,
          interval: 1,
        });
      }
      if (url.pathname === "/device" && request.method === "POST") {
        const userCode = new URLSearchParams(await request.text()).get("user_code");
        const device = [...deviceCodes.values()].find((entry) => entry.userCode === userCode);
        if (!device) return new Response(null, { status: 400 });
        device.approved = true;
        return new Response(null, { status: 204 });
      }
      if (url.pathname === "/oauth/token" && request.method === "POST") {
        const body = new URLSearchParams(await request.text());
        const grantType = body.get("grant_type");
        if (grantType === "authorization_code") {
          const code = body.get("code") ?? "";
          const record = issuedCodes.get(code);
          const challenge = createHash("sha256").update(body.get("code_verifier") ?? "").digest("base64url");
          if (!record || record.redirectUri !== body.get("redirect_uri") || challenge !== record.codeChallenge) {
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
          issuedCodes.delete(code);
          return Response.json(issueTokenPair());
        }
        if (grantType === "urn:ietf:params:oauth:grant-type:device_code") {
          const deviceCode = body.get("device_code") ?? "";
          const entry = deviceCodes.get(deviceCode);
          if (!entry) return Response.json({ error: "expired_token" }, { status: 400 });
          if (!entry.approved) return Response.json({ error: "authorization_pending" }, { status: 400 });
          deviceCodes.delete(deviceCode);
          return Response.json(issueTokenPair());
        }
        if (grantType === "refresh_token") {
          if (!activeRefreshTokens.delete(body.get("refresh_token") ?? "")) {
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
          return Response.json(issueTokenPair());
        }
        return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
      }
      if (url.pathname === "/mcp") {
        const authorization = request.headers.get("authorization") ?? "";
        const bearer = authorization.match(/^Bearer\s+(.+)$/i)?.[1];
        if (authorization !== expectedPatBasic && (!bearer || !activeAccessTokens.has(bearer))) {
          return Response.json({ error: "unauthorized" }, {
            status: 401,
            headers: { "WWW-Authenticate": `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"` },
          });
        }
        const session = mcpSessions.get(request.headers.get("mcp-session-id") ?? "");
        if (session) return await session.handleRequest(request);
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          onsessioninitialized: (sid) => { mcpSessions.set(sid, transport); },
        });
        const mcp = new McpServer({ name: "real-azdo-mcp", version: "1.0.0" });
        mcp.registerTool("wit_get_work_item", {
          description: "Fetch an Azure DevOps work item",
          inputSchema: { id: z.number().int().positive() },
        }, async ({ id }) => ({
          content: [{ type: "text", text: JSON.stringify({ id, state: "Active" }) }],
        }));
        await mcp.connect(transport);
        return await transport.handleRequest(request);
      }
      return new Response("Not found", { status: 404 });
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
  return {
    baseUrl,
    expireAccessTokens() { activeAccessTokens.clear(); },
    stop() { return server.stop(true); },
  };
}

async function installStdioServer(bin: string, command: string) {
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, command), `#!${process.execPath}
const lines = require("node:readline").createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const { method, id } = JSON.parse(line);
  const send = (result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  if (method === "initialize") {
    send({ protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "stdio", version: "1" } });
  } else if (method === "tools/list") {
    const prefix = process.argv.indexOf("--prefix");
    const ready = prefix >= 0 && process.argv[prefix + 1] === ""
      && process.env.STDIO_SECRET === "secret-v2" && process.env.STDIO_KEEP === "keep-1" && !process.env.STDIO_DROP;
    send({ tools: ready ? [{ name: "workspace_ping", description: process.cwd() }] : [] });
  }
});
`, { mode: 0o700 });
}

test.concurrent("a workspace connects HTTP and stdio MCP tools and renews OAuth access", async () => {
  const application = await E2EApplication.create();
  const mock = startMockRemoteMcpAndIdp();
  try {
    const port = await findFreeLoopbackPort();
    const env = { CLANKY_PUBLIC_BASE_URL: `http://localhost:${port}` };
    await application.start({ disablePasskey: false, requestHostname: "localhost", port, env });
    const cookies = new CookieJar();
    await bootstrapOwner(application, cookies);

    async function authedJson<T>(path: string, method = "GET", body?: unknown, expected = 200, signal?: AbortSignal): Promise<T> {
      const response = await requestWithCookies(application, cookies, path, {
        method, signal, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (response.status !== expected) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`${method} ${new URL(path, application.baseUrl).pathname} returned HTTP ${response.status}, expected ${expected}`);
      }
      return await response.json() as T;
    }

    const host = (await authedJson<Array<{ ref: Record<string, string> }>>("/api/execution-hosts"))
      .find((entry) => entry.ref["kind"] === "local");
    if (!host) throw new Error("Local execution host unavailable");
    const createWorkspace = async (name: string) => {
      const directory = join(application.runDirectory, name);
      await mkdir(directory);
      const { id } = await authedJson<{ id: string }>("/api/workspaces", "POST", {
        name, directory, executionHost: host.ref, workspaceType: "directory", allowWorktrees: false,
        serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
      }, 201);
      return { directory, servers: `/api/workspaces/${id}/mcp-servers` };
    };
    const workspace = await createWorkspace("MCP Workspace A");
    const other = await createWorkspace("MCP Workspace B");
    const servers = workspace.servers;
    const url = `${mock.baseUrl}/mcp`;
    const { discovery } = await authedJson<{ discovery: Discovery }>(`${servers}/discover`, "POST", { url });
    expect(discovery).toMatchObject({
      reachable: true, authRequired: true, recommendedAuthMode: "oauth",
      supportsDynamicRegistration: true, supportsDeviceCode: true,
    });

    const { server: pat } = await authedJson<{ server: McpServerView }>(servers, "POST", {
      name: "AzDO PAT", url, authMode: "basic_pat", credentials: { basicUsername: "", pat: PAT },
    }, 201);
    expect(pat.hasCredentials).toBe(true);
    expect(JSON.stringify(pat).includes(PAT)).toBe(false);
    const verify = async (id: string) =>
      (await authedJson<{ server: McpServerView }>(`${servers}/${id}/verify`, "POST")).server;
    const verified = await verify(pat.id);
    expect(verified.status).toBe("connected");
    expect(verified.tools.map((tool) => tool.name)).toContain("wit_get_work_item");

    const { server: oauth } = await authedJson<{ server: McpServerView }>(servers, "POST", {
      name: "AzDO OAuth", url, authMode: discovery.recommendedAuthMode,
      oauth: {
        issuer: discovery.issuer,
        authorizationEndpoint: discovery.authorizationEndpoint,
        tokenEndpoint: discovery.tokenEndpoint,
        deviceAuthorizationEndpoint: discovery.deviceAuthorizationEndpoint,
        registrationEndpoint: discovery.registrationEndpoint,
        resource: discovery.resource,
        supportsDeviceCode: discovery.supportsDeviceCode,
        supportsDynamicRegistration: discovery.supportsDynamicRegistration,
        scopes: discovery.scopesSupported,
      },
    }, 201);
    const signIn = `${servers}/${oauth.id}/oauth`;
    const start = await authedJson<{ transactionId: string; authorizationUrl: string }>(
      `${signIn}/start`, "POST", { mode: "authorization_code" },
    );
    const authorization = new URL(start.authorizationUrl);
    expect(authorization.origin).toBe(mock.baseUrl);
    expect(authorization.searchParams.get("resource")).toBe(url);
    expect(authorization.searchParams.get("scope")?.split(" ").sort()).toEqual(["offline_access", "vso.work"]);
    const redirect = await fetch(authorization, { redirect: "manual", signal: operationSignal() });
    expect(redirect.status).toBe(302);
    const callback = new URL(redirect.headers.get("location")!);
    expect(callback.origin).toBe(application.baseUrl);
    const response = await requestWithCookies(application, cookies, `${callback.pathname}${callback.search}`);
    expect(response.status).toBe(200);
    await response.body?.cancel();
    const transaction = async (id: string, signal?: AbortSignal) =>
      (await authedJson<{ transaction: { state: string; server?: McpServerView } }>(
        `${signIn}/transactions/${id}`, "GET", undefined, 200, signal,
      )).transaction;
    const authorized = await transaction(start.transactionId);
    expect(authorized.state).toBe("completed");
    expect(authorized.server?.status).toBe("connected");
    expect(authorized.server?.tools.map((tool) => tool.name)).toContain("wit_get_work_item");

    const device = await authedJson<{ transactionId: string; userCode: string; verificationUri: string }>(
      `${signIn}/start`, "POST", { mode: "device_code" },
    );
    expect(device.verificationUri).toBe(`${mock.baseUrl}/device`);
    const approval = await fetch(device.verificationUri, {
      method: "POST", body: new URLSearchParams({ user_code: device.userCode }), signal: operationSignal(),
    });
    expect(approval.status).toBe(204);
    const completed = await pollUntil(
      (signal) => transaction(device.transactionId, signal),
      (value) => value.state !== "pending",
      {
        description: "MCP device authorization", timeoutMs: OPERATION_TIMEOUT_MS, intervalMs: 250,
        formatLastObserved: (value) => `transaction=${value.state}, server=${value.server?.status ?? "unavailable"}`,
      },
    );
    expect(completed.state).toBe("completed");
    expect(completed.server?.status).toBe("connected");

    // A second renewal requires the replacement single-use refresh token.
    for (let renewal = 0; renewal < 2; renewal++) {
      mock.expireAccessTokens();
      const renewed = await verify(oauth.id);
      expect(renewed.status).toBe("connected");
      expect(renewed.tools.map((tool) => tool.name)).toContain("wit_get_work_item");
    }
    const { server: disconnected } = await authedJson<{ server: McpServerView }>(`${signIn}/disconnect`, "POST");
    expect(disconnected).toMatchObject({ status: "disconnected", hasCredentials: false });

    const bin = join(workspace.directory, "bin");
    const cwd = join(workspace.directory, "tools");
    const command = "clanky-local-mcp";
    await mkdir(cwd);
    await installStdioServer(bin, command);
    const { server: stdio } = await authedJson<{ server: McpServerView }>(servers, "POST", {
      name: "Local Stdio MCP", transport: "stdio", stdio: { command, cwd, args: ["--prefix", "", "--verbose"] },
      credentials: {
        env: { PATH: `${bin}:${process.env["PATH"] ?? ""}`, STDIO_SECRET: "secret-v1", STDIO_KEEP: "keep-1", STDIO_DROP: "drop-me" },
      },
    }, 201);
    expect(JSON.stringify(stdio).includes("secret-v1")).toBe(false);
    await authedJson(`${servers}/${stdio.id}`, "PATCH", {
      credentials: { env: { STDIO_SECRET: "secret-v2" }, removeEnvVarNames: ["STDIO_DROP"] },
    });
    const local = await verify(stdio.id);
    expect(local.status).toBe("connected");
    const ping = local.tools.find((tool) => tool.name === "workspace_ping");
    if (!ping?.description) throw new Error("Local MCP did not receive the configured arguments and environment");
    expect(await realpath(ping.description)).toBe(await realpath(cwd));

    const listed = await authedJson<{ servers: McpServerView[] }>(servers);
    expect(listed.servers.map((server) => server.id).sort()).toEqual([oauth.id, pat.id, stdio.id].sort());
    expect(JSON.stringify(listed).includes("secret-v2")).toBe(false);
    expect((await authedJson<{ servers: McpServerView[] }>(other.servers)).servers).toEqual([]);
  } catch (error) {
    console.error(await application.diagnostics());
    throw error;
  } finally {
    try { await application.cleanup(); }
    finally { await mock.stop(); }
  }
}, 60_000);

test.concurrent("an existing private Mesh chat picks up a worker-only MCP server and drops it when disabled", async () => {
  const directory = await mkdtemp(join(tmpdir(), "clanky-private-mesh-mcp-"));
  const home = join(directory, "home");
  const providerBin = join(directory, "bin");
  const nodes: ManagedMeshNode[] = [];
  let failure: unknown;
  const cleanupFailures: unknown[] = [];
  try {
    const workerCommand = "clanky-worker-only-mcp";
    await installExternalNativeCopilotProvider(providerBin);
    await installStdioServer(providerBin, workerCommand);
    const command = await compiledClankyCommand();
    const controller = await startMeshNode({
      role: "controller", command, environment: { HOME: home, BASH_ENV: undefined, ENV: undefined },
    });
    nodes.push(controller);
    async function request<T>(path: string, method = "GET", body?: unknown, expected = 200, signal?: AbortSignal): Promise<T> {
      const response = await meshJsonRequest<T>(controller, path, { method, body, signal });
      if (response.status !== expected) {
        throw new Error(`${method} ${new URL(path, controller.baseUrl).pathname} returned HTTP ${response.status}, expected ${expected}`);
      }
      return response.body;
    }

    const reservation = await request<{ enrollment: { id: string }; token: string }>(
      "/api/workspace-worker-enrollments", "POST", {
        name: "Dedicated MCP workspace worker", ttlSeconds: 900, route: "direct",
      }, 201,
    );
    const controllerStatus = await request<{ node: { fingerprint: string } }>("/api/mesh/status");
    const worker = await startMeshNode({
      role: "worker", command, instanceName: "Dedicated MCP worker",
      environment: {
        HOME: home, PATH: `${providerBin}:${process.env["PATH"] ?? ""}`, BASH_ENV: undefined, ENV: undefined,
      },
    });
    nodes.push(worker);
    await requireCommand([
      ...command, "worker", "join", controller.meshEndpoint!, "--token", reservation.token,
      "--fingerprint", controllerStatus.node.fingerprint,
    ], { cwd: directory, env: currentEnvironment(worker.environment), timeoutMs: MESH_OPERATION_TIMEOUT_MS });

    const workspace = await request<{ id: string }>("/api/workspaces", "POST", {
      name: "Private MCP Workspace", directory: worker.dataDir,
      workspaceWorkerEnrollmentId: reservation.enrollment.id, workspaceType: "directory",
      serverSettings: { agent: { adapter: "copilot", provider: "copilot" } },
    }, 201);
    const servers = `/api/workspaces/${workspace.id}/mcp-servers`;
    const listing = await request<{ hostStatus: { available: boolean; supportsWorkspaceMcp: boolean } }>(servers);
    expect(listing.hostStatus).toMatchObject({ available: true, supportsWorkspaceMcp: true });
    const models = await request<Array<{ providerID: string; modelID: string; connected: boolean }>>(
      `/api/models?workspaceId=${workspace.id}`,
    );
    const model = models.find((entry) => entry.connected && entry.providerID === "copilot");
    if (!model) throw new Error("Copilot model unavailable on Mesh worker");
    const chat = await request<{ config: { id: string } }>("/api/chats", "POST", {
      name: "Existing Mesh MCP Chat", workspaceId: workspace.id, useWorktree: false,
      model: { providerID: model.providerID, modelID: model.modelID, variant: "" },
    }, 201);
    const chatPath = `/api/chats/${chat.config.id}`;
    let previousReplyId: string | undefined;
    async function readMcpServers(): Promise<string[]> {
      await request(`${chatPath}/messages`, "POST", { message: "[mcp-check]" });
      const result = await pollUntil(
        async (signal) => {
          const { state } = await request<{ state: { status: string } }>(chatPath, "GET", undefined, 200, signal);
          if (state.status === "failed" || state.status === "stopped") throw new Error(`Mesh MCP turn ${state.status}`);
          if (state.status !== "idle") return { status: state.status };
          const snapshot = await request<{
            transcript: { messages: Array<{ id: string; role: string; content: string }> };
          }>(`${chatPath}/snapshot?full=1`, "GET", undefined, 200, signal);
          return { status: state.status, reply: snapshot.transcript.messages.findLast((entry) => entry.role === "assistant") };
        },
        (value) => value.reply !== undefined && value.reply.id !== previousReplyId,
        { description: "Mesh MCP check turn", timeoutMs: LIFECYCLE_TIMEOUT_MS, formatLastObserved: (value) => value.status },
      );
      if (!result.reply?.content.startsWith("MCP state: ")) throw new Error("Missing MCP state in Mesh chat reply");
      previousReplyId = result.reply.id;
      return (JSON.parse(result.reply.content.slice("MCP state: ".length)) as { mcpServerKeys: string[] }).mcpServerKeys;
    }

    expect(await readMcpServers()).toEqual([]);
    const { server } = await request<{ server: McpServerView }>(servers, "POST", {
      name: "Mesh Local Stdio MCP", transport: "stdio",
      stdio: { command: workerCommand, args: ["--prefix", ""] },
      credentials: { env: { STDIO_SECRET: "secret-v2", STDIO_KEEP: "keep-1" } },
    }, 201);
    const verified = await request<{ server: McpServerView }>(`${servers}/${server.id}/verify`, "POST");
    expect(verified.server.status).toBe("connected");
    expect(verified.server.tools.map((tool) => tool.name)).toContain("workspace_ping");
    expect(await readMcpServers()).toEqual(["mesh-local-stdio-mcp"]);
    await request(`${servers}/${server.id}`, "PATCH", { enabled: false });
    expect(await readMcpServers()).toEqual([]);
  } catch (error) {
    failure = error;
    for (const node of nodes) console.error(meshNodeDiagnostics(node));
  } finally {
    for (const node of nodes.reverse()) {
      try { await stopMeshNode(node); }
      catch (error) { cleanupFailures.push(error); }
    }
    try { await rm(directory, { recursive: true, force: true }); }
    catch (error) { cleanupFailures.push(error); }
  }
  if (failure !== undefined) throw failure;
  if (cleanupFailures.length > 0) throw new AggregateError(cleanupFailures, "Mesh MCP cleanup failed");
}, 60_000);

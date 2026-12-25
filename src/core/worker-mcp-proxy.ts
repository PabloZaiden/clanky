/**
 * Ephemeral localhost HTTP MCP proxy that runs on the workspace's execution host
 * (local controller host or remote Mesh worker).
 *
 * Agent harnesses (Claude, Copilot, Codex, OpenCode2) connect to
 * `http://127.0.0.1:<port>/mcp/<serverId>` using an ephemeral per-runtime
 * internal bearer token. The proxy injects the real upstream credentials,
 * transparently refreshes OAuth tokens via a controller-serialized callback
 * (proactively near expiry and with one retry on upstream 401), and streams
 * both JSON and SSE Streamable HTTP MCP responses back to the harness.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import type { WorkerMcpStdioTarget } from "@/contracts/schemas/workspace-mcp";
import type { HarnessMcpProxyEndpoint, HarnessMcpStdioEndpoint } from "@/shared/workspace-mcp";
import type {
  WorkspaceMcpProxyRefreshResult,
  WorkspaceMcpProxyTarget,
} from "./workspace-mcp-service";
import { createLogger } from "@pablozaiden/webapp/server";

const log = createLogger("worker-mcp-proxy");

const PROACTIVE_REFRESH_MARGIN_MS = 90_000;
const MAX_REQUEST_BODY_BYTES = 8 * 1024 * 1024;
const FORWARDED_REQUEST_HEADERS = [
  "content-type",
  "accept",
  "mcp-session-id",
  "mcp-protocol-version",
  "last-event-id",
] as const;

export interface WorkerMcpProxyRefreshBridge {
  refreshTarget(
    serverId: string,
    expectedTokenVersion: number,
    forceRefresh: boolean,
  ): Promise<WorkspaceMcpProxyRefreshResult>;
}

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function extractJsonRpcId(bodyBytes: Uint8Array | null): unknown {
  if (!bodyBytes || bodyBytes.byteLength === 0) return null;
  try {
    const parsed = JSON.parse(Buffer.from(bodyBytes).toString("utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && "id" in parsed) {
      return (parsed as Record<string, unknown>)["id"];
    }
  } catch {
    // non-JSON body
  }
  return null;
}

function jsonRpcErrorResponse(
  id: unknown,
  code: number,
  message: string,
  httpStatus = 200,
): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      id: id ?? null,
      error: {
        code,
        message,
      },
    },
    { status: httpStatus },
  );
}

export function toHarnessMcpStdioEndpoint(target: WorkerMcpStdioTarget): HarnessMcpStdioEndpoint {
  return {
    transport: "stdio",
    serverId: target.serverId,
    serverKey: target.serverKey,
    name: target.name,
    command: target.command,
    args: target.args,
    ...(target.cwd ? { cwd: target.cwd } : {}),
    env: target.env,
  };
}

export class WorkerMcpProxy {
  private readonly internalToken: string;
  private readonly targets = new Map<string, WorkspaceMcpProxyTarget>();
  private readonly inFlightRefreshes = new Map<string, Promise<WorkspaceMcpProxyRefreshResult>>();
  private server: ReturnType<typeof Bun.serve> | null = null;
  private stopped = false;

  constructor(
    targets: readonly WorkspaceMcpProxyTarget[],
    private readonly bridge: WorkerMcpProxyRefreshBridge,
  ) {
    this.internalToken = randomBytes(32).toString("hex");
    for (const target of targets) {
      this.targets.set(target.serverId, {
        ...target,
        headers: { ...target.headers },
      });
    }
  }

  start(): void {
    if (this.server || this.stopped) return;
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 255,
      fetch: (request) => this.handleRequest(request),
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.server) {
      try {
        this.server.stop(true);
      } catch {
        // ignore stop errors
      }
      this.server = null;
    }
    this.inFlightRefreshes.clear();
  }

  getPort(): number {
    if (!this.server?.port) {
      throw new Error("WorkerMcpProxy has not been started.");
    }
    return this.server.port;
  }

  getEndpoints(): HarnessMcpProxyEndpoint[] {
    if (!this.server) this.start();
    const port = this.getPort();
    const endpoints: HarnessMcpProxyEndpoint[] = [];
    for (const target of this.targets.values()) {
      endpoints.push({
        transport: "http",
        serverId: target.serverId,
        serverKey: target.serverKey,
        name: target.name,
        url: `http://127.0.0.1:${port}/mcp/${encodeURIComponent(target.serverId)}`,
        headers: {
          Authorization: `Bearer ${this.internalToken}`,
        },
      });
    }
    return endpoints;
  }

  invalidateTarget(serverId: string): void {
    const target = this.targets.get(serverId);
    if (!target) return;
    target.headers = {};
    target.status = "auth_required";
    target.tokenExpiresAt = null;
  }

  invalidateAll(): void {
    for (const target of this.targets.values()) {
      target.headers = {};
      target.status = "auth_required";
      target.tokenExpiresAt = null;
    }
  }

  private async refreshTarget(
    target: WorkspaceMcpProxyTarget,
    forceRefresh: boolean,
    expectedTokenVersion = target.tokenVersion,
  ): Promise<WorkspaceMcpProxyRefreshResult> {
    const existing = this.inFlightRefreshes.get(target.serverId);
    if (existing) {
      const prior = await existing;
      if (target.tokenVersion > expectedTokenVersion && target.status !== "auth_required") {
        return {
          ok: true,
          headers: { ...target.headers },
          tokenVersion: target.tokenVersion,
          tokenExpiresAt: target.tokenExpiresAt,
          canRefresh: target.canRefresh,
        };
      }
      if (!forceRefresh || !prior.ok) {
        return prior;
      }
    }

    if (target.tokenVersion > expectedTokenVersion && target.status !== "auth_required") {
      return {
        ok: true,
        headers: { ...target.headers },
        tokenVersion: target.tokenVersion,
        tokenExpiresAt: target.tokenExpiresAt,
        canRefresh: target.canRefresh,
      };
    }

    const promise = (async () => {
      try {
        const result = await this.bridge.refreshTarget(
          target.serverId,
          expectedTokenVersion,
          forceRefresh,
        );
        if (result.ok) {
          target.headers = { ...result.headers };
          target.tokenVersion = result.tokenVersion;
          target.tokenExpiresAt = result.tokenExpiresAt;
          if (result.canRefresh !== undefined) {
            target.canRefresh = result.canRefresh;
          }
          target.status = "connected";
        } else if (result.authRequired) {
          target.headers = {};
          target.status = "auth_required";
        }
        return result;
      } catch (error) {
        return {
          ok: false as const,
          authRequired: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    })().finally(() => {
      if (this.inFlightRefreshes.get(target.serverId) === promise) {
        this.inFlightRefreshes.delete(target.serverId);
      }
    });

    this.inFlightRefreshes.set(target.serverId, promise);
    return await promise;
  }

  private needsProactiveRefresh(target: WorkspaceMcpProxyTarget): boolean {
    if (target.authMode !== "oauth") {
      return target.status === "auth_required";
    }
    if (target.status === "auth_required" || !target.headers["Authorization"]) {
      return true;
    }
    if (target.tokenExpiresAt) {
      const expiresMs = Date.parse(target.tokenExpiresAt);
      if (Number.isFinite(expiresMs)) {
        const remainingMs = expiresMs - Date.now();
        if (remainingMs <= 0) {
          return true;
        }
        if (remainingMs < PROACTIVE_REFRESH_MARGIN_MS) {
          return target.canRefresh !== false;
        }
      }
    }
    return false;
  }

  private async handleRequest(request: Request): Promise<Response> {
    const authHeader = request.headers.get("authorization") ?? "";
    const expectedAuth = `Bearer ${this.internalToken}`;
    if (!constantTimeEquals(authHeader, expectedAuth)) {
      return new Response("Unauthorized", { status: 401 });
    }

    const url = new URL(request.url);
    const match = /^\/mcp\/([^/]+)$/.exec(url.pathname);
    if (!match?.[1]) {
      return new Response("Not Found", { status: 404 });
    }
    const serverId = decodeURIComponent(match[1]);
    const target = this.targets.get(serverId);
    if (!target) {
      return new Response("Unknown MCP server", { status: 404 });
    }

    const method = request.method.toUpperCase();
    let bodyBytes: Uint8Array | null = null;
    if (method !== "GET" && method !== "HEAD") {
      const rawBuf = new Uint8Array(await request.arrayBuffer());
      if (rawBuf.byteLength > MAX_REQUEST_BODY_BYTES) {
        return new Response("Request body too large", { status: 413 });
      }
      bodyBytes = rawBuf;
    }
    const jsonRpcId = method === "POST" ? extractJsonRpcId(bodyBytes) : null;

    if (this.needsProactiveRefresh(target)) {
      const refreshed = await this.refreshTarget(target, false, target.tokenVersion);
      if (!refreshed.ok) {
        if (method === "POST") {
          return jsonRpcErrorResponse(jsonRpcId, -32001, refreshed.error, 200);
        }
        return new Response(refreshed.error, { status: refreshed.authRequired ? 401 : 502 });
      }
    }

    const forwardOnce = async (authHeaders: Record<string, string>): Promise<Response> => {
      const upstreamHeaders = new Headers();
      for (const name of FORWARDED_REQUEST_HEADERS) {
        const value = request.headers.get(name);
        if (value) upstreamHeaders.set(name, value);
      }
      for (const [k, v] of Object.entries(authHeaders)) {
        upstreamHeaders.set(k, v);
      }
      const targetUrl = new URL(target.url);
      if (url.search) {
        const incoming = new URLSearchParams(url.search);
        for (const [k, v] of incoming) {
          targetUrl.searchParams.append(k, v);
        }
      }
      return await fetch(targetUrl.toString(), {
        method,
        headers: upstreamHeaders,
        body: bodyBytes ? Buffer.from(bodyBytes) : undefined,
        signal: request.signal,
      });
    };

    try {
      let attemptedVersion = target.tokenVersion;
      let upstream = await forwardOnce({ ...target.headers });
      if (upstream.status === 401) {
        try {
          await upstream.body?.cancel();
        } catch {
          // ignore
        }
        // If another concurrent request already rotated credentials while this request
        // was in flight, retry with the newer token first without triggering another refresh.
        if (target.tokenVersion > attemptedVersion && target.status !== "auth_required") {
          attemptedVersion = target.tokenVersion;
          upstream = await forwardOnce({ ...target.headers });
        }
      }
      if (upstream.status === 401) {
        try {
          await upstream.body?.cancel();
        } catch {
          // ignore
        }
        const refreshed = await this.refreshTarget(target, true, attemptedVersion);
        if (refreshed.ok) {
          upstream = await forwardOnce({ ...refreshed.headers });
        } else {
          if (method === "POST") {
            return jsonRpcErrorResponse(jsonRpcId, -32001, refreshed.error, 200);
          }
          return new Response(refreshed.error, { status: refreshed.authRequired ? 401 : 502 });
        }
      }

      const responseHeaders = new Headers();
      for (const name of ["content-type", "mcp-session-id", "cache-control", "mcp-protocol-version"]) {
        const value = upstream.headers.get(name);
        if (value) responseHeaders.set(name, value);
      }
      return new Response(upstream.body, {
        status: upstream.status,
        headers: responseHeaders,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn("MCP proxy upstream request failed", {
        serverId: target.serverId,
        serverName: target.name,
        error: message,
      });
      if (method === "POST") {
        return jsonRpcErrorResponse(
          jsonRpcId,
          -32002,
          `MCP server "${target.name}" request failed: ${message}`,
          200,
        );
      }
      return new Response(`MCP server request failed: ${message}`, { status: 502 });
    }
  }
}

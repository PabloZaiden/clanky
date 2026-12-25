/**
 * Worker-side outbound HTTP operations for workspace remote MCP servers.
 * All requests run on the workspace's execution host so private/corporate
 * endpoints are reached from the worker's network context.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { WorkerMcpOperation } from "@/contracts/schemas/workspace-mcp";
import type { WorkspaceMcpDiscoveryResult, WorkspaceMcpToolSummary } from "@/shared/workspace-mcp";
import { createLogger } from "@pablozaiden/webapp/server";

const log = createLogger("worker-mcp-ops");

const DEFAULT_TIMEOUT_MS = 15_000;
const STDIO_VERIFY_TIMEOUT_MS = 30_000;
const MAX_STDIO_STDERR_BYTES = 4096;
const MAX_METADATA_BYTES = 256 * 1024;
const MAX_TOOL_COUNT = 256;
const MCP_PROTOCOL_VERSION = "2025-03-26";

export interface WorkerMcpTokenResponse {
  ok: true;
  accessToken: string;
  refreshToken?: string | null;
  expiresIn?: number | null;
  tokenType?: string | null;
  scope?: string | null;
}

export interface WorkerMcpTokenErrorResponse {
  ok: false;
  errorCode: string;
  errorDescription: string;
  statusCode?: number;
  authRequired?: boolean;
}

export interface WorkerMcpRegisterClientResult {
  ok: true;
  clientId: string;
  clientSecret?: string | null;
}

export interface WorkerMcpRegisterClientError {
  ok: false;
  error: string;
  statusCode?: number;
}

export interface WorkerMcpStartDeviceAuthResult {
  ok: true;
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string | null;
  expiresIn: number;
  interval: number;
}

export interface WorkerMcpStartDeviceAuthError {
  ok: false;
  error: string;
  statusCode?: number;
}

export type WorkerMcpPollDeviceTokenResult =
  | { status: "authorized"; token: WorkerMcpTokenResponse }
  | { status: "pending" }
  | { status: "slow_down"; intervalIncrementSeconds: number }
  | { status: "expired"; error: string }
  | { status: "denied"; error: string }
  | { status: "error"; error: string };

export interface WorkerMcpVerifyToolsResult {
  ok: true;
  tools: WorkspaceMcpToolSummary[];
  serverName?: string | null;
  serverVersion?: string | null;
}

export interface WorkerMcpVerifyToolsError {
  ok: false;
  authRequired: boolean;
  statusCode?: number;
  error: string;
}

export type WorkerMcpOperationResult =
  | WorkspaceMcpDiscoveryResult
  | WorkerMcpRegisterClientResult
  | WorkerMcpRegisterClientError
  | WorkerMcpTokenResponse
  | WorkerMcpTokenErrorResponse
  | WorkerMcpStartDeviceAuthResult
  | WorkerMcpStartDeviceAuthError
  | WorkerMcpPollDeviceTokenResult
  | WorkerMcpVerifyToolsResult
  | WorkerMcpVerifyToolsError;

function mergeAbortSignal(signal?: AbortSignal, timeoutMs = DEFAULT_TIMEOUT_MS): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  const onAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) {
      controller.abort(signal.reason);
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

async function readBoundedText(response: Response, maxBytes = MAX_METADATA_BYTES): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          chunks.push(value.subarray(0, Math.max(0, value.byteLength - (total - maxBytes))));
          break;
        }
        chunks.push(value);
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore stream cancel errors
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function fetchJsonSafe(
  url: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> | null }> {
  const merged = mergeAbortSignal(signal, 10_000);
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: merged.signal,
    });
    const text = await readBoundedText(response);
    let data: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      data = null;
    }
    return { ok: response.ok, status: response.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  } finally {
    merged.cleanup();
  }
}

export function parseWwwAuthenticateHeader(header: string | null): {
  scheme: string | null;
  resourceMetadata: string | null;
  scope: string | null;
  error: string | null;
} {
  if (!header) {
    return { scheme: null, resourceMetadata: null, scope: null, error: null };
  }
  const trimmed = header.trim();
  const schemeMatch = /^([A-Za-z0-9_-]+)/.exec(trimmed);
  const scheme = schemeMatch?.[1]?.toLowerCase() ?? null;
  const extractParam = (name: string): string | null => {
    const quoted = new RegExp(`${name}\\s*=\\s*"([^"]*)"`, "i").exec(trimmed);
    if (quoted?.[1] !== undefined) return quoted[1].trim() || null;
    const bare = new RegExp(`${name}\\s*=\\s*([^\\s,]+)`, "i").exec(trimmed);
    return bare?.[1]?.trim() || null;
  };
  return {
    scheme,
    resourceMetadata: extractParam("resource_metadata"),
    scope: extractParam("scope"),
    error: extractParam("error"),
  };
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function buildWellKnownUrls(baseUrl: string, suffix: string): string[] {
  try {
    const parsed = new URL(baseUrl);
    const origin = parsed.origin;
    const pathname = parsed.pathname.replace(/\/+$/, "");
    const urls: string[] = [];
    if (pathname && pathname !== "/") {
      urls.push(`${origin}/.well-known/${suffix}${pathname}`);
      urls.push(`${origin}${pathname}/.well-known/${suffix}`);
    }
    urls.push(`${origin}/.well-known/${suffix}`);
    return [...new Set(urls)];
  } catch {
    return [];
  }
}

function parseJsonRpcFromResponse(contentType: string, bodyText: string): Record<string, unknown>[] {
  const results: Record<string, unknown>[] = [];
  if (contentType.toLowerCase().includes("text/event-stream")) {
    const events = bodyText.split(/\r?\n\r?\n/);
    for (const event of events) {
      const dataLines = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .filter((line) => line.length > 0);
      if (dataLines.length === 0) continue;
      try {
        const parsed = JSON.parse(dataLines.join("\n"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          results.push(parsed as Record<string, unknown>);
        }
      } catch {
        // ignore non-JSON SSE chunks
      }
    }
    return results;
  }
  try {
    const parsed = JSON.parse(bodyText);
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          results.push(item as Record<string, unknown>);
        }
      }
    } else if (parsed && typeof parsed === "object") {
      results.push(parsed as Record<string, unknown>);
    }
  } catch {
    // ignore unparseable responses
  }
  return results;
}

async function sendMcpJsonRpc(
  url: string,
  headers: Record<string, string>,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{
  status: number;
  wwwAuthenticate: string | null;
  mcpSessionId: string | null;
  messages: Record<string, unknown>[];
  rawText: string;
}> {
  const merged = mergeAbortSignal(signal);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify(payload),
      signal: merged.signal,
    });
    const contentType = response.headers.get("content-type") ?? "";
    const rawText = await readBoundedText(response, 512 * 1024);
    const messages = parseJsonRpcFromResponse(contentType, rawText);
    return {
      status: response.status,
      wwwAuthenticate: response.headers.get("www-authenticate"),
      mcpSessionId: response.headers.get("mcp-session-id"),
      messages,
      rawText,
    };
  } finally {
    merged.cleanup();
  }
}

async function verifyTools(
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<WorkerMcpVerifyToolsResult | WorkerMcpVerifyToolsError> {
  try {
    const initResponse = await sendMcpJsonRpc(
      url,
      headers,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "clanky", version: "1.0.0" },
        },
      },
      signal,
    );
    if (initResponse.status === 401 || initResponse.status === 403) {
      return {
        ok: false,
        authRequired: true,
        statusCode: initResponse.status,
        error: `MCP server rejected credentials (HTTP ${initResponse.status}).`,
      };
    }
    if (initResponse.status < 200 || initResponse.status >= 300) {
      return {
        ok: false,
        authRequired: false,
        statusCode: initResponse.status,
        error: `MCP server returned HTTP ${initResponse.status}.`,
      };
    }

    const initMsg = initResponse.messages.find((m) => m["id"] === 1);
    if (!initMsg) {
      return {
        ok: false,
        authRequired: false,
        statusCode: initResponse.status,
        error: "Endpoint did not return a valid MCP initialize JSON-RPC response.",
      };
    }
    if (initMsg["error"] && typeof initMsg["error"] === "object") {
      const errObj = initMsg["error"] as Record<string, unknown>;
      return {
        ok: false,
        authRequired: false,
        statusCode: initResponse.status,
        error: asNonEmptyString(errObj["message"]) ?? "MCP initialize failed.",
      };
    }
    const initResult = (initMsg["result"] && typeof initMsg["result"] === "object" && !Array.isArray(initMsg["result"]))
      ? (initMsg["result"] as Record<string, unknown>)
      : null;
    if (!initResult) {
      return {
        ok: false,
        authRequired: false,
        statusCode: initResponse.status,
        error: "MCP initialize response is missing a valid result object.",
      };
    }
    const serverInfo = (initResult["serverInfo"] && typeof initResult["serverInfo"] === "object")
      ? (initResult["serverInfo"] as Record<string, unknown>)
      : null;

    const sessionHeaders: Record<string, string> = { ...headers };
    if (initResponse.mcpSessionId) {
      sessionHeaders["Mcp-Session-Id"] = initResponse.mcpSessionId;
    }

    // Best-effort notifications/initialized
    try {
      await sendMcpJsonRpc(
        url,
        sessionHeaders,
        { jsonrpc: "2.0", method: "notifications/initialized" },
        signal,
      );
    } catch {
      // Some stateless MCP servers ignore or reject notifications; continue to tools/list.
    }

    // All pages share the original tools/list request budget.
    const listDeadline = mergeAbortSignal(signal);
    try {
      return await listTools(serverInfo, async (request) => {
        const { status, messages } = await sendMcpJsonRpc(url, sessionHeaders, request, listDeadline.signal);
        if (status < 200 || status >= 300) {
          const authRequired = status === 401 || status === 403;
          return {
            ok: false,
            authRequired,
            statusCode: status,
            error: authRequired
              ? `MCP server rejected credentials during tools/list (HTTP ${status}).`
              : `MCP tools/list failed with HTTP ${status}.`,
          };
        }
        const message = messages.find((m) => m["id"] === request.id);
        if (!message) {
          return {
            ok: false,
            authRequired: false,
            statusCode: status,
            error: "Endpoint did not return a valid MCP tools/list JSON-RPC response.",
          };
        }
        return { ok: true, message, statusCode: status };
      });
    } finally {
      listDeadline.cleanup();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      authRequired: false,
      error: `Failed to reach MCP server: ${message}`,
    };
  }
}

async function listTools(
  serverInfo: Record<string, unknown> | null,
  requestPage: (request: {
    jsonrpc: "2.0";
    id: number;
    method: "tools/list";
    params: { cursor?: string };
  }) => Promise<{ ok: true; message: Record<string, unknown>; statusCode?: number } | WorkerMcpVerifyToolsError>,
): Promise<WorkerMcpVerifyToolsResult | WorkerMcpVerifyToolsError> {
  const tools: WorkspaceMcpToolSummary[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let id = 2; ; id++) {
    const page = await requestPage({
      jsonrpc: "2.0",
      id,
      method: "tools/list",
      params: cursor === undefined ? {} : { cursor },
    });
    if (!page.ok) return page;
    const { message, statusCode } = page;
    const label = statusCode === undefined ? "Local MCP tools/list" : "MCP tools/list";
    const fail = (error: string): WorkerMcpVerifyToolsError => ({
      ok: false,
      authRequired: false,
      ...(statusCode !== undefined ? { statusCode } : {}),
      error,
    });
    if (message["error"] && typeof message["error"] === "object") {
      const errObj = message["error"] as Record<string, unknown>;
      return fail(asNonEmptyString(errObj["message"]) ?? `${label} returned an error.`);
    }
    const result = message["result"] as Record<string, unknown> | undefined;
    if (!Array.isArray(result?.["tools"])) {
      return fail(`${label} response is missing a valid tools array.`);
    }
    appendToolSummaries(tools, result["tools"]);
    const next = result["nextCursor"];
    if (tools.length >= MAX_TOOL_COUNT || next == null) break;
    if (typeof next !== "string" || seen.has(next)) {
      return fail(`${label} returned an invalid or repeated cursor.`);
    }
    // Bound requests even if the server keeps returning empty pages with fresh cursors.
    if (seen.size + 1 >= MAX_TOOL_COUNT) {
      return fail(`${label} exceeded the page limit.`);
    }
    seen.add(next);
    cursor = next;
  }
  return {
    ok: true,
    tools,
    serverName: asNonEmptyString(serverInfo?.["name"]),
    serverVersion: asNonEmptyString(serverInfo?.["version"]),
  };
}

function appendToolSummaries(tools: WorkspaceMcpToolSummary[], rawTools: unknown[]): void {
  for (const item of rawTools) {
    if (tools.length >= MAX_TOOL_COUNT) break;
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const name = asNonEmptyString(record["name"]);
    if (!name) continue;
    const description = asNonEmptyString(record["description"]);
    tools.push({
      name,
      ...(description ? { description } : {}),
    });
  }
}

function resolveStdioSpawnCommand(
  command: string,
  args: readonly string[],
  cwd: string | undefined,
  env: Record<string, string | undefined>,
): { ok: true; argv: string[] } | { ok: false; error: string } {
  const trimmed = command.trim();
  if (!trimmed) {
    return { ok: false, error: "Local MCP command is empty." };
  }
  const hasPathSeparator = trimmed.includes("/") || trimmed.includes("\\");
  const effectivePath = env["PATH"] ?? env["Path"];
  const resolved = hasPathSeparator
    ? trimmed
    : Bun.which(trimmed, {
        ...(cwd ? { cwd } : {}),
        ...(effectivePath !== undefined ? { PATH: effectivePath } : {}),
      });
  if (!resolved) {
    return { ok: false, error: `Command not found on execution host: ${trimmed}` };
  }
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(resolved)) {
    return { ok: true, argv: ["cmd.exe", "/d", "/c", resolved, ...args] };
  }
  return { ok: true, argv: [resolved, ...args] };
}

async function verifyStdioTools(
  params: {
    command: string;
    args: readonly string[];
    cwd?: string;
    env: Record<string, string>;
  },
  signal?: AbortSignal,
): Promise<WorkerMcpVerifyToolsResult | WorkerMcpVerifyToolsError> {
  const effectiveEnv: Record<string, string | undefined> = { ...process.env, ...params.env };
  const spawnSpec = resolveStdioSpawnCommand(params.command, params.args, params.cwd, effectiveEnv);
  if (!spawnSpec.ok) {
    return { ok: false, authRequired: false, error: spawnSpec.error };
  }

  let proc: ChildProcessWithoutNullStreams;
  try {
    proc = spawn(spawnSpec.argv[0]!, spawnSpec.argv.slice(1), {
      cwd: params.cwd,
      env: effectiveEnv,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      authRequired: false,
      error: `Failed to start local MCP server: ${message}`,
    };
  }

  const signalProcessTree = (force: boolean): void => {
    const sig: NodeJS.Signals = force ? "SIGKILL" : "SIGTERM";
    const pid = proc.pid;
    if (process.platform !== "win32" && typeof pid === "number" && pid > 0) {
      try {
        process.kill(-pid, sig);
        return;
      } catch {
        // Process group may already have exited; fall back to direct child kill.
      }
    }
    if (process.platform === "win32" && force && typeof pid === "number" && pid > 0) {
      try {
        Bun.spawnSync(["taskkill", "/PID", String(pid), "/T", "/F"], {
          stdout: "ignore",
          stderr: "ignore",
        });
      } catch {
        // Fall through to proc.kill below.
      }
    }
    try {
      proc.kill(sig);
    } catch {
      // ignore if already exited
    }
  };

  let exited = false;
  let spawnError: Error | null = null;
  let resolveExited: (() => void) | null = null;
  const exitedPromise = new Promise<void>((resolve) => {
    resolveExited = resolve;
  });

  const stderrChunks: Buffer[] = [];
  let stderrBytes = 0;
  proc.stderr.on("data", (chunk: Buffer) => {
    if (stderrBytes < MAX_STDIO_STDERR_BYTES) {
      const remaining = MAX_STDIO_STDERR_BYTES - stderrBytes;
      const slice = chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining);
      stderrChunks.push(slice);
      stderrBytes += slice.byteLength;
    }
  });
  proc.stderr.on("error", () => undefined);

  const getStderrSnippet = (): string => {
    if (stderrChunks.length === 0) return "";
    return Buffer.concat(stderrChunks).toString("utf8").trim().replace(/\s+/g, " ").slice(0, 400);
  };

  const merged = mergeAbortSignal(signal, STDIO_VERIFY_TIMEOUT_MS);
  const abortError = (): Error =>
    signal?.aborted
      ? new Error("Local MCP server verification was cancelled.")
      : new Error("Timed out waiting for local MCP server response.");

  let stdoutBuffer = "";
  let stdoutEnded = false;
  const pendingMessages: Record<string, unknown>[] = [];
  let activeWaiter: {
    expectedId: number;
    resolve: (msg: Record<string, unknown> | null) => void;
    reject: (err: Error) => void;
  } | null = null;

  const flushStdoutLine = (rawLine: string): void => {
    const line = rawLine.trim();
    if (!line) return;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        if (activeWaiter && rec["id"] === activeWaiter.expectedId) {
          const waiter = activeWaiter;
          activeWaiter = null;
          waiter.resolve(rec);
        } else {
          pendingMessages.push(rec);
        }
      }
    } catch {
      // Ignore non-JSON startup banners written to stdout.
    }
  };

  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk: string) => {
    stdoutBuffer += chunk;
    let newlineIdx = stdoutBuffer.indexOf("\n");
    while (newlineIdx !== -1) {
      const line = stdoutBuffer.slice(0, newlineIdx);
      stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
      newlineIdx = stdoutBuffer.indexOf("\n");
      flushStdoutLine(line);
    }
  });
  proc.stdout.on("end", () => {
    stdoutEnded = true;
    if (stdoutBuffer.trim().length > 0) {
      const remaining = stdoutBuffer;
      stdoutBuffer = "";
      flushStdoutLine(remaining);
    }
    if (activeWaiter) {
      const waiter = activeWaiter;
      activeWaiter = null;
      waiter.resolve(null);
    }
  });
  proc.stdout.on("error", () => undefined);
  proc.stdin.on("error", () => undefined);

  proc.once("error", (err) => {
    spawnError = err;
    exited = true;
    resolveExited?.();
    if (activeWaiter) {
      const waiter = activeWaiter;
      activeWaiter = null;
      waiter.reject(new Error(`Failed to start local MCP server: ${err.message}`));
    }
  });
  proc.once("close", () => {
    exited = true;
    stdoutEnded = true;
    resolveExited?.();
    if (activeWaiter) {
      const waiter = activeWaiter;
      activeWaiter = null;
      waiter.resolve(null);
    }
  });

  const onAbort = () => {
    signalProcessTree(false);
    try { proc.stdout.destroy(); } catch { /* ignore */ }
    try { proc.stderr.destroy(); } catch { /* ignore */ }
    if (activeWaiter) {
      const waiter = activeWaiter;
      activeWaiter = null;
      waiter.reject(abortError());
    }
  };
  if (merged.signal.aborted) {
    onAbort();
  } else {
    merged.signal.addEventListener("abort", onAbort, { once: true });
  }

  function readNextJsonRpcResponse(expectedId: number): Promise<Record<string, unknown> | null> {
    const queuedIdx = pendingMessages.findIndex((msg) => msg["id"] === expectedId);
    if (queuedIdx >= 0) {
      return Promise.resolve(pendingMessages.splice(queuedIdx, 1)[0] ?? null);
    }
    if (spawnError) {
      return Promise.reject(new Error(`Failed to start local MCP server: ${spawnError.message}`));
    }
    if (merged.signal.aborted) {
      return Promise.reject(abortError());
    }
    if (stdoutEnded) {
      return Promise.resolve(null);
    }
    return new Promise<Record<string, unknown> | null>((resolve, reject) => {
      activeWaiter = { expectedId, resolve, reject };
    });
  }

  function writeJsonRpc(payload: Record<string, unknown>): void {
    proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  try {
    writeJsonRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "clanky", version: "1.0.0" },
      },
    });
    const initMsg = await readNextJsonRpcResponse(1);
    if (!initMsg) {
      await Promise.race([exitedPromise, new Promise<void>((r) => setTimeout(r, 200))]);
      const stderrText = getStderrSnippet();
      return {
        ok: false,
        authRequired: false,
        error: stderrText
          ? `Local MCP server exited before responding to initialize: ${stderrText}`
          : "Local MCP server exited before responding to initialize.",
      };
    }
    if (initMsg["error"] && typeof initMsg["error"] === "object") {
      const errObj = initMsg["error"] as Record<string, unknown>;
      return {
        ok: false,
        authRequired: false,
        error: asNonEmptyString(errObj["message"]) ?? "Local MCP initialize returned an error.",
      };
    }
    const initResult = (initMsg["result"] && typeof initMsg["result"] === "object" && !Array.isArray(initMsg["result"]))
      ? (initMsg["result"] as Record<string, unknown>)
      : null;
    const serverInfo = (initResult?.["serverInfo"] && typeof initResult["serverInfo"] === "object")
      ? (initResult["serverInfo"] as Record<string, unknown>)
      : null;

    writeJsonRpc({ jsonrpc: "2.0", method: "notifications/initialized" });
    return await listTools(serverInfo, async (request) => {
      if (merged.signal.aborted) throw abortError();
      writeJsonRpc(request);
      const message = await readNextJsonRpcResponse(request.id);
      if (message) return { ok: true, message };
      await Promise.race([exitedPromise, new Promise<void>((r) => setTimeout(r, 200))]);
      const stderrText = getStderrSnippet();
      return {
        ok: false,
        authRequired: false,
        error: stderrText
          ? `Local MCP server exited before responding to tools/list: ${stderrText}`
          : "Local MCP server exited before responding to tools/list.",
      };
    });
  } catch (error) {
    const stderrText = getStderrSnippet();
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      authRequired: false,
      error: stderrText ? `${message} (${stderrText})` : message,
    };
  } finally {
    merged.signal.removeEventListener("abort", onAbort);
    merged.cleanup();
    activeWaiter = null;
    try { proc.stdin.end(); } catch { /* ignore */ }
    try { proc.stdin.destroy(); } catch { /* ignore */ }
    try { proc.stdout.destroy(); } catch { /* ignore */ }
    try { proc.stderr.destroy(); } catch { /* ignore */ }
    signalProcessTree(false);
    if (!exited) {
      await Promise.race([
        exitedPromise,
        new Promise<void>((resolve) => setTimeout(resolve, merged.signal.aborted ? 150 : 500)),
      ]);
    }
    if (!exited || merged.signal.aborted) {
      signalProcessTree(true);
      if (!exited) {
        await Promise.race([
          exitedPromise,
          new Promise<void>((resolve) => setTimeout(resolve, 200)),
        ]);
      }
    }
  }
}

async function discoverMcpServer(
  url: string,
  signal?: AbortSignal,
): Promise<WorkspaceMcpDiscoveryResult> {
  try {
    const probe = await sendMcpJsonRpc(
      url,
      {},
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "clanky", version: "1.0.0" },
        },
      },
      signal,
    );

    if (probe.status >= 200 && probe.status < 300) {
      const verified = await verifyTools(url, {}, signal);
      return {
        reachable: true,
        authRequired: false,
        recommendedAuthMode: "none",
        resource: url,
        scopesSupported: [],
        supportsDynamicRegistration: false,
        supportsDeviceCode: false,
        tools: verified.ok ? verified.tools : [],
      };
    }

    if (probe.status !== 401 && probe.status !== 403) {
      return {
        reachable: true,
        authRequired: false,
        recommendedAuthMode: "bearer",
        resource: url,
        scopesSupported: [],
        supportsDynamicRegistration: false,
        supportsDeviceCode: false,
        tools: [],
        error: `MCP endpoint returned HTTP ${probe.status}. Configure authentication manually.`,
      };
    }

    const wwwAuth = parseWwwAuthenticateHeader(probe.wwwAuthenticate);
    const prmUrls: string[] = [];
    if (wwwAuth.resourceMetadata) {
      try {
        prmUrls.push(new URL(wwwAuth.resourceMetadata, url).toString());
      } catch {
        // ignore invalid relative URL
      }
    }
    prmUrls.push(...buildWellKnownUrls(url, "oauth-protected-resource"));

    let prm: Record<string, unknown> | null = null;
    for (const candidate of [...new Set(prmUrls)]) {
      const res = await fetchJsonSafe(candidate, signal);
      if (res.ok && res.data) {
        prm = res.data;
        break;
      }
    }

    const resource = asNonEmptyString(prm?.["resource"]) ?? url;
    const prmScopes = asStringArray(prm?.["scopes_supported"]);
    const authServers = asStringArray(prm?.["authorization_servers"]);
    const issuerCandidates = authServers.length > 0 ? authServers : [new URL(url).origin];

    let asMeta: Record<string, unknown> | null = null;
    for (const issuerCandidate of issuerCandidates) {
      const urls = [
        ...buildWellKnownUrls(issuerCandidate, "oauth-authorization-server"),
        ...buildWellKnownUrls(issuerCandidate, "openid-configuration"),
      ];
      for (const candidate of [...new Set(urls)]) {
        const res = await fetchJsonSafe(candidate, signal);
        if (res.ok && res.data && (res.data["authorization_endpoint"] || res.data["token_endpoint"])) {
          asMeta = res.data;
          break;
        }
      }
      if (asMeta) break;
    }

    const issuer = asNonEmptyString(asMeta?.["issuer"]) ?? authServers[0] ?? undefined;
    const authorizationEndpoint = asNonEmptyString(asMeta?.["authorization_endpoint"]) ?? undefined;
    const tokenEndpoint = asNonEmptyString(asMeta?.["token_endpoint"]) ?? undefined;
    const deviceAuthorizationEndpoint = asNonEmptyString(asMeta?.["device_authorization_endpoint"]) ?? undefined;
    const registrationEndpoint = asNonEmptyString(asMeta?.["registration_endpoint"]) ?? undefined;
    const asScopes = asStringArray(asMeta?.["scopes_supported"]);
    const challengeScopes = wwwAuth.scope ? wwwAuth.scope.split(/\s+/).filter(Boolean) : [];
    const baseScopes = challengeScopes.length > 0
      ? challengeScopes
      : prmScopes.length > 0
        ? prmScopes
        : asScopes;
    const advertisedOfflineAccess = prmScopes.includes("offline_access") || asScopes.includes("offline_access");
    const scopesSupported = advertisedOfflineAccess && baseScopes.length > 0 && !baseScopes.includes("offline_access")
      ? [...new Set([...baseScopes, "offline_access"])]
      : [...new Set(baseScopes)];

    const hasOAuth = Boolean(authorizationEndpoint && tokenEndpoint);
    const recommendedAuthMode = hasOAuth
      ? "oauth"
      : wwwAuth.scheme === "basic"
        ? "basic_pat"
        : "bearer";

    return {
      reachable: true,
      authRequired: true,
      recommendedAuthMode,
      ...(issuer ? { issuer } : {}),
      ...(authorizationEndpoint ? { authorizationEndpoint } : {}),
      ...(tokenEndpoint ? { tokenEndpoint } : {}),
      ...(deviceAuthorizationEndpoint ? { deviceAuthorizationEndpoint } : {}),
      ...(registrationEndpoint ? { registrationEndpoint } : {}),
      resource,
      scopesSupported,
      supportsDynamicRegistration: Boolean(registrationEndpoint),
      supportsDeviceCode: Boolean(deviceAuthorizationEndpoint),
      tools: [],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      reachable: false,
      authRequired: false,
      recommendedAuthMode: "oauth",
      scopesSupported: [],
      supportsDynamicRegistration: false,
      supportsDeviceCode: false,
      tools: [],
      error: `Could not reach MCP server from execution host: ${message}`,
    };
  }
}

async function postFormJson(
  url: string,
  form: URLSearchParams,
  signal?: AbortSignal,
): Promise<{ ok: boolean; status: number; data: Record<string, unknown> | null; rawText: string }> {
  const merged = mergeAbortSignal(signal);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
      signal: merged.signal,
    });
    const rawText = await readBoundedText(response);
    let data: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(rawText);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      data = null;
    }
    return { ok: response.ok, status: response.status, data, rawText };
  } finally {
    merged.cleanup();
  }
}

function parseTokenResponse(
  res: { ok: boolean; status: number; data: Record<string, unknown> | null; rawText: string },
): WorkerMcpTokenResponse | WorkerMcpTokenErrorResponse {
  const accessToken = asNonEmptyString(res.data?.["access_token"]);
  if (res.ok && accessToken) {
    const expiresInRaw = res.data?.["expires_in"];
    const expiresIn = typeof expiresInRaw === "number" && Number.isFinite(expiresInRaw)
      ? Math.max(1, Math.floor(expiresInRaw))
      : typeof expiresInRaw === "string" && /^\d+$/.test(expiresInRaw)
        ? Math.max(1, Number.parseInt(expiresInRaw, 10))
        : null;
    return {
      ok: true,
      accessToken,
      refreshToken: asNonEmptyString(res.data?.["refresh_token"]),
      expiresIn,
      tokenType: asNonEmptyString(res.data?.["token_type"]) ?? "Bearer",
      scope: asNonEmptyString(res.data?.["scope"]),
    };
  }

  const errorCode = asNonEmptyString(res.data?.["error"]) ?? `http_${res.status}`;
  const errorDescription = asNonEmptyString(res.data?.["error_description"])
    ?? (res.rawText.slice(0, 300) || `Token endpoint returned HTTP ${res.status}.`);
  const authRequired = errorCode === "invalid_grant"
    || errorCode === "invalid_token"
    || errorCode === "interaction_required"
    || errorCode === "consent_required"
    || errorCode === "login_required"
    || res.status === 400
    || res.status === 401;
  return {
    ok: false,
    errorCode,
    errorDescription,
    statusCode: res.status,
    authRequired,
  };
}

export async function executeWorkerMcpOperation(
  operation: WorkerMcpOperation,
  signal?: AbortSignal,
): Promise<WorkerMcpOperationResult> {
  switch (operation.operation) {
    case "discover":
      return await discoverMcpServer(operation.url, signal);

    case "registerClient": {
      const merged = mergeAbortSignal(signal);
      try {
        const response = await fetch(operation.registrationEndpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            client_name: operation.clientName,
            redirect_uris: [operation.redirectUri],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
          }),
          signal: merged.signal,
        });
        const text = await readBoundedText(response);
        let data: Record<string, unknown> | null = null;
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            data = parsed as Record<string, unknown>;
          }
        } catch {
          data = null;
        }
        const clientId = asNonEmptyString(data?.["client_id"]);
        if (response.ok && clientId) {
          return {
            ok: true,
            clientId,
            clientSecret: asNonEmptyString(data?.["client_secret"]),
          };
        }
        return {
          ok: false,
          statusCode: response.status,
          error: asNonEmptyString(data?.["error_description"])
            ?? asNonEmptyString(data?.["error"])
            ?? `Dynamic client registration failed (HTTP ${response.status}).`,
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      } finally {
        merged.cleanup();
      }
    }

    case "exchangeCode": {
      const form = new URLSearchParams();
      form.set("grant_type", "authorization_code");
      form.set("code", operation.code);
      form.set("code_verifier", operation.codeVerifier);
      form.set("redirect_uri", operation.redirectUri);
      form.set("client_id", operation.clientId);
      if (operation.clientSecret) form.set("client_secret", operation.clientSecret);
      if (operation.resource) form.set("resource", operation.resource);
      try {
        const res = await postFormJson(operation.tokenEndpoint, form, signal);
        return parseTokenResponse(res);
      } catch (error) {
        log.warn("OAuth code exchange failed on worker", { error: String(error) });
        return {
          ok: false,
          errorCode: "network_error",
          errorDescription: error instanceof Error ? error.message : String(error),
        };
      }
    }

    case "startDeviceAuth": {
      const form = new URLSearchParams();
      form.set("client_id", operation.clientId);
      if (operation.scopes && operation.scopes.length > 0) {
        form.set("scope", operation.scopes.join(" "));
      }
      if (operation.resource) form.set("resource", operation.resource);
      try {
        const res = await postFormJson(operation.deviceAuthorizationEndpoint, form, signal);
        const deviceCode = asNonEmptyString(res.data?.["device_code"]);
        const userCode = asNonEmptyString(res.data?.["user_code"]);
        const verificationUri = asNonEmptyString(res.data?.["verification_uri"])
          ?? asNonEmptyString(res.data?.["verification_url"]);
        if (res.ok && deviceCode && userCode && verificationUri) {
          const expiresInRaw = res.data?.["expires_in"];
          const expiresIn = typeof expiresInRaw === "number" && expiresInRaw > 0
            ? Math.floor(expiresInRaw)
            : 900;
          const intervalRaw = res.data?.["interval"];
          const interval = typeof intervalRaw === "number" && intervalRaw > 0
            ? Math.floor(intervalRaw)
            : 5;
          return {
            ok: true,
            deviceCode,
            userCode,
            verificationUri,
            verificationUriComplete: asNonEmptyString(res.data?.["verification_uri_complete"]),
            expiresIn,
            interval,
          };
        }
        return {
          ok: false,
          statusCode: res.status,
          error: asNonEmptyString(res.data?.["error_description"])
            ?? asNonEmptyString(res.data?.["error"])
            ?? `Device authorization endpoint returned HTTP ${res.status}.`,
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }

    case "pollDeviceToken": {
      const form = new URLSearchParams();
      form.set("grant_type", "urn:ietf:params:oauth:grant-type:device_code");
      form.set("device_code", operation.deviceCode);
      form.set("client_id", operation.clientId);
      if (operation.clientSecret) form.set("client_secret", operation.clientSecret);
      if (operation.resource) form.set("resource", operation.resource);
      try {
        const res = await postFormJson(operation.tokenEndpoint, form, signal);
        const parsed = parseTokenResponse(res);
        if (parsed.ok) {
          return { status: "authorized", token: parsed };
        }
        if (parsed.errorCode === "authorization_pending") {
          return { status: "pending" };
        }
        if (parsed.errorCode === "slow_down") {
          return { status: "slow_down", intervalIncrementSeconds: 5 };
        }
        if (parsed.errorCode === "expired_token") {
          return { status: "expired", error: parsed.errorDescription };
        }
        if (parsed.errorCode === "access_denied") {
          return { status: "denied", error: parsed.errorDescription };
        }
        return { status: "error", error: parsed.errorDescription };
      } catch (error) {
        return {
          status: "error",
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }

    case "refreshToken": {
      const form = new URLSearchParams();
      form.set("grant_type", "refresh_token");
      form.set("refresh_token", operation.refreshToken);
      form.set("client_id", operation.clientId);
      if (operation.clientSecret) form.set("client_secret", operation.clientSecret);
      if (operation.scopes && operation.scopes.length > 0) {
        form.set("scope", operation.scopes.join(" "));
      }
      if (operation.resource) form.set("resource", operation.resource);
      try {
        const res = await postFormJson(operation.tokenEndpoint, form, signal);
        return parseTokenResponse(res);
      } catch (error) {
        return {
          ok: false,
          errorCode: "network_error",
          errorDescription: error instanceof Error ? error.message : String(error),
          authRequired: false,
        };
      }
    }

    case "verifyTools":
      return await verifyTools(operation.url, operation.headers, signal);

    case "verifyStdioTools":
      return await verifyStdioTools(
        {
          command: operation.command,
          args: operation.args,
          cwd: operation.cwd,
          env: operation.env,
        },
        signal,
      );
  }
}

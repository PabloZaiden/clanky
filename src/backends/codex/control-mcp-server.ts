/**
 * Ephemeral localhost Streamable HTTP MCP server used by Codex forked/resumed
 * threads to expose per-thread Clanky control tools (such as `clanky_send_to_parent`)
 * that cannot be overridden via `thread/fork` or `thread/resume` `dynamicTools`.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import type { ClankyControlToolDefinition } from "../clanky-control-tools";
import { controlResultContent } from "@/shared/control-tool-result";

const MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function jsonRpcResult(id: unknown, result: unknown): Response {
  return Response.json({ jsonrpc: "2.0", id: id ?? null, result });
}

function jsonRpcError(id: unknown, code: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
}

export class CodexControlMcpServer {
  private readonly token = randomBytes(32).toString("hex");
  private definitions: readonly ClankyControlToolDefinition[];
  private server: ReturnType<typeof Bun.serve> | null = null;
  private stopped = false;

  constructor(
    definitions: readonly ClankyControlToolDefinition[],
    private readonly invoke: (name: string, input: unknown) => Promise<unknown>,
  ) {
    this.definitions = [...definitions];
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
        void this.server.stop(true);
      } catch {
        // Ignore shutdown errors on already-stopped servers.
      }
      this.server = null;
    }
  }

  updateDefinitions(definitions: readonly ClankyControlToolDefinition[]): void {
    this.definitions = [...definitions];
  }

  getEndpoint(): { url: string; headers: Record<string, string>; toolNames: string[] } {
    if (!this.server) {
      this.start();
    }
    return {
      url: `http://127.0.0.1:${this.server!.port}/mcp`,
      headers: { Authorization: `Bearer ${this.token}` },
      toolNames: this.definitions.map((tool) => tool.name),
    };
  }

  private async handleRequest(request: Request): Promise<Response> {
    if (this.stopped) {
      return new Response("MCP server stopped", { status: 503 });
    }
    const url = new URL(request.url);
    if (url.pathname !== "/mcp") {
      return new Response("Not Found", { status: 404 });
    }
    const authHeader = request.headers.get("authorization") ?? "";
    if (!authHeader.startsWith("Bearer ") || !constantTimeEquals(authHeader.slice("Bearer ".length), this.token)) {
      return new Response("Unauthorized", { status: 401 });
    }
    if (request.method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const rawBytes = new Uint8Array(await request.arrayBuffer());
    if (rawBytes.byteLength > MAX_BODY_BYTES) {
      return jsonRpcError(null, -32600, "Request body exceeds size limit.");
    }
    let payload: unknown;
    try {
      payload = JSON.parse(Buffer.from(rawBytes).toString("utf8"));
    } catch {
      return jsonRpcError(null, -32700, "Invalid JSON-RPC payload.");
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return jsonRpcError(null, -32600, "Invalid JSON-RPC request.");
    }

    const message = payload as Record<string, unknown>;
    const method = typeof message["method"] === "string" ? message["method"] : "";
    const hasId = "id" in message && message["id"] !== undefined;
    const id = message["id"];

    if (!hasId) {
      // JSON-RPC notification (e.g. notifications/initialized).
      return new Response(null, { status: 202 });
    }

    switch (method) {
      case "initialize": {
        const params = message["params"];
        const requestedVersion = params && typeof params === "object" && typeof (params as Record<string, unknown>)["protocolVersion"] === "string"
          ? (params as Record<string, unknown>)["protocolVersion"] as string
          : DEFAULT_PROTOCOL_VERSION;
        return jsonRpcResult(id, {
          protocolVersion: requestedVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "clanky-side-chat", version: "1.0.0" },
        });
      }
      case "ping":
        return jsonRpcResult(id, {});
      case "tools/list":
        return jsonRpcResult(id, {
          tools: this.definitions.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
        });
      case "tools/call": {
        const params = message["params"];
        if (!params || typeof params !== "object" || Array.isArray(params)) {
          return jsonRpcError(id, -32602, "Invalid tool call params.");
        }
        const name = (params as Record<string, unknown>)["name"];
        const args = (params as Record<string, unknown>)["arguments"] ?? {};
        if (typeof name !== "string" || !this.definitions.some((tool) => tool.name === name)) {
          return jsonRpcError(id, -32602, `Unknown tool: ${String(name)}`);
        }
        try {
          const result = await this.invoke(name, args);
          const content = controlResultContent(result).map((item) => (
            item.type === "text"
              ? { type: "text" as const, text: item.text }
              : { type: "image" as const, data: item.data, mimeType: item.mimeType }
          ));
          const isError = typeof result === "object" && result !== null && "ok" in result && result.ok === false;
          return jsonRpcResult(id, { content, isError });
        } catch (error) {
          return jsonRpcResult(id, {
            content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
            isError: true,
          });
        }
      }
      default:
        return jsonRpcError(id, -32601, `Unsupported MCP method: ${method}`);
    }
  }
}

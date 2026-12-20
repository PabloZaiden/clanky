/**
 * Deterministic fake provider CLIs for black-box provider-auth E2E journeys.
 * Invoked via thin shell wrappers as:
 *   bun provider-auth-fixtures.ts <copilot|codex|opencode2|claude> <args...>
 */

import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseJsonRpcMessage, type JsonRpcMessage } from "./codex-json-rpc";

const provider = process.argv[2];
const args = process.argv.slice(3);
const stateDir = join(process.env["HOME"] ?? process.cwd(), ".e2e-provider-auth");
await mkdir(stateDir, { recursive: true, mode: 0o700 });

function statePath(name: string): string {
  return join(stateDir, `${name}.json`);
}

async function readState<T>(name: string, fallback: T): Promise<T> {
  const file = Bun.file(statePath(name));
  if (!await file.exists()) return fallback;
  try {
    return (await file.json()) as T;
  } catch {
    return fallback;
  }
}

async function writeState(name: string, value: unknown): Promise<void> {
  await Bun.write(statePath(name), JSON.stringify(value));
}

// =============================================================================
// 1. Fake Claude CLI (detection-only: `claude auth status`)
// =============================================================================

async function runClaude(): Promise<void> {
  if (args[0] === "--version" || args[0] === "-v") {
    process.stdout.write("2.1.322 (Claude Code)\n");
    process.exit(0);
  }
  if (args[0] === "auth" && args[1] === "status") {
    const state = await readState<{
      loggedIn: boolean;
      authMethod?: string;
      email?: string;
      subscriptionType?: string;
      apiProvider?: string;
    }>("claude", {
      loggedIn: false,
      authMethod: "none",
      apiProvider: "firstParty",
    });
    process.stdout.write(`${JSON.stringify(state)}\n`);
    process.exit(state.loggedIn ? 0 : 1);
  }
  process.stderr.write(`Unsupported fake claude args: ${args.join(" ")}\n`);
  process.exit(1);
}

// =============================================================================
// 2. Fake Codex CLI (`codex app-server` JSON-RPC over newline-delimited stdio)
// =============================================================================

interface CodexAuthState {
  account:
    | null
    | { type: "chatgpt"; email: string; planType: string }
    | { type: "apiKey" };
}

async function runCodex(): Promise<void> {
  if (args[0] === "--version" || args[0] === "-V") {
    process.stdout.write("codex-cli 0.160.1\n");
    process.exit(0);
  }

  const writeLine = (message: Record<string, unknown>): void => {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  };

  const pendingLogins = new Map<string, ReturnType<typeof setTimeout>>();

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      continue;
    }
    if (message.id === undefined || !message.method) continue;
    const params = message.params && typeof message.params === "object"
      ? (message.params as Record<string, unknown>)
      : {};

    try {
      switch (message.method) {
        case "initialize": {
          writeLine({ id: message.id, result: { userAgent: "codex-cli 0.160.1" } });
          break;
        }
        case "account/read": {
          const state = await readState<CodexAuthState>("codex", { account: null });
          writeLine({
            id: message.id,
            result: {
              account: state.account,
              requiresOpenaiAuth: state.account === null,
            },
          });
          break;
        }
        case "model/list": {
          const state = await readState<CodexAuthState>("codex", { account: null });
          const models = state.account
            ? [{
                id: "e2e-codex-authed-model",
                model: "e2e-codex-authed-model",
                upgrade: null,
                upgradeInfo: null,
                availabilityNux: null,
                displayName: "E2E Codex Authenticated",
                description: "Available after sign-in",
                modelSpecialty: null,
                hidden: false,
                supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Default" }],
                defaultReasoningEffort: "medium",
                inputModalities: ["text"],
                supportsPersonality: false,
                multiAgentVersion: null,
                additionalSpeedTiers: [],
                serviceTiers: [],
                defaultServiceTier: null,
                availableAccessPrograms: null,
                isDefault: true,
              }]
            : [];
          writeLine({ id: message.id, result: { data: models, nextCursor: null } });
          break;
        }
        case "account/login/start": {
          const loginType = params["type"];
          if (loginType === "apiKey") {
            const apiKey = typeof params["apiKey"] === "string" ? params["apiKey"] : "";
            if (!apiKey) {
              writeLine({ id: message.id, error: { code: -32602, message: "Missing apiKey" } });
              break;
            }
            await writeState("codex", { account: { type: "apiKey" } });
            writeLine({ id: message.id, result: { type: "apiKey" } });
            break;
          }
          if (loginType === "chatgptDeviceCode") {
            const loginId = `codex-login-${crypto.randomUUID()}`;
            const expiresAt = Math.floor(Date.now() / 1000) + 600;
            const delayFile = Bun.file(statePath("codex-delay"));
            const delayMs = await delayFile.exists()
              ? Number.parseInt((await delayFile.text()).trim(), 10) || 150
              : 150;
            const timer = setTimeout(() => {
              pendingLogins.delete(loginId);
              void writeState("codex", {
                account: {
                  type: "chatgpt",
                  email: "codex-e2e@example.com",
                  planType: "plus",
                },
              }).then(() => {
                writeLine({
                  method: "account/login/completed",
                  params: { loginId, success: true, error: null },
                });
              });
            }, delayMs);
            pendingLogins.set(loginId, timer);
            writeLine({
              id: message.id,
              result: {
                type: "chatgptDeviceCode",
                loginId,
                verificationUrl: "https://auth.openai.com/codex/device",
                userCode: "CDX-4242",
                expiresAt,
              },
            });
            break;
          }
          writeLine({
            id: message.id,
            error: { code: -32602, message: `Unsupported login type: ${String(loginType)}` },
          });
          break;
        }
        case "account/login/cancel": {
          const loginId = typeof params["loginId"] === "string" ? params["loginId"] : "";
          const timer = pendingLogins.get(loginId);
          if (timer) {
            clearTimeout(timer);
            pendingLogins.delete(loginId);
            writeLine({ id: message.id, result: { status: "canceled" } });
          } else {
            writeLine({ id: message.id, result: { status: "notFound" } });
          }
          break;
        }
        default: {
          writeLine({
            id: message.id,
            error: { code: -32601, message: `Unsupported method: ${message.method}` },
          });
          break;
        }
      }
    } catch (error) {
      writeLine({
        id: message.id,
        error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
      });
    }
  }
  for (const timer of pendingLogins.values()) clearTimeout(timer);
}

// =============================================================================
// 3. Fake Copilot CLI (Content-Length framed JSON-RPC stdio)
// =============================================================================

interface CopilotAuthState {
  isAuthenticated: boolean;
  authType?: string;
  login?: string;
  host?: string;
}

interface CopilotFlow {
  flowId: string;
  kind: string;
  host?: string;
  stage: "begin" | "device_code" | "waiting_consent" | "completed" | "cancelled";
}

async function runCopilot(): Promise<void> {
  if (args[0] === "--version" || args[0] === "-v") {
    process.stdout.write("1.0.113\n");
    process.exit(0);
  }

  const writeFrame = (message: Record<string, unknown>): void => {
    const body = JSON.stringify({ jsonrpc: "2.0", ...message });
    process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  };

  const flows = new Map<string, CopilotFlow>();

  const handleMessage = async (frame: JsonRpcMessage): Promise<void> => {
    if (frame.id === undefined || !frame.method) return;
    const params = frame.params && typeof frame.params === "object"
      ? (frame.params as Record<string, unknown>)
      : {};
    try {
      switch (frame.method) {
        case "connect":
        case "ping": {
          writeFrame({
            id: frame.id,
            result: { protocolVersion: 4, version: "1.0.113", timestamp: Date.now() },
          });
          break;
        }
        case "status.get": {
          writeFrame({ id: frame.id, result: { version: "1.0.113", protocolVersion: 4 } });
          break;
        }
        case "auth.getStatus": {
          const state = await readState<CopilotAuthState>("copilot", { isAuthenticated: false });
          writeFrame({ id: frame.id, result: state });
          break;
        }
        case "models.list": {
          const state = await readState<CopilotAuthState>("copilot", { isAuthenticated: false });
          const models = state.isAuthenticated
            ? [{
                id: "e2e-copilot-authed-model",
                name: "E2E Copilot Authenticated",
                capabilities: {
                  supports: { vision: true, reasoningEffort: false },
                  limits: { max_prompt_tokens: 32_000 },
                },
              }]
            : [];
          writeFrame({ id: frame.id, result: { models } });
          break;
        }
        case "session.create": {
          const sessionId = typeof params["sessionId"] === "string"
            ? params["sessionId"]
            : crypto.randomUUID();
          writeFrame({
            method: "session.event",
            params: {
              sessionId,
              event: {
                id: crypto.randomUUID(),
                timestamp: new Date().toISOString(),
                parentId: null,
                type: "session.start",
                data: {},
              },
            },
          });
          writeFrame({ id: frame.id, result: { sessionId, capabilities: {} } });
          break;
        }
        case "session.disconnect":
        case "session.detach":
        case "session.destroy":
        case "runtime.shutdown": {
          writeFrame({ id: frame.id, result: {} });
          break;
        }
        case "account.authenticate.begin": {
          const kind = typeof params["kind"] === "string" ? params["kind"] : "gitHub";
          const host = typeof params["host"] === "string" ? params["host"].trim() : undefined;
          const flowId = `copilot-flow-${crypto.randomUUID()}`;
          flows.set(flowId, { flowId, kind, host, stage: "begin" });
          writeFrame({
            id: frame.id,
            result: { flowId },
          });
          break;
        }
        case "account.authenticate.advance": {
          const flowId = typeof params["flowId"] === "string" ? params["flowId"] : "";
          const flow = flows.get(flowId);
          if (!flow || flow.stage === "cancelled") {
            writeFrame({
              id: frame.id,
              result: { kind: "failed", reason: "cancelled", message: "Flow not found or cancelled" },
            });
            break;
          }
          if (flow.stage === "begin") {
            flow.stage = "device_code";
            writeFrame({
              id: frame.id,
              result: {
                kind: "device-code",
                userCode: flow.kind === "gitHubEnterpriseCloud" ? "GHEC-7777" : "GH-9001",
                verificationUri: "https://github.com/login/device",
                expiresIn: 600,
                interval: 1,
              },
            });
            break;
          }
          if (flow.stage === "device_code") {
            await Bun.sleep(50);
            if (flows.get(flowId)?.stage === "cancelled") {
              writeFrame({
                id: frame.id,
                result: { kind: "failed", reason: "cancelled", message: "Cancelled" },
              });
              break;
            }
            if (flow.kind === "gitHubEnterpriseCloud") {
              const host = flow.host || "enterprise.ghe.com";
              flow.stage = "completed";
              await writeState("copilot", {
                isAuthenticated: true,
                authType: "user",
                login: "octo-enterprise",
                host,
              });
              writeFrame({
                id: frame.id,
                result: {
                  kind: "completed",
                  account: {
                    accountId: `ghec:${host}:octo-enterprise`,
                    host,
                    login: "octo-enterprise",
                    kind: "gitHubEnterpriseCloud",
                    supportsInference: true,
                  },
                },
              });
            } else {
              flow.stage = "waiting_consent";
              writeFrame({
                id: frame.id,
                result: { kind: "plaintext-consent-required" },
              });
            }
            break;
          }
          if (flow.stage === "waiting_consent") {
            if (params["allowPlaintext"] !== true) {
              flow.stage = "cancelled";
              writeFrame({
                id: frame.id,
                result: {
                  kind: "failed",
                  reason: "storage-declined",
                  message: "Plaintext credential storage was declined.",
                },
              });
              break;
            }
            flow.stage = "completed";
            await writeState("copilot", {
              isAuthenticated: true,
              authType: "user",
              login: "octo-e2e",
              host: "github.com",
            });
            writeFrame({
              id: frame.id,
              result: {
                kind: "completed",
                account: {
                  accountId: "github:octo-e2e",
                  host: "github.com",
                  login: "octo-e2e",
                  kind: "gitHub",
                  supportsInference: true,
                },
              },
            });
            break;
          }
          writeFrame({
            id: frame.id,
            result: {
              kind: "completed",
              account: {
                accountId: "github:octo-e2e",
                host: "github.com",
                login: "octo-e2e",
                kind: "gitHub",
                supportsInference: true,
              },
            },
          });
          break;
        }
        case "account.authenticate.cancel": {
          const flowId = typeof params["flowId"] === "string" ? params["flowId"] : "";
          const flow = flows.get(flowId);
          if (flow) flow.stage = "cancelled";
          writeFrame({ id: frame.id, result: {} });
          break;
        }
        default: {
          writeFrame({
            id: frame.id,
            error: { code: -32601, message: `Unsupported copilot method: ${frame.method}` },
          });
          break;
        }
      }
    } catch (error) {
      writeFrame({
        id: frame.id,
        error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
      });
    }
  };

  let buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
    while (true) {
      const sepIndex = buffer.indexOf("\r\n\r\n");
      if (sepIndex < 0) break;
      const header = buffer.subarray(0, sepIndex).toString("utf8");
      const lengthMatch = /Content-Length:\s*(\d+)/i.exec(header);
      if (!lengthMatch) {
        buffer = buffer.subarray(sepIndex + 4);
        continue;
      }
      const length = Number.parseInt(lengthMatch[1]!, 10);
      const bodyStart = sepIndex + 4;
      if (buffer.length < bodyStart + length) break;
      const rawBody = buffer.subarray(bodyStart, bodyStart + length).toString("utf8");
      buffer = buffer.subarray(bodyStart + length);
      const frame = parseJsonRpcMessage(JSON.parse(rawBody));
      void handleMessage(frame);
    }
  }
}

// =============================================================================
// 4. Fake OpenCode 2 CLI (`opencode2 serve`)
// =============================================================================

interface OpenCodeAuthState {
  connected: string[];
  asyncHydration?: boolean;
  freeModels?: boolean;
}

interface OpenCodeAttempt {
  attemptID: string;
  integrationID: string;
  mode: "auto" | "code";
  polls: number;
  status: "pending" | "complete" | "failed" | "expired";
}

async function runOpenCode(): Promise<void> {
  if (args[0] === "--version" || args[0] === "-v") {
    process.stdout.write("2.0.22\n");
    process.exit(0);
  }

  const password = process.env["OPENCODE_SERVER_PASSWORD"] ?? "";
  const attempts = new Map<string, OpenCodeAttempt>();
  const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const encoder = new TextEncoder();
  let hydrated = false;
  let hydrationScheduled = false;
  let sawInitialIntegration = false;
  let sawInitialPlugin = false;

  const broadcastEvent = (type: string, directory?: string): void => {
    const payload = encoder.encode(
      `data: ${JSON.stringify({
        id: crypto.randomUUID(),
        created: Date.now(),
        type,
        ...(directory ? { location: { directory } } : {}),
        data: {},
      })}\n\n`,
    );
    for (const stream of streams) {
      try {
        stream.enqueue(payload);
      } catch {
        streams.delete(stream);
      }
    }
  };

  const maybeCompleteHydration = (directory?: string): void => {
    if (hydrated || hydrationScheduled || !sawInitialIntegration || !sawInitialPlugin) return;
    hydrationScheduled = true;
    setImmediate(() => {
      hydrated = true;
      broadcastEvent("integration.updated", directory);
      broadcastEvent("model.updated", directory);
      broadcastEvent("plugin.updated", directory);
    });
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, srv) {
      if (
        password
        && request.headers.get("authorization")
          !== `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
      ) {
        return new Response(null, { status: 401 });
      }
      const url = new URL(request.url);
      const path = url.pathname;
      const locationDir = url.searchParams.get("location[directory]") ?? undefined;

      if (path === "/api/info") {
        const state = await readState<OpenCodeAuthState>("opencode", { connected: [] });
        return Response.json({ version: state.asyncHydration ? "2.6.4" : "2.0.22" });
      }
      if (path === "/api/plugin") {
        const state = await readState<OpenCodeAuthState>("opencode", { connected: [] });
        if (state.asyncHydration && !hydrated) {
          sawInitialPlugin = true;
          maybeCompleteHydration(locationDir);
          return Response.json({ data: [] });
        }
        return Response.json({
          data: state.asyncHydration
            ? [{ id: "opencode.builtin", source: { type: "builtin" }, state: { status: "active" } }]
            : [],
        });
      }
      if (path === "/api/shell") return Response.json({ data: [] });
      if (path === "/api/event") {
        srv.timeout(request, 0);
        let controller: ReadableStreamDefaultController<Uint8Array>;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              controller = stream;
              streams.add(stream);
              stream.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    id: crypto.randomUUID(),
                    created: Date.now(),
                    type: "server.connected",
                    data: {},
                  })}\n\n`,
                ),
              );
            },
            cancel() {
              streams.delete(controller);
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }

      if (path === "/api/model") {
        const state = await readState<OpenCodeAuthState>("opencode", { connected: [] });
        if (state.asyncHydration && !hydrated) {
          return Response.json({ data: [] });
        }
        const data = [
          ...(state.freeModels
            ? [{
                id: "e2e-opencode-free-model",
                providerID: "opencode",
                name: "E2E OpenCode Free",
                enabled: true,
                variants: [],
              }]
            : []),
          ...(state.connected.length > 0
            ? [{
                id: "e2e-opencode-authed-model",
                providerID: state.connected[0]!,
                name: "E2E OpenCode Authenticated",
                enabled: true,
                variants: [],
              }]
            : []),
        ];
        return Response.json({ data });
      }

      if (path === "/api/integration" && request.method === "GET") {
        const state = await readState<OpenCodeAuthState>("opencode", { connected: [] });
        if (state.asyncHydration && !hydrated) {
          sawInitialIntegration = true;
          maybeCompleteHydration(locationDir);
          return Response.json({ data: [] });
        }
        const has = (id: string) => state.connected.includes(id);
        return Response.json({
          data: [
            {
              id: "github-copilot",
              name: "GitHub Copilot",
              methods: [{ type: "oauth", id: "device", label: "GitHub device login" }],
              connections: has("github-copilot") ? [{ id: "conn-gh", label: "GitHub Copilot" }] : [],
            },
            {
              id: "openai",
              name: "OpenAI",
              methods: [
                { type: "oauth", id: "oauth-code", label: "Browser OAuth code" },
                { type: "key", label: "API key" },
              ],
              connections: has("openai") ? [{ id: "conn-oa", label: "OpenAI" }] : [],
            },
          ],
        });
      }

      const keyMatch = /^\/api\/integration\/([^/]+)\/connect\/key$/.exec(path);
      if (keyMatch && request.method === "POST") {
        const integrationID = decodeURIComponent(keyMatch[1]!);
        const body = (await request.json()) as { key?: string };
        if (!body.key) return Response.json({ message: "Missing key" }, { status: 400 });
        const state = await readState<OpenCodeAuthState>("opencode", { connected: [] });
        if (!state.connected.includes(integrationID)) {
          state.connected.push(integrationID);
          await writeState("opencode", state);
        }
        return new Response(null, { status: 204 });
      }

      const oauthStartMatch = /^\/api\/integration\/([^/]+)\/connect\/oauth$/.exec(path);
      if (oauthStartMatch && request.method === "POST") {
        const integrationID = decodeURIComponent(oauthStartMatch[1]!);
        const body = (await request.json()) as { methodID?: string };
        const attemptID = `oc-attempt-${crypto.randomUUID()}`;
        const mode: "auto" | "code" = body.methodID === "oauth-code" ? "code" : "auto";
        attempts.set(attemptID, {
          attemptID,
          integrationID,
          mode,
          polls: 0,
          status: "pending",
        });
        const now = Date.now();
        return Response.json({
          data: {
            attemptID,
            mode,
            paste: mode === "code",
            url: mode === "code"
              ? "https://auth.example.com/oauth/authorize"
              : "https://github.com/login/device",
            instructions: mode === "code"
              ? "Paste the authorization code returned by the browser."
              : "Enter device code OC-1234",
            time: { created: now, expires: now + 10 * 60_000 },
          },
        });
      }

      const oauthCompleteMatch = /^\/api\/integration\/([^/]+)\/connect\/oauth\/([^/]+)\/complete$/.exec(path);
      if (oauthCompleteMatch && request.method === "POST") {
        const integrationID = decodeURIComponent(oauthCompleteMatch[1]!);
        const attemptID = decodeURIComponent(oauthCompleteMatch[2]!);
        const attempt = attempts.get(attemptID);
        if (!attempt) return new Response(null, { status: 404 });
        const body = (await request.json()) as { code?: string };
        if (!body.code) return Response.json({ message: "Missing code" }, { status: 400 });
        attempt.status = "complete";
        const state = await readState<OpenCodeAuthState>("opencode", { connected: [] });
        if (!state.connected.includes(integrationID)) {
          state.connected.push(integrationID);
          await writeState("opencode", state);
        }
        return new Response(null, { status: 204 });
      }

      const oauthAttemptMatch = /^\/api\/integration\/([^/]+)\/connect\/oauth\/([^/]+)$/.exec(path);
      if (oauthAttemptMatch) {
        const integrationID = decodeURIComponent(oauthAttemptMatch[1]!);
        const attemptID = decodeURIComponent(oauthAttemptMatch[2]!);
        const attempt = attempts.get(attemptID);
        if (!attempt) return new Response(null, { status: 404 });
        if (request.method === "DELETE") {
          attempts.delete(attemptID);
          return new Response(null, { status: 204 });
        }
        if (request.method === "GET") {
          if (attempt.mode === "auto" && attempt.status === "pending") {
            attempt.polls += 1;
            if (attempt.polls >= 1) {
              attempt.status = "complete";
              const state = await readState<OpenCodeAuthState>("opencode", { connected: [] });
              if (!state.connected.includes(integrationID)) {
                state.connected.push(integrationID);
                await writeState("opencode", state);
              }
            }
          }
          return Response.json({ data: { status: attempt.status } });
        }
      }

      return new Response(null, { status: 404 });
    },
  });

  process.stdout.write(`${JSON.stringify({ url: server.url.origin })}\n`);
  const close = async () => {
    for (const stream of streams) stream.close();
    streams.clear();
    await server.stop(true);
  };
  process.on("SIGTERM", () => {
    void close().finally(() => process.exit(0));
  });
  for await (const _chunk of Bun.stdin.stream()) {
    // Wait until stdin closes.
  }
  await close();
}

switch (provider) {
  case "claude":
    await runClaude();
    break;
  case "codex":
    await runCodex();
    break;
  case "copilot":
    await runCopilot();
    break;
  case "opencode2":
    await runOpenCode();
    break;
  default:
    process.stderr.write(`Unknown provider fixture: ${String(provider)}\n`);
    process.exit(1);
}

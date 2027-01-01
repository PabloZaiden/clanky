/**
 * Deterministic fake `@xai-official/grok` CLI for black-box E2E tests.
 * Speaks real ACP + `_x.ai/*` JSON-RPC 2.0 over newline-delimited stdio.
 */

import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  BACKGROUND_DELEGATED,
  backgroundControlRequests,
  backgroundWork,
  readBackgroundFile,
} from "./background-work";

const args = process.argv.slice(2);
const grokHome = process.env["GROK_HOME"] ?? join(process.env["HOME"] ?? process.cwd(), ".grok");
const stateDir = join(grokHome, "e2e-grok-state");
await mkdir(stateDir, { recursive: true, mode: 0o700 });

const sessionsDir = join(stateDir, "sessions");
await mkdir(sessionsDir, { recursive: true, mode: 0o700 });

if (args[0] === "--version" || args[0] === "-V") {
  process.stdout.write("grok 1.0.122\n");
  process.exit(0);
}

if (args[0] === "update") {
  process.stdout.write("Grok CLI is already up to date (1.0.122).\n");
  process.exit(0);
}

interface StoredUpdate {
  sessionUpdate: string;
  [key: string]: unknown;
}

interface StoredSession {
  sessionId: string;
  parentSessionId?: string;
  subagentType?: string;
  cwd: string;
  title?: string;
  model: string;
  reasoningEffort: string;
  createdAt: string;
  updatedAt: string;
  sdkServers: Array<{ name: string; serverId: string }>;
  hookIds: string[];
  askUserQuestion: boolean;
  updates: StoredUpdate[];
}

function sessionFilePath(sessionId: string): string {
  return join(sessionsDir, `${encodeURIComponent(sessionId)}.json`);
}

async function saveSession(session: StoredSession): Promise<void> {
  await Bun.write(sessionFilePath(session.sessionId), JSON.stringify(session));
}

async function loadSession(sessionId: string): Promise<StoredSession | null> {
  const file = Bun.file(sessionFilePath(sessionId));
  if (!await file.exists()) return null;
  try {
    return (await file.json()) as StoredSession;
  } catch {
    return null;
  }
}

async function listStoredSessions(): Promise<StoredSession[]> {
  const glob = new Bun.Glob("*.json");
  const results: StoredSession[] = [];
  for await (const entry of glob.scan(sessionsDir)) {
    try {
      const parsed = (await Bun.file(join(sessionsDir, entry)).json()) as StoredSession;
      if (parsed && typeof parsed.sessionId === "string") {
        results.push(parsed);
      }
    } catch {
      // Skip malformed files.
    }
  }
  results.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return results;
}

const MODELS = [
  {
    modelId: "grok-4",
    name: "Grok 4",
    description: "Flagship Grok reasoning model",
    _meta: {
      totalContextTokens: 256_000,
      maxOutputTokens: 32_768,
      supportsReasoningEffort: true,
      reasoningEffort: "medium",
      reasoningEfforts: [
        { id: "xhigh", value: "xhigh", label: "Extra High", default: false },
        { id: "high", value: "high", label: "High", default: false },
        { id: "medium", value: "medium", label: "Medium", default: true },
        { id: "low", value: "low", label: "Low", default: false },
      ],
    },
  },
  {
    modelId: "grok-4-fast",
    name: "Grok 4 Fast",
    description: "Fast Grok coding model",
    _meta: {
      totalContextTokens: 256_000,
      maxOutputTokens: 16_384,
      supportsReasoningEffort: true,
      reasoningEffort: "low",
      reasoningEfforts: [
        { id: "high", value: "high", label: "High", default: false },
        { id: "low", value: "low", label: "Low", default: true },
      ],
    },
  },
];

function buildConfigOptions(model: string, reasoningEffort: string) {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: model,
      options: MODELS.map((m) => ({ value: m.modelId, name: m.name, description: m.description })),
    },
    {
      id: "reasoning_effort",
      name: "Reasoning Effort",
      category: "thought_level",
      type: "select",
      currentValue: reasoningEffort,
      options: [
        { value: "xhigh", name: "Extra High" },
        { value: "high", name: "High" },
        { value: "medium", name: "Medium" },
        { value: "low", name: "Low" },
      ],
    },
  ];
}

function sendJson(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

let nextReverseId = 1;
const pendingReverse = new Map<
  number,
  { resolve: (value: unknown) => void; reject: (error: Error) => void }
>();

function sendReverseRequest<T = unknown>(method: string, params: Record<string, unknown>): Promise<T> {
  const id = nextReverseId++;
  return new Promise<T>((resolve, reject) => {
    pendingReverse.set(id, {
      resolve: (value) => resolve(value as T),
      reject,
    });
    sendJson({ jsonrpc: "2.0", id, method, params });
  });
}

function emitUpdate(session: StoredSession, update: StoredUpdate, targetSessionId = session.sessionId): void {
  if (targetSessionId === session.sessionId) {
    session.updates.push(update);
    session.updatedAt = new Date().toISOString();
  }
  sendJson({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: targetSessionId,
      update,
    },
  });
}

async function runPreToolHook(
  session: StoredSession,
  toolName: string,
  toolInput: Record<string, unknown>,
  options?: { sessionId?: string; subagentType?: string },
): Promise<{ decision: string; systemMessage?: string }> {
  if (session.hookIds.length === 0) return { decision: "continue" };
  try {
    const response = await sendReverseRequest<Record<string, unknown>>("_x.ai/hooks/run", {
      hookCallbackId: session.hookIds[0],
      envelope: {
        sessionId: options?.sessionId ?? session.sessionId,
        ...(options?.subagentType ? { subagentType: options.subagentType } : {}),
        payload: {
          toolName,
          toolInput,
        },
      },
    });
    return {
      decision: typeof response?.["decision"] === "string" ? response["decision"] : "continue",
      systemMessage: typeof response?.["systemMessage"] === "string" ? response["systemMessage"] : undefined,
    };
  } catch {
    return { decision: "continue" };
  }
}

async function callSdkMcpTool(
  session: StoredSession,
  serverName: string,
  toolName: string,
  toolInput: Record<string, unknown>,
  options?: { sessionId?: string; subagentType?: string },
): Promise<{ denied?: string; output?: unknown }> {
  const fullName = `mcp__${serverName}__${toolName}`;
  const hook = await runPreToolHook(session, fullName, toolInput, options);
  if (hook.decision === "deny") {
    return { denied: hook.systemMessage ?? "Denied by PreToolUse hook" };
  }

  const server = session.sdkServers.find((entry) => entry.name === serverName);
  if (!server) {
    return { denied: `SDK MCP server '${serverName}' not registered` };
  }

  const toolCallId = `grok-call-${crypto.randomUUID().slice(0, 8)}`;
  const targetSessionId = options?.sessionId ?? session.sessionId;
  emitUpdate(session, {
    sessionUpdate: "tool_call",
    toolCallId,
    title: fullName,
    kind: "other",
    status: "in_progress",
    rawInput: toolInput,
  }, targetSessionId);

  const rpcResponse = await sendReverseRequest<{
    result?: { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
    error?: { message?: string };
  }>("_x.ai/mcp/sdk_call", {
    serverId: server.serverId,
    message: {
      jsonrpc: "2.0",
      id: `mcp-${nextReverseId++}`,
      method: "tools/call",
      params: { name: toolName, arguments: toolInput },
    },
  });

  let parsedOutput: unknown = rpcResponse?.result ?? rpcResponse?.error ?? null;
  const firstText = rpcResponse?.result?.content?.find((item) => typeof item.text === "string")?.text;
  if (firstText) {
    try {
      parsedOutput = JSON.parse(firstText);
    } catch {
      parsedOutput = firstText;
    }
  }

  emitUpdate(session, {
    sessionUpdate: "tool_call_update",
    toolCallId,
    title: fullName,
    status: rpcResponse?.error || rpcResponse?.result?.isError ? "failed" : "completed",
    rawOutput: parsedOutput,
  }, targetSessionId);

  return { output: parsedOutput };
}

interface ActiveTurnState {
  cancelled: boolean;
  interjections: string[];
  wakeInterject?: () => void;
}

const activeSessions = new Map<string, StoredSession>();
const activeTurns = new Map<string, ActiveTurnState>();
const backgroundControllers = new Set<AbortController>();

function extractPromptText(prompt: unknown): string {
  if (!Array.isArray(prompt)) return "";
  return prompt
    .map((block) => {
      if (block && typeof block === "object" && (block as Record<string, unknown>)["type"] === "text") {
        const text = (block as Record<string, unknown>)["text"];
        return typeof text === "string" ? text : "";
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function parseLineJsonRequests<T>(promptText: string, prefix: string): T[] {
  return promptText
    .split("\n")
    .filter((line) => line.startsWith(prefix))
    .flatMap((line) => {
      const parsed = JSON.parse(line.slice(prefix.length));
      return Array.isArray(parsed) ? (parsed as T[]) : [parsed as T];
    });
}

async function handlePrompt(
  rpcId: number | string,
  params: Record<string, unknown>,
): Promise<void> {
  const sessionId = String(params["sessionId"] ?? "");
  const session = activeSessions.get(sessionId) ?? await loadSession(sessionId);
  if (!session) {
    sendJson({ jsonrpc: "2.0", id: rpcId, error: { code: -32001, message: `Session '${sessionId}' not found` } });
    return;
  }
  activeSessions.set(sessionId, session);

  const promptText = extractPromptText(params["prompt"]);
  if (!session.title) {
    session.title = promptText.slice(0, 80);
  }
  session.updates.push({
    sessionUpdate: "user_message_chunk",
    content: { type: "text", text: promptText },
  });

  const turnState: ActiveTurnState = { cancelled: false, interjections: [] };
  activeTurns.set(sessionId, turnState);

  try {
    // 1. Quota error trigger for provider-quota E2E tests.
    const quotaMatch = /quota to reset at ([^\s]+)/i.exec(promptText);
    if (quotaMatch) {
      sendJson({
        jsonrpc: "2.0",
        id: rpcId,
        error: {
          code: -32000,
          message: `Rate limit exceeded: quota exceeded, resets at ${quotaMatch[1]}`,
        },
      });
      return;
    }

    // 2. Steering test trigger: wait briefly for `_x.ai/interject`.
    if (promptText.includes("[wait-for-steer]")) {
      emitUpdate(session, {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Working on initial instruction..." },
      });
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 4_000);
        turnState.wakeInterject = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      const reply = turnState.cancelled
        ? "Turn cancelled."
        : turnState.interjections.length > 0
          ? `Steered with: ${turnState.interjections.join(" | ")}`
          : "Completed without steering.";
      emitUpdate(session, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: reply },
      });
      await saveSession(session);
      sendJson({
        jsonrpc: "2.0",
        id: rpcId,
        result: { stopReason: turnState.cancelled ? "cancelled" : "end_turn" },
      });
      return;
    }

    // 3. Interactive question trigger (`_x.ai/ask_user_question`).
    if (promptText.includes("[ask-question]")) {
      const response = await sendReverseRequest<Record<string, unknown>>("_x.ai/ask_user_question", {
        sessionId,
        questions: [
          {
            header: "Environment",
            question: "Which target environment?",
            options: [
              { label: "Staging", description: "Deploy to staging" },
              { label: "Production", description: "Deploy to production" },
            ],
            multiSelect: false,
          },
        ],
      });
      const outcome = typeof response?.["outcome"] === "string" ? response["outcome"] : "cancelled";
      const answers = response?.["answers"] && typeof response["answers"] === "object"
        ? (response["answers"] as Record<string, string[]>)
        : {};
      const chosen = Object.values(answers).flat().join(", ");
      const text = outcome === "accepted"
        ? `Question answered: ${chosen}`
        : "Question was cancelled.";
      emitUpdate(session, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      });
      await saveSession(session);
      sendJson({ jsonrpc: "2.0", id: rpcId, result: { stopReason: "end_turn" } });
      return;
    }

    // 4. Subagent spawn + strict control-tool isolation test.
    if (promptText.includes("[spawn-subagent-isolation]")) {
      const childId = `grok-sub-${crypto.randomUUID().slice(0, 8)}`;
      const spawnToolId = `grok-task-${crypto.randomUUID().slice(0, 8)}`;
      const now = new Date().toISOString();
      const childSession: StoredSession = {
        sessionId: childId,
        parentSessionId: sessionId,
        subagentType: "explore",
        cwd: session.cwd,
        title: "Explore repository",
        model: session.model,
        reasoningEffort: session.reasoningEffort,
        createdAt: now,
        updatedAt: now,
        sdkServers: [],
        hookIds: session.hookIds,
        askUserQuestion: false,
        updates: [
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Subagent inspecting files." },
          },
        ],
      };
      activeSessions.set(childId, childSession);
      await saveSession(childSession);
      emitUpdate(session, {
        sessionUpdate: "tool_call",
        toolCallId: spawnToolId,
        title: "Task",
        kind: "other",
        status: "in_progress",
        rawInput: { description: "Explore repository" },
      });
      emitUpdate(session, {
        sessionUpdate: "subagent_spawned",
        subagentSessionId: childId,
        parentSessionId: sessionId,
        description: "Explore repository",
        spawningToolCallId: spawnToolId,
        model: session.model,
      }, childId);
      emitUpdate(session, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Subagent inspecting files." },
      }, childId);

      // Subagent attempts to invoke Clanky control tool — must be DENIED by PreToolUse hook!
      const attempt = await callSdkMcpTool(
        session,
        "clanky_control",
        "clanky_list_workspaces",
        { cursor: null, limit: null },
        { sessionId: childId, subagentType: "explore" },
      );

      emitUpdate(session, {
        sessionUpdate: "subagent_finished",
        subagentSessionId: childId,
        parentSessionId: sessionId,
        status: "completed",
      }, childId);
      emitUpdate(session, {
        sessionUpdate: "tool_call_update",
        toolCallId: spawnToolId,
        title: "Task",
        status: "completed",
        rawOutput: { denied: attempt.denied ?? null },
      });

      const summary = attempt.denied
        ? `Subagent completed; control denied: ${attempt.denied}`
        : "Subagent unexpectedly allowed control tool!";
      emitUpdate(session, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: summary },
      });
      await saveSession(session);
      sendJson({ jsonrpc: "2.0", id: rpcId, result: { stopReason: "end_turn" } });
      return;
    }

    // 5. Secret file request (`clanky_request_secret`).
    const secretRequests = parseLineJsonRequests<{
      identifier: string;
      label: string;
      reason: string;
    }>(promptText, "Secret request: ");
    if (secretRequests.length > 0) {
      const req = secretRequests[0]!;
      const result = await callSdkMcpTool(session, "clanky_secrets", "clanky_request_secret", req);
      const outputRecord = result.output && typeof result.output === "object"
        ? (result.output as Record<string, unknown>)
        : {};
      const secretPath = typeof outputRecord["path"] === "string" ? outputRecord["path"] : "";
      let reply = "Secret file unavailable.";
      if (secretPath && await Bun.file(secretPath).exists()) {
        const rawSecret = await Bun.file(secretPath).text();
        const digest = new Bun.CryptoHasher("sha256").update(rawSecret).digest("hex");
        reply = `Secret file used: ${digest}`;
      }
      emitUpdate(session, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: reply },
      });
      await saveSession(session);
      sendJson({ jsonrpc: "2.0", id: rpcId, result: { stopReason: "end_turn" } });
      return;
    }

    // 6. Background work delegation + asynchronous continuation with control tools.
    const bg = backgroundWork(promptText);
    if (bg) {
      const bgRequests = backgroundControlRequests(promptText);
      emitUpdate(session, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: BACKGROUND_DELEGATED },
      });
      await saveSession(session);
      sendJson({ jsonrpc: "2.0", id: rpcId, result: { stopReason: "end_turn" } });

      const controller = new AbortController();
      backgroundControllers.add(controller);
      void (async () => {
        try {
          const report = await readBackgroundFile(bg.resultPath, controller.signal);
          if (report === undefined || controller.signal.aborted) return;
          emitUpdate(session, { sessionUpdate: "turn_started" });
          const results: unknown[] = [];
          for (const req of bgRequests) {
            const call = await callSdkMcpTool(session, "clanky_control", req.name, req.input);
            results.push(call.output ?? { error: call.denied });
          }
          emitUpdate(session, {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: `${report}\nBackground control results: ${JSON.stringify(results)}`,
            },
          });
          emitUpdate(session, { sessionUpdate: "turn_completed" });
          await saveSession(session);
        } catch {
          // Aborted or closed.
        } finally {
          backgroundControllers.delete(controller);
        }
      })();
      return;
    }

    // 7. Standard Clanky control requests on the root session.
    const controlRequests = parseLineJsonRequests<{
      name: string;
      input: Record<string, unknown>;
    }>(promptText, "Control request: ");
    const controlResults: unknown[] = [];
    for (const req of controlRequests) {
      const call = await callSdkMcpTool(session, "clanky_control", req.name, req.input);
      controlResults.push(call.output ?? { error: call.denied });
    }

    const reply = controlResults.length > 0
      ? `Control results: ${JSON.stringify(controlResults)}`
      : `Grok (${session.model}/${session.reasoningEffort || "default"}) received: ${promptText}`;

    emitUpdate(session, {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Thinking through the request." },
    });
    emitUpdate(session, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: reply },
    });

    await saveSession(session);
    sendJson({ jsonrpc: "2.0", id: rpcId, result: { stopReason: "end_turn" } });
  } finally {
    activeTurns.delete(sessionId);
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => {
  for (const controller of backgroundControllers) {
    controller.abort();
  }
});

for await (const rawLine of rl) {
  const line = rawLine.trim();
  if (!line) continue;

  let message: Record<string, unknown>;
  try {
    message = JSON.parse(line) as Record<string, unknown>;
  } catch {
    continue;
  }

  // Handle responses to our reverse JSON-RPC requests (`_x.ai/mcp/sdk_call`, `_x.ai/hooks/run`, `_x.ai/ask_user_question`).
  if (!("method" in message) && typeof message["id"] === "number") {
    const pending = pendingReverse.get(message["id"]);
    if (pending) {
      pendingReverse.delete(message["id"]);
      if (message["error"]) {
        const err = message["error"] as Record<string, unknown>;
        pending.reject(new Error(typeof err["message"] === "string" ? err["message"] : "RPC error"));
      } else {
        pending.resolve(message["result"]);
      }
    }
    continue;
  }

  const method = typeof message["method"] === "string" ? message["method"] : "";
  const id = message["id"] as number | string | undefined;
  const params = message["params"] && typeof message["params"] === "object"
    ? (message["params"] as Record<string, unknown>)
    : {};

  // Notifications without an id (e.g., `session/cancel`).
  if (id === undefined) {
    if (method === "session/cancel") {
      const sessionId = String(params["sessionId"] ?? "");
      const turn = activeTurns.get(sessionId);
      if (turn) {
        turn.cancelled = true;
        turn.wakeInterject?.();
      }
    }
    continue;
  }

  switch (method) {
    case "initialize": {
      sendJson({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "grok", version: "1.0.122", title: "Grok Build" },
          agentCapabilities: { loadSession: true },
          authMethods: [{ id: "xai", name: "xAI" }],
          _meta: {
            modelState: {
              currentModelId: "grok-4",
              availableModels: MODELS,
            },
          },
        },
      });
      break;
    }

    case "_x.ai/auth/info": {
      sendJson({
        jsonrpc: "2.0",
        id,
        result: {
          authenticated: true,
          method: "xai_oauth",
          email: "grok-e2e@example.com",
          subscriptionTier: "SuperGrok",
        },
      });
      break;
    }

    case "_x.ai/billing": {
      sendJson({
        jsonrpc: "2.0",
        id,
        result: {
          subscription_tier: "SuperGrok",
          billing_type: "subscription",
          config: {
            creditUsagePercent: 31,
            currentPeriod: {
              type: "monthly",
              start: "2026-04-01T00:00:00.000Z",
              end: "2026-05-01T00:00:00.000Z",
            },
            prepaidBalance: { val: 42.5, currency: "USD" },
          },
        },
      });
      break;
    }

    case "session/new": {
      const meta = (params["_meta"] && typeof params["_meta"] === "object"
        ? (params["_meta"] as Record<string, unknown>)
        : {});
      const sdkServers = Array.isArray(meta["x.ai/mcp/servers"])
        ? (meta["x.ai/mcp/servers"] as Array<{ name: string; serverId: string }>)
        : [];
      const hooks = meta["x.ai/hooks"] && typeof meta["x.ai/hooks"] === "object"
        ? (meta["x.ai/hooks"] as Record<string, Array<{ hookCallbackIds?: string[] }>>)
        : {};
      const hookIds = (hooks["PreToolUse"] ?? []).flatMap((h) => h.hookCallbackIds ?? []);
      const sessionId = `grok-session-${crypto.randomUUID().slice(0, 8)}`;
      const now = new Date().toISOString();
      const session: StoredSession = {
        sessionId,
        cwd: String(params["cwd"] ?? process.cwd()),
        model: "grok-4",
        reasoningEffort: "medium",
        createdAt: now,
        updatedAt: now,
        sdkServers,
        hookIds,
        askUserQuestion: meta["askUserQuestion"] !== false,
        updates: [],
      };
      activeSessions.set(sessionId, session);
      void (async () => {
        try {
          await saveSession(session);
          // Match real `grok` behavior: discover SDK MCP servers during `session/new` before returning `sessionId`.
          for (const srv of sdkServers) {
            const discoverResponse = await sendReverseRequest("_x.ai/mcp/sdk_call", {
              serverId: srv.serverId,
              message: { jsonrpc: "2.0", id: 0, method: "server/discover", params: {} },
            });
            const nestedError = discoverResponse && typeof discoverResponse === "object"
              ? (discoverResponse as { error?: { code?: number; message?: string } }).error
              : undefined;
            if (nestedError) {
              activeSessions.delete(sessionId);
              sendJson({
                jsonrpc: "2.0",
                id,
                error: {
                  code: typeof nestedError.code === "number" ? nestedError.code : -32603,
                  message: nestedError.message ?? `SDK MCP discovery failed for ${srv.serverId}`,
                },
              });
              return;
            }
          }
          sendJson({
            jsonrpc: "2.0",
            id,
            result: {
              sessionId,
              configOptions: buildConfigOptions(session.model, session.reasoningEffort),
              models: { currentModelId: session.model, availableModels: MODELS },
            },
          });
        } catch (error) {
          activeSessions.delete(sessionId);
          sendJson({
            jsonrpc: "2.0",
            id,
            error: {
              code: -32603,
              message: error instanceof Error ? error.message : String(error),
            },
          });
        }
      })();
      break;
    }

    case "session/load": {
      const sessionId = String(params["sessionId"] ?? "");
      const existing = activeSessions.get(sessionId) ?? await loadSession(sessionId);
      if (!existing) {
        sendJson({ jsonrpc: "2.0", id, error: { code: -32001, message: `Session '${sessionId}' not found` } });
        break;
      }
      const meta = (params["_meta"] && typeof params["_meta"] === "object"
        ? (params["_meta"] as Record<string, unknown>)
        : {});
      if (Array.isArray(meta["x.ai/mcp/servers"])) {
        existing.sdkServers = meta["x.ai/mcp/servers"] as Array<{ name: string; serverId: string }>;
      }
      if (meta["x.ai/hooks"] && typeof meta["x.ai/hooks"] === "object") {
        const hooks = meta["x.ai/hooks"] as Record<string, Array<{ hookCallbackIds?: string[] }>>;
        existing.hookIds = (hooks["PreToolUse"] ?? []).flatMap((h) => h.hookCallbackIds ?? []);
      }
      activeSessions.set(sessionId, existing);
      sendJson({
        jsonrpc: "2.0",
        id,
        result: {
          sessionId,
          configOptions: buildConfigOptions(existing.model, existing.reasoningEffort),
          models: { currentModelId: existing.model, availableModels: MODELS },
        },
      });
      break;
    }

    case "_x.ai/session/fork": {
      const sourceId = String(params["sourceSessionId"] ?? params["sessionId"] ?? "");
      const source = activeSessions.get(sourceId) ?? await loadSession(sourceId);
      if (!source) {
        sendJson({ jsonrpc: "2.0", id, error: { code: -32001, message: `Session '${sourceId}' not found` } });
        break;
      }
      const meta = (params["_meta"] && typeof params["_meta"] === "object"
        ? (params["_meta"] as Record<string, unknown>)
        : {});
      const forkedId = `grok-fork-${crypto.randomUUID().slice(0, 8)}`;
      const now = new Date().toISOString();
      const forked: StoredSession = {
        ...source,
        sessionId: forkedId,
        cwd: typeof params["newCwd"] === "string" && params["newCwd"].trim()
          ? params["newCwd"].trim()
          : source.cwd,
        createdAt: now,
        updatedAt: now,
        updates: [...source.updates],
        ...(Array.isArray(meta["x.ai/mcp/servers"])
          ? { sdkServers: meta["x.ai/mcp/servers"] as Array<{ name: string; serverId: string }> }
          : {}),
      };
      activeSessions.set(forkedId, forked);
      await saveSession(forked);
      sendJson({
        jsonrpc: "2.0",
        id,
        result: {
          sessionId: forkedId,
          configOptions: buildConfigOptions(forked.model, forked.reasoningEffort),
          models: { currentModelId: forked.model, availableModels: MODELS },
        },
      });
      break;
    }

    case "session/set_config_option": {
      const sessionId = String(params["sessionId"] ?? "");
      const session = activeSessions.get(sessionId) ?? await loadSession(sessionId);
      if (!session) {
        sendJson({ jsonrpc: "2.0", id, error: { code: -32001, message: `Session '${sessionId}' not found` } });
        break;
      }
      const configId = String(params["configId"] ?? "");
      const rawVal = params["value"];
      if (typeof rawVal !== "string") {
        sendJson({
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Invalid params: data did not match any variant of untagged enum SessionConfigOptionValue" },
        });
        break;
      }
      if (configId === "reasoning_effort" && !["low", "medium", "high", "xhigh"].includes(rawVal)) {
        sendJson({
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Invalid params: unknown reasoning_effort value: ${rawVal}` },
        });
        break;
      }
      if (configId === "model" && rawVal) session.model = rawVal;
      if (configId === "reasoning_effort") session.reasoningEffort = rawVal;
      await saveSession(session);
      sendJson({
        jsonrpc: "2.0",
        id,
        result: { configOptions: buildConfigOptions(session.model, session.reasoningEffort) },
      });
      break;
    }

    case "session/prompt": {
      // Run asynchronously so concurrent reverse RPC responses, `_x.ai/interject`, and `session/cancel` are processed!
      void handlePrompt(id, params);
      break;
    }

    case "session/cancel": {
      const sessionId = String(params["sessionId"] ?? "");
      const turn = activeTurns.get(sessionId);
      if (turn) {
        turn.cancelled = true;
        turn.wakeInterject?.();
      }
      sendJson({ jsonrpc: "2.0", id, result: {} });
      break;
    }

    case "_x.ai/interject": {
      const sessionId = String(params["sessionId"] ?? "");
      const turn = activeTurns.get(sessionId);
      if (!turn) {
        sendJson({ jsonrpc: "2.0", id, error: { code: -32002, message: "No active turn to interject." } });
        break;
      }
      const content = typeof params["text"] === "string"
        ? params["text"]
        : typeof params["content"] === "string"
          ? params["content"]
          : extractPromptText(params["content"]);
      turn.interjections.push(content);
      turn.wakeInterject?.();
      sendJson({
        jsonrpc: "2.0",
        id,
        result: { result: { status: "queued" } },
      });
      break;
    }

    case "session/list": {
      const all = await listStoredSessions();
      sendJson({
        jsonrpc: "2.0",
        id,
        result: {
          sessions: all.map((entry) => ({
            sessionId: entry.sessionId,
            ...(entry.parentSessionId ? { parentSessionId: entry.parentSessionId } : {}),
            ...(entry.subagentType ? { subagentType: entry.subagentType } : {}),
            cwd: entry.cwd,
            title: entry.title,
            createdAt: entry.createdAt,
            updatedAt: entry.updatedAt,
          })),
          nextCursor: null,
        },
      });
      break;
    }

    case "_x.ai/session/state": {
      const sessionId = String(params["sessionId"] ?? "");
      const session = activeSessions.get(sessionId) ?? await loadSession(sessionId);
      if (!session) {
        sendJson({ jsonrpc: "2.0", id, error: { code: -32001, message: `Session '${sessionId}' not found` } });
        break;
      }
      sendJson({
        jsonrpc: "2.0",
        id,
        result: {
          sessionId: session.sessionId,
          ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
          status: activeTurns.has(sessionId) ? "running" : "idle",
          reasoningEffort: session.reasoningEffort,
          summary: {
            info: { id: session.sessionId, cwd: session.cwd },
            session_summary: session.title,
            created_at: session.createdAt,
            updated_at: session.updatedAt,
            current_model_id: session.model,
          },
          usage: {
            session: {
              inputTokens: 120,
              outputTokens: 45,
              cachedReadTokens: 20,
              reasoningTokens: 15,
              modelUsage: {
                [session.model]: {
                  inputTokens: 120,
                  outputTokens: 45,
                  cachedReadTokens: 20,
                  reasoningTokens: 15,
                },
              },
            },
          },
        },
      });
      break;
    }

    case "_x.ai/session/updates": {
      const sessionId = String(params["sessionId"] ?? "");
      const session = activeSessions.get(sessionId) ?? await loadSession(sessionId);
      if (!session) {
        sendJson({ jsonrpc: "2.0", id, error: { code: -32001, message: `Session '${sessionId}' not found` } });
        break;
      }
      const baseMs = Date.parse(session.createdAt) || Date.now();
      sendJson({
        jsonrpc: "2.0",
        id,
        result: {
          updates: session.updates.map((u, idx) => ({
            timestamp: Math.floor((baseMs + idx * 10) / 1000),
            timestamp_us: (baseMs + idx * 10) * 1000,
            method: "session/update",
            params: {
              sessionId: session.sessionId,
              update: u,
              _meta: {
                eventId: `${session.sessionId}-${idx + 1}`,
                agentTimestampMs: baseMs + idx * 10,
              },
            },
          })),
          nextCursor: null,
        },
      });
      break;
    }

    case "_x.ai/session/delete": {
      const sessionId = String(params["sessionId"] ?? "");
      activeSessions.delete(sessionId);
      sendJson({ jsonrpc: "2.0", id, result: { deleted: true } });
      break;
    }

    case "_x.ai/subagent/list_running": {
      sendJson({ jsonrpc: "2.0", id, result: { subagents: [] } });
      break;
    }

    default: {
      sendJson({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
      break;
    }
  }
}

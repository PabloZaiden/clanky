/**
 * External peer for the Claude SDK's native stream-json/control protocol.
 */
import { createInterface } from "node:readline";
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { isRecord as record } from "./is-record";
import { instructionReport } from "./native-instructions";
import {
  LIST_SECRETS_TOOL,
  SECRET_TOOL,
  consumeSecretFile,
  formatListedSecrets,
  isListSecretsRequest,
  secretRequest,
} from "./secret-file";
import {
  BACKGROUND_DELEGATED, backgroundControlRequests, backgroundWork, readBackgroundFile, type BackgroundWork,
} from "./background-work";

function argument(name: string): string | undefined {
  const inline = process.argv.find((value) => value.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1);
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}

function allArguments(name: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < process.argv.length; index++) {
    const entry = process.argv[index]!;
    if (entry.startsWith(`${name}=`)) values.push(entry.slice(name.length + 1));
    else if (entry === name && index + 1 < process.argv.length) values.push(process.argv[++index]!);
  }
  return values;
}

const CLAUDE_BUILTINS = ["Bash", "Read", "Edit"] as const;
const toolsFlag = argument("--tools");
const allowedBuiltins = toolsFlag === undefined
  ? [...CLAUDE_BUILTINS]
  : toolsFlag === ""
    ? []
    : toolsFlag.split(",").map((name) => name.trim()).filter((name) => (CLAUDE_BUILTINS as readonly string[]).includes(name));
const disallowedTools = new Set(
  allArguments("--disallowedTools").flatMap((entry) => entry.split(",").map((name) => name.trim()).filter(Boolean)),
);

const resumeSessionId = argument("--resume");
const forkSession = process.argv.includes("--fork-session");
const sessionId = forkSession
  ? (argument("--session-id") ?? crypto.randomUUID())
  : (argument("--session-id") ?? resumeSessionId ?? crypto.randomUUID());
const directory = process.cwd();
const project = join(process.env["CLAUDE_CONFIG_DIR"] ?? join(process.env["HOME"]!, ".claude"),
  "projects", directory.replace(/[^a-zA-Z0-9-]/g, "-"));
const path = join(project, `${sessionId}.jsonl`);
const persistent = !process.argv.includes("--no-session-persistence");
if (forkSession && resumeSessionId && persistent) {
  const sourceFile = Bun.file(join(project, `${resumeSessionId}.jsonl`));
  if (await sourceFile.exists()) {
    await mkdir(project, { recursive: true });
    const raw = await sourceFile.text();
    const rewritten = raw
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          return JSON.stringify({ ...parsed, sessionId, session_id: sessionId });
        } catch {
          return line;
        }
      })
      .join("\n");
    if (rewritten.length > 0) {
      await appendFile(path, `${rewritten}\n`);
    }
  }
}
const model = argument("--model") ?? "claude-sanity";
let appendedSystemPrompt: string | null = argument("--append-system-prompt") ?? null;
const pending = new Map<string, ReturnType<typeof Promise.withResolvers<Record<string, unknown>>>>();
let hooks: Array<{ matcher?: string; hookCallbackIds: string[] }> = [];
let subagentStartHooks: Array<{ hookCallbackIds: string[] }> = [];
let subagentStopHooks: Array<{ hookCallbackIds: string[] }> = [];
let tools: Array<{ name: string }> = [];
let parentUuid: string | null = null;
let processing = false;
let tokens = 0;
let backgroundController: AbortController | undefined;

function send(value: Record<string, unknown>): void { process.stdout.write(`${JSON.stringify(value)}\n`); }

async function event(value: Record<string, unknown>, persist = false): Promise<void> {
  const row = {
    ...value, uuid: value["uuid"] ?? crypto.randomUUID(), session_id: sessionId,
    timestamp: new Date().toISOString(), parent_tool_use_id: null,
  };
  if (persist && persistent) {
    await mkdir(project, { recursive: true });
    await appendFile(path, `${JSON.stringify({
      ...row, sessionId, cwd: directory, parentUuid, isSidechain: false, version: "2.1.322",
    })}\n`);
    parentUuid = String(row.uuid);
  }
  send(row);
}

async function request(value: Record<string, unknown>): Promise<Record<string, unknown>> {
  const id = crypto.randomUUID();
  const response = Promise.withResolvers<Record<string, unknown>>();
  pending.set(id, response);
  send({ type: "control_request", request_id: id, request: value });
  return await response.promise;
}

async function runPreToolUseHooks(
  toolName: string,
  input: Record<string, unknown>,
  options?: { agentId?: string; mcpServer?: { name: string; source: string } },
): Promise<string | undefined> {
  const id = crypto.randomUUID();
  for (const hook of hooks) {
    if (hook.matcher && !new RegExp(hook.matcher).test(toolName)) continue;
    for (const callback_id of hook.hookCallbackIds) {
      const response = await request({
        subtype: "hook_callback", callback_id, tool_use_id: id,
        input: {
          hook_event_name: "PreToolUse", session_id: sessionId, cwd: directory,
          transcript_path: path, tool_name: toolName, tool_input: input, tool_use_id: id,
          ...(options?.agentId ? { agent_id: options.agentId } : {}),
          ...(options?.mcpServer ? { mcp_server: options.mcpServer } : {}),
        },
      });
      const output = response["hookSpecificOutput"];
      if (record(output) && output["permissionDecision"] === "deny") {
        return String(output["permissionDecisionReason"] ?? "Denied by PreToolUse hook.");
      }
    }
  }
  return undefined;
}

async function call(
  name: string,
  input: Record<string, unknown>,
  options?: { allowDenied?: boolean; agentId?: string },
): Promise<unknown> {
  if (!tools.some((tool) => tool.name === name)) throw new Error(`Claude native tool ${name} is unavailable. Advertised tools: ${tools.map((tool) => tool.name).join(", ")}.`);
  const id = crypto.randomUUID();
  const nativeName = `mcp__clanky__${name}`;
  await event({
    type: "assistant", message: {
      id: crypto.randomUUID(), role: "assistant", model,
      content: [{ type: "tool_use", id, name: nativeName, input }],
    },
  }, true);
  const deniedReason = await runPreToolUseHooks(nativeName, input, {
    agentId: options?.agentId,
    mcpServer: { name: "clanky", source: "sdk" },
  });
  if (deniedReason !== undefined) {
    if (options?.allowDenied) {
      return { ok: false, error: { code: "pre_tool_use_denied", message: deniedReason } };
    }
    throw new Error(deniedReason);
  }
  const response = await request({
    subtype: "mcp_message", server_name: "clanky", message: {
      jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: input },
    },
  });
  const mcp = response["mcp_response"];
  if (!record(mcp) || !record(mcp["result"]) || !Array.isArray(mcp["result"]["content"])) throw new Error("Invalid Claude MCP result.");
  const content = mcp["result"]["content"];
  await event({
    type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] },
    tool_use_result: content,
  }, true);
  const text = content.filter(record).filter((block) => block["type"] === "text")
    .map((block) => String(block["text"])).join("\n");
  return JSON.parse(text);
}

async function execute(frame: Record<string, unknown>): Promise<void> {
  if (processing) throw new Error("The Claude native journey sent overlapping ordinary turns.");
  processing = true;
  await event({ type: "system", subtype: "session_state_changed", state: "running", sdk_host_only: true });
  const message = frame["message"];
  if (!record(message)) throw new Error("Invalid Claude user input.");
  const content = message["content"];
  const prompt = typeof content === "string" ? content : Array.isArray(content)
    ? content.filter(record).filter((block) => block["type"] === "text").map((block) => String(block["text"])).join("\n") : "";
  await event({ type: "system", subtype: "init", model }, false);
  await event({ type: "system", subtype: "background_tasks_changed", tasks: [] }, false);
  await event({ type: "user", message, uuid: frame["uuid"] }, true);
  if (prompt.startsWith("Wait for my plan quota to reset at ")) {
    const reset = Date.parse(prompt.slice("Wait for my plan quota to reset at ".length));
    if (!Number.isFinite(reset)) throw new Error("A quota reset timestamp is required.");
    const explanation = "Your plan usage limit has been reached.";
    await event({
      type: "assistant",
      message: {
        id: crypto.randomUUID(), role: "assistant", model,
        content: [{ type: "text", text: "Started working before hitting the plan quota limit." }],
      },
    }, true);
    await event({ type: "rate_limit_event", rate_limit_info: {
      status: "rejected", rateLimitType: "five_hour", resetsAt: reset / 1000,
    } });
    await event({ type: "assistant", error: "rate_limit", message: {
      id: crypto.randomUUID(), role: "assistant", model, content: [{ type: "text", text: explanation }],
    } }, true);
    processing = false;
    await event({ type: "result", subtype: "error_during_execution", is_error: true,
      errors: [explanation], queued_turn_count: 0, modelUsage: {} });
    await event({ type: "system", subtype: "session_state_changed", state: "idle", sdk_host_only: true });
    return;
  }
  const delegated = backgroundWork(prompt);
  if (delegated) {
    await finishTurn(BACKGROUND_DELEGATED, frame["uuid"]);
    backgroundController?.abort();
    const controller = new AbortController();
    backgroundController = controller;
    void continueBackground(prompt, delegated, controller.signal).catch(async (error: unknown) => {
      if (controller.signal.aborted) return;
      processing = false;
      await event({ type: "result", subtype: "error_during_execution", is_error: true, errors: [error instanceof Error ? error.message : String(error)], modelUsage: {} });
      await event({ type: "system", subtype: "session_state_changed", state: "idle", sdk_host_only: true });
    });
    return;
  }
  let answer: string;
  const secret = secretRequest(prompt);
  if (prompt.includes("[agent-instructions-check]")) {
    const plugins = allArguments("--plugin-dir");
    answer = await instructionReport(appendedSystemPrompt, plugins.map((plugin) => join(plugin, "skills")));
  } else if (prompt.includes("[tool-inventory]")) {
    const names = [
      ...allowedBuiltins.filter((name) => !disallowedTools.has(name)),
      ...tools.map((tool) => tool.name).filter((name) => !disallowedTools.has(`mcp__clanky__${name}`)),
    ].sort();
    const probe = /\[probe-native:([^\]\r\n]+)\]/.exec(prompt)?.[1];
    let value: unknown = "none";
    if (names.includes("custom_quote")) {
      const response = await call("custom_quote", { tickets: 3 }) as { result?: unknown; code?: string };
      value = response.result ?? response.code ?? "none";
    } else if (probe) {
      value = (await runPreToolUseHooks(probe, {})) ? "denied" : "allowed";
    }
    if (names.includes("return_result")) {
      await call("return_result", { names, value });
    }
    answer = JSON.stringify({ names, value });
  } else if (prompt.startsWith("Subagent secret check: ")) {
    const spec = JSON.parse(prompt.slice("Subagent secret check: ".length)) as { saved: string; missing: string };
    const agentId = `subagent-${crypto.randomUUID()}`;
    for (const hook of subagentStartHooks) for (const callback_id of hook.hookCallbackIds) {
      await request({
        subtype: "hook_callback", callback_id,
        input: {
          hook_event_name: "SubagentStart", session_id: sessionId, cwd: directory,
          transcript_path: path, agent_id: agentId, agent_type: "general-purpose",
        },
      });
    }
    const listed = await call(LIST_SECRETS_TOOL, {}, { agentId });
    const savedOutcome = await consumeSecretFile(await call(SECRET_TOOL, {
      identifier: spec.saved, label: "Saved", reason: "Subagent secret check",
    }, { agentId }));
    const missingOutcome = await consumeSecretFile(await call(SECRET_TOOL, {
      identifier: spec.missing, label: "Missing", reason: "Subagent missing secret check",
    }, { agentId }));
    const controlAttempt = await call("clanky_list_workspaces", { cursor: null, limit: null }, { agentId, allowDenied: true });
    for (const hook of subagentStopHooks) for (const callback_id of hook.hookCallbackIds) {
      await request({
        subtype: "hook_callback", callback_id,
        input: {
          hook_event_name: "SubagentStop", session_id: sessionId, cwd: directory,
          transcript_path: path, agent_id: agentId, agent_type: "general-purpose",
          stop_hook_active: false, agent_transcript_path: path,
        },
      });
    }
    answer = `Subagent secrets: ${JSON.stringify({ listed, savedOutcome, missingOutcome, controlAttempt })}`;
  }
  else if (isListSecretsRequest(prompt)) {
    answer = tools.some((tool) => tool.name === LIST_SECRETS_TOOL)
      ? formatListedSecrets(await call(LIST_SECRETS_TOOL, {}))
      : "List secrets tool unavailable.";
  } else if (secret) {
    answer = tools.some((tool) => tool.name === SECRET_TOOL)
      ? await consumeSecretFile(await call(SECRET_TOOL, secret))
      : "Secret tool unavailable.";
  }
  else {
    const requests = prompt.split("\n").filter((line) => line.startsWith("Control request: "))
      .flatMap((line): Array<{ name: string; input: Record<string, unknown> }> => JSON.parse(line.slice("Control request: ".length)));
    const outputs = [];
    for (const entry of requests) outputs.push(await call(entry.name, entry.input));
    answer = requests.length ? JSON.stringify(outputs) : `Agent received: ${prompt}`;
  }
  await finishTurn(answer, frame["uuid"]);
}

async function finishTurn(answer: string, userMessageUuid?: unknown): Promise<void> {
  const id = crypto.randomUUID();
  await event({
    type: "assistant", message: { id, role: "assistant", model, content: [{ type: "text", text: answer }] },
  }, true);
  tokens += 10;
  processing = false;
  await event({
    type: "result", subtype: "success", is_error: false, result: answer,
    queued_turn_count: 0, user_message_uuid: userMessageUuid,
    modelUsage: { [model]: { inputTokens: tokens, outputTokens: tokens, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
  });
  await event({ type: "system", subtype: "session_state_changed", state: "idle", sdk_host_only: true });
}

async function continueBackground(prompt: string, work: BackgroundWork, signal: AbortSignal): Promise<void> {
  const report = await readBackgroundFile(work.resultPath, signal);
  if (report === undefined || signal.aborted) return;
  processing = true;
  await event({ type: "system", subtype: "session_state_changed", state: "running", sdk_host_only: true });
  const requests = backgroundControlRequests(prompt);
  const outputs: unknown[] = [];
  for (const entry of requests) {
    if (signal.aborted) return;
    outputs.push(await call(entry.name, entry.input, { allowDenied: true }));
  }
  const controlLine = requests.length ? `\nBackground control results: ${JSON.stringify(outputs)}` : "";
  await finishTurn(`Background report: ${report}${controlLine}`);
}

async function dispatch(frame: Record<string, unknown>): Promise<void> {
  if (frame["type"] === "control_response") {
    const response = frame["response"];
    if (!record(response)) throw new Error("Invalid SDK callback response.");
    const id = String(response["request_id"]);
    const deferred = pending.get(id);
    if (!deferred) throw new Error("Unexpected SDK callback response.");
    pending.delete(id);
    if (response["subtype"] === "error") deferred.reject(new Error(String(response["error"])));
    else deferred.resolve(record(response["response"]) ? response["response"] : {});
    return;
  }
  if (frame["type"] === "user") {
    void execute(frame).catch(async (error: unknown) => {
      processing = false;
      await event({ type: "result", subtype: "error_during_execution", is_error: true, errors: [error instanceof Error ? error.message : String(error)], modelUsage: {} });
    });
    return;
  }
  const input = frame["request"];
  if (frame["type"] !== "control_request" || !record(input)) throw new Error("Invalid SDK control request.");
  let response: Record<string, unknown> = {};
  switch (input["subtype"]) {
    case "initialize": {
      if (typeof input["appendSystemPrompt"] === "string") {
        appendedSystemPrompt = input["appendSystemPrompt"];
      }
      const nativeHooks = input["hooks"];
      const readHookList = (key: string): Array<{ matcher?: string; hookCallbackIds: string[] }> =>
        record(nativeHooks) && Array.isArray(nativeHooks[key])
          ? nativeHooks[key].filter((hook): hook is { matcher?: string; hookCallbackIds: string[] } =>
            record(hook) && Array.isArray(hook["hookCallbackIds"]))
          : [];
      hooks = readHookList("PreToolUse");
      subagentStartHooks = readHookList("SubagentStart");
      subagentStopHooks = readHookList("SubagentStop");
      const manifests = input["sdkMcpServerManifests"];
      const manifest = record(manifests) ? manifests["clanky"] : undefined;
      const catalog = record(manifest) ? manifest["toolsListResult"] : undefined;
      tools = record(catalog) && Array.isArray(catalog["tools"])
        ? catalog["tools"].filter((tool): tool is { name: string } => record(tool) && typeof tool["name"] === "string") : [];
      response = {
        commands: [], agents: [], models: [
          { value: "claude-sanity", displayName: "Claude sanity", description: "External native fixture", supportsEffort: true, supportedEffortLevels: ["low", "high"] },
        ],
        hooks_applied: true, hook_on_failure_supported: true,
        sdk_mcp_manifests_parked: record(manifest) ? { clanky: "parked" } : {},
        claude_code_version: "2.1.322", session_state: "idle",
      };
      break;
    }
    case "mcp_status":
      response = { mcpServers: tools.length ? [{ name: "clanky", status: "connected", transport: "sdk", source: "sdk", tools }] : [] };
      break;
    case "get_usage":
      response = {
        session: {
          total_cost_usd: 0,
          total_api_duration_ms: 0,
          total_duration_ms: 0,
          total_lines_added: 0,
          total_lines_removed: 0,
          model_usage: {},
        },
        subscription_type: "max",
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 42, resets_at: new Date(Date.now() + 3_600_000).toISOString() },
          seven_day: { utilization: 18, resets_at: new Date(Date.now() + 86_400_000 * 4).toISOString() },
          extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null },
        },
        behaviors: null,
      };
      break;
    case "set_model":
    case "apply_flag_settings":
    case "interrupt":
      break;
    default:
      throw new Error(`Unsupported SDK control method: ${String(input["subtype"])}`);
  }
  send({ type: "control_response", response: { subtype: "success", request_id: frame["request_id"], response } });
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const frame: unknown = JSON.parse(line);
  if (!record(frame)) throw new Error("Invalid Claude stream-json frame.");
  await dispatch(frame);
}
backgroundController?.abort();

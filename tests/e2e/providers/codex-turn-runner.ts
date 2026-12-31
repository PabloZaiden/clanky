/**
 * Runs one deterministic turn and emits its public Codex event sequence.
 */

import type { ActiveTurn, CodexFixtureStore } from "./codex-state";
import type { CodexJsonRpcSession } from "./codex-json-rpc";
import { buildThread, buildTurn, buildTurnSummary } from "./codex-protocol";
import { randomUUID } from "node:crypto";
import { isRecord } from "./is-record";
import { instructionReport } from "./native-instructions";
import {
  BACKGROUND_DELEGATED, backgroundControlRequests, backgroundWork, readBackgroundFile, type BackgroundWork,
} from "./background-work";
import { LIST_SECRETS_TOOL, formatListedSecrets, isListSecretsRequest } from "./secret-file";

const TOOL_NAME = "clanky_list_workspaces";

function codexFixtureMatcherInputs(toolName: string): readonly string[] {
  if (
    toolName === "exec_command"
    || toolName === "shell"
    || toolName === "shell_command"
    || toolName === "bash"
    || toolName === "local_shell"
    || toolName === "Bash"
  ) {
    return ["Bash"];
  }
  if (toolName === "apply_patch") return ["apply_patch", "Write", "Edit"];
  if (toolName === "spawn_agent") return ["spawn_agent", "Agent"];
  return [toolName];
}

function runCodexPreToolUseHook(thread: ActiveTurn["thread"], toolName: string): { denied: boolean; reason?: string } {
  const hooks = isRecord(thread.config?.["hooks"]) ? thread.config["hooks"] : undefined;
  const groups = Array.isArray(hooks?.["PreToolUse"]) ? hooks["PreToolUse"] : [];
  const matcherInputs = codexFixtureMatcherInputs(toolName);
  for (const group of groups) {
    if (!isRecord(group) || typeof group["matcher"] !== "string" || !Array.isArray(group["hooks"])) continue;
    const matcher = new RegExp(group["matcher"]);
    if (!matcherInputs.some((input) => matcher.test(input))) continue;
    for (const handler of group["hooks"]) {
      if (!isRecord(handler) || typeof handler["command"] !== "string") continue;
      const run = Bun.spawnSync(["sh", "-c", handler["command"]], {
        stdin: Buffer.from(JSON.stringify({ tool_name: matcherInputs[0] })),
      });
      const stdout = run.stdout.toString().trim();
      if (!stdout) continue;
      const parsed = JSON.parse(stdout) as {
        hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
      };
      if (parsed.hookSpecificOutput?.permissionDecision === "deny") {
        return { denied: true, reason: parsed.hookSpecificOutput.permissionDecisionReason };
      }
    }
  }
  return { denied: false };
}

async function runDynamicTool(
  active: ActiveTurn,
  rpc: CodexJsonRpcSession,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ contentItems: unknown[]; success: boolean; text: string }> {
  const { thread, turn } = active;
  const callId = randomUUID();
  const startedAtMs = Date.now();
  const toolItem = {
    type: "dynamicToolCall",
    id: callId,
    namespace: null,
    tool: toolName,
    arguments: args,
    status: "inProgress",
    contentItems: null,
    success: null,
    durationMs: null,
  };
  rpc.notify("item/started", {
    item: toolItem,
    threadId: thread.id,
    turnId: turn.id,
    startedAtMs,
  });
  const response = await rpc.requestClient("item/tool/call", {
    supportedResultFormat: "structuredContent",
    threadId: thread.id,
    turnId: turn.id,
    callId,
    namespace: null,
    tool: toolName,
    arguments: args,
  });
  const toolResult = readToolText(response.result);
  const completedToolItem = {
    ...toolItem,
    status: toolResult.success ? "completed" : "failed",
    contentItems: toolResult.contentItems,
    success: toolResult.success,
    durationMs: Date.now() - startedAtMs,
  };
  turn.items.push(completedToolItem);
  turn.itemTimes[callId] = { startedAtMs, completedAtMs: Date.now() };
  rpc.notify("item/completed", {
    item: completedToolItem,
    threadId: thread.id,
    turnId: turn.id,
    completedAtMs: Date.now(),
  });
  return toolResult;
}

function persistedTool(thread: ActiveTurn["thread"]): boolean {
  return thread.dynamicTools.some(
    (definition) => isRecord(definition) && definition["name"] === TOOL_NAME,
  );
}

function readToolText(value: unknown): { contentItems: unknown[]; success: boolean; text: string } {
  const result = isRecord(value) ? value : {};
  const contentItems = Array.isArray(result["contentItems"]) ? result["contentItems"] : [];
  const text = contentItems
    .map((item) => isRecord(item) && typeof item["text"] === "string" ? item["text"] : "")
    .filter((entry) => entry.length > 0)
    .join("\n");
  return {
    contentItems,
    success: result["success"] === true,
    text: text || JSON.stringify(result),
  };
}

async function runWorkspaceListTool(
  active: ActiveTurn,
  rpc: CodexJsonRpcSession,
): Promise<string> {
  const { thread, turn } = active;
  const callId = randomUUID();
  const startedAtMs = Date.now();
  const toolItem = {
    type: "dynamicToolCall",
    id: callId,
    namespace: null,
    tool: TOOL_NAME,
    arguments: { cursor: null, limit: null },
    status: "inProgress",
    contentItems: null,
    success: null,
    durationMs: null,
  };
  rpc.notify("item/started", {
    item: toolItem,
    threadId: thread.id,
    turnId: turn.id,
    startedAtMs,
  });
  const response = await rpc.requestClient("item/tool/call", {
    supportedResultFormat: "structuredContent",
    threadId: thread.id,
    turnId: turn.id,
    callId,
    namespace: null,
    tool: TOOL_NAME,
    arguments: { cursor: null, limit: null },
  });
  const toolResult = readToolText(response.result);
  const completedToolItem = {
    ...toolItem,
    status: toolResult.success ? "completed" : "failed",
    contentItems: toolResult.contentItems,
    success: toolResult.success,
    durationMs: Date.now() - startedAtMs,
  };
  turn.items.push(completedToolItem);
  turn.itemTimes[callId] = { startedAtMs, completedAtMs: Date.now() };
  rpc.notify("item/completed", {
    item: completedToolItem,
    threadId: thread.id,
    turnId: turn.id,
    completedAtMs: Date.now(),
  });
  return `Clanky workspace list: ${toolResult.text}`;
}

function emitAssistantMessage(active: ActiveTurn, text: string, rpc: CodexJsonRpcSession): void {
  const { thread, turn } = active;
  const messageItem = {
    type: "agentMessage",
    id: randomUUID(),
    text,
    phase: null,
    memoryCitation: null,
    delivery: null,
    questions: null,
  };
  turn.items.push(messageItem);
  turn.itemTimes[messageItem.id] = { startedAtMs: Date.now(), completedAtMs: Date.now() };
  rpc.notify("item/started", {
    item: messageItem,
    threadId: thread.id,
    turnId: turn.id,
    startedAtMs: Date.now(),
  });
  rpc.notify("item/completed", {
    item: messageItem,
    threadId: thread.id,
    turnId: turn.id,
    completedAtMs: Date.now(),
  });
}

async function readPreviousAnswer(prompt: string): Promise<string> {
  const reference = /"(?:[^"\\\n]|\\.)*\/conversation\.jsonl"/.exec(prompt);
  if (!reference) throw new Error("The provider did not receive a history reference.");
  const history = await Bun.file(JSON.parse(reference[0])).text();
  for (const line of history.trim().split("\n")) {
    const entry = JSON.parse(line);
    if (entry.kind === "message" && entry.message.role === "assistant") {
      return `Previous answer: ${entry.message.content}`;
    }
  }
  throw new Error("No assistant answer in the referenced history.");
}

export async function runCodexTurn(
  active: ActiveTurn,
  store: CodexFixtureStore,
  rpc: CodexJsonRpcSession,
): Promise<void> {
  const { thread, turn } = active;
  async function finishTurn(text: string): Promise<void> {
    emitAssistantMessage(active, text, rpc);
    await store.completeTurn(active);
    notifyCodexTurnCompleted(active, rpc);
  }

  rpc.notify("turn/started", { threadId: thread.id, turn: buildTurn(turn) });
  const prompt = turn.items.flatMap((item) =>
    isRecord(item) && item["type"] === "userMessage" && Array.isArray(item["content"])
      ? item["content"].flatMap((part: unknown) =>
          isRecord(part) && part["type"] === "text" && typeof part["text"] === "string" ? [part["text"]] : [],
        )
      : [],
  ).join("\n");
  if (prompt.includes("Hit Codex quota with a background server")) {
    emitAssistantMessage(active, "Starting background server before hitting quota.", rpc);
    await store.addBackgroundTerminal(thread.id, "python3 -m http.server 8080");
    await store.setQuotaExhaustedUntilMs(Date.now() + 30_000);
    await store.failTurn(active, "You've hit your usage limit. Upgrade to Pro or try again later.", "usageLimitExceeded");
    notifyCodexTurnCompleted(active, rpc);
    return;
  }
  const quotaMatch = /Codex quota (mid-turn|immediate) for (\d+)ms/.exec(prompt);
  if (quotaMatch) {
    const samePromptAlreadyFailed = thread.turns.slice(0, -1).some(
      (entry) => entry.error?.codexErrorInfo === "usageLimitExceeded" && JSON.stringify(entry.items).includes(prompt),
    );
    const resetMs = store.getQuotaExhaustedUntilMs() ?? (samePromptAlreadyFailed ? 0 : Date.now() + Number(quotaMatch[2]));
    if (Date.now() < resetMs) {
      if (quotaMatch[1] === "mid-turn") {
        emitAssistantMessage(active, "Partial Codex progress before quota limit.", rpc);
      }
      await store.setQuotaExhaustedUntilMs(resetMs);
      await store.failTurn(active, "You've hit your usage limit. Try again when quota resets.", "usageLimitExceeded");
      notifyCodexTurnCompleted(active, rpc);
      return;
    }
    await store.setQuotaExhaustedUntilMs(undefined);
    return finishTurn(`Codex handled after reset: ${prompt}`);
  }
  if (prompt.includes("Hit Codex quota without reset signal")) {
    if (!thread.turns.slice(0, -1).some((entry) => entry.error?.codexErrorInfo === "usageLimitExceeded")) {
      await store.setQuotaExhaustedUntilMs(undefined);
      await store.failTurn(active, "You've hit your usage limit without a reset window.", "usageLimitExceeded");
      notifyCodexTurnCompleted(active, rpc);
      return;
    }
    return finishTurn(`Codex manual recovery handled: ${prompt}`);
  }
  if (prompt.includes("Fail after quota with auth error")) {
    await store.failTurn(active, "Authentication expired. Sign in again.", "unauthorized");
    notifyCodexTurnCompleted(active, rpc);
    return;
  }
  if (store.getQuotaExhaustedUntilMs()) {
    if (!thread.backgroundTerminals?.length || !prompt.startsWith("Continue the interrupted task")) {
      await store.failTurn(active, "You've hit your usage limit. Try again when quota resets.", "usageLimitExceeded");
      notifyCodexTurnCompleted(active, rpc);
      return;
    }
    await store.setQuotaExhaustedUntilMs(undefined);
  }
  if (prompt.includes("[agent-instructions-check]")) {
    return finishTurn(await instructionReport(thread.developerInstructions ?? null, store.skillRoots));
  }
  if (prompt.includes("[tool-inventory]")) {
    const config = thread.config ?? {};
    const dynamicNames = thread.dynamicTools
      .filter((entry): entry is { name: string } => isRecord(entry) && typeof entry["name"] === "string")
      .map((entry) => entry.name);
    const enabledBuiltins = [
      ...(config["features.shell_tool"] === false ? [] : ["exec_command"]),
      ...(config["features.view_image"] === false ? [] : ["view_image"]),
      ...(config["web_search"] === "disabled" ? [] : ["web_search"]),
      ...(config["tools.update_plan.enabled"] === false ? [] : ["update_plan"]),
      "apply_patch",
    ];
    const mcpHookNames: string[] = [];
    const disabledMcpKeys = new Set<string>();
    const rawMcpServers = isRecord(config["mcp_servers"]) ? config["mcp_servers"] : undefined;
    if (rawMcpServers) {
      for (const [serverKey, entry] of Object.entries(rawMcpServers)) {
        if (!isRecord(entry)) continue;
        if (entry["enabled"] === false) {
          disabledMcpKeys.add(serverKey);
          continue;
        }
        if (Array.isArray(entry["enabled_tools"])) {
          const ns = serverKey.replace(/[^A-Za-z0-9_]/g, "_") || "_";
          const prefixedNs = ns.startsWith("mcp__") ? ns : `mcp__${ns}`;
          for (const tool of entry["enabled_tools"]) {
            if (typeof tool !== "string") continue;
            const sanitizedTool = tool.replace(/[^A-Za-z0-9_]/g, "_") || "_";
            mcpHookNames.push(`${prefixedNs.replace(/_+$/, "")}__${sanitizedTool.replace(/^_+/, "")}`);
          }
        }
      }
    }
    const names = [...dynamicNames, ...enabledBuiltins, ...mcpHookNames]
      .filter((name) => !runCodexPreToolUseHook(thread, name).denied)
      .sort();
    const probe = /\[probe-native:([^\]\r\n]+)\]/.exec(prompt)?.[1];
    const probeDisabledMcp = /\[probe-disabled-mcp:([^\]\r\n]+)\]/.exec(prompt)?.[1];
    let value: unknown = "none";
    if (names.includes("custom_quote")) {
      const response = await runDynamicTool(active, rpc, "custom_quote", { tickets: 3 });
      const parsed = JSON.parse(response.text) as { result?: unknown; code?: string };
      value = parsed.result ?? parsed.code ?? "none";
    } else if (probeDisabledMcp) {
      value = disabledMcpKeys.has(probeDisabledMcp) ? "disabled" : "enabled";
    } else if (probe) {
      value = runCodexPreToolUseHook(thread, probe).denied ? "denied" : "allowed";
    }
    if (names.includes("return_result")) {
      await runDynamicTool(active, rpc, "return_result", { names, value });
    }
    return finishTurn(JSON.stringify({ names, value }));
  }
  const sendParentMatch = /\[side-chat-send-to-parent:([^\]]+)\]/.exec(prompt);
  if (sendParentMatch) {
    const message = sendParentMatch[1]!.trim();
    const rawMcpServers = isRecord(thread.config?.["mcp_servers"]) ? thread.config!["mcp_servers"] : undefined;
    const sideChatServer = rawMcpServers && isRecord(rawMcpServers["clanky_side_chat"])
      ? rawMcpServers["clanky_side_chat"]
      : undefined;
    const url = sideChatServer && typeof sideChatServer["url"] === "string" ? sideChatServer["url"] : undefined;
    const headers = sideChatServer && isRecord(sideChatServer["http_headers"])
      ? Object.fromEntries(
        Object.entries(sideChatServer["http_headers"]).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
      )
      : {};
    if (!url) {
      return finishTurn("Side chat MCP tool unavailable");
    }
    const callMcp = async (id: number, method: string, params?: Record<string, unknown>) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }),
      });
      if (!response.ok) {
        throw new Error(`MCP ${method} failed with HTTP ${response.status}`);
      }
      return await response.json() as { result?: Record<string, unknown>; error?: { message?: string } };
    };
    await callMcp(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "codex-e2e", version: "1.0.0" } });
    const listResp = await callMcp(2, "tools/list");
    const tools = Array.isArray(listResp.result?.["tools"]) ? listResp.result!["tools"] : [];
    const hasTool = tools.some((t) => isRecord(t) && t["name"] === "clanky_send_to_parent");
    if (!hasTool) {
      return finishTurn("Side chat MCP server missing clanky_send_to_parent");
    }
    const callResp = await callMcp(3, "tools/call", {
      name: "clanky_send_to_parent",
      arguments: { message },
    });
    const content = Array.isArray(callResp.result?.["content"]) ? callResp.result!["content"] : [];
    const text = content
      .filter((item): item is { type: string; text: string } => isRecord(item) && item["type"] === "text" && typeof item["text"] === "string")
      .map((item) => item.text)
      .join("\n");
    return finishTurn(`Codex MCP sent to parent: ${text}`);
  }
  if (isListSecretsRequest(prompt)) {
    const hasListSecrets = thread.dynamicTools.some(
      (entry) => isRecord(entry) && entry["name"] === LIST_SECRETS_TOOL,
    );
    if (!hasListSecrets) return finishTurn("List secrets tool unavailable.");
    const response = await runDynamicTool(active, rpc, LIST_SECRETS_TOOL, {});
    return finishTurn(formatListedSecrets(JSON.parse(response.text)));
  }
  if (prompt.includes("Echo prompt after quota:")) {
    return finishTurn(`Codex received manual message: ${prompt}`);
  }
  const viewImagePath = /\[codex-view-image:([^\]\r\n]+)\]/.exec(prompt)?.[1];
  if (viewImagePath) {
    const callId = randomUUID();
    const startedAtMs = Date.now();
    const imageItem = { type: "imageView", id: callId, path: viewImagePath };
    rpc.notify("item/started", { item: imageItem, threadId: thread.id, turnId: turn.id, startedAtMs });
    turn.items.push(imageItem);
    turn.itemTimes[callId] = { startedAtMs, completedAtMs: Date.now() };
    rpc.notify("item/completed", { item: imageItem, threadId: thread.id, turnId: turn.id, completedAtMs: Date.now() });
    await finishTurn("Inspected the Codex screenshot.");
    return;
  }
  const delegated = backgroundWork(prompt);
  if (delegated) {
    const childThread = await store.createThread({ cwd: thread.cwd, parentThreadId: thread.id }, thread.model);
    rpc.notify("thread/started", { thread: buildThread(childThread) });
    const child = await store.beginTurn({ threadId: childThread.id,
      input: [{ type: "text", text: "Inspect the reusable modules and report the inventory.", text_elements: [] }] });
    rpc.notify("turn/started", { threadId: childThread.id, turn: buildTurn(child.turn) });
    rpc.notify("item/started", { threadId: childThread.id, turnId: child.turn.id, item: child.turn.items[0], startedAtMs: Date.now() });
    rpc.notify("item/completed", { threadId: childThread.id, turnId: child.turn.id, item: child.turn.items[0], completedAtMs: Date.now() });
    await finishTurn(BACKGROUND_DELEGATED);
    await continueCodexBackground(thread.id, prompt, delegated, store, rpc, child);
    return;
  }
  const assistantText = prompt.includes("Recall the previous answer")
    ? await readPreviousAnswer(prompt)
    : persistedTool(thread)
      ? await runWorkspaceListTool(active, rpc)
      : "The persisted control tool definition was unavailable after resume.";
  if (turn.status !== "inProgress") return;
  await finishTurn(assistantText);
}

async function continueCodexBackground(
  threadId: string,
  prompt: string,
  work: BackgroundWork,
  store: CodexFixtureStore,
  rpc: CodexJsonRpcSession,
  child: ActiveTurn,
): Promise<void> {
  const controller = store.ownBackground(threadId);
  let active: ActiveTurn | undefined;
  try {
    const report = await readBackgroundFile(work.resultPath, controller.signal);
    if (report === undefined) return;
    emitAssistantMessage(child, `Subagent findings: ${report}`, rpc);
    await store.completeTurn(child);
    notifyCodexTurnCompleted(child, rpc);
    active = await store.beginTurn({ threadId, input: [] });
    rpc.notify("turn/started", { threadId, turn: buildTurn(active.turn) });
    const item = {
      type: "dynamicToolCall", id: randomUUID(), namespace: null,
      tool: "read_file", arguments: { path: work.resultPath },
      status: "inProgress", contentItems: null, success: null, durationMs: null,
    };
    rpc.notify("item/started", { threadId, turnId: active.turn.id, item, startedAtMs: Date.now() });
    const completed = {
      ...item, status: "completed", success: true, durationMs: 0,
      contentItems: [{ type: "inputText", text: report }],
    };
    active.turn.items.push(completed);
    active.turn.itemTimes[item.id] = { startedAtMs: Date.now(), completedAtMs: Date.now() };
    rpc.notify("item/completed", {
      threadId, turnId: active.turn.id, item: completed, completedAtMs: Date.now(),
    });
    const requests = backgroundControlRequests(prompt);
    const results: unknown[] = [];
    for (const request of requests) {
      if (controller.signal.aborted || active.turn.status !== "inProgress") return;
      const response = await rpc.requestClient("item/tool/call", {
        supportedResultFormat: "structuredContent",
        threadId, turnId: active.turn.id, callId: randomUUID(), namespace: null,
        tool: request.name, arguments: request.input,
      });
      const text = readToolText(response.result).text;
      try { results.push(JSON.parse(text)); } catch { results.push(text); }
    }
    const controlLine = requests.length ? `\nBackground control results: ${JSON.stringify(results)}` : "";
    emitAssistantMessage(active, `Background report: ${report}${controlLine}`, rpc);
    if (active.turn.status !== "inProgress") return;
    await store.completeTurn(active);
    notifyCodexTurnCompleted(active, rpc);
  } catch (error) {
    if (!controller.signal.aborted && active) {
      await store.failTurn(active, error);
      notifyCodexTurnCompleted(active, rpc);
    } else if (!controller.signal.aborted) {
      throw error;
    }
  } finally {
    store.releaseBackground(threadId, controller);
  }
}

export function notifyCodexTurnCompleted({ thread, turn }: ActiveTurn, rpc: CodexJsonRpcSession): void {
  const calls = thread.turns.flatMap((entry) => entry.items)
    .filter((item) => isRecord(item) && item["type"] === "agentMessage").length;
  const usage = {
    totalTokens: calls * 150, inputTokens: calls * 100, outputTokens: calls * 50,
    cachedInputTokens: calls * 25, cacheWriteInputTokens: calls * 5, reasoningOutputTokens: calls * 10,
  };
  rpc.notify("thread/tokenUsage/updated", {
    threadId: thread.id, turnId: turn.id,
    tokenUsage: { total: usage, last: { totalTokens: 150, inputTokens: 100, outputTokens: 50,
      cachedInputTokens: 25, cacheWriteInputTokens: 5, reasoningOutputTokens: 10 }, modelContextWindow: 200_000 },
  });
  if (thread.turns.length >= 2) {
    rpc.notify("account/rateLimits/updated", {
      rateLimits: {
        limitId: "codex",
        limitName: null,
        primary: {
          usedPercent: 5,
          windowDurationMins: 300,
          resetsAt: Math.floor((Date.now() + 18_000_000) / 1000),
        },
        secondary: {
          usedPercent: 12,
          windowDurationMins: 10_080,
          resetsAt: Math.floor((Date.now() + 86_400_000 * 3) / 1000),
        },
        credits: null,
        planType: "plus",
      },
    });
  }
  rpc.notify("thread/status/changed", {
    threadId: thread.id,
    status: { type: "idle" },
  });
  rpc.notify("turn/completed", {
    threadId: thread.id,
    turn: buildTurnSummary(turn),
  });
}

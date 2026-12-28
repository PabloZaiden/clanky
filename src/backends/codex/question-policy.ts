/**
 * Per-thread question and automation tool policy, including Codex's independently registered async tools.
 */

import { join } from "node:path";
import type { AutomationProviderTools } from "@/contracts/schemas/automation";
import { permitsTool } from "@/shared/automation-workflow";
import type { HarnessQuestionPolicy } from "@/shared/harness-control";
import type { ThreadStartParams } from "./generated";
import type { CodexRuntime } from "./runtime";
import { HarnessError } from "../harness-errors";
import {
  allowedNativeToolNames,
  deniedNativeToolNames,
  requiredPolicyTools,
  type ScopedWorkspaceMcpServer,
} from "../provider-tool-policy";

const QUESTION_TOOL_NAMES = [
  "request_user_input",
  "request_user_input_async",
  "send_user_message_async",
] as const;
const QUESTION_TOOL_SET = new Set<string>(QUESTION_TOOL_NAMES);
const QUESTION_MATCHER = `^(${QUESTION_TOOL_NAMES.join("|")})$`;
const SHELL_TOOL_NAMES = ["exec_command", "write_stdin", "shell", "shell_command", "bash"] as const;
const SUBAGENT_TOOL_NAMES = [
  "spawn_agent",
  "send_input",
  "wait",
  "close_agent",
  "resume_agent",
  "send_message",
  "list_agents",
  "interrupt_agent",
  "followup_task",
] as const;

export interface CodexThreadPolicyOptions {
  scoped?: AutomationProviderTools;
  dynamicToolNames?: readonly string[];
  selectedMcp?: readonly ScopedWorkspaceMcpServer[];
}

export interface CodexThreadPolicyResult {
  config: NonNullable<ThreadStartParams["config"]>;
  globalMcpServerKeys: string[];
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function denyHookJson(reason: string): string {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  });
}

function escapeCharClass(char: string): string {
  return char.replace(/[\\\]\-^]/g, "\\$&");
}

function buildComplementMatcher(allowedNames: ReadonlySet<string>): string {
  if (allowedNames.size === 0) return ".*";
  interface TrieNode { terminal: boolean; children: Map<string, TrieNode> }
  const root: TrieNode = { terminal: false, children: new Map() };
  for (const name of allowedNames) {
    let node = root;
    for (const char of name) {
      let next = node.children.get(char);
      if (!next) {
        next = { terminal: false, children: new Map() };
        node.children.set(char, next);
      }
      node = next;
    }
    node.terminal = true;
  }
  const build = (node: TrieNode): string => {
    if (node.children.size === 0) return ".+";
    const branches: string[] = [];
    if (!node.terminal) branches.push("$");
    const chars = [...node.children.keys()].sort();
    branches.push(`[^${chars.map(escapeCharClass).join("")}].*`);
    for (const char of chars) {
      branches.push(`${escapeRegex(char)}(?:${build(node.children.get(char)!)})`);
    }
    return branches.join("|");
  };
  return `^(?:${build(root)})$`;
}

function collectAllowedMcpWireNames(
  scoped: AutomationProviderTools,
  selectedMcp: readonly ScopedWorkspaceMcpServer[],
): string[] {
  const names: string[] = [];
  for (const { endpoint, tools } of selectedMcp) {
    const toolList = tools === "*"
      ? (scoped.mcp.find((server) => server.serverId === endpoint.serverId)?.tools ?? [])
      : tools;
    for (const toolName of toolList) {
      names.push(`mcp__${endpoint.serverKey}__${toolName}`);
    }
  }
  return names;
}

function collectDeniedMcpWireNames(scoped: AutomationProviderTools): string[] {
  const names: string[] = [];
  for (const id of scoped.policy.deny ?? []) {
    if (!id.startsWith("mcp:")) continue;
    const [, serverKey, toolName] = id.split(":");
    if (serverKey && toolName) names.push(`mcp__${serverKey}__${toolName}`);
  }
  return names;
}

function readGlobalMcpServerKeys(config: Record<string, unknown>): string[] {
  const raw = config["mcp_servers"];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  return Object.keys(raw);
}

export async function codexQuestionConfig(
  runtime: CodexRuntime,
  policy: HarnessQuestionPolicy | undefined,
  options?: CodexThreadPolicyOptions,
): Promise<CodexThreadPolicyResult> {
  const scoped = options?.scoped;
  const config: NonNullable<ThreadStartParams["config"]> = {
    "tools.experimental_request_user_input.enabled": policy === "interactive",
    "features.default_mode_request_user_input": policy === "interactive",
  };
  if (scoped) {
    if (policy !== "interactive") {
      const requiredNative = new Set(requiredPolicyTools(scoped.policy, "native:"));
      for (const name of QUESTION_TOOL_NAMES) {
        if (requiredNative.has(`native:${name}`)) {
          throw new HarnessError("harness_unsupported_feature", `Unavailable Codex tool: native:${name}`);
        }
      }
    }
    if (!SHELL_TOOL_NAMES.some((name) => permitsTool(scoped.policy, `native:${name}`))) {
      config["features.shell_tool"] = false;
      config["features.unified_exec"] = false;
    }
    if (!permitsTool(scoped.policy, "native:view_image")) {
      config["features.view_image"] = false;
    }
    if (!permitsTool(scoped.policy, "native:web_search")) {
      config["web_search"] = "disabled";
    }
    if (!permitsTool(scoped.policy, "native:update_plan")) {
      config["tools.update_plan.enabled"] = false;
    }
    if (!permitsTool(scoped.policy, "native:sleep")) {
      config["features.sleep_tool"] = false;
    }
    if (!SUBAGENT_TOOL_NAMES.some((name) => permitsTool(scoped.policy, `native:${name}`))) {
      config["features.multi_agent"] = false;
      config["features.multi_agent_v2"] = false;
    }
    if (scoped.policy.allow && !permitsTool(scoped.policy, "native:code_mode")) {
      config["features.code_mode"] = false;
    }
  }
  const deniedNative = scoped ? deniedNativeToolNames(scoped.policy) : [];
  const deniedMcp = scoped ? collectDeniedMcpWireNames(scoped) : [];
  const needsQuestionHook = policy !== "interactive";
  const needsPolicyHook = !!scoped && (!!scoped.policy.allow || deniedNative.length > 0 || deniedMcp.length > 0);
  if (!needsQuestionHook && !needsPolicyHook) {
    return { config, globalMcpServerKeys: [] };
  }
  const [current, managed] = await Promise.all([
    runtime.rpc.request("config/read", { includeLayers: false, cwd: runtime.directory }),
    runtime.rpc.request("configRequirements/read", undefined),
  ]);
  const features = current.config["features"];
  const hooks = features && typeof features === "object" && !Array.isArray(features) ? features["hooks"] : undefined;
  if (hooks === false || (hooks && typeof hooks === "object" && !Array.isArray(hooks) && hooks["enabled"] === false)
    || managed.requirements?.featureRequirements?.["hooks"] === false || managed.requirements?.allowManagedHooksOnly) {
    throw new HarnessError(
      "harness_unsupported_feature",
      needsPolicyHook
        ? "Codex automation tool policies require enabled hooks and permission to use session-owned PreToolUse hooks."
        : "Autonomous Codex sessions require enabled hooks and permission to use a session-owned question policy.",
    );
  }
  const entries: Array<{ matcher: string; command: string }> = [];
  const policyDenyOutput = denyHookJson("Tool outside this automation step policy.");
  if (scoped?.policy.allow) {
    const allowedNames = new Set<string>([
      ...(options?.dynamicToolNames ?? []),
      ...allowedNativeToolNames(scoped.policy).filter((name) => policy === "interactive" || !QUESTION_TOOL_SET.has(name)),
      ...collectAllowedMcpWireNames(scoped, options?.selectedMcp ?? []),
    ]);
    entries.push({
      matcher: buildComplementMatcher(allowedNames),
      command: `printf '%s\\n' ${shellSingleQuote(policyDenyOutput)}`,
    });
  } else {
    if (needsQuestionHook) {
      const questionDenyOutput = denyHookJson(
        "Human questions are disabled for this autonomous session. Continue autonomously or report missing information.",
      );
      entries.push({
        matcher: QUESTION_MATCHER,
        command: `printf '%s\\n' ${shellSingleQuote(questionDenyOutput)}`,
      });
    }
    if (needsPolicyHook) {
      const denied = [...new Set([...deniedNative, ...deniedMcp])];
      entries.push({
        matcher: `^(${denied.map(escapeRegex).join("|")})$`,
        command: `printf '%s\\n' ${shellSingleQuote(policyDenyOutput)}`,
      });
    }
  }
  const source = join("/", "<session-flags>", "config.toml");
  const preToolUse: Array<{ matcher: string; hooks: Array<{ type: "command"; command: string; timeout: number; async: false }> }> = [];
  const state: Record<string, { enabled: true; trusted_hash: string }> = {};
  entries.forEach(({ matcher, command }, index) => {
    const handler = { type: "command" as const, command, timeout: 10, async: false as const };
    // Codex trusts a normalized, alphabetically ordered identity, not the source text.
    const identity = {
      event_name: "pre_tool_use",
      hooks: [{ async: false, command, timeout: 10, type: "command" }],
      matcher,
    };
    const trustedHash = `sha256:${new Bun.CryptoHasher("sha256").update(JSON.stringify(identity)).digest("hex")}`;
    preToolUse.push({ matcher, hooks: [handler] });
    state[`${source}:pre_tool_use:${index}:0`] = { enabled: true, trusted_hash: trustedHash };
  });
  config["hooks"] = { PreToolUse: preToolUse, state };
  return {
    config,
    globalMcpServerKeys: readGlobalMcpServerKeys(current.config),
  };
}

/**
 * Per-thread question and automation tool policy, including Codex's independently registered async tools.
 */

import { join } from "node:path";
import type { AutomationProviderTools } from "@/contracts/schemas/automation";
import { permitsTool } from "@/shared/automation-workflow";
import type { HarnessQuestionPolicy } from "@/shared/harness-control";
import type { HarnessMcpProxyEndpoint } from "@/shared/workspace-mcp";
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
const BASH_NATIVE_TOOL_NAMES = new Set([
  "exec_command",
  "shell",
  "shell_command",
  "bash",
  "local_shell",
  "Bash",
]);
const APPLY_PATCH_NATIVE_TOOL_NAMES = new Set(["apply_patch", "Write", "Edit"]);
const SPAWN_AGENT_NATIVE_TOOL_NAMES = new Set(["spawn_agent", "Agent"]);
const SUBAGENT_TOOL_NAMES = [
  "spawn_agent",
  "Agent",
  "send_input",
  "wait",
  "close_agent",
  "resume_agent",
  "send_message",
  "list_agents",
  "interrupt_agent",
  "followup_task",
] as const;
const MCP_TOOL_PREFIX = "mcp__";
const MCP_TOOL_DELIMITER = "__";
const MAX_CODEX_TOOL_NAME_LENGTH = 128;
const CODEX_HASH_SUFFIX_LEN = 12;

export interface CodexNativeHookIdentity {
  canonical: string;
  matcherInputs: readonly string[];
  hookless?: true;
}

export function resolveCodexNativeHookIdentity(name: string): CodexNativeHookIdentity {
  if (BASH_NATIVE_TOOL_NAMES.has(name)) {
    return { canonical: "Bash", matcherInputs: ["Bash"] };
  }
  if (APPLY_PATCH_NATIVE_TOOL_NAMES.has(name)) {
    return { canonical: "apply_patch", matcherInputs: ["apply_patch", "Write", "Edit"] };
  }
  if (SPAWN_AGENT_NATIVE_TOOL_NAMES.has(name)) {
    return { canonical: "spawn_agent", matcherInputs: ["spawn_agent", "Agent"] };
  }
  if (name === "write_stdin") {
    return { canonical: "write_stdin", matcherInputs: [], hookless: true };
  }
  return { canonical: name, matcherInputs: [name] };
}

function isCodexBashPermitted(policy: AutomationProviderTools["policy"]): boolean {
  if (policy.allow) {
    return allowedNativeToolNames(policy).some(
      (name) => resolveCodexNativeHookIdentity(name).canonical === "Bash",
    );
  }
  return !deniedNativeToolNames(policy).some(
    (name) => resolveCodexNativeHookIdentity(name).canonical === "Bash",
  );
}

export function validateCodexNativePolicy(policy: AutomationProviderTools["policy"]): void {
  const deniedNative = deniedNativeToolNames(policy);
  const deniedSet = new Set(deniedNative);
  const permittedReferenced = new Set(
    [...(policy.allow ?? []), ...(policy.add ?? [])]
      .filter((id) => id.startsWith("native:") && permitsTool(policy, id))
      .map((id) => id.slice("native:".length)),
  );
  for (const denied of deniedNative) {
    const deniedIdentity = resolveCodexNativeHookIdentity(denied);
    for (const permitted of permittedReferenced) {
      const permittedIdentity = resolveCodexNativeHookIdentity(permitted);
      if (permittedIdentity.canonical === deniedIdentity.canonical) {
        throw new HarnessError(
          "harness_unsupported_feature",
          `Codex cannot enforce different tool policy rules for native:${permitted} and native:${denied} because both share the ${deniedIdentity.canonical} PreToolUse hook identity.`,
        );
      }
    }
  }
  const bashPermitted = isCodexBashPermitted(policy);
  if (deniedSet.has("write_stdin") && bashPermitted) {
    throw new HarnessError(
      "harness_unsupported_feature",
      "Codex cannot deny native:write_stdin while Bash/exec_command remains permitted because write_stdin emits no PreToolUse hook.",
    );
  }
  if (permittedReferenced.has("write_stdin") && !bashPermitted) {
    throw new HarnessError(
      "harness_unsupported_feature",
      "Codex cannot allow native:write_stdin without permitting Bash/exec_command because write_stdin requires unified_exec and emits no PreToolUse hook.",
    );
  }
}

export interface CodexThreadPolicyOptions {
  scoped?: AutomationProviderTools;
  dynamicToolNames?: readonly string[];
  selectedMcp?: readonly ScopedWorkspaceMcpServer[];
  allMcpServers?: readonly HarnessMcpProxyEndpoint[];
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

function sanitizeCodexToolName(name: string): string {
  return name.replace(/[^A-Za-z0-9_]/g, "_") || "_";
}

function ensureMcpPrefix(name: string): string {
  return name.startsWith(MCP_TOOL_PREFIX) ? name : `${MCP_TOOL_PREFIX}${name}`;
}

function codexSha1Suffix(rawIdentity: string): string {
  const digest = new Bun.CryptoHasher("sha1").update(rawIdentity).digest("hex");
  return `_${digest.slice(0, CODEX_HASH_SUFFIX_LEN)}`;
}

function appendNamespaceHashSuffix(namespace: string, rawIdentity: string): string {
  const suffix = codexSha1Suffix(rawIdentity);
  if (namespace.endsWith(MCP_TOOL_DELIMITER)) {
    return `${namespace.slice(0, -MCP_TOOL_DELIMITER.length)}${suffix}${MCP_TOOL_DELIMITER}`;
  }
  return `${namespace}${suffix}`;
}

function fitCallablePartsWithHash(
  namespace: string,
  toolName: string,
  rawIdentity: string,
): [string, string] {
  const suffix = codexSha1Suffix(rawIdentity);
  const maxToolLen = Math.max(0, MAX_CODEX_TOOL_NAME_LENGTH - (namespace.length + MCP_TOOL_DELIMITER.length));
  if (maxToolLen >= suffix.length) {
    return [namespace, `${toolName.slice(0, maxToolLen - suffix.length)}${suffix}`];
  }
  const maxNamespaceLen = Math.max(0, MAX_CODEX_TOOL_NAME_LENGTH - (suffix.length + MCP_TOOL_DELIMITER.length));
  return [namespace.slice(0, maxNamespaceLen), suffix];
}

function uniqueCallableParts(
  namespace: string,
  toolName: string,
  rawIdentity: string,
  usedNames: Set<string>,
): [string, string] {
  const direct = `${namespace}${toolName}`;
  if (direct.length + MCP_TOOL_DELIMITER.length <= MAX_CODEX_TOOL_NAME_LENGTH && !usedNames.has(direct)) {
    usedNames.add(direct);
    return [namespace, toolName];
  }
  for (let attempt = 0; ; attempt += 1) {
    const hashInput = attempt === 0 ? rawIdentity : `${rawIdentity}\0${attempt}`;
    const [nextNs, nextName] = fitCallablePartsWithHash(namespace, toolName, hashInput);
    const candidate = `${nextNs}${nextName}`;
    if (!usedNames.has(candidate)) {
      usedNames.add(candidate);
      return [nextNs, nextName];
    }
  }
}

export interface CodexMcpToolSpec {
  server: string;
  tool: string;
}

/**
 * Mirrors upstream Codex `normalize_tools_for_model_with_prefix` and `McpHandler::hook_tool_name_for`.
 */
export function normalizeCodexMcpHookNames(tools: readonly CodexMcpToolSpec[]): Map<string, string> {
  interface Candidate {
    key: string;
    callableNamespace: string;
    callableName: string;
    rawNamespaceIdentity: string;
    rawToolIdentity: string;
  }
  const seenRaw = new Set<string>();
  const candidates: Candidate[] = [];
  for (const { server, tool } of tools) {
    const rawNamespaceIdentity = `${server}\0${server}\0`;
    const rawToolIdentity = `${rawNamespaceIdentity}\0${tool}\0${tool}`;
    if (seenRaw.has(rawToolIdentity)) continue;
    seenRaw.add(rawToolIdentity);
    candidates.push({
      key: `${server}\0${tool}`,
      callableNamespace: ensureMcpPrefix(sanitizeCodexToolName(server)),
      callableName: sanitizeCodexToolName(tool),
      rawNamespaceIdentity,
      rawToolIdentity,
    });
  }

  const namespaceIdentities = new Map<string, Set<string>>();
  for (const candidate of candidates) {
    let set = namespaceIdentities.get(candidate.callableNamespace);
    if (!set) {
      set = new Set();
      namespaceIdentities.set(candidate.callableNamespace, set);
    }
    set.add(candidate.rawNamespaceIdentity);
  }
  for (const candidate of candidates) {
    if ((namespaceIdentities.get(candidate.callableNamespace)?.size ?? 0) > 1) {
      candidate.callableNamespace = appendNamespaceHashSuffix(
        candidate.callableNamespace,
        candidate.rawNamespaceIdentity,
      );
    }
  }

  const toolIdentities = new Map<string, Set<string>>();
  for (const candidate of candidates) {
    const pairKey = `${candidate.callableNamespace}\0${candidate.callableName}`;
    let set = toolIdentities.get(pairKey);
    if (!set) {
      set = new Set();
      toolIdentities.set(pairKey, set);
    }
    set.add(candidate.rawToolIdentity);
  }
  for (const candidate of candidates) {
    const pairKey = `${candidate.callableNamespace}\0${candidate.callableName}`;
    if ((toolIdentities.get(pairKey)?.size ?? 0) > 1) {
      candidate.callableName = `${candidate.callableName}${codexSha1Suffix(candidate.rawToolIdentity)}`;
    }
  }

  candidates.sort((left, right) => (
    left.rawToolIdentity < right.rawToolIdentity ? -1 : left.rawToolIdentity > right.rawToolIdentity ? 1 : 0
  ));

  const usedNames = new Set<string>();
  const resolved = new Map<string, string>();
  for (const candidate of candidates) {
    const [callableNamespace, callableName] = uniqueCallableParts(
      candidate.callableNamespace,
      candidate.callableName,
      candidate.rawToolIdentity,
      usedNames,
    );
    const trimmedNs = callableNamespace.replace(/_+$/, "");
    const trimmedName = callableName.replace(/^_+/, "");
    resolved.set(candidate.key, ensureMcpPrefix(`${trimmedNs}${MCP_TOOL_DELIMITER}${trimmedName}`));
  }
  return resolved;
}

function collectSelectedMcpSpecs(
  scoped: AutomationProviderTools,
  selectedMcp: readonly ScopedWorkspaceMcpServer[],
): CodexMcpToolSpec[] {
  const specs: CodexMcpToolSpec[] = [];
  for (const { endpoint, tools } of selectedMcp) {
    const toolList = tools === "*"
      ? (scoped.mcp.find((server) => server.serverId === endpoint.serverId)?.tools ?? [])
      : tools;
    for (const tool of toolList) {
      specs.push({ server: endpoint.serverKey, tool });
    }
  }
  return specs;
}

function collectAllowedMcpHookNames(
  scoped: AutomationProviderTools,
  selectedMcp: readonly ScopedWorkspaceMcpServer[],
): string[] {
  return [...normalizeCodexMcpHookNames(collectSelectedMcpSpecs(scoped, selectedMcp)).values()];
}

function collectDeniedMcpSpecs(scoped: AutomationProviderTools): CodexMcpToolSpec[] {
  const specs: CodexMcpToolSpec[] = [];
  for (const id of scoped.policy.deny ?? []) {
    if (!id.startsWith("mcp:")) continue;
    const [, server, tool] = id.split(":");
    if (server && tool) specs.push({ server, tool });
  }
  return specs;
}

function collectDeniedMcpHookNames(
  scoped: AutomationProviderTools,
  selectedMcp: readonly ScopedWorkspaceMcpServer[],
  allMcpServers: readonly HarnessMcpProxyEndpoint[],
): string[] {
  const deniedSpecs = collectDeniedMcpSpecs(scoped);
  if (deniedSpecs.length === 0) return [];
  const allowedSpecs = collectSelectedMcpSpecs(scoped, selectedMcp);
  const allowedHookNames = new Set(normalizeCodexMcpHookNames(allowedSpecs).values());
  const allWorkspaceSpecs: CodexMcpToolSpec[] = [];
  for (const endpoint of allMcpServers) {
    const tools = scoped.mcp.find((server) => server.serverId === endpoint.serverId)?.tools ?? [];
    for (const tool of tools) {
      allWorkspaceSpecs.push({ server: endpoint.serverKey, tool });
    }
  }
  const combinedNormalized = normalizeCodexMcpHookNames([...allWorkspaceSpecs, ...deniedSpecs]);
  const standaloneNormalized = normalizeCodexMcpHookNames(deniedSpecs);
  const result = new Set<string>();
  for (const { server, tool } of deniedSpecs) {
    const key = `${server}\0${tool}`;
    for (const hookName of [combinedNormalized.get(key), standaloneNormalized.get(key)]) {
      if (hookName && !allowedHookNames.has(hookName)) result.add(hookName);
    }
  }
  return [...result];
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
    validateCodexNativePolicy(scoped.policy);
    if (policy !== "interactive") {
      const requiredNative = new Set(requiredPolicyTools(scoped.policy, "native:"));
      for (const name of QUESTION_TOOL_NAMES) {
        if (requiredNative.has(`native:${name}`)) {
          throw new HarnessError("harness_unsupported_feature", `Unavailable Codex tool: native:${name}`);
        }
      }
    }
    if (!isCodexBashPermitted(scoped.policy)) {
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
  const deniedNativeHookNames = [
    ...new Set(deniedNative.flatMap((name) => resolveCodexNativeHookIdentity(name).matcherInputs)),
  ];
  const hasDeniedMcp = Boolean(scoped?.policy.deny?.some((id) => id.startsWith("mcp:")));
  const deniedMcp = scoped
    ? collectDeniedMcpHookNames(scoped, options?.selectedMcp ?? [], options?.allMcpServers ?? [])
    : [];
  const needsQuestionHook = policy !== "interactive";
  const needsPolicyHook = !!scoped && (!!scoped.policy.allow || deniedNative.length > 0 || hasDeniedMcp);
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
    const allowedNativeHookNames = allowedNativeToolNames(scoped.policy)
      .filter((name) => policy === "interactive" || !QUESTION_TOOL_SET.has(name))
      .flatMap((name) => resolveCodexNativeHookIdentity(name).matcherInputs);
    const allowedNames = new Set<string>([
      ...(options?.dynamicToolNames ?? []),
      ...allowedNativeHookNames,
      ...collectAllowedMcpHookNames(scoped, options?.selectedMcp ?? []),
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
      const denied = [...new Set([...deniedNativeHookNames, ...deniedMcp])];
      if (denied.length > 0) {
        entries.push({
          matcher: `^(${denied.map(escapeRegex).join("|")})$`,
          command: `printf '%s\\n' ${shellSingleQuote(policyDenyOutput)}`,
        });
      }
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

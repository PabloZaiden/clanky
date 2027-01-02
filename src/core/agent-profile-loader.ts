import { createLogger } from "@pablozaiden/webapp/server";
import type { AutomationRun } from "@/shared/automation";
import type { Chat } from "@/shared/chat";
import {
  referencedTools,
  type AutomationObject,
  type AutomationStep,
  type AutomationTool,
  type AutomationToolPolicy,
  type AutomationValue,
} from "@/shared/automation-workflow";
import type {
  AgentConfigDefinition,
  AgentContextSection,
  AgentSkillBundle,
  AgentSkillInventory,
  ChatAgentBundle,
  ChatAgentConfigInput,
  ChatAgentProfile,
  DiscoveredAgentConfig,
} from "@/shared/agent-profile";
import type { ModelConfig } from "@/shared/model";
import type { Workspace } from "@/shared/workspace";
import { loadAutomationRun, loadAutomationRunFiles } from "@/persistence/automations";
import { loadChatAgentBundle } from "@/persistence/chat-agent-bundles";
import { requireExecutionOwnerUserId } from "../context/user-context";
import { DomainError, isDomainError } from "../domain/domain-error";
import {
  buildAutomationRunFollowUpPrompt,
  compileAgentManifest,
  compileAutomationAsAgent,
  mergeToolPolicies,
  sanitizeAgentId,
  type CompiledAgentConfig,
} from "./agent-profile-definition";
import { loadRunStepLogsByKey } from "./automation-run-inspect-tool";
import { closeCommandExecutor, type CommandExecutor } from "./command-executor";
import { createExecutionControlConnection, type ExecutionControlConnection } from "./control-tool-transport";
import { DeterministicAutomationOutput } from "./deterministic-automation-output";
import {
  assertNodeVersionOnHost,
  launchDeterministicAutomationOnHost,
} from "./deterministic-automation-runner";
import { executionHostService } from "./execution-host-service";
import {
  basenameExecutionPath,
  dirnameExecutionPath,
  joinExecutionPath,
  resolveExecutionPathFromDirectory,
} from "./execution-path";
import { managedContextIdentityResolver } from "./managed-context-identity";
import { discoverRepositorySources } from "./repository-group-service";

const log = createLogger("agent-profile-loader");

const AGENTS_ROOT = ".clanky/agents";
const AUTOMATIONS_ROOT = ".clanky/automations";
const IGNORED_ENTRIES = new Set([".git", "node_modules"]);
const PACKAGE_SOURCE_FILE = /\.(?:[mc]?ts|json|md|txt|prompt|schema|ya?ml)$/i;
const MAX_SINGLE_FILE_BYTES = 512 * 1024;
const MAX_PACKAGE_FILES = 200;
const MAX_SECTION_CHARS = 64 * 1024;
const MAX_SKILL_FILES = 64;
const CONTEXT_MODULE_TIMEOUT_MS = 60_000;

function invalidConfig(message: string): DomainError {
  return new DomainError("invalid_agent_config", message);
}

function compileManifestOrThrow<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (isDomainError(error)) throw error;
    throw invalidConfig(error instanceof Error ? error.message : String(error));
  }
}

async function readUtf8File(
  executor: CommandExecutor,
  filePath: string,
  maxBytes = MAX_SINGLE_FILE_BYTES,
): Promise<string> {
  const meta = await executor.getFileMetadata(filePath, { includeContentHash: false });
  if (!meta) throw invalidConfig(`File not found: ${filePath}`);
  if (meta.kind !== "file" || meta.isSymbolicLink) {
    throw invalidConfig(`Expected a regular file: ${filePath}`);
  }
  if (meta.size > maxBytes) {
    throw invalidConfig(`File exceeds maximum size (${maxBytes} bytes): ${filePath}`);
  }
  const stream = await executor.streamFile(filePath);
  if (!stream) throw invalidConfig(`Could not read file: ${filePath}`);
  const bytes = await new Response(stream).arrayBuffer();
  if (bytes.byteLength > maxBytes) {
    throw invalidConfig(`File exceeds maximum size (${maxBytes} bytes): ${filePath}`);
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

async function readPackageDirectoryFiles(
  executor: CommandExecutor,
  directory: string,
): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  let count = 0;

  async function collect(prefix: string): Promise<void> {
    const dir = prefix ? joinExecutionPath(directory, prefix) : directory;
    const entries = await executor.listDirectoryEntries(dir, { includeHidden: true });
    for (const entry of entries) {
      if (IGNORED_ENTRIES.has(entry.name) || entry.isSymbolicLink) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.kind === "directory") {
        await collect(rel);
      } else if (entry.kind === "file" && PACKAGE_SOURCE_FILE.test(entry.name)) {
        if (++count > MAX_PACKAGE_FILES) {
          throw invalidConfig(`Agent package exceeds maximum file count (${MAX_PACKAGE_FILES}): ${directory}`);
        }
        files[rel] = await readUtf8File(executor, joinExecutionPath(directory, rel));
      }
    }
  }

  await collect("");
  return files;
}

async function readSingleSkillDirectory(
  executor: CommandExecutor,
  skillDir: string,
  skillName: string,
): Promise<AgentSkillBundle> {
  const files: Record<string, string> = {};
  let count = 0;

  async function collect(prefix: string): Promise<void> {
    const dir = prefix ? joinExecutionPath(skillDir, prefix) : skillDir;
    const entries = await executor.listDirectoryEntries(dir, { includeHidden: true });
    for (const entry of entries) {
      if (IGNORED_ENTRIES.has(entry.name) || entry.isSymbolicLink) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.kind === "directory") {
        await collect(rel);
      } else if (entry.kind === "file") {
        if (++count > MAX_SKILL_FILES) {
          throw invalidConfig(`Skill "${skillName}" exceeds maximum file count (${MAX_SKILL_FILES}).`);
        }
        try {
          files[rel] = await readUtf8File(executor, joinExecutionPath(skillDir, rel));
        } catch (error) {
          if (rel === "SKILL.md") throw error;
          // Ignore non-UTF-8 auxiliary files inside a skill directory.
        }
      }
    }
  }

  await collect("");
  if (!Object.hasOwn(files, "SKILL.md")) {
    throw invalidConfig(`Skill directory "${skillDir}" is missing SKILL.md.`);
  }
  return { name: sanitizeSkillName(skillName), files };
}

function sanitizeSkillName(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 100) : "custom-skill";
}

async function loadSkillsFromPath(
  executor: CommandExecutor,
  skillRootPath: string,
): Promise<AgentSkillBundle[]> {
  const meta = await executor.getFileMetadata(skillRootPath, { includeContentHash: false });
  if (!meta || meta.kind !== "directory" || meta.isSymbolicLink) {
    throw invalidConfig(`Skill path is not a regular directory: ${skillRootPath}`);
  }
  const entries = await executor.listDirectoryEntries(skillRootPath, { includeHidden: true });
  const hasSkillMd = entries.some((entry) => entry.kind === "file" && !entry.isSymbolicLink && entry.name === "SKILL.md");
  if (hasSkillMd) {
    return [await readSingleSkillDirectory(executor, skillRootPath, basenameExecutionPath(skillRootPath))];
  }

  const bundles: AgentSkillBundle[] = [];
  for (const entry of entries) {
    if (entry.kind !== "directory" || entry.isSymbolicLink || IGNORED_ENTRIES.has(entry.name)) continue;
    const childDir = joinExecutionPath(skillRootPath, entry.name);
    const skillMdMeta = await executor.getFileMetadata(joinExecutionPath(childDir, "SKILL.md"), { includeContentHash: false });
    if (skillMdMeta?.kind === "file" && !skillMdMeta.isSymbolicLink) {
      bundles.push(await readSingleSkillDirectory(executor, childDir, entry.name));
    }
  }
  if (bundles.length === 0) {
    throw invalidConfig(`No SKILL.md found in skill path: ${skillRootPath}`);
  }
  return bundles;
}

async function resolveExistingPath(
  executor: CommandExecutor,
  requested: string,
  candidateRoots: string[],
): Promise<string | null> {
  for (const root of candidateRoots) {
    const resolved = resolveExecutionPathFromDirectory(root, requested);
    const meta = await executor.getFileMetadata(resolved, { includeContentHash: false });
    if (meta && !meta.isSymbolicLink) return resolved;
  }
  return null;
}

/**
 * Load a compiled agent config from a file or directory path on the execution host.
 * Supports:
 * - Directory containing `agent.json` or `automation.json`
 * - Direct file path to `agent.json`, `<name>.json`, or `automation.json`
 * - Shorthand agent name resolving under `.clanky/agents/<name>` or `.clanky/agents/<name>.json`
 */
export async function loadAgentPackageFromPath(
  executor: CommandExecutor,
  baseDirectory: string,
  requestedPath: string,
  options?: { packageDir?: string; stepId?: string },
): Promise<{ compiled: CompiledAgentConfig; packageDir: string; sourcePath: string; sourceKind: "agent" | "automation" }> {
  const roots = options?.packageDir ? [options.packageDir, baseDirectory] : [baseDirectory];
  let resolved = await resolveExistingPath(executor, requestedPath, roots);
  if (!resolved && !requestedPath.includes("/")) {
    resolved = await resolveExistingPath(executor, `${AGENTS_ROOT}/${requestedPath}`, [baseDirectory])
      ?? await resolveExistingPath(executor, `${AGENTS_ROOT}/${requestedPath}.json`, [baseDirectory]);
  }
  if (!resolved) {
    throw invalidConfig(`Agent configuration path not found: ${requestedPath}`);
  }

  const meta = await executor.getFileMetadata(resolved, { includeContentHash: false });
  if (!meta || meta.isSymbolicLink) {
    throw invalidConfig(`Agent configuration path is unavailable: ${requestedPath}`);
  }

  if (meta.kind === "directory") {
    const files = await readPackageDirectoryFiles(executor, resolved);
    if (Object.hasOwn(files, "agent.json")) {
      const folderName = basenameExecutionPath(resolved);
      return {
        compiled: compileManifestOrThrow(() =>
          compileAgentManifest(files, { manifestFile: "agent.json", fallbackId: folderName, fallbackName: folderName }),
        ),
        packageDir: resolved,
        sourcePath: resolved,
        sourceKind: "agent",
      };
    }
    if (Object.hasOwn(files, "automation.json")) {
      return {
        compiled: compileManifestOrThrow(() => compileAutomationAsAgent(files, { stepId: options?.stepId })),
        packageDir: resolved,
        sourcePath: resolved,
        sourceKind: "automation",
      };
    }
    throw invalidConfig(`Directory does not contain agent.json or automation.json: ${requestedPath}`);
  }

  if (meta.kind !== "file") {
    throw invalidConfig(`Expected a file or directory for agent configuration: ${requestedPath}`);
  }

  const fileName = basenameExecutionPath(resolved);
  const parentDir = dirnameExecutionPath(resolved);
  if (fileName === "automation.json") {
    const files = await readPackageDirectoryFiles(executor, parentDir);
    return {
      compiled: compileManifestOrThrow(() => compileAutomationAsAgent(files, { stepId: options?.stepId })),
      packageDir: parentDir,
      sourcePath: resolved,
      sourceKind: "automation",
    };
  }

  const files = await readPackageDirectoryFiles(executor, parentDir);
  if (!Object.hasOwn(files, fileName)) {
    files[fileName] = await readUtf8File(executor, resolved);
  }
  const stem = fileName === "agent.json" ? basenameExecutionPath(parentDir) : fileName.replace(/\.json$/i, "");
  return {
    compiled: compileManifestOrThrow(() =>
      compileAgentManifest(files, { manifestFile: fileName, fallbackId: stem, fallbackName: stem }),
    ),
    packageDir: parentDir,
    sourcePath: resolved,
    sourceKind: "agent",
  };
}

function mergeCompiledWithBaseAgent(
  base: CompiledAgentConfig,
  overlay: CompiledAgentConfig,
): CompiledAgentConfig {
  const promptParts = [base.definition.prompt, overlay.definition.prompt].filter((part): part is string => Boolean(part?.trim()));
  const contextFiles = [
    ...(base.definition.contextFiles ?? []),
    ...(overlay.definition.contextFiles ?? []),
  ];
  const skills = [
    ...(base.definition.skills ?? []),
    ...(overlay.definition.skills ?? []),
  ];

  // Prefix base package files under `_base_agent/` to avoid path collisions with overlay files.
  const packageFiles: Record<string, string> = {};
  for (const [key, value] of Object.entries(base.packageFiles)) {
    packageFiles[`_base_agent/${key}`] = value;
  }
  for (const [key, value] of Object.entries(overlay.packageFiles)) {
    packageFiles[key] = value;
  }

  const customTools: Record<string, AutomationTool> = {};
  for (const [id, tool] of Object.entries(base.definition.customTools ?? {})) {
    customTools[id] = { ...tool, module: `_base_agent/${tool.module.replace(/^\.\//, "")}` };
  }
  for (const [id, tool] of Object.entries(overlay.definition.customTools ?? {})) {
    customTools[id] = tool;
  }

  const tools = mergeToolPolicies(base.definition.tools, overlay.definition.tools);
  if (tools) {
    for (const id of referencedTools(tools)) {
      if (id.startsWith("custom:") && !Object.hasOwn(customTools, id.slice(7))) {
        throw invalidConfig(`Unknown custom tool referenced in merged tools policy: ${id}`);
      }
    }
  }

  const contextModule = overlay.definition.contextModule
    ?? (base.definition.contextModule ? `_base_agent/${base.definition.contextModule.replace(/^\.\//, "")}` : undefined);

  const explicitInheritInstructions = overlay.explicitInheritInstructions ?? base.explicitInheritInstructions;
  const explicitInheritSkills = overlay.explicitInheritSkills ?? base.explicitInheritSkills;

  return {
    definition: {
      id: overlay.definition.id,
      name: overlay.definition.name,
      description: overlay.definition.description ?? base.definition.description,
      prompt: promptParts.length > 0 ? promptParts.join("\n\n") : undefined,
      contextFiles: contextFiles.length > 0 ? [...new Set(contextFiles)] : undefined,
      contextModule,
      skills: skills.length > 0 ? [...new Set(skills)] : undefined,
      customTools: Object.keys(customTools).length > 0 ? customTools : undefined,
      tools,
      model: overlay.definition.model ?? base.definition.model,
      inheritInstructions: explicitInheritInstructions ?? true,
      inheritSkills: explicitInheritSkills ?? true,
      files: packageFiles,
      staticContextSections: [],
      skillBundles: [],
    },
    packageFiles,
    explicitInheritInstructions,
    explicitInheritSkills,
  };
}

function truncateText(text: string, maxChars = MAX_SECTION_CHARS): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n\n[Truncated ${text.length - maxChars} additional characters]`;
}

async function loadScopedContextFiles(
  executor: CommandExecutor,
  entries: ReadonlyArray<{ refs: readonly string[]; roots: string[] }>,
  target: AgentContextSection[],
): Promise<void> {
  const seenResolved = new Set<string>();
  for (const { refs, roots } of entries) {
    for (const fileRef of refs) {
      const resolvedFile = await resolveExistingPath(executor, fileRef, roots);
      if (!resolvedFile) {
        throw invalidConfig(`Context file not found: ${fileRef}`);
      }
      if (seenResolved.has(resolvedFile)) continue;
      seenResolved.add(resolvedFile);
      const content = await readUtf8File(executor, resolvedFile);
      target.push({
        label: fileRef,
        content: truncateText(content),
      });
    }
  }
}

async function loadScopedSkills(
  executor: CommandExecutor,
  entries: ReadonlyArray<{ refs?: readonly string[]; defaultDir?: string; roots: string[] }>,
  target: Map<string, AgentSkillBundle>,
): Promise<void> {
  for (const { refs, defaultDir, roots } of entries) {
    if (refs === undefined && defaultDir) {
      const defaultSkillsDir = joinExecutionPath(defaultDir, "skills");
      const meta = await executor.getFileMetadata(defaultSkillsDir, { includeContentHash: false });
      if (meta?.kind === "directory" && !meta.isSymbolicLink) {
        try {
          for (const skill of await loadSkillsFromPath(executor, defaultSkillsDir)) {
            target.set(skill.name, skill);
          }
        } catch {
          // Empty conventional skills/ directory is ignored unless explicitly listed.
        }
      }
      continue;
    }
    for (const skillRef of refs ?? []) {
      const resolvedSkill = await resolveExistingPath(executor, skillRef, roots);
      if (!resolvedSkill) {
        throw invalidConfig(`Skill path not found: ${skillRef}`);
      }
      for (const skill of await loadSkillsFromPath(executor, resolvedSkill)) {
        target.set(skill.name, skill);
      }
    }
  }
}

function serializedCharCount(value: unknown): number {
  if (value === undefined) return 0;
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

async function buildAutomationRunContextSections(
  run: AutomationRun,
  stepId?: string,
): Promise<AgentContextSection[]> {
  const defById = new Map(run.configSnapshot.definition.steps.map((step) => [step.id, step]));
  const customToolNames = Object.keys(run.configSnapshot.definition.customTools ?? {}).map((id) => `custom_${id}`);
  const runInputKeys = Object.keys(run.trace.inputs ?? {});
  const runInputsChars = serializedCharCount(run.trace.inputs);
  const stepLogsByKey = await loadRunStepLogsByKey(run);

  const stepLines = run.trace.steps.map((row) => {
    const def = defById.get(row.stepId);
    const kind = def?.kind ?? (row.chatId ? "agent" : "code");
    const focused = stepId && (row.key === stepId || row.stepId === stepId);
    const payload = row.output ?? row.submitted;
    const inputChars = serializedCharCount(row.input);
    const outputChars = serializedCharCount(payload);
    const logCount = stepLogsByKey.get(row.key)?.length ?? 0;
    const meta: string[] = [kind, `status: ${row.status}`];
    if (inputChars > 0) meta.push(`input: ${inputChars} chars`);
    if (outputChars > 0) meta.push(`output: ${outputChars} chars`);
    if (row.chatId) meta.push("agent transcript");
    if (logCount > 0) meta.push(`logs: ${logCount}`);
    if (row.error) meta.push(`error: ${truncateText(row.error.replace(/\s+/g, " "), 160)}`);
    return `- \`${row.key}\`${focused ? " *(focused)*" : ""} — **${row.name}** (${meta.join(" · ")})`;
  });

  const focusedRow = stepId
    ? run.trace.steps.find((row) => row.key === stepId || row.stepId === stepId)
    : undefined;

  const summaryLines = [
    `Automation: ${run.configSnapshot.name} (${run.automationId})`,
    `Run ID: ${run.id}`,
    `Status: ${run.status} (trigger: ${run.trigger})`,
    `Working Directory: ${run.configSnapshot.directory}`,
    ...(stepId ? [`Focused Step: ${focusedRow ? `${focusedRow.name} (\`${focusedRow.key}\`, status: ${focusedRow.status})` : stepId}`] : []),
    ...(run.startedAt ? [`Started: ${run.startedAt}`] : []),
    ...(run.completedAt ? [`Completed: ${run.completedAt}`] : []),
    ...(run.error ? [`Run Error: ${run.error.message}`] : []),
    ...(customToolNames.length > 0 ? [`Automation Custom Tools: ${customToolNames.join(", ")}`] : []),
    `Run Inputs: ${runInputKeys.length > 0 ? `${runInputKeys.length} key(s) (${runInputKeys.join(", ")}) — ${runInputsChars} chars` : "none"} (not preloaded; fetch on demand)`,
    ...(stepLines.length > 0 ? ["", `Execution Steps (${stepLines.length}):`, ...stepLines] : []),
    "",
    "How to inspect this run on demand (inputs and outputs are not preloaded because they can be large):",
    "- Run inputs: call `clanky_inspect_automation_run` with `{ \"view\": \"inputs\" }` (supports `offset` / `maxChars` pagination).",
    "- Step input, output, definition/prompt, or logs: call `clanky_inspect_automation_run` with `{ \"view\": \"step\", \"step\": \"<step-key>\", \"field\": \"output\" }` (or `\"input\"`, `\"definition\"`, `\"logs\"`, `\"all\"`; supports `offset` / `charOffset` / `maxChars`).",
    "- Full run or step logs: call `clanky_inspect_automation_run` with `{ \"view\": \"logs\" }` (optional `step`, `offset`, `charOffset`, `limit`).",
    "- Agent step conversation transcript: call `clanky_inspect_automation_run` with `{ \"view\": \"step_messages\", \"step\": \"<step-key>\" }` (supports `offset`, `charOffset`, `limit`).",
    "- Agent step tool calls & payloads: call `clanky_inspect_automation_run` with `{ \"view\": \"step_tool_calls\", \"step\": \"<step-key>\" }` to list paginated calls with IDs, or pass `toolCallId` (and optional `field`: `\"input\"` / `\"output\"` / `\"all\"`) to inspect full inputs and outputs.",
    "- Frozen automation package files (prompts, scripts, `automation.json`): call `clanky_inspect_automation_run` with `{ \"view\": \"files\" }` to list or pass `filePath` to read.",
  ];

  return [
    {
      label: `Automation Run Overview: ${run.configSnapshot.name}`,
      content: summaryLines.join("\n"),
    },
  ];
}

function createDirectHostControlConnection(chatId: string): ExecutionControlConnection {
  const deny = (): never => {
    throw new DomainError("control_unavailable", "Clanky workspace control APIs are only available in workspace chats.");
  };
  return {
    access: {
      get grant() {
        return deny();
      },
      revalidate: async () => deny(),
    },
    request: async (request) => {
      if (request.operation === "list") {
        return { tools: [] };
      }
      throw new DomainError(
        "control_unavailable",
        `Clanky workspace control APIs are unavailable in direct-host chat ${chatId}.`,
      );
    },
  };
}

function createSyntheticRun(id: string, workspaceId: string, name: string): AutomationRun {
  const now = new Date().toISOString();
  return {
    id,
    automationId: id,
    status: "running",
    trigger: "manual",
    scheduledFor: now,
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    messages: [],
    logs: [],
    toolCalls: [],
    trace: { inputs: {}, steps: [] },
    configSnapshot: {
      workspaceId,
      directory: ".",
      name,
      definition: {
        id,
        name,
        steps: [],
      },
      source: {
        kind: "folder",
        repository: "",
        folder: id,
        revision: id,
        executionTargetRevision: 0,
      },
      model: { providerID: "copilot", modelID: "default", variant: "" },
      useWorktree: false,
    },
  };
}

function normalizeContextModuleOutput(value: AutomationValue): AgentContextSection[] {
  if (value === null || value === undefined) return [];
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [{ label: "Dynamic Context", content: truncateText(trimmed) }] : [];
  }
  if (Array.isArray(value)) {
    const sections: AgentContextSection[] = [];
    for (const item of value) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const label = (typeof item["label"] === "string" && item["label"].trim())
          ? item["label"].trim()
          : (typeof item["title"] === "string" && item["title"].trim() ? item["title"].trim() : "Dynamic Context");
        const content = typeof item["content"] === "string" ? item["content"].trim() : "";
        if (content) {
          sections.push({ label, content: truncateText(content) });
        }
      }
    }
    return sections;
  }
  if (typeof value === "object") {
    const sections: AgentContextSection[] = [];
    if (typeof value["text"] === "string" && value["text"].trim()) {
      const label = (typeof value["label"] === "string" && value["label"].trim())
        ? value["label"].trim()
        : (typeof value["title"] === "string" && value["title"].trim() ? value["title"].trim() : "Dynamic Context");
      sections.push({
        label,
        content: truncateText(value["text"].trim()),
      });
    }
    if (Array.isArray(value["sections"])) {
      sections.push(...normalizeContextModuleOutput(value["sections"]));
    }
    if (sections.length === 0) {
      const serialized = JSON.stringify(value, null, 2);
      if (serialized && serialized !== "{}") {
        sections.push({ label: "Dynamic Context", content: truncateText(serialized) });
      }
    }
    return sections;
  }
  return [{ label: "Dynamic Context", content: String(value) }];
}

/**
 * Execute an agent's TypeScript `contextModule` or `customTool` module on the target execution host
 * using the shared Node.js 24+ deterministic runner.
 */
export async function executeAgentModuleOnHost(options: {
  executor: CommandExecutor;
  directory: string;
  chatId: string;
  workspaceId?: string;
  automationRunId?: string;
  agentId: string;
  agentName: string;
  files: Record<string, string>;
  module: string;
  stepKey: string;
  input: AutomationObject;
  signal: AbortSignal;
  allowPendingChat?: boolean;
}): Promise<AutomationValue> {
  const {
    executor,
    directory,
    chatId,
    workspaceId,
    automationRunId,
    agentId,
    agentName,
    files,
    module,
    stepKey,
    input,
    signal,
    allowPendingChat,
  } = options;
  await assertNodeVersionOnHost(executor, signal);
  const control: ExecutionControlConnection = workspaceId
    ? await createExecutionControlConnection(
      automationRunId
        ? await managedContextIdentityResolver.forAutomationRun(automationRunId, workspaceId)
        : await managedContextIdentityResolver.forChatSnapshot(
          { config: { id: chatId, workspaceId, scope: "workspace" } as Chat["config"] },
          workspaceId,
        ),
      undefined,
      !automationRunId && allowPendingChat ? { allowPendingChat: true } : undefined,
    )
    : createDirectHostControlConnection(chatId);
  const run = createSyntheticRun(chatId, workspaceId ?? "direct-host", agentName || agentId);
  const output = new DeterministicAutomationOutput(run, { emit: false });
  return await launchDeterministicAutomationOnHost({
    run,
    files,
    module,
    input,
    stepKey,
    chatId,
    workspaceId: workspaceId ?? "direct-host",
    directory,
    signal,
    output,
    control,
    executor,
  });
}

export interface ResolveChatAgentProfileOptions {
  executor: CommandExecutor;
  baseDirectory: string;
  input: ChatAgentConfigInput;
  chatId: string;
  workspaceId?: string;
  signal?: AbortSignal;
}

export interface ResolvedChatAgentProfile {
  profile: ChatAgentProfile;
  bundle: ChatAgentBundle;
  defaultModel?: ModelConfig;
}

/**
 * Resolve a `ChatAgentConfigInput` (path, automationRunId, and/or inline overrides)
 * into a persisted `ChatAgentProfile` summary and `ChatAgentBundle` snapshot,
 * including loading static `contextFiles`, staging `skills`, and running any `contextModule`.
 */
export async function resolveChatAgentProfile(
  options: ResolveChatAgentProfileOptions,
): Promise<ResolvedChatAgentProfile> {
  const { executor, baseDirectory, input, chatId, workspaceId } = options;
  let compiled: CompiledAgentConfig | undefined;
  let packageDir: string | undefined;
  let baseAgentDir: string | undefined;
  let baseCompiled: CompiledAgentConfig | undefined;
  let overlayCompiled: CompiledAgentConfig | undefined;
  let sourceKind: ChatAgentProfile["sourceKind"] = "agent";
  let sourcePath: string | undefined;
  let loadedRun: AutomationRun | undefined;
  let savedStepBundle: ChatAgentBundle | undefined;
  const contextSections: AgentContextSection[] = [];
  const skillBundlesByName = new Map<string, AgentSkillBundle>();

  if (input.automationRunId) {
    const run = await loadAutomationRun(input.automationRunId);
    if (!run) {
      throw invalidConfig(`Automation run not found: ${input.automationRunId}`);
    }
    if (workspaceId && run.configSnapshot.workspaceId !== workspaceId) {
      throw invalidConfig("The selected automation run belongs to a different workspace.");
    }
    loadedRun = run;

    // Resolve trace key (e.g. `stepId:itemKey` for `each` steps) to the definition step ID.
    const matchedTraceRow = input.automationStep
      ? (run.trace.steps.find((row) => row.key === input.automationStep)
        ?? run.trace.steps.find((row) => row.stepId === input.automationStep))
      : (() => {
        const agentRowsWithChat = run.trace.steps.filter((row) => Boolean(row.chatId));
        return agentRowsWithChat.length === 1 ? agentRowsWithChat[0] : undefined;
      })();
    const definitionStepId = input.automationStep
      ? (matchedTraceRow?.stepId ?? input.automationStep)
      : undefined;

    const runFiles = await loadAutomationRunFiles(run.id);
    if (Object.hasOwn(runFiles, "automation.json")) {
      compiled = compileManifestOrThrow(() =>
        compileAutomationAsAgent(runFiles, { stepId: definitionStepId, forRunFollowUp: true }),
      );
    } else {
      if (input.automationStep && !matchedTraceRow) {
        throw invalidConfig(`Unknown automation step "${input.automationStep}" in run ${run.id}.`);
      }
      const focusedDef = definitionStepId
        ? run.configSnapshot.definition.steps.find((step) => step.id === definitionStepId)
        : undefined;
      compiled = {
        definition: {
          id: sanitizeAgentId(run.automationId),
          name: run.configSnapshot.name,
          prompt: buildAutomationRunFollowUpPrompt({
            automationName: run.configSnapshot.name,
            focusedStep: focusedDef
              ? { id: focusedDef.id, name: focusedDef.name }
              : (matchedTraceRow ? { id: matchedTraceRow.key, name: matchedTraceRow.name } : undefined),
          }),
          inheritInstructions: true,
          inheritSkills: true,
          files: {},
          staticContextSections: [],
          skillBundles: [],
        },
        packageFiles: {},
      };
    }

    sourceKind = "automation_run";
    const runFolder = run.configSnapshot.source?.folder;
    const runRepo = run.configSnapshot.source?.repository;
    sourcePath = runFolder
      ? (runRepo ? `${runRepo}/${AUTOMATIONS_ROOT}/${runFolder}` : `${AUTOMATIONS_ROOT}/${runFolder}`)
      : undefined;
    if (sourcePath) {
      const candidateDir = resolveExecutionPathFromDirectory(baseDirectory, sourcePath);
      const meta = await executor.getFileMetadata(candidateDir, { includeContentHash: false });
      if (meta?.kind === "directory" && !meta.isSymbolicLink) {
        packageDir = candidateDir;
      }
    }

    if (matchedTraceRow?.chatId) {
      savedStepBundle = (await loadChatAgentBundle(matchedTraceRow.chatId, workspaceId)) ?? undefined;
    }

    if (savedStepBundle) {
      // Rehydrate from the saved step bundle snapshot so edits or deletion of shared
      // agents after the run completed cannot break or drift the follow-up chat.
      const automationDef = run.configSnapshot.definition;
      const chatOverlay = automationDef.chat;
      const selectedStep = definitionStepId
        ? automationDef.steps.find((step) => step.id === definitionStepId)
        : automationDef.steps.find((step) => step.kind === "agent");
      const promptParts = [
        savedStepBundle.prompt,
        buildAutomationRunFollowUpPrompt({
          automationName: run.configSnapshot.name,
          focusedStep: definitionStepId && selectedStep
            ? { id: selectedStep.id, name: selectedStep.name }
            : undefined,
        }),
        chatOverlay?.prompt,
      ].filter((part): part is string => Boolean(part?.trim()));

      const mergedTools = mergeToolPolicies(savedStepBundle.tools, chatOverlay?.tools);
      const mergedCustomTools: Record<string, AutomationTool> = {
        ...(savedStepBundle.customTools ?? {}),
        ...(automationDef.customTools ?? {}),
      };
      const mergedFiles: Record<string, string> = {
        ...(savedStepBundle.files ?? {}),
        ...runFiles,
      };
      const inheritInstructions = chatOverlay?.inheritInstructions ?? savedStepBundle.inheritInstructions ?? true;
      const inheritSkills = chatOverlay?.inheritSkills ?? savedStepBundle.inheritSkills ?? true;

      if (savedStepBundle.contextSections?.length) {
        contextSections.push(...savedStepBundle.contextSections);
      }
      for (const skill of savedStepBundle.skills ?? []) {
        skillBundlesByName.set(skill.name, skill);
      }

      const overlayRoots = packageDir ? [packageDir, baseDirectory] : [baseDirectory];
      if (chatOverlay?.contextFiles?.length) {
        await loadScopedContextFiles(executor, [{ refs: chatOverlay.contextFiles, roots: overlayRoots }], contextSections);
      }
      if (chatOverlay?.skills?.length) {
        await loadScopedSkills(executor, [{ refs: chatOverlay.skills, roots: overlayRoots }], skillBundlesByName);
      }

      compiled = {
        definition: {
          ...compiled.definition,
          prompt: promptParts.length > 0 ? promptParts.join("\n\n") : undefined,
          contextFiles: undefined,
          contextModule: chatOverlay?.contextModule?.replace(/^\.\//, ""),
          skills: undefined,
          customTools: Object.keys(mergedCustomTools).length > 0 ? mergedCustomTools : undefined,
          tools: mergedTools,
          model: chatOverlay?.model ?? selectedStep?.model ?? automationDef.model,
          inheritInstructions,
          inheritSkills,
          files: mergedFiles,
        },
        packageFiles: mergedFiles,
      };
    }

    contextSections.push(...await buildAutomationRunContextSections(run, input.automationStep));
  } else if (input.path) {
    const loaded = await loadAgentPackageFromPath(executor, baseDirectory, input.path, {
      stepId: input.automationStep,
    });
    compiled = loaded.compiled;
    packageDir = loaded.packageDir;
    sourceKind = loaded.sourceKind;
    sourcePath = input.path;
  }

  // If the manifest references a shared base agent (`agent: "..."`) and we did not already
  // rehydrate from a saved step bundle, load and merge it while preserving each package's
  // own directory roots for relative contextFiles/skills.
  if (compiled?.nestedAgentRef && !savedStepBundle) {
    const nested = await loadAgentPackageFromPath(executor, baseDirectory, compiled.nestedAgentRef, {
      packageDir,
    });
    baseAgentDir = nested.packageDir;
    baseCompiled = nested.compiled;
    overlayCompiled = compiled;
    compiled = mergeCompiledWithBaseAgent(nested.compiled, compiled);
  }

  if (!compiled) {
    throw invalidConfig("Agent configuration requires either path or automationRunId.");
  }

  const definition: AgentConfigDefinition = compiled.definition;

  if (!savedStepBundle) {
    const overlayRoots = packageDir ? [packageDir, baseDirectory] : [baseDirectory];
    const baseRoots = baseAgentDir ? [baseAgentDir, baseDirectory] : [baseDirectory];

    // Resolve each declaring package's contextFiles against its own directory before merging.
    const contextFileScopes: Array<{ refs: readonly string[]; roots: string[] }> = [];
    if (baseCompiled?.definition.contextFiles?.length) {
      contextFileScopes.push({ refs: baseCompiled.definition.contextFiles, roots: baseRoots });
    }
    const overlayContextFiles = overlayCompiled
      ? overlayCompiled.definition.contextFiles
      : definition.contextFiles;
    if (overlayContextFiles?.length) {
      contextFileScopes.push({ refs: overlayContextFiles, roots: overlayRoots });
    }
    await loadScopedContextFiles(executor, contextFileScopes, contextSections);

    // Resolve each declaring package's skills (explicit or conventional `<dir>/skills`) per package.
    const skillScopes: Array<{ refs?: readonly string[]; defaultDir?: string; roots: string[] }> = [];
    if (baseCompiled) {
      skillScopes.push({
        refs: baseCompiled.definition.skills,
        defaultDir: baseAgentDir,
        roots: baseRoots,
      });
    }
    skillScopes.push({
      refs: overlayCompiled ? overlayCompiled.definition.skills : definition.skills,
      defaultDir: packageDir,
      roots: overlayRoots,
    });
    await loadScopedSkills(executor, skillScopes, skillBundlesByName);
  }
  const skills = [...skillBundlesByName.values()];

  // Execute dynamic contextModule if declared.
  if (definition.contextModule) {
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), CONTEXT_MODULE_TIMEOUT_MS);
    const signal = options.signal
      ? AbortSignal.any([options.signal, timeoutController.signal])
      : timeoutController.signal;
    try {
      const moduleInput: AutomationObject = {
        chatId,
        ...(workspaceId ? { workspaceId } : {}),
        directory: baseDirectory,
        agentId: definition.id,
        agentName: definition.name,
        ...(loadedRun ? {
          automationRun: {
            runId: loadedRun.id,
            automationId: loadedRun.automationId,
            automationName: loadedRun.configSnapshot.name,
            status: loadedRun.status,
            ...(input.automationStep ? { step: input.automationStep } : {}),
            inputs: loadedRun.trace.inputs,
            steps: loadedRun.trace.steps.map((row) => ({
              key: row.key,
              stepId: row.stepId,
              name: row.name,
              status: row.status,
              ...(row.output !== undefined ? { output: row.output } : {}),
              ...(row.submitted !== undefined ? { submitted: row.submitted } : {}),
              ...(row.error ? { error: row.error } : {}),
            })),
          },
        } : {}),
      };
      const moduleResult = await executeAgentModuleOnHost({
        executor,
        directory: baseDirectory,
        chatId,
        workspaceId,
        agentId: definition.id,
        agentName: definition.name,
        files: compiled.packageFiles,
        module: definition.contextModule,
        stepKey: "contextModule",
        input: moduleInput,
        signal,
        allowPendingChat: true,
      });
      contextSections.push(...normalizeContextModuleOutput(moduleResult));
    } catch (error) {
      log.warn("Agent contextModule execution failed", {
        chatId,
        agentId: definition.id,
        module: definition.contextModule,
        error: String(error),
      });
      throw invalidConfig(
        `Agent contextModule "${definition.contextModule}" failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  const customToolNames = Object.keys(definition.customTools ?? {});
  const skillNames = skills.map((skill) => skill.name);
  const profile: ChatAgentProfile = {
    id: definition.id,
    name: definition.name,
    description: definition.description,
    sourceKind,
    sourcePath,
    automationId: loadedRun?.automationId,
    automationRunId: loadedRun?.id,
    automationStep: input.automationStep,
    inheritInstructions: definition.inheritInstructions,
    inheritSkills: definition.inheritSkills,
    tools: definition.tools,
    ...(customToolNames.length > 0 ? { customToolNames } : {}),
    ...(skillNames.length > 0 ? { skillNames } : {}),
  };

  const bundle: ChatAgentBundle = {
    prompt: definition.prompt,
    contextSections: contextSections.length > 0 ? contextSections : undefined,
    skills: skills.length > 0 ? skills : undefined,
    customTools: definition.customTools,
    files: Object.keys(compiled.packageFiles).length > 0 ? compiled.packageFiles : undefined,
    tools: definition.tools,
    inheritInstructions: definition.inheritInstructions,
    inheritSkills: definition.inheritSkills,
  };

  return {
    profile,
    bundle,
    defaultModel: definition.model,
  };
}

export interface ResolvedAutomationStepAgent {
  policy?: AutomationToolPolicy;
  customTools?: Record<string, AutomationTool>;
  files: Record<string, string>;
  skillsInventory?: AgentSkillInventory;
  profile: ChatAgentProfile;
  bundle: ChatAgentBundle;
  model?: ModelConfig;
}

/**
 * Resolve optional agent configuration (`agent`, `skills`, `contextFiles`, `contextModule`,
 * `inheritInstructions`, `inheritSkills`) declared on an automation or an individual agent step.
 * Returns `undefined` when neither the automation nor the step declares any agent config fields.
 */
export async function resolveAutomationStepAgent(options: {
  executor: CommandExecutor;
  directory: string;
  run: AutomationRun;
  step: AutomationStep;
  stepKey: string;
  chatId: string;
  automationFiles: Record<string, string>;
  stepInput: AutomationObject;
  signal: AbortSignal;
}): Promise<ResolvedAutomationStepAgent | undefined> {
  const { executor, directory, run, step, stepKey, chatId, automationFiles, stepInput, signal } = options;
  const definition = run.configSnapshot.definition;
  const hasAgentFeatures = Boolean(
    step.agent
    || definition.agent
    || step.skills?.length
    || definition.skills?.length
    || step.contextFiles?.length
    || definition.contextFiles?.length
    || step.contextModule
    || definition.contextModule
    || step.inheritInstructions !== undefined
    || definition.inheritInstructions !== undefined
    || step.inheritSkills !== undefined
    || definition.inheritSkills !== undefined,
  );
  if (!hasAgentFeatures) return undefined;

  const automationSourceFolder = run.configSnapshot.source?.folder;
  const automationSourceRepo = run.configSnapshot.source?.repository;
  const automationSourcePath = automationSourceFolder
    ? (automationSourceRepo ? `${automationSourceRepo}/${AUTOMATIONS_ROOT}/${automationSourceFolder}` : `${AUTOMATIONS_ROOT}/${automationSourceFolder}`)
    : undefined;
  const automationDir = automationSourcePath
    ? resolveExecutionPathFromDirectory(directory, automationSourcePath)
    : undefined;

  let baseCompiled: CompiledAgentConfig | undefined;
  let baseAgentDir: string | undefined;
  let nestedBaseCompiled: CompiledAgentConfig | undefined;
  let nestedBaseAgentDir: string | undefined;
  const agentRef = step.agent ?? definition.agent;
  if (agentRef) {
    const loaded = await loadAgentPackageFromPath(executor, directory, agentRef, {
      packageDir: automationDir,
    });
    baseCompiled = loaded.compiled;
    baseAgentDir = loaded.packageDir;
    if (baseCompiled.nestedAgentRef) {
      const nested = await loadAgentPackageFromPath(executor, directory, baseCompiled.nestedAgentRef, {
        packageDir: baseAgentDir,
      });
      nestedBaseCompiled = nested.compiled;
      nestedBaseAgentDir = nested.packageDir;
      baseCompiled = mergeCompiledWithBaseAgent(nested.compiled, baseCompiled);
    }
  }

  const baseDef = baseCompiled?.definition;
  const combinedFiles: Record<string, string> = {};
  if (baseCompiled) {
    for (const [relPath, content] of Object.entries(baseCompiled.packageFiles)) {
      combinedFiles[`_base_agent/${relPath}`] = content;
    }
  }
  for (const [relPath, content] of Object.entries(automationFiles)) {
    combinedFiles[relPath] = content;
  }

  const customTools: Record<string, AutomationTool> = {};
  for (const [id, tool] of Object.entries(baseDef?.customTools ?? {})) {
    customTools[id] = { ...tool, module: `_base_agent/${tool.module.replace(/^\.\//, "")}` };
  }
  for (const [id, tool] of Object.entries(definition.customTools ?? {})) {
    customTools[id] = tool;
  }

  const baseCustomToolIds = Object.keys(baseDef?.customTools ?? {});
  const mergedPolicy = mergeToolPolicies(baseDef?.tools, step.tools);
  const policy = mergedPolicy
    ?? (baseCustomToolIds.length > 0 ? { add: baseCustomToolIds.map((id) => `custom:${id}`) } : undefined);
  const inheritInstructions = step.inheritInstructions ?? definition.inheritInstructions ?? baseDef?.inheritInstructions ?? true;
  const inheritSkills = step.inheritSkills ?? definition.inheritSkills ?? baseDef?.inheritSkills ?? true;

  const nestedBaseRoots = nestedBaseAgentDir ? [nestedBaseAgentDir, directory] : [directory];
  const baseRoots = baseAgentDir ? [baseAgentDir, directory] : [directory];
  const automationRoots = automationDir ? [automationDir, directory] : [directory];

  const contextSections: AgentContextSection[] = [];
  const contextFileScopes: Array<{ refs: readonly string[]; roots: string[] }> = [];
  if (nestedBaseCompiled?.definition.contextFiles?.length) {
    contextFileScopes.push({ refs: nestedBaseCompiled.definition.contextFiles, roots: nestedBaseRoots });
  }
  const directBaseContextFiles = nestedBaseCompiled
    ? baseDef?.contextFiles?.filter((ref) => !(nestedBaseCompiled?.definition.contextFiles ?? []).includes(ref))
    : baseDef?.contextFiles;
  if (directBaseContextFiles?.length) {
    contextFileScopes.push({ refs: directBaseContextFiles, roots: baseRoots });
  }
  const automationContextFiles = [...new Set([
    ...(definition.contextFiles ?? []),
    ...(step.contextFiles ?? []),
  ])];
  if (automationContextFiles.length) {
    contextFileScopes.push({ refs: automationContextFiles, roots: automationRoots });
  }
  await loadScopedContextFiles(executor, contextFileScopes, contextSections);

  const skillBundlesByName = new Map<string, AgentSkillBundle>();
  const skillScopes: Array<{ refs?: readonly string[]; defaultDir?: string; roots: string[] }> = [];
  if (nestedBaseCompiled) {
    skillScopes.push({
      refs: nestedBaseCompiled.definition.skills,
      defaultDir: nestedBaseAgentDir,
      roots: nestedBaseRoots,
    });
  }
  if (baseDef) {
    skillScopes.push({
      refs: baseDef.skills,
      defaultDir: baseAgentDir,
      roots: baseRoots,
    });
  }
  const automationSkillRefs = [...new Set([
    ...(definition.skills ?? []),
    ...(step.skills ?? []),
  ])];
  if (automationSkillRefs.length) {
    skillScopes.push({ refs: automationSkillRefs, roots: automationRoots });
  }
  await loadScopedSkills(executor, skillScopes, skillBundlesByName);
  const skills = [...skillBundlesByName.values()];

  const contextModule = (step.contextModule ?? definition.contextModule)?.replace(/^\.\//, "")
    ?? (baseDef?.contextModule ? `_base_agent/${baseDef.contextModule.replace(/^\.\//, "")}` : undefined);

  if (contextModule) {
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), CONTEXT_MODULE_TIMEOUT_MS);
    const effectiveSignal = AbortSignal.any([signal, timeoutController.signal]);
    try {
      const moduleResult = await executeAgentModuleOnHost({
        executor,
        directory,
        chatId,
        workspaceId: run.configSnapshot.workspaceId,
        automationRunId: run.id,
        agentId: baseDef?.id ?? definition.id,
        agentName: baseDef?.name ?? definition.name,
        files: combinedFiles,
        module: contextModule,
        stepKey: `${stepKey}:contextModule`,
        input: {
          chatId,
          workspaceId: run.configSnapshot.workspaceId,
          directory,
          automationId: run.automationId,
          automationRunId: run.id,
          stepId: step.id,
          stepKey,
          stepInput,
        },
        signal: effectiveSignal,
      });
      contextSections.push(...normalizeContextModuleOutput(moduleResult));
    } finally {
      clearTimeout(timer);
    }
  }

  const skillsInventory: AgentSkillInventory | undefined = (skills.length > 0 || inheritSkills === false)
    ? { inheritBase: inheritSkills, bundles: skills }
    : undefined;

  const customToolNames = Object.keys(customTools);
  const skillNames = skills.map((skill) => skill.name);
  const profile: ChatAgentProfile = {
    id: baseDef?.id ?? definition.id,
    name: baseDef?.name ?? definition.name,
    description: baseDef?.description ?? definition.description,
    sourceKind: "automation_run",
    sourcePath: agentRef ?? automationSourcePath,
    automationId: run.automationId,
    automationRunId: run.id,
    automationStep: stepKey,
    inheritInstructions,
    inheritSkills,
    tools: policy,
    ...(customToolNames.length > 0 ? { customToolNames } : {}),
    ...(skillNames.length > 0 ? { skillNames } : {}),
  };

  const bundle: ChatAgentBundle = {
    prompt: baseDef?.prompt,
    contextSections: contextSections.length > 0 ? contextSections : undefined,
    skills: skills.length > 0 ? skills : undefined,
    customTools: customToolNames.length > 0 ? customTools : undefined,
    files: Object.keys(combinedFiles).length > 0 ? combinedFiles : undefined,
    tools: policy,
    inheritInstructions,
    inheritSkills,
  };

  return {
    policy,
    customTools: customToolNames.length > 0 ? customTools : undefined,
    files: combinedFiles,
    skillsInventory,
    profile,
    bundle,
    model: step.model ?? definition.model ?? baseDef?.model,
  };
}

function buildDiscoveredAgentConfig(
  kind: "agent" | "automation",
  relPath: string,
  def: AgentConfigDefinition,
): DiscoveredAgentConfig {
  return {
    id: def.id,
    name: def.name,
    description: def.description,
    kind,
    path: relPath,
    model: def.model,
    skillNames: (def.skills ?? []).map((entry) => entry.split("/").filter(Boolean).at(-1) ?? entry),
    customToolNames: Object.keys(def.customTools ?? {}),
    hasToolPolicy: Boolean(def.tools),
    inheritInstructions: def.inheritInstructions,
    inheritSkills: def.inheritSkills,
  };
}

function buildInvalidDiscoveredAgentConfig(
  kind: "agent" | "automation",
  relPath: string,
  fallbackName: string,
  error: unknown,
): DiscoveredAgentConfig {
  return {
    id: sanitizeAgentId(fallbackName),
    name: fallbackName,
    kind,
    path: relPath,
    skillNames: [],
    customToolNames: [],
    hasToolPolicy: false,
    inheritInstructions: true,
    inheritSkills: true,
    issue: error instanceof Error ? error.message : String(error),
  };
}

async function scanAgentsInRoot(
  executor: CommandExecutor,
  rootDir: string,
  pathPrefix: string,
  discovered: DiscoveredAgentConfig[],
): Promise<void> {
  const qualify = (relPath: string) => (pathPrefix ? `${pathPrefix}/${relPath}` : relPath);

  // 1. Scan .clanky/agents/* (subdirectories with agent.json, or standalone *.json files)
  const agentsDir = joinExecutionPath(rootDir, AGENTS_ROOT);
  const agentsMeta = await executor.getFileMetadata(agentsDir, { includeContentHash: false });
  if (agentsMeta?.kind === "directory" && !agentsMeta.isSymbolicLink) {
    const entries = await executor.listDirectoryEntries(agentsDir, { includeHidden: true });
    for (const entry of entries) {
      if (IGNORED_ENTRIES.has(entry.name) || entry.isSymbolicLink) continue;
      const localRelPath = `${AGENTS_ROOT}/${entry.name}`;
      const relPath = qualify(localRelPath);
      if (entry.kind === "directory") {
        const manifestPath = joinExecutionPath(agentsDir, entry.name, "agent.json");
        const manifestMeta = await executor.getFileMetadata(manifestPath, { includeContentHash: false });
        if (!manifestMeta || manifestMeta.kind !== "file" || manifestMeta.isSymbolicLink) continue;
        try {
          const loaded = await loadAgentPackageFromPath(executor, rootDir, localRelPath);
          discovered.push(buildDiscoveredAgentConfig("agent", relPath, loaded.compiled.definition));
        } catch (error) {
          discovered.push(buildInvalidDiscoveredAgentConfig("agent", relPath, entry.name, error));
        }
      } else if (entry.kind === "file" && entry.name.endsWith(".json")) {
        try {
          const loaded = await loadAgentPackageFromPath(executor, rootDir, localRelPath);
          discovered.push(buildDiscoveredAgentConfig("agent", relPath, loaded.compiled.definition));
        } catch (error) {
          discovered.push(buildInvalidDiscoveredAgentConfig("agent", relPath, entry.name.replace(/\.json$/i, ""), error));
        }
      }
    }
  }

  // 2. Scan .clanky/automations/* (compatible automations with agent steps or chat overlay)
  const automationsDir = joinExecutionPath(rootDir, AUTOMATIONS_ROOT);
  const automationsMeta = await executor.getFileMetadata(automationsDir, { includeContentHash: false });
  if (automationsMeta?.kind === "directory" && !automationsMeta.isSymbolicLink) {
    const entries = await executor.listDirectoryEntries(automationsDir, { includeHidden: true });
    for (const entry of entries) {
      if (entry.kind !== "directory" || IGNORED_ENTRIES.has(entry.name) || entry.isSymbolicLink) continue;
      const manifestPath = joinExecutionPath(automationsDir, entry.name, "automation.json");
      const manifestMeta = await executor.getFileMetadata(manifestPath, { includeContentHash: false });
      if (!manifestMeta || manifestMeta.kind !== "file" || manifestMeta.isSymbolicLink) continue;
      const localRelPath = `${AUTOMATIONS_ROOT}/${entry.name}`;
      const relPath = qualify(localRelPath);
      try {
        const loaded = await loadAgentPackageFromPath(executor, rootDir, localRelPath);
        discovered.push(buildDiscoveredAgentConfig("automation", relPath, loaded.compiled.definition));
      } catch (error) {
        discovered.push(buildInvalidDiscoveredAgentConfig("automation", relPath, entry.name, error));
      }
    }
  }
}

/**
 * Autodiscover reusable agent configs (`.clanky/agents/*`) and interactive-compatible
 * automations (`.clanky/automations/*`) in a workspace directory on its execution host.
 * For `multi-git` workspaces, also scans each repository root and returns repository-qualified paths.
 */
export async function discoverWorkspaceAgents(
  workspace: Workspace,
  directory?: string,
): Promise<DiscoveredAgentConfig[]> {
  const targetDir = directory ?? workspace.directory;
  const executor = await executionHostService.getCommandExecutor(workspace.executionHostBinding, {
    directory: targetDir,
    operationId: `agent-discover:${workspace.id}:${crypto.randomUUID()}`,
    localUserId: requireExecutionOwnerUserId(),
    sshKeyTarget: { kind: "workspace", id: workspace.id },
    provider: workspace.serverSettings.agent.provider,
  });

  try {
    const discovered: DiscoveredAgentConfig[] = [];
    await scanAgentsInRoot(executor, targetDir, "", discovered);

    if (workspace.workspaceType === "multi-git") {
      try {
        const listing = await discoverRepositorySources(executor, targetDir);
        for (const repo of listing.repositories) {
          await scanAgentsInRoot(executor, repo.directory, repo.name, discovered);
        }
      } catch (error) {
        log.warn("Failed to scan multi-git repositories for agent configs", {
          workspaceId: workspace.id,
          directory: targetDir,
          error: String(error),
        });
      }
    }

    discovered.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "agent" ? -1 : 1;
      const byName = a.name.localeCompare(b.name);
      return byName !== 0 ? byName : a.path.localeCompare(b.path);
    });
    return discovered;
  } finally {
    closeCommandExecutor(executor);
  }
}

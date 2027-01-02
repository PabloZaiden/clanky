import { permitsTool, referencedTools, type AutomationObject, type AutomationTool, type AutomationToolPolicy, type AutomationValue } from "@/shared/automation-workflow";
import type { AgentSkillInventory, ChatAgentBundle } from "@/shared/agent-profile";
import { getCurrentChatDirectory, type Chat } from "@/shared/chat";
import { LIST_SECRETS_TOOL_NAME, SECRET_TOOL_NAME } from "@/shared/harness-secrets";
import type { AutomationProviderTools } from "@/contracts/schemas/automation";
import { loadChatAgentBundle } from "@/persistence/chat-agent-bundles";
import { loadChat, loadChatMetadata } from "@/persistence/chats";
import { getWorkspace } from "@/persistence/workspaces";
import { requireExecutionOwnerUserId } from "../context/user-context";
import { DomainError } from "../domain/domain-error";
import { automationInputs, objectValue, validateAutomationValue } from "./automation-definition";
import { AUTOMATION_RESULT_TOOL, type ControlToolConnection, type ExecutionControlIdentity } from "./control-tool-transport";
import type { ControlGrant } from "./control-authority";
import { closeCommandExecutor } from "./command-executor";
import { executionHostService } from "./execution-host-service";
import { executeAgentModuleOnHost } from "./agent-profile-loader";
import {
  AUTOMATION_RUN_INSPECT_TOOL_DEFINITION,
  AUTOMATION_RUN_INSPECT_TOOL_NAME,
  executeAutomationRunInspect,
} from "./automation-run-inspect-tool";
import { workspaceMcpService } from "./workspace-mcp-service";

export interface AgentCatalog {
  id: string;
  result?: { name: string; description: string; inputSchema: AutomationObject };
  custom: Map<string, AutomationTool>;
  policy?: AutomationToolPolicy;
  providerTools?: AutomationProviderTools;
  skills?: AgentSkillInventory;
}

interface AgentBinding {
  runId: string;
  catalog: AgentCatalog;
  execute: (tool: AutomationTool, input: AutomationObject, signal: AbortSignal) => Promise<AutomationValue>;
  submit: (value: AutomationObject) => Promise<void>;
  submission?: { value: AutomationObject; persisted: Promise<void> };
}

export interface HomeDispatchMutationEvent {
  kind: "operation" | "confirmation" | "ui_action" | "notification";
  operationId?: string;
  description?: string;
}

interface HomeDispatchBinding {
  dispatchId: string;
  instructions: string;
  catalog: AgentCatalog;
  execute: (toolName: string, input: AutomationObject, signal: AbortSignal) => Promise<AutomationValue>;
  onMutation?: (event: HomeDispatchMutationEvent) => void;
}

interface LiveVoiceBinding {
  contextId: string;
  instructions: string;
  catalog: AgentCatalog;
}

const bindings = new Map<string, AgentBinding>();
const homeDispatchBindings = new Map<string, HomeDispatchBinding>();
const liveVoiceBindings = new Map<string, LiveVoiceBinding>();

export function registerHomeDispatchAgent(options: {
  chatId: string;
  dispatchId: string;
  instructions: string;
  policy: AutomationToolPolicy;
  providerTools: AutomationProviderTools;
  customTools: Record<string, AutomationTool>;
  execute: HomeDispatchBinding["execute"];
  onMutation?: (event: HomeDispatchMutationEvent) => void;
}): () => void {
  const { chatId, dispatchId, instructions, policy, providerTools, customTools, execute, onMutation } = options;
  if (homeDispatchBindings.has(chatId)) {
    throw new DomainError("home_dispatch_conflict", "The Home dispatch session already has an agent binding.");
  }
  const custom = new Map<string, AutomationTool>();
  for (const [id, tool] of Object.entries(customTools)) {
    if (permitsTool(policy, `custom:${id}`)) {
      custom.set(`custom_${id}`, tool);
    }
  }
  const binding: HomeDispatchBinding = {
    dispatchId,
    instructions,
    execute,
    onMutation,
    catalog: {
      id: `home_dispatch:${dispatchId}:${chatId}`,
      policy,
      providerTools,
      skills: { inheritBase: false, bundles: [] },
      custom,
    },
  };
  homeDispatchBindings.set(chatId, binding);
  return () => {
    if (homeDispatchBindings.get(chatId) === binding) {
      homeDispatchBindings.delete(chatId);
    }
  };
}

export function isHomeDispatchAgentChat(chatId: string): boolean {
  return homeDispatchBindings.has(chatId);
}

export function getHomeDispatchInstructions(chatId: string): string | undefined {
  return homeDispatchBindings.get(chatId)?.instructions;
}

export function recordHomeDispatchMutation(chatId: string, event: HomeDispatchMutationEvent): void {
  homeDispatchBindings.get(chatId)?.onMutation?.(event);
}

export function registerLiveVoiceAgent(options: {
  chatId: string;
  contextId: string;
  instructions: string;
  policy: AutomationToolPolicy;
  providerTools: AutomationProviderTools;
}): () => void {
  const { chatId, contextId, instructions, policy, providerTools } = options;
  const binding: LiveVoiceBinding = {
    contextId,
    instructions,
    catalog: {
      id: `live_voice:${contextId}:${chatId}`,
      policy,
      providerTools,
      skills: { inheritBase: false, bundles: [] },
      custom: new Map(),
    },
  };
  liveVoiceBindings.set(chatId, binding);
  return () => {
    if (liveVoiceBindings.get(chatId) === binding) {
      liveVoiceBindings.delete(chatId);
    }
  };
}

export function unregisterLiveVoiceAgent(chatId: string): void {
  liveVoiceBindings.delete(chatId);
}

export function isLiveVoiceAgentChat(chatId: string): boolean {
  return liveVoiceBindings.has(chatId);
}

export function getLiveVoiceInstructions(chatId: string): string | undefined {
  return liveVoiceBindings.get(chatId)?.instructions;
}

export function registerAutomationAgent(options: {
  chatId: string; runId: string; schema?: AutomationObject; policy?: AutomationToolPolicy;
  providerTools?: AutomationProviderTools;
  skills?: AgentSkillInventory;
  customTools?: Record<string, AutomationTool>; execute: AgentBinding["execute"]; submit: AgentBinding["submit"];
}): () => void {
  const { chatId, runId, schema, policy, customTools, execute, submit } = options;
  if (bindings.has(chatId)) {
    throw new DomainError("automation_result_conflict", "The automation chat already has an agent binding.");
  }
  const custom = new Map<string, AutomationTool>();
  for (const [id, tool] of Object.entries(customTools ?? {})) {
    if (policy && permitsTool(policy, `custom:${id}`)) custom.set(`custom_${id}`, tool);
  }
  const binding: AgentBinding = {
    runId, submit, execute,
    catalog: {
      id: `automation:${runId}:${chatId}`,
      policy,
      providerTools: options.providerTools,
      skills: options.skills,
      custom,
      result: schema && {
        name: AUTOMATION_RESULT_TOOL,
        description: "Submit this automation step's final result directly as the tool arguments before finishing. Correct validation errors in this turn. An accepted result cannot be replaced.",
        inputSchema: structuredClone(schema),
      },
    },
  };
  bindings.set(chatId, binding);
  return () => {
    if (bindings.get(chatId) === binding) bindings.delete(chatId);
  };
}

function bindingFor(identity?: ExecutionControlIdentity) {
  if (identity?.contextType !== "automation_run" || !identity.automationChatId) return;
  const binding = bindings.get(identity.automationChatId);
  return binding?.runId === identity.contextId ? binding : undefined;
}

export function automationAgentCatalog(identity: ExecutionControlIdentity): AgentCatalog | undefined {
  const catalog = bindingFor(identity)?.catalog;
  if (identity.automationChatId && !catalog) {
    throw new DomainError("control_context_unavailable", "This automation step is not accepting tool calls.");
  }
  return catalog;
}

export function needsProviderFilters(policy: AutomationToolPolicy) {
  return !!policy.allow || referencedTools(policy).some(id =>
    id.startsWith("native:") || id.startsWith("mcp:") || id === `clanky:${SECRET_TOOL_NAME}` || id === `clanky:${LIST_SECRETS_TOOL_NAME}`);
}

async function buildChatAgentCatalogFromBundle(
  chatId: string,
  bundle: ChatAgentBundle,
  workspaceId?: string,
): Promise<AgentCatalog> {
  const policy = bundle.tools;
  const custom = new Map<string, AutomationTool>();
  for (const [id, tool] of Object.entries(bundle.customTools ?? {})) {
    if (!policy || permitsTool(policy, `custom:${id}`)) {
      custom.set(`custom_${id}`, tool);
    }
  }
  let providerTools: AutomationProviderTools | undefined;
  if (policy && needsProviderFilters(policy)) {
    const servers = workspaceId && referencedTools(policy).some((id) => id.startsWith("mcp:"))
      ? await workspaceMcpService.listServers(workspaceId)
      : [];
    providerTools = {
      policy,
      mcp: servers
        .filter((server) => server.enabled)
        .map((server) => ({ serverId: server.id, tools: server.tools.map((tool) => tool.name) })),
    };
  }
  const bundleSkills = bundle.skills ?? [];
  const skills: AgentSkillInventory | undefined = (bundleSkills.length > 0 || bundle.inheritSkills === false)
    ? { inheritBase: bundle.inheritSkills, bundles: bundleSkills }
    : undefined;
  return {
    id: `chat:${chatId}`,
    policy,
    providerTools,
    skills,
    custom,
  };
}

/**
 * Resolve the active agent catalog for either an automation run chat (in-memory binding)
 * or an interactive chat with a persisted `ChatAgentBundle`.
 */
export async function resolveChatAgentCatalog(
  identity: ExecutionControlIdentity,
): Promise<AgentCatalog | undefined> {
  if (identity.contextType === "automation_run") {
    return automationAgentCatalog(identity);
  }
  if (identity.contextType !== "chat") return undefined;
  const homeDispatch = homeDispatchBindings.get(identity.contextId);
  if (homeDispatch) {
    return homeDispatch.catalog;
  }
  const liveVoice = liveVoiceBindings.get(identity.contextId);
  if (liveVoice) {
    return liveVoice.catalog;
  }
  const bundle = await loadChatAgentBundle(identity.contextId);
  if (!bundle) {
    const chat = await loadChatMetadata(identity.contextId);
    if (chat?.config.scope === "home_dispatch" || chat?.config.scope === "live_voice") {
      throw new DomainError(
        "control_context_unavailable",
        "The ephemeral agent binding for this session is not active.",
      );
    }
    if (chat?.config.agentProfile) {
      throw new DomainError(
        "agent_bundle_missing",
        "The saved agent configuration bundle for this chat is missing. Tool authorization cannot proceed.",
      );
    }
    return undefined;
  }
  return await buildChatAgentCatalogFromBundle(identity.contextId, bundle, identity.workspaceId);
}

async function executeInteractiveChatCustomTool(
  chatId: string,
  workspaceId: string | undefined,
  toolName: string,
  tool: AutomationTool,
  input: AutomationObject,
  signal: AbortSignal,
): Promise<AutomationValue> {
  const [chat, bundle] = await Promise.all([loadChat(chatId), loadChatAgentBundle(chatId)]);
  if (!chat || !bundle?.files) {
    throw new DomainError("control_tool_unavailable", "The chat agent package is unavailable.");
  }
  const directory = getCurrentChatDirectory(chat) ?? chat.config.directory;
  const workspace = workspaceId ? await getWorkspace(workspaceId) : undefined;
  const binding = workspace?.executionHostBinding
    ?? (chat.config.source?.kind === "execution_host" ? chat.config.source.executionHost : chat.config.executionHostBinding);
  if (!binding) {
    throw new DomainError("control_context_unavailable", "The chat execution host is unavailable.");
  }
  const executor = await executionHostService.getCommandExecutor(binding, {
    directory,
    operationId: `agent-tool:${chatId}:${crypto.randomUUID()}`,
    localUserId: requireExecutionOwnerUserId(),
    sshKeyTarget: workspace
      ? { kind: "workspace", id: workspace.id }
      : { kind: "host", host: binding.host },
    ...(workspace ? { provider: workspace.serverSettings.agent.provider } : {}),
  });
  try {
    return await executeAgentModuleOnHost({
      executor,
      directory,
      chatId,
      workspaceId,
      agentId: chat.config.agentProfile?.id ?? "agent",
      agentName: chat.config.agentProfile?.name ?? chat.config.name,
      files: bundle.files,
      module: tool.module,
      stepKey: toolName,
      input,
      signal,
    });
  } finally {
    closeCommandExecutor(executor);
  }
}

export async function callAutomationTool(grant: ControlGrant, name: string, input: unknown, signal: AbortSignal) {
  const binding = bindingFor(grant.managedContext);
  if (binding) {
    if (binding.catalog.id !== grant.automationAgent?.id) {
      throw new DomainError("control_tool_unavailable", "This automation step is no longer active.");
    }
    const tool = binding.catalog.custom.get(name);
    const result = binding.catalog.result;
    if (!tool && name !== result?.name) throw new DomainError("control_tool_unavailable", "Tool unavailable.");
    let value: AutomationObject;
    try {
      const validated = tool ? automationInputs(tool.input, input) : validateAutomationValue(result!.inputSchema, input);
      if (!objectValue(validated)) throw new Error("The automation result must be an object.");
      value = validated;
    } catch (error) {
      return {
        ok: false, code: "invalid_arguments", completion: "not_executed",
        message: error instanceof Error ? error.message : "The result does not match the declared schema.",
      };
    }
    if (tool) {
      const output = await binding.execute(tool, value, signal);
      try {
        return { ok: true, result: validateAutomationValue(tool.output, output) };
      } catch (error) {
        return {
          ok: false, code: "invalid_tool_output", completion: "outcome_unknown",
          message: `Tool ran but its result was invalid: ${String(error)}. Inspect effects before retrying.`,
        };
      }
    }
    if (binding.submission && !Bun.deepEquals(binding.submission.value, value)) {
      return {
        ok: false, code: "automation_result_conflict", completion: "not_executed",
        message: "This step already received a different result.",
      };
    }
    // Concurrent redeliveries share the same write and cannot acknowledge it early.
    const submission = binding.submission ??= { value, persisted: binding.submit(value) };
    try {
      await submission.persisted;
    } catch (error) {
      if (binding.submission === submission) binding.submission = undefined;
      throw error;
    }
    return { ok: true };
  }

  // In-memory Home dispatch custom tools.
  if (grant.managedContext?.contextType === "chat") {
    const homeBinding = homeDispatchBindings.get(grant.managedContext.contextId);
    if (homeBinding) {
      if (homeBinding.catalog.id !== grant.automationAgent?.id) {
        throw new DomainError("control_tool_unavailable", "This Home dispatch session is no longer active.");
      }
      const tool = homeBinding.catalog.custom.get(name);
      if (!tool) throw new DomainError("control_tool_unavailable", "Tool unavailable.");
      let value: AutomationObject;
      try {
        const validated = automationInputs(tool.input, input);
        if (!objectValue(validated)) throw new Error("Tool arguments must be an object.");
        value = validated;
      } catch (error) {
        return {
          ok: false, code: "invalid_arguments", completion: "not_executed",
          message: error instanceof Error ? error.message : "The tool arguments do not match the declared schema.",
        };
      }
      const output = await homeBinding.execute(name, value, signal);
      try {
        return { ok: true, result: validateAutomationValue(tool.output, output) };
      } catch (error) {
        return {
          ok: false, code: "invalid_tool_output", completion: "outcome_unknown",
          message: `Tool ran but its result was invalid: ${String(error)}.`,
        };
      }
    }
  }

  // Interactive chat with persisted ChatAgentBundle custom tools.
  if (grant.managedContext?.contextType === "chat" && grant.automationAgent) {
    const tool = grant.automationAgent.custom.get(name);
    if (!tool) throw new DomainError("control_tool_unavailable", "Tool unavailable.");
    let value: AutomationObject;
    try {
      const validated = automationInputs(tool.input, input);
      if (!objectValue(validated)) throw new Error("Tool arguments must be an object.");
      value = validated;
    } catch (error) {
      return {
        ok: false, code: "invalid_arguments", completion: "not_executed",
        message: error instanceof Error ? error.message : "The arguments do not match the declared schema.",
      };
    }
    const output = await executeInteractiveChatCustomTool(
      grant.managedContext.contextId,
      grant.workspaceId,
      name,
      tool,
      value,
      signal,
    );
    try {
      return { ok: true, result: validateAutomationValue(tool.output, output) };
    } catch (error) {
      return {
        ok: false, code: "invalid_tool_output", completion: "outcome_unknown",
        message: `Tool ran but its result was invalid: ${String(error)}. Inspect effects before retrying.`,
      };
    }
  }

  throw new DomainError("control_tool_unavailable", "This agent tool is no longer active.");
}

/**
 * Create a scoped `ControlToolConnection` for a direct execution-host chat with an
 * `agentProfile` (exposing only its custom tools, provider tool policy, and skills —
 * no workspace Clanky control operations).
 */
export function createDirectHostAgentControlConnection(
  chat: Chat,
  bundle: ChatAgentBundle,
): ControlToolConnection {
  const chatId = chat.config.id;
  const hasAutomationRun = Boolean(chat.config.agentProfile?.automationRunId);
  return {
    request: async (request, signal) => {
      const catalog = await buildChatAgentCatalogFromBundle(chatId, bundle, undefined);
      if (request.operation === "list") {
        return {
          tools: [
            ...Array.from(catalog.custom, ([name, tool]) => ({
              name,
              description: tool.description,
              inputSchema: tool.input,
            })),
            ...(hasAutomationRun ? [AUTOMATION_RUN_INSPECT_TOOL_DEFINITION] : []),
          ],
          ...(catalog.providerTools ? { providerTools: catalog.providerTools } : {}),
          ...(catalog.skills ? { skills: catalog.skills } : {}),
        };
      }
      if (request.operation === "call") {
        if (hasAutomationRun && request.name === AUTOMATION_RUN_INSPECT_TOOL_NAME) {
          return await executeAutomationRunInspect(chatId, request.input);
        }
        const tool = catalog.custom.get(request.name);
        if (!tool) {
          throw new DomainError("control_tool_unavailable", "This tool is outside the authorized catalog.");
        }
        let value: AutomationObject;
        try {
          const validated = automationInputs(tool.input, request.input);
          if (!objectValue(validated)) throw new Error("Tool arguments must be an object.");
          value = validated;
        } catch (error) {
          return {
            ok: false,
            code: "invalid_arguments",
            completion: "not_executed",
            message: error instanceof Error ? error.message : "The arguments do not match the declared schema.",
          };
        }
        const output = await executeInteractiveChatCustomTool(
          chatId,
          undefined,
          request.name,
          tool,
          value,
          signal,
        );
        try {
          return { ok: true, result: validateAutomationValue(tool.output, output) };
        } catch (error) {
          return {
            ok: false,
            code: "invalid_tool_output",
            completion: "outcome_unknown",
            message: `Tool ran but its result was invalid: ${String(error)}. Inspect effects before retrying.`,
          };
        }
      }
      throw new DomainError("control_request_invalid", "Unsupported control tool operation.");
    },
  };
}

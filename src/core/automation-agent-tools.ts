import { permitsTool, referencedTools, type AutomationObject, type AutomationTool, type AutomationToolPolicy, type AutomationValue } from "@/shared/automation-workflow";
import { LIST_SECRETS_TOOL_NAME, SECRET_TOOL_NAME } from "@/shared/harness-secrets";
import type { AutomationProviderTools } from "@/contracts/schemas/automation";
import { DomainError } from "../domain/domain-error";
import { automationInputs, objectValue, validateAutomationValue } from "./automation-definition";
import { AUTOMATION_RESULT_TOOL, type ExecutionControlIdentity } from "./control-tool-transport";
import type { ControlGrant } from "./control-authority";

interface AgentBinding {
  runId: string;
  catalog: {
    result?: { name: string; description: string; inputSchema: AutomationObject };
    custom: Map<string, AutomationTool>;
    policy?: AutomationToolPolicy;
    providerTools?: AutomationProviderTools;
  };
  execute: (tool: AutomationTool, input: AutomationObject, signal: AbortSignal) => Promise<AutomationValue>;
  submit: (value: AutomationObject) => Promise<void>;
  submission?: { value: AutomationObject; persisted: Promise<void> };
}

const bindings = new Map<string, AgentBinding>();

export function registerAutomationAgent(options: {
  chatId: string; runId: string; schema?: AutomationObject; policy?: AutomationToolPolicy;
  providerTools?: AutomationProviderTools;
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
      policy, providerTools: options.providerTools, custom,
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

export function automationAgentCatalog(identity: ExecutionControlIdentity) {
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

export async function callAutomationTool(grant: ControlGrant, name: string, input: unknown, signal: AbortSignal) {
  const binding = bindingFor(grant.managedContext);
  if (!binding || binding.catalog !== grant.automationAgent) {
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

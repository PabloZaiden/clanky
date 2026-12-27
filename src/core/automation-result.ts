import type { AutomationObject } from "@/shared/automation-workflow";
import { DomainError } from "../domain/domain-error";
import { objectValue, validateAutomationValue } from "./automation-definition";
import { AUTOMATION_RESULT_TOOL, type ExecutionControlIdentity } from "./control-tool-transport";
import type { ControlGrant } from "./control-authority";

interface ResultBinding {
  runId: string;
  tool: { name: string; description: string; inputSchema: AutomationObject };
  submit: (value: AutomationObject) => Promise<void>;
  submission?: { value: AutomationObject; persisted: Promise<void> };
}

const bindings = new Map<string, ResultBinding>();

export function registerAutomationResult(
  chatId: string, runId: string, schema: AutomationObject, submit: (value: AutomationObject) => Promise<void>,
): () => void {
  if (bindings.has(chatId)) {
    throw new DomainError("automation_result_conflict", "The automation chat already has a result binding.");
  }
  const binding: ResultBinding = {
    runId, submit,
    tool: {
      name: AUTOMATION_RESULT_TOOL,
      description: "Submit this automation step's final result directly as the tool arguments before finishing. Correct validation errors in this turn. An accepted result cannot be replaced.",
      inputSchema: structuredClone(schema),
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

export function automationResultTool(identity: ExecutionControlIdentity) {
  return bindingFor(identity)?.tool;
}

export async function submitAutomationResult(grant: ControlGrant, input: unknown) {
  const binding = bindingFor(grant.managedContext);
  if (!binding || binding.tool !== grant.automationResult) {
    throw new DomainError("control_tool_unavailable", "This automation step no longer accepts results.");
  }
  let value: AutomationObject;
  try {
    const validated = validateAutomationValue(binding.tool.inputSchema, input);
    if (!objectValue(validated)) throw new Error("The automation result must be an object.");
    value = validated;
  } catch (error) {
    return {
      ok: false, code: "invalid_arguments", completion: "not_executed",
      message: error instanceof Error ? error.message : "The result does not match the declared schema.",
    };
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

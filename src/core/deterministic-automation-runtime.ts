import type { AutomationRun } from "@/shared/automation";
import type { AutomationObject, AutomationValue } from "@/shared/automation-workflow";
import { backendManager } from "./backend";
import { managedContextIdentityResolver } from "./managed-context-identity";
import { createExecutionControlConnection } from "./control-tool-transport";
import type { DeterministicAutomationOutput } from "./deterministic-automation-output";
import { assertNodeVersionOnHost, launchDeterministicAutomationOnHost } from "./deterministic-automation-runner";

export interface DeterministicAutomationRuntimeOptions {
  run: AutomationRun;
  runDirectory: string;
  files: Record<string, string>;
  module: string;
  input: AutomationObject;
  stepInput?: AutomationObject;
  stepKey: string;
  chatId: string;
  workspaceId: string;
  directory: string;
  signal: AbortSignal;
  output: DeterministicAutomationOutput;
}

export async function executeDeterministicAutomation(
  options: DeterministicAutomationRuntimeOptions,
): Promise<AutomationValue> {
  const { run, workspaceId, directory, signal } = options;
  signal.throwIfAborted();
  const identity = await managedContextIdentityResolver.forAutomationRun(run.id, workspaceId);
  const executor = await backendManager.getCommandExecutorAsync(workspaceId, directory);
  await assertNodeVersionOnHost(executor, signal);
  const control = await createExecutionControlConnection(identity);
  signal.throwIfAborted();
  return await launchDeterministicAutomationOnHost({ ...options, control, executor });
}

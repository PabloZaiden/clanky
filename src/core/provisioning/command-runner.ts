import type { CommandExecutor, CommandResult } from "../command-executor";
import type { CommandExecutionState, ProvisioningCommandExecution, ProvisioningStep } from "@/shared";
import { DomainError } from "../../domain/domain-error";
import { DEFAULT_COMMAND_TIMEOUT_MS } from "./constants";
import { ProvisioningCancelledError, ProvisioningFailedError } from "./errors";
import { appendLog, appendSystemLog, persistProvisioningState } from "./job-logger";
import type { ProvisioningJobRecord } from "./types";
import { environmentCommand } from "../environments/command";
import { CommandPersistence } from "../command-persistence";

export interface RunCommandOptions {
  step: ProvisioningStep;
  label: string;
  command: string;
  args: string[];
  cwd?: string;
  timeout?: number;
  streamOutput?: boolean;
  errorCode?: string;
  errorMessage?: string;
  captureStdout?: boolean;
  captureStderr?: boolean;
  longRunning?: boolean;
  signal?: AbortSignal;
  env?: Record<string, string>;
}

function persistExecution(
  record: ProvisioningJobRecord,
  execution: ProvisioningCommandExecution,
): Promise<void> {
  return persistProvisioningState(record, {
    execution,
    ...(execution.state !== "not_started" ? { hasDispatchedCommands: true } : {}),
    ...(execution.state === "started" && !record.job.state.startedAt
      ? { startedAt: new Date().toISOString() } : {}),
  }, "runProvisioningCommand");
}

async function commandError(
  record: ProvisioningJobRecord,
  options: RunCommandOptions,
  error: unknown,
): Promise<ProvisioningFailedError | ProvisioningCancelledError> {
  const details = error instanceof DomainError ? error.details : {};
  const execution = record.job.state.execution!;
  if (record.abortController.signal.aborted && execution.state === "not_started") {
    throw new ProvisioningCancelledError("Provisioning job was cancelled");
  }
  const started = execution.state === "started" || details["executionStarted"] === true;
  const interrupted = started && details["terminationConfirmed"] === true;
  const notDispatched = execution.state === "not_started" && details["executionRequestDispatched"] !== true;
  const receivedFailure = details["executionResultReceived"] === true
    && error instanceof DomainError
    && !["mesh_execution_aborted", "mesh_execution_response_invalid", "mesh_execution_output_gap",
      "mesh_execution_cancel_failed", "mesh_execution_result_too_large"].includes(error.code);
  const outcome = interrupted ? "interrupted" : receivedFailure ? "failed" : "unconfirmed";
  await persistExecution(record, { ...execution, outcome: notDispatched ? undefined : outcome });
  if (record.abortController.signal.aborted) {
    return new ProvisioningCancelledError("Provisioning job was cancelled", { cause: error });
  }
  return new ProvisioningFailedError(
    notDispatched ? "provisioning_connection_failed"
      : interrupted ? "provisioning_execution_interrupted"
        : receivedFailure && error instanceof DomainError ? error.code : "provisioning_execution_unconfirmed",
    options.step,
    notDispatched ? "Could not connect before the command started."
      : error instanceof Error ? error.message : String(error),
    { cause: error },
  );
}

async function recordResult(
  { record, options, result, executionStarted }: {
    record: ProvisioningJobRecord;
    options: RunCommandOptions;
    result: CommandResult;
    executionStarted: boolean;
  },
): Promise<void> {
  const execution = record.job.state.execution!;
  if (record.abortController.signal.aborted && execution.state === "not_started") {
    throw new ProvisioningCancelledError("Provisioning job was cancelled");
  }
  const unconfirmed = result.termination === "failed"
    || (result.termination === "confirmed" && !executionStarted && result.exitCode !== 124);
  const interrupted = !unconfirmed && result.termination === "confirmed";
  const outcome = unconfirmed ? "unconfirmed" : interrupted ? "interrupted"
    : result.success ? "succeeded" : "failed";
  await persistExecution(record, {
    ...execution,
    state: unconfirmed ? execution.state : "finished",
    outcome,
    ...(!result.termination && !unconfirmed ? { exitCode: result.exitCode } : {}),
  });
  if (record.abortController.signal.aborted) {
    throw new ProvisioningCancelledError("Provisioning job was cancelled");
  }
  if (unconfirmed || interrupted) {
    throw new ProvisioningFailedError(
      unconfirmed ? "provisioning_execution_unconfirmed" : "provisioning_execution_interrupted",
      options.step,
      unconfirmed ? "The command outcome could not be confirmed." : "Command execution was interrupted.",
    );
  }
  if (!result.success) {
    const detail = result.stderr.trim() || result.stdout.trim();
    throw new ProvisioningFailedError(
      options.errorCode ?? "command_failed", options.step,
      options.errorMessage && detail
        ? `${options.errorMessage}: ${detail}`
        : detail || options.errorMessage || "Command failed",
    );
  }
}

export async function runProvisioningCommand(
  record: ProvisioningJobRecord,
  executor: CommandExecutor,
  options: RunCommandOptions,
  maxLogEntries: number,
): Promise<CommandResult> {
  await appendSystemLog(record, maxLogEntries, options.label, options.step);
  await persistExecution(record, { step: options.step, state: "not_started" });
  const writes = new CommandPersistence();
  const { hasDispatchedCommands } = record.job.state;
  let dispatchPrepared = false;
  let observedState: CommandExecutionState = "not_started";
  let executionStarted = false;
  const observe = (state: CommandExecutionState): void => {
    observedState = state;
    if (state === "dispatched") return;
    if (state === "started") executionStarted = true;
    writes.enqueue(() => persistExecution(record, { step: options.step, state }));
  };
  const output = (source: "stdout" | "stderr", text: string): void => {
    if (text && observedState !== "finished" && observedState !== "started") {
      observe("started");
    }
    if (options.streamOutput && text) {
      writes.enqueue(() => appendLog(record, maxLogEntries, source, text, options.step));
    }
  };
  const invocation = options.command === "environment"
    ? environmentCommand(record.job.config.executionHostBinding.host, record.owner.id, options.args)
    : { command: options.command, args: options.args };
  let result: CommandResult | undefined;
  let executionError: unknown;
  try {
    result = await executor.exec(invocation.command, invocation.args, {
      cwd: options.cwd,
      env: options.env,
      timeout: options.timeout ?? DEFAULT_COMMAND_TIMEOUT_MS,
      signal: options.signal
        ? AbortSignal.any([record.abortController.signal, options.signal])
        : record.abortController.signal,
      beforeDispatch: async () => {
        if (dispatchPrepared) return;
        writes.enqueue(async () => {
          await persistExecution(record, { step: options.step, state: "dispatched" });
          dispatchPrepared = true;
        });
        await writes.flush();
      },
      onExecutionState: observe,
      onStdoutChunk: (text) => output("stdout", text),
      onStderrChunk: (text) => output("stderr", text),
      longRunning: options.longRunning,
      retryStart: false,
    });
  } catch (error) {
    executionError = error;
  }
  try {
    await writes.drain();
  } catch (error) {
    throw new ProvisioningFailedError(
      "provisioning_persistence_failed", options.step, "Could not persist provisioning command progress.",
      { cause: result ? error : new AggregateError([executionError, error]) },
    );
  }
  if (dispatchPrepared && observedState === "not_started"
    && !(executionError instanceof DomainError && executionError.details["executionRequestDispatched"] === true)) {
    // Cancellation or a closed stream can still prevent delivery after the write.
    await persistProvisioningState(record, {
      execution: { step: options.step, state: "not_started" },
      hasDispatchedCommands,
    }, "runProvisioningCommand");
  }
  if (!result) throw await commandError(record, options, executionError);
  await recordResult({ record, options, result, executionStarted });
  if (!options.streamOutput) {
    if (options.captureStdout !== false && result.stdout.trim()) {
      await appendLog(record, maxLogEntries, "stdout", result.stdout, options.step);
    }
    if (options.captureStderr !== false && result.stderr.trim()) {
      await appendLog(record, maxLogEntries, "stderr", result.stderr, options.step);
    }
  }
  return result;
}

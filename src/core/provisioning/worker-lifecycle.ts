import { posix as pathPosix } from "node:path";
import { z } from "zod";
import type { CommandExecutor, CommandResult } from "../command-executor";
import { meshManager } from "../mesh-manager";
import { workspaceWorkerEnrollmentService } from "../workspace-worker-enrollment-service";
import type {
  EnvironmentStatusResult,
  ProvisioningStep,
} from "@/shared";
import { getHarnessAdapterForProvider, isValidWorkerHostAddress } from "@/shared";
import {
  WORKER_READINESS_POLL_INTERVAL_MS,
  WORKER_READINESS_TIMEOUT_MS,
} from "./constants";
import {
  ProvisioningCancelledError,
  ProvisioningFailedError,
} from "./errors";
import type { ProvisioningResourceHandle } from "./attempt";
import {
  getSinglePublishedPort, parseEnvironmentStatusOutput,
} from "./environment-utils";
import {
  runProvisioningCommand,
  type RunCommandOptions,
} from "./command-runner";
import type { ProvisioningJobRecord } from "./types";
import { updateProvisioningJob } from "../../persistence/provisioning-jobs";
import { getWorkerPaths, getWorkerPathsForSupervisor, shellQuote, type WorkerPaths } from "./worker-assets";
import { ENVIRONMENT_RUNTIME_ROOT } from "../environments/runtime-feature";
import { environmentCommand } from "../environments/command";
import { prepareWorkerRuntimeAssets } from "./worker-runtime-assets";
import { appendSystemLog, setStep } from "./job-logger";

export interface WorkerProvisioningOptions {
  targetDirectory: string;
  resolvedDirectory: string;
  status: EnvironmentStatusResult;
  workerLauncherPaths?: WorkerPaths;
  workerHostAddress?: string;
  relayOnlyWorker: boolean;
}

export interface WorkerRefreshOptions {
  targetDirectory: string;
  resolvedDirectory: string;
  status: EnvironmentStatusResult;
  workerHostAddress?: string;
  relayOnlyWorker: boolean;
  step: ProvisioningStep;
}

export interface WorkerProvisioningResult {
  enrollmentCleanup?: ProvisioningResourceHandle;
  processCleanup?: ProvisioningResourceHandle;
}

type ProvisioningCommandRunner = (
  record: ProvisioningJobRecord,
  executor: CommandExecutor,
  options: RunCommandOptions,
  maxLogEntries: number,
) => Promise<CommandResult>;

const maintenanceResultSchema = z.object({
  jobId: z.string().min(1),
  binaryVersion: z.string().trim().min(1),
  releaseChannel: z.enum(["stable", "latest", "prerelease"]),
  updateOutcome: z.enum(["updated", "cached", "unchanged"]),
  warning: z.string().min(1).optional(),
});

export class ProvisioningWorkerLifecycle {
  constructor(
    private readonly maxLogEntries: number,
    private readonly commandRunner: ProvisioningCommandRunner = runProvisioningCommand,
  ) {}

  async prepareLauncher(
    record: ProvisioningJobRecord,
    executor: CommandExecutor,
    targetDirectory: string,
    _containerWorkdir: string,
  ): Promise<WorkerPaths> {
    const invocation = environmentCommand(record.job.config.executionHostBinding.host, record.owner.id, ["status"]);
    const statusResult = await executor.exec(invocation.command, invocation.args, { cwd: targetDirectory, signal: record.abortController.signal });
    if (!statusResult.success) throw new ProvisioningFailedError("invalid_environment_status", "environment_status", "Cannot locate private environment runtime staging.");
    const paths = getWorkerPaths(parseEnvironmentStatusOutput(statusResult.stdout).hostRuntimeDirectory);
    await this.runCommand(record, executor, {
      step: "prepare_directory",
      label: "Preparing persistent worker launcher",
      command: "mkdir",
      args: ["-p", paths.hostRoot],
    });
    await this.runCommand(record, executor, {
      step: "prepare_directory",
      label: "Protecting private worker runtime staging",
      command: "chmod",
      args: ["700", paths.hostRoot],
    });
    await prepareWorkerRuntimeAssets(executor, {
      paths,
      runtime: { adapter: record.job.config.adapter ?? getHarnessAdapterForProvider(record.job.config.provider), provider: record.job.config.provider },
      releaseChannel: record.job.config.releaseChannel
        ?? (record.job.config.useClankyPrerelease ? "prerelease" : undefined),
    });
    await this.runCommand(record, executor, {
      step: "prepare_directory",
      label: "Making the worker launcher executable",
      command: "chmod",
      args: ["755", pathPosix.join(paths.hostRoot, "launcher.sh")],
    });
    return paths;
  }

  async createEnrollment(
    record: ProvisioningJobRecord,
  ): Promise<ProvisioningResourceHandle | undefined> {
    if (record.job.config.workerEnrollmentId) {
      return undefined;
    }
    const created = await meshManager.createWorkspaceWorkerEnrollment(
      record.owner.id,
      `${record.job.config.name} worker`,
      900,
      record.job.config.workerEnrollmentRoute ?? "direct",
      record.job.config.workerRelayName,
    );
    record.job.config.workerEnrollmentId = created.enrollment.id;
    record.workerEnrollmentToken = created.token;
    record.workerJoinCommand = created.workerJoinCommand;
    if (!record.secretValues.includes(created.token)) {
      record.secretValues.push(created.token);
    }
    const cleanup = record.attempt?.registerCleanup(
      `workspace worker enrollment ${created.enrollment.id}`,
      async () => {
        await meshManager.cleanupDedicatedWorker(
          record.owner.id,
          created.enrollment.id,
        );
      },
    );
    await updateProvisioningJob(record.owner.id, record.job);
    return cleanup;
  }

  async provisionWorker(
    record: ProvisioningJobRecord,
    executor: CommandExecutor,
    options: WorkerProvisioningOptions,
  ): Promise<WorkerProvisioningResult> {
    const workerHostAddress = options.relayOnlyWorker
      ? undefined
      : this.validateWorkerHostAddress(options.workerHostAddress);
    let publishedPort;
    if (!options.relayOnlyWorker) {
      try {
        publishedPort = getSinglePublishedPort(options.status);
      } catch (error) {
        throw new ProvisioningFailedError(
          "invalid_environment_status",
          "environment_status",
          String(error),
        );
      }
    }

    const workerPaths = options.workerLauncherPaths
      ?? getWorkerPathsForSupervisor(`${ENVIRONMENT_RUNTIME_ROOT}/supervisor.sh`);
    const workerEndpoint = options.relayOnlyWorker
      ? undefined
      : `https://${workerHostAddress!}:${publishedPort!.hostPort}`;
    const workerBinary = workerPaths.containerBinary;
    const workerData = workerPaths.containerData;
    const enrollmentCleanup = await this.createEnrollment(record);
    const enrollmentId = record.job.config.workerEnrollmentId;
    const joinCommand = record.workerJoinCommand?.replace(
      /^clanky(?=\s)/,
      () => shellQuote(workerBinary),
    );
    if (!enrollmentId || !joinCommand) {
      throw new ProvisioningFailedError(
        "missing_worker_enrollment",
        "environment_up",
        "Automatic worker provisioning did not create an enrollment.",
      );
    }

    const processCleanup = record.attempt?.registerCleanup(
      `workspace worker process ${workerPaths.containerPid}`,
      async () => {
        await this.stopWorkerProcess(
          executor,
          options.targetDirectory,
          workerPaths.containerSupervisor,
          record.owner.id,
          record.job.config.executionHostBinding.host,
        );
      },
    );

    await this.runEnvironmentExec(
      record,
      executor,
      options.targetDirectory,
      [
        "env",
        `CLANKY_DATA_DIR=${workerData}`,
        workerBinary,
        "worker",
        "bootstrap",
        "--worker-directory",
        options.resolvedDirectory,
        "--instance-name",
        record.job.config.name,
        ...(options.relayOnlyWorker
          ? ["--outbound-only"]
          : [
              "--host",
              "0.0.0.0",
              "--port",
              String(publishedPort!.containerPort),
              "--mesh-endpoint",
              workerEndpoint!,
            ]),
      ],
      {
        step: "environment_up",
        label: "Bootstrapping the workspace worker",
        errorCode: "worker_bootstrap_failed",
        errorMessage: "Failed to bootstrap the workspace worker",
        captureStdout: false,
      },
    );
    await this.runEnvironmentExec(
      record,
      executor,
      options.targetDirectory,
      ["sh", "-lc", `CLANKY_DATA_DIR=${shellQuote(workerData)} ${joinCommand}`],
      {
        step: "environment_up",
        label: "Registering the workspace worker",
        errorCode: "worker_join_failed",
        errorMessage: "Failed to register the workspace worker",
        captureStdout: false,
        streamOutput: true,
      },
    );
    await appendSystemLog(
      record,
      this.maxLogEntries,
      "Workspace worker registration command completed",
      "environment_up",
    );
    await this.runEnvironmentExec(
      record,
      executor,
      options.targetDirectory,
      ["sh", workerPaths.containerLauncher],
      {
        step: "environment_up",
        label: "Starting the workspace worker",
        errorCode: "worker_start_failed",
        errorMessage: "Failed to start the workspace worker",
        captureStdout: false,
      },
    );
    await this.waitForEnrollment(record, enrollmentId);
    return { enrollmentCleanup, processCleanup };
  }

  async cleanupWorkerProcess(
    executor: CommandExecutor,
    targetDirectory: string,
    resolvedDirectory?: string,
    ownerId?: string,
    host?: import("@/shared").ExecutionHostRef,
  ): Promise<void> {
    void resolvedDirectory;
    if (!ownerId || !host) throw new Error("Worker cleanup requires its recorded owner and provisioning host.");
    const workerPaths = getWorkerPathsForSupervisor(`${ENVIRONMENT_RUNTIME_ROOT}/supervisor.sh`);
    await this.stopWorkerProcess(
      executor,
      targetDirectory,
      workerPaths.containerSupervisor,
      ownerId,
      host,
    );
  }

  async refreshWorker(
    record: ProvisioningJobRecord,
    executor: CommandExecutor,
    options: WorkerRefreshOptions,
  ): Promise<void> {
    const enrollmentId = record.job.config.workerEnrollmentId;
    const workerHostAddress = options.relayOnlyWorker
      ? undefined
      : this.validateWorkerHostAddress(options.workerHostAddress);
    if (!enrollmentId || (!options.relayOnlyWorker && !workerHostAddress)) {
      throw new ProvisioningFailedError(
        "missing_worker_enrollment",
        "environment_status",
        "The workspace worker enrollment is unavailable.",
      );
    }
    let publishedPort;
    if (!options.relayOnlyWorker) {
      try {
        publishedPort = getSinglePublishedPort(options.status);
      } catch (error) {
        throw new ProvisioningFailedError(
          "invalid_environment_status",
          "environment_status",
          String(error),
        );
      }
    }
    const paths = getWorkerPathsForSupervisor(`${ENVIRONMENT_RUNTIME_ROOT}/supervisor.sh`);
    const updateResult = await this.runEnvironmentExec(
      record,
      executor,
      options.targetDirectory,
      ["cat", paths.containerMaintenanceResult],
      {
        step: options.step,
        label: "Confirming the workspace worker binary update",
        errorCode: "provisioning_execution_unconfirmed",
        errorMessage: "Cannot confirm which worker binary this maintenance operation installed",
      },
    );
    let maintenanceResult: z.infer<typeof maintenanceResultSchema>;
    try {
      maintenanceResult = maintenanceResultSchema.parse(JSON.parse(updateResult.stdout));
    } catch (error) {
      throw new ProvisioningFailedError(
        "worker_update_result_invalid",
        options.step,
        "The workspace worker binary update returned an invalid result.",
        { cause: error },
      );
    }
    if (maintenanceResult.jobId !== record.job.config.id) {
      throw new ProvisioningFailedError(
        "provisioning_execution_unconfirmed",
        options.step,
        "Cannot confirm that this maintenance operation installed the selected worker release.",
      );
    }
    if (maintenanceResult.updateOutcome === "cached") {
      if (!maintenanceResult.warning) throw new ProvisioningFailedError("worker_update_result_invalid", options.step, "Cached worker startup did not include its update warning.");
      await record.attempt?.update({ warnings: [...(record.job.state.warnings ?? []), maintenanceResult.warning] });
      await appendSystemLog(record, this.maxLogEntries, maintenanceResult.warning, options.step);
    }
    await appendSystemLog(
      record,
      this.maxLogEntries,
      `Workspace worker ${maintenanceResult.releaseChannel} binary resolved: ${maintenanceResult.binaryVersion}`,
      options.step,
    );
    const workerEndpoint = options.relayOnlyWorker
      ? undefined
      : `https://${workerHostAddress!}:${publishedPort?.hostPort ?? ""}`;
    await this.runEnvironmentExec(
      record,
      executor,
      options.targetDirectory,
      ["sh", paths.containerSupervisor, "stop"],
      {
        step: options.step,
        label: "Restarting the workspace worker",
        errorCode: "worker_stop_failed",
        errorMessage: "Failed to stop the previous workspace worker",
        captureStdout: false,
      },
    );
    await this.runEnvironmentExec(
      record,
      executor,
      options.targetDirectory,
      [
        "env",
        `CLANKY_DATA_DIR=${paths.containerData}`,
        paths.containerBinary,
        "worker",
        "bootstrap",
        "--worker-directory",
        options.resolvedDirectory,
        "--instance-name",
        record.job.config.name,
        ...(options.relayOnlyWorker
          ? ["--outbound-only"]
          : [
              "--host",
              "0.0.0.0",
              "--port",
              String(publishedPort!.containerPort),
              "--mesh-endpoint",
              workerEndpoint!,
            ]),
      ],
      {
        step: options.step,
        label: "Refreshing the workspace worker configuration",
        errorCode: "worker_bootstrap_failed",
        errorMessage: "Failed to refresh the workspace worker configuration",
        captureStdout: false,
      },
    );
    await this.runEnvironmentExec(
      record,
      executor,
      options.targetDirectory,
      ["sh", paths.containerLauncher],
      {
        step: options.step,
        label: "Starting the workspace worker",
        errorCode: "worker_start_failed",
        errorMessage: "Failed to start the workspace worker",
        captureStdout: false,
      },
    );
    if (workerEndpoint) {
      try {
        await meshManager.updateWorkspaceWorkerEndpoint(
          record.owner.id,
          enrollmentId,
          workerEndpoint,
        );
      } catch (error) {
        throw new ProvisioningFailedError(
          "workspace_worker_endpoint_update_failed",
          options.step,
          `Failed to update the workspace worker endpoint: ${String(error)}`,
        );
      }
    }
    await this.waitForEnrollment(record, enrollmentId, maintenanceResult.binaryVersion);
  }

  async waitForEnrollment(
    record: ProvisioningJobRecord,
    enrollmentId: string,
    expectedVersion?: string,
  ): Promise<void> {
    const timeoutAt = Date.now() + WORKER_READINESS_TIMEOUT_MS;
    let lastHealthError: unknown;
    await setStep(
      record,
      this.maxLogEntries,
      "test_connection",
      "Waiting for workspace worker enrollment and health",
    );
    while (Date.now() < timeoutAt) {
      this.throwIfCancelled(record);
      const status = await workspaceWorkerEnrollmentService.getStatus(
        record.owner.id,
        enrollmentId,
      );
      if (
        ["connected", "attached"].includes(status.enrollment.status)
        && status.worker?.grantStatus === "active"
        && status.worker.workerNodeId
      ) {
        const probe = createDeadlineSignal(
          record.abortController.signal,
          timeoutAt,
        );
        try {
          await meshManager.checkWorkerReachability(
            record.owner.id,
            status.worker.workerNodeId,
            { signal: probe.signal, expectedBinaryVersion: expectedVersion },
          );
          await appendSystemLog(
            record,
            this.maxLogEntries,
            "Workspace worker enrollment and health confirmed",
            "test_connection",
          );
          return;
        } catch (error) {
          if (record.abortController.signal.aborted) {
            throw new ProvisioningCancelledError("Provisioning job was cancelled");
          }
          lastHealthError = error;
        } finally {
          probe.dispose();
        }
      }
      if (["failed", "expired", "cancelled"].includes(status.enrollment.status)) {
        throw new ProvisioningFailedError(
          "workspace_worker_connection_failed",
          "test_connection",
          status.enrollment.errorMessage ?? "The workspace worker failed to connect.",
        );
      }
      const remainingMs = timeoutAt - Date.now();
      if (remainingMs <= 0) {
        break;
      }
      await waitForReadinessPoll(
        record.abortController.signal,
        Math.min(WORKER_READINESS_POLL_INTERVAL_MS, remainingMs),
      );
    }
    throw new ProvisioningFailedError(
      "workspace_worker_connection_timeout",
      "test_connection",
      `Timed out waiting for the workspace worker to become reachable.${
        lastHealthError ? ` Last health error: ${String(lastHealthError)}` : ""
      }`,
      { cause: lastHealthError },
    );
  }

  private async runEnvironmentExec(
    record: ProvisioningJobRecord,
    executor: CommandExecutor,
    cwd: string,
    args: string[],
    options: {
      step: ProvisioningStep;
      label: string;
      errorCode: string;
      errorMessage: string;
      captureStdout?: boolean;
      streamOutput?: boolean;
    },
  ): Promise<CommandResult> {
    return await this.runCommand(record, executor, {
      step: options.step,
      label: options.label,
      command: "environment",
      args: ["exec", "--", ...args],
      cwd,
      errorCode: options.errorCode,
      errorMessage: options.errorMessage,
      captureStdout: options.captureStdout,
      streamOutput: options.streamOutput,
    });
  }

  private async stopWorkerProcess(
    executor: CommandExecutor,
    cwd: string,
    supervisorPath: string,
    ownerId: string,
    host: import("@/shared").ExecutionHostRef,
  ): Promise<void> {
    const invocation = environmentCommand(host, ownerId, ["exec", "--", "sh", supervisorPath, "stop"]);
    const result = await executor.exec(
      invocation.command,
      invocation.args,
      { cwd },
    );
    if (!result.success) {
      throw new Error(result.stderr.trim() || "Failed to stop the workspace worker process");
    }
  }

  private validateWorkerHostAddress(value: string | undefined): string {
    const address = value?.trim() ?? "";
    if (!isValidWorkerHostAddress(address)) {
      throw new ProvisioningFailedError(
        "invalid_worker_host_address",
        "environment_status",
        "A valid worker host address without spaces is required for worker provisioning.",
      );
    }
    return address;
  }

  private throwIfCancelled(record: ProvisioningJobRecord): void {
    if (record.abortController.signal.aborted) {
      throw new ProvisioningCancelledError("Provisioning job was cancelled");
    }
  }

  private async runCommand(
    record: ProvisioningJobRecord,
    executor: CommandExecutor,
    options: RunCommandOptions,
  ): Promise<CommandResult> {
    return await this.commandRunner(
      record,
      executor,
      options,
      this.maxLogEntries,
    );
  }
}

function createDeadlineSignal(
  parentSignal: AbortSignal,
  deadlineAt: number,
): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const abortFromParent = () => controller.abort();
  if (parentSignal.aborted) {
    controller.abort();
  } else {
    parentSignal.addEventListener("abort", abortFromParent, { once: true });
  }
  const timeout = setTimeout(
    () => controller.abort(),
    Math.max(0, deadlineAt - Date.now()),
  );
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timeout);
      parentSignal.removeEventListener("abort", abortFromParent);
    },
  };
}

async function waitForReadinessPoll(
  signal: AbortSignal,
  delayMs: number,
): Promise<void> {
  if (delayMs <= 0 || signal.aborted) {
    return;
  }
  await new Promise<void>((resolve) => {
    const timeout = setTimeout(finish, delayMs);
    const onAbort = () => finish();
    function finish(): void {
      clearTimeout(timeout);
      signal.removeEventListener("abort", onAbort);
      resolve();
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

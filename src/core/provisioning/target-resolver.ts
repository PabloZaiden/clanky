import { posix as pathPosix } from "node:path";
import type {
  ExecutionHostBinding,
  ProvisioningJob,
  ProvisioningJobMode,
  ProvisioningWorkerEnrollmentRoute,
} from "@/shared";
import { isValidWorkerHostAddress } from "@/shared";
import { getWorkspace } from "../../persistence/workspaces";
import { controllerRelayService } from "../controller-relay-service";
import { executionHostService } from "../execution-host-service";
import { workspaceWorkerEnrollmentService } from "../workspace-worker-enrollment-service";
import { ProvisioningFailedError } from "./errors";
import type { StartProvisioningJobOptions } from "./types";
import { extractRepoName } from "./repo-utils";

export interface ProvisioningTargetResolution {
  mode: ProvisioningJobMode;
  executionHostBinding: ExecutionHostBinding;
  ownership: ProvisioningTargetOwnership;
  workspaceWorkerEnrollmentId?: string;
  existingWorkerEnrollmentId?: string;
  workerEnrollmentRoute?: ProvisioningWorkerEnrollmentRoute;
  workerRelayName?: string;
  workerHostAddress?: string;
}

export interface ProvisioningTargetOwnership {
  executionHost: "external" | "reused" | "claimed";
  workspace: "new" | "reused" | "none";
  workerEnrollment: "new" | "reused" | "claimed" | "none";
}

export function inferProvisioningTargetOwnership(
  config: ProvisioningJob["config"],
): ProvisioningTargetOwnership {
  const mode = config.mode ?? "provision";
  return {
    executionHost: config.workspaceWorkerEnrollmentId
      ? "claimed"
      : (mode === "rebuild" || mode === "restart") && config.workspaceId
        ? "reused"
        : "external",
    workspace: mode === "provision"
      ? "new"
      : mode === "arise"
        ? "none"
        : "reused",
    workerEnrollment: config.workspaceWorkerEnrollmentId
      ? "claimed"
      : (mode === "rebuild" || mode === "restart") && config.workerEnrollmentId
        ? "reused"
        : mode === "provision"
          ? "new"
          : "none",
  };
}

export function normalizeOptionalValue(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function validateWorkerHostAddress(value: string | undefined): string {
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

export function validateNewRepositoryFolderName(name: string): void {
  if (!/^[A-Za-z0-9._-]+$/.test(name) || name === "." || name === ".." || name.includes("..")) {
    throw new ProvisioningFailedError(
      "invalid_workspace_folder_name",
      "prepare_directory",
      "Workspace name can only contain letters, numbers, dots, underscores, and hyphens when creating a new repository",
    );
  }
  if (name.startsWith("-") || name.startsWith(".")) {
    throw new ProvisioningFailedError(
      "invalid_workspace_folder_name",
      "prepare_directory",
      "Workspace name cannot start with a dot or hyphen when creating a new repository",
    );
  }
}

export function getProvisioningTargetKey(
  config: ProvisioningJob["config"],
): string | null {
  const hostKey = config.executionHostBinding.targetKey;
  if (config.mode === "arise") {
    return `arise:${hostKey}`;
  }

  if (config.workspaceId) {
    return `workspace:${config.workspaceId}`;
  }
  if (config.targetDirectory) {
    return `directory:${hostKey}:${config.targetDirectory}`;
  }
  if (config.basePath) {
    const repositoryName = config.createNewRepository
      ? config.name
      : extractRepoName(config.repoUrl ?? "");
    return `directory:${hostKey}:${pathPosix.join(config.basePath, repositoryName)}`;
  }
  return null;
}

export async function resolveProvisioningTarget(
  userId: string,
  options: StartProvisioningJobOptions,
): Promise<ProvisioningTargetResolution> {
  const mode = options.mode ?? "provision";
  const executionHostResolution = await resolveProvisioningExecutionHostBinding(
    userId,
    options,
  );
  const executionHostBinding = executionHostResolution.binding;
  if (mode === "arise") {
    await executionHostService.requireBindingCapability(
      executionHostBinding,
      "environmentLifecycle",
      userId,
    );
  }

  const existingWorkerEnrollment = (mode === "rebuild" || mode === "restart")
    && options.workspaceId
    ? await workspaceWorkerEnrollmentService.getByWorkspace(userId, options.workspaceId)
    : null;
  const automaticWorker = !options.workspaceWorkerEnrollmentId
    && (mode === "provision" || Boolean(existingWorkerEnrollment));
  const workerEnrollmentRoute = automaticWorker
    ? existingWorkerEnrollment?.worker?.route.kind
      ?? options.workerEnrollmentRoute
      ?? await controllerRelayService.getDedicatedWorkerEnrollmentRoute()
    : undefined;

  return {
    mode,
    executionHostBinding,
    ownership: {
      executionHost: executionHostResolution.ownership,
      workspace: mode === "provision"
        ? "new"
        : mode === "arise"
          ? "none"
          : "reused",
      workerEnrollment: options.workspaceWorkerEnrollmentId
        ? "claimed"
        : existingWorkerEnrollment
          ? "reused"
          : automaticWorker
            ? "new"
            : "none",
    },
    ...(executionHostResolution.workspaceWorkerEnrollmentId
      ? { workspaceWorkerEnrollmentId: executionHostResolution.workspaceWorkerEnrollmentId }
      : {}),
    ...(existingWorkerEnrollment
      ? { existingWorkerEnrollmentId: existingWorkerEnrollment.enrollment.id }
      : {}),
    ...(workerEnrollmentRoute ? { workerEnrollmentRoute } : {}),
    ...(workerEnrollmentRoute === "relay" && options.workerRelayName
      ? { workerRelayName: options.workerRelayName }
      : {}),
  };
}

async function resolveProvisioningExecutionHostBinding(
  userId: string,
  options: StartProvisioningJobOptions,
): Promise<{
  binding: ExecutionHostBinding;
  ownership: ProvisioningTargetOwnership["executionHost"];
  workspaceWorkerEnrollmentId?: string;
}> {
  if (options.workspaceWorkerEnrollmentId) {
    if ((options.mode ?? "provision") !== "provision") {
      throw new ProvisioningFailedError(
        "invalid_execution_target",
        "verify_environment",
        "Dedicated worker enrollments can only create a new workspace",
      );
    }
    const binding = await workspaceWorkerEnrollmentService.getExecutionHostBinding(
      userId,
      options.workspaceWorkerEnrollmentId,
    );
    await executionHostService.requireBindingCapability(
      binding,
      "provisioning",
      userId,
    );
    return {
      binding,
      ownership: "claimed",
      workspaceWorkerEnrollmentId: options.workspaceWorkerEnrollmentId,
    };
  }
  if (
    (options.mode === "rebuild" || options.mode === "restart")
    && options.workspaceId
  ) {
    const workspace = await getWorkspace(options.workspaceId);
    if (workspace?.provisioningHostBinding) {
      await executionHostService.requireBindingCapability(
        workspace.provisioningHostBinding,
        "provisioning",
        userId,
      );
      return {
        binding: workspace.provisioningHostBinding,
        ownership: "reused",
      };
    }
  }
  if (!options.executionHost) {
    throw new ProvisioningFailedError(
      "missing_execution_host",
      "verify_environment",
      "Provisioning requires an execution host",
    );
  }
  await executionHostService.requireCapability(
    options.executionHost,
    "provisioning",
    "global",
    userId,
  );
  return {
    binding: await executionHostService.getBinding(options.executionHost, "global", userId),
    ownership: "external",
  };
}

export async function claimProvisioningTarget(
  userId: string,
  target: ProvisioningTargetResolution,
  jobId: string,
): Promise<ExecutionHostBinding> {
  if (!target.workspaceWorkerEnrollmentId) {
    return target.executionHostBinding;
  }
  return workspaceWorkerEnrollmentService.claimForProvisioning(
    userId,
    target.workspaceWorkerEnrollmentId,
    jobId,
  );
}

export async function releaseProvisioningTargetClaim(
  userId: string,
  enrollmentId: string,
  jobId: string,
): Promise<boolean> {
  return workspaceWorkerEnrollmentService.releaseProvisioningClaim(
    userId,
    enrollmentId,
    jobId,
  );
}

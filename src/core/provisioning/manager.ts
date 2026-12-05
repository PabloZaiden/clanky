import { createLogger } from "@pablozaiden/webapp/server";
import {
  createProvisioningJob,
  dismissProvisioningJob,
  listProvisioningJobs,
} from "../../persistence/provisioning-jobs";
import {
  isAgentSettings,
  getHarnessAdapterForProvider,
  isProvisioningJobTerminal,
  type AgentSettings,
  type ProvisioningJob,
  type ProvisioningJobSnapshot,
  type ProvisioningLogEntry,
} from "@/shared";
import { DEFAULT_MAX_LOG_ENTRIES } from "./constants";
import { buildError } from "./environment-utils";
import { ProvisioningCancelledError, ProvisioningFailedError } from "./errors";
import { ProvisioningAttempt } from "./attempt";
import { emitJobCancelled, emitJobDismissed, emitJobStarted } from "./job-events";
import { appendSystemLog, persistProvisioningState } from "./job-logger";
import type { ProvisioningJobRecord, StartProvisioningJobOptions } from "./types";
import { requireCurrentUser, requireCurrentUserId, runWithCurrentUser } from "../../context/user-context";
import {
  claimProvisioningTarget,
  getProvisioningTargetKey,
  normalizeOptionalValue,
  releaseProvisioningTargetClaim,
  resolveProvisioningTarget,
} from "./target-resolver";
import { ProvisioningRemoteExecutor } from "./remote-executor";
import { ProvisioningReconciler } from "./reconciliation";
import { ProvisioningSnapshotProjector } from "./snapshot-projector";
import { ProvisioningWorkerLifecycle } from "./worker-lifecycle";
import { ProvisioningWorkflows } from "./workflows";
import { workspaceManager } from "../workspace-manager";
import { StreamVersion } from "../stream-version";
import { preferencesManager } from "../preferences-manager";

const log = createLogger("core:provisioning-manager");

export class ProvisioningManager {
  private readonly jobs = new Map<string, ProvisioningJobRecord>();
  private readonly admittingTargets = new Set<string>();
  private readonly workerLifecycle: ProvisioningWorkerLifecycle;
  private readonly remoteExecutor: ProvisioningRemoteExecutor;
  private readonly reconciler: ProvisioningReconciler;
  private readonly snapshotProjector: ProvisioningSnapshotProjector;
  private readonly workflows: ProvisioningWorkflows;

  constructor(
    private readonly maxLogEntries: number = DEFAULT_MAX_LOG_ENTRIES,
  ) {
    this.workerLifecycle = new ProvisioningWorkerLifecycle(maxLogEntries);
    this.remoteExecutor = new ProvisioningRemoteExecutor(maxLogEntries);
    this.reconciler = new ProvisioningReconciler(
      this.remoteExecutor,
      this.workerLifecycle,
    );
    this.snapshotProjector = new ProvisioningSnapshotProjector(maxLogEntries);
    this.workflows = new ProvisioningWorkflows(
      maxLogEntries,
      this.remoteExecutor,
      this.workerLifecycle,
    );
  }

  async startJob(options: StartProvisioningJobOptions): Promise<ProvisioningJobSnapshot> {
    const owner = requireCurrentUser();
    const jobId = crypto.randomUUID();
    const target = await resolveProvisioningTarget(
      owner.id,
      options,
    );
    const {
      mode,
      executionHostBinding,
      existingWorkerEnrollmentId,
      workerEnrollmentRoute,
      workerRelayName,
      workerHostAddress,
      workspaceWorkerEnrollmentId,
    } = target;
    const automaticWorker = target.ownership.workerEnrollment === "new"
      || target.ownership.workerEnrollment === "reused";
    if (
      options.channel && options.channel !== "default"
      && !automaticWorker
    ) {
      throw new ProvisioningFailedError(
        "invalid_clanky_release_channel",
        "verify_environment",
        "Release channels are only supported for automatic worker workspaces.",
      );
    }
    const runtime: AgentSettings = (mode === "rebuild" || mode === "restart") && options.workspaceId
      ? (await workspaceManager.requireWorkspace(options.workspaceId)).serverSettings.agent
      : { adapter: options.adapter ?? getHarnessAdapterForProvider(options.provider), provider: options.provider };
    if (!isAgentSettings(runtime) || (mode !== "arise" && !automaticWorker)) {
      throw new ProvisioningFailedError("invalid_runtime", "verify_environment", "The selected runtime requires an automatic worker workspace and matching provider.");
    }
    const channel = options.channel ?? "default";
    const releaseChannel = !automaticWorker
      ? undefined
      : channel !== "default"
        ? channel
        : mode === "provision"
          ? (await preferencesManager.getWorkerUpdatePreferences()).defaultChannel
          : undefined;
    const now = new Date().toISOString();
    const record: ProvisioningJobRecord = {
      version: new StreamVersion(),
      job: {
        config: {
          id: jobId,
          name: options.name.trim(),
          executionHostBinding,
          ...(options.workspaceWorkerEnrollmentId
            ? { workspaceWorkerEnrollmentId: options.workspaceWorkerEnrollmentId }
            : {}),
          ...(existingWorkerEnrollmentId
            ? { workerEnrollmentId: existingWorkerEnrollmentId }
            : {}),
          ...(workerEnrollmentRoute ? { workerEnrollmentRoute } : {}),
          ...(workerRelayName ? { workerRelayName } : {}),
          ...(workerHostAddress ? { workerHostAddress } : {}),
          ...(workerHostAddress && options.workerHostAddressManual
            ? { workerHostAddressManual: true }
            : {}),
          repoUrl: normalizeOptionalValue(options.repoUrl),
          basePath: options.basePath.trim(),
          devcontainerSubpath: normalizeOptionalValue(options.devcontainerSubpath),
          environmentTemplate: normalizeOptionalValue(options.environmentTemplate),
          githubUser: normalizeOptionalValue(options.githubUser),
          sshKeyIds: options.sshKeyIds,
          provider: runtime.provider,
          adapter: runtime.adapter,
          mode,
          createNewRepository: options.createNewRepository === true,
          targetDirectory: normalizeOptionalValue(options.targetDirectory),
          workspaceId: normalizeOptionalValue(options.workspaceId),
          ...(automaticWorker ? { channel, releaseChannel } : {}),
          createdAt: now,
        },
        state: {
          status: "pending",
          hasDispatchedCommands: false,
          execution: { step: "verify_environment", state: "not_started" },
          updatedAt: now,
        },
      },
      logs: [],
      abortController: new AbortController(),
      owner,
      runnerActive: true,
      secretValues: [],
      targetOwnership: target.ownership,
    };
    record.attempt = new ProvisioningAttempt({
      record,
      maxLogEntries: this.maxLogEntries,
    });

    const targetKey = getProvisioningTargetKey(record.job.config);
    const admissionKey = targetKey ? `${owner.id}:${targetKey}` : null;
    const busy = () => new ProvisioningFailedError(
      "provisioning_target_busy",
      "verify_environment",
      "Another provisioning job is already running for this target",
    );
    if (admissionKey && this.admittingTargets.has(admissionKey)) {
      throw busy();
    }
    if (admissionKey) this.admittingTargets.add(admissionKey);
    try {
      if (targetKey && await this.hasActiveTarget(owner.id, targetKey)) throw busy();
      await this.createJob(record, target, workspaceWorkerEnrollmentId);
    } finally {
      if (admissionKey) this.admittingTargets.delete(admissionKey);
    }
    emitJobStarted(record.job);

    const run = mode === "arise"
      ? () => this.workflows.runServerArise(record)
      : mode === "rebuild" || mode === "restart"
        ? () => this.workflows.runExistingWorkspace(record, mode)
        : () => this.workflows.runProvision(record);
    void runWithCurrentUser(owner, run)
      .catch(async (error) => {
        try {
          await record.attempt?.fail(
            error,
            mode === "arise"
              ? "arise_failed"
              : mode === "restart"
                ? "restart_failed"
                : mode === "rebuild"
                  ? "rebuild_failed"
                  : "provisioning_failed",
            record.job.state.currentStep ?? "verify_environment",
          );
        } catch (finalizationError) {
          log.error("Failed to finalize crashed provisioning job", {
            provisioningJobId: record.job.config.id,
            mode,
            error: String(finalizationError),
          });
        }
        log.error("Provisioning job crashed unexpectedly", {
          provisioningJobId: record.job.config.id,
          mode,
          error: String(error),
        });
      })
      .finally(() => {
        record.runnerActive = false;
      });

    return await this.getSnapshotOrThrow(jobId);
  }

  private async createJob(
    record: ProvisioningJobRecord,
    target: Awaited<ReturnType<typeof resolveProvisioningTarget>>,
    workspaceWorkerEnrollmentId: string | undefined,
  ): Promise<void> {
    const { owner, job: { config: { id: jobId } } } = record;
    if (workspaceWorkerEnrollmentId) {
      record.job.config.executionHostBinding = await claimProvisioningTarget(owner.id, target, jobId);
      record.workspaceWorkerEnrollmentCleanup = record.attempt!.registerCleanup(
        `workspace worker enrollment claim ${workspaceWorkerEnrollmentId}`,
        async () => {
          await releaseProvisioningTargetClaim(owner.id, workspaceWorkerEnrollmentId, jobId);
        },
      );
    }

    try {
      await createProvisioningJob(owner.id, record.job);
      this.jobs.set(jobId, record);
    } catch (error) {
      if (workspaceWorkerEnrollmentId) {
        try {
          await releaseProvisioningTargetClaim(owner.id, workspaceWorkerEnrollmentId, jobId);
        } catch (cleanupError) {
          log.error("Failed to release workspace worker enrollment after job creation failed", {
            provisioningJobId: jobId,
            enrollmentId: workspaceWorkerEnrollmentId,
            error: String(cleanupError),
          });
        }
      }
      throw error;
    }
  }

  async getJobSnapshot(jobId: string): Promise<ProvisioningJobSnapshot | null> {
    const record = await this.getOrLoadRecord(jobId);
    if (!record) {
      return null;
    }
    return await this.snapshotProjector.project(record);
  }

  async getJobLogs(jobId: string): Promise<ProvisioningLogEntry[] | null> {
    const record = await this.getOrLoadRecord(jobId);
    return record ? [...record.logs] : null;
  }

  async listJobs(): Promise<ProvisioningJob[]> {
    const ownerId = requireCurrentUserId();
    const jobs = new Map((await listProvisioningJobs(ownerId)).map((job) => [job.config.id, job]));
    for (const record of this.jobs.values()) {
      if (record.owner.id === ownerId) {
        jobs.set(record.job.config.id, structuredClone(record.job));
      }
    }
    return [...jobs.values()].sort((left, right) =>
      right.state.updatedAt.localeCompare(left.state.updatedAt)
      || right.config.createdAt.localeCompare(left.config.createdAt));
  }

  async cancelJob(jobId: string): Promise<ProvisioningJobSnapshot | null> {
    const record = await this.getOrLoadRecord(jobId);
    if (!record) {
      return null;
    }

    if (!isProvisioningJobTerminal(record.job.state.status)) {
      record.abortController.abort();
      if (record.runnerActive) {
        await appendSystemLog(record, this.maxLogEntries, "Cancellation requested", record.job.state.currentStep);
      } else {
        if (record.attempt) {
          await record.attempt.fail(
            new ProvisioningCancelledError("Provisioning job was cancelled"),
            "cancelled",
            record.job.state.currentStep ?? "verify_environment",
          );
        } else {
          const completedAt = new Date().toISOString();
          const failure = buildError(
            "cancelled",
            record.job.state.currentStep ?? "verify_environment",
            "Provisioning job was cancelled",
          );
          await this.updateState(record, {
            status: "cancelled",
            error: failure,
            completedAt,
          });
          await appendSystemLog(record, this.maxLogEntries, failure.message, failure.step);
          emitJobCancelled(record.job);
        }
      }
    }

    return await this.snapshotProjector.project(record);
  }

  async dismissJob(jobId: string): Promise<boolean | null> {
    const record = await this.getOrLoadRecord(jobId);
    if (!record) {
      return null;
    }
    const status = record.job.state.status;
    if (record.runnerActive || !isProvisioningJobTerminal(status)) {
      throw new ProvisioningFailedError(
        "job_not_terminal",
        record.job.state.currentStep ?? "verify_environment",
        "Provisioning is still finalizing and cannot be dismissed yet",
      );
    }

    const deleted = await dismissProvisioningJob(record.owner.id, jobId);
    if (!deleted) {
      return false;
    }
    this.jobs.delete(jobId);
    emitJobDismissed(jobId);
    return true;
  }

  reconcileStartupState(): Promise<number> {
    return this.reconciler.reconcileStartupState(requireCurrentUserId());
  }

  async reconcileDedicatedWorkerStartupState(): Promise<void> {
    await this.reconciler.reconcileDedicatedWorkerStartupState(requireCurrentUserId());
  }

  private async getSnapshotOrThrow(jobId: string): Promise<ProvisioningJobSnapshot> {
    const snapshot = await this.getJobSnapshot(jobId);
    if (!snapshot) {
      throw new Error(`Provisioning job not found: ${jobId}`);
    }
    return snapshot;
  }

  private async getOrLoadRecord(jobId: string): Promise<ProvisioningJobRecord | null> {
    const owner = requireCurrentUser();
    const activeRecord = this.jobs.get(jobId);
    if (activeRecord) {
      return activeRecord.owner.id === owner.id ? activeRecord : null;
    }

    const record = await this.snapshotProjector.hydrateRecord(owner, jobId);
    const current = this.jobs.get(jobId);
    if (current) return current.owner.id === owner.id ? current : null;
    if (!record) {
      return null;
    }
    this.jobs.set(jobId, record);
    return record;
  }

  private async hasActiveTarget(ownerId: string, targetKey: string): Promise<boolean> {
    for (const record of this.jobs.values()) {
      if (
        record.owner.id === ownerId
        && !isProvisioningJobTerminal(record.job.state.status)
        && getProvisioningTargetKey(record.job.config) === targetKey
      ) {
        return true;
      }
    }

    return (await listProvisioningJobs(ownerId)).some((job) =>
      !isProvisioningJobTerminal(job.state.status)
      && getProvisioningTargetKey(job.config) === targetKey);
  }

  private updateState(
    record: ProvisioningJobRecord,
    updates: Partial<ProvisioningJob["state"]>,
  ): Promise<void> {
    if (record.attempt) {
      return record.attempt.update(updates);
    }
    return persistProvisioningState(record, updates, "ProvisioningManager.updateState");
  }

}

export const provisioningManager = new ProvisioningManager();

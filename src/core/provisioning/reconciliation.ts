import { isProvisioningJobTerminal, type ProvisioningCleanupError } from "@/shared";
import { createLogger } from "@pablozaiden/webapp/server";
import {
  appendProvisioningJobLog,
  listProvisioningJobs,
  loadProvisioningJob,
  recoverProvisioningJobs,
  updateProvisioningJob,
} from "../../persistence/provisioning-jobs";
import { meshManager } from "../mesh-manager";
import { workspaceManager } from "../workspace-manager";
import { ProvisioningRemoteExecutor } from "./remote-executor";
import { releaseProvisioningTargetClaim } from "./target-resolver";
import { ProvisioningWorkerLifecycle } from "./worker-lifecycle";
import { closeCommandExecutor, type CommandExecutor } from "../command-executor";

const log = createLogger("core:provisioning-reconciliation");

export class ProvisioningReconciler {
  constructor(
    private readonly remoteExecutor: ProvisioningRemoteExecutor,
    private readonly workerLifecycle: ProvisioningWorkerLifecycle,
  ) {}

  reconcileStartupState(userId: string): Promise<number> {
    return recoverProvisioningJobs(userId);
  }

  async reconcileDedicatedWorkerStartupState(userId: string): Promise<void> {
    const interruptedJobs = (await listProvisioningJobs(userId)).filter(
      (job) =>
        !isProvisioningJobTerminal(job.state.status)
        && (job.config.mode ?? "provision") === "provision"
        && (job.config.workspaceWorkerEnrollmentId || job.config.workerEnrollmentId),
    );
    await this.reconcileStartupState(userId);

    for (const job of interruptedJobs) {
      await this.reconcileDedicatedWorkerJob(userId, job);
    }
  }

  private async reconcileDedicatedWorkerJob(
    userId: string,
    job: Awaited<ReturnType<typeof listProvisioningJobs>>[number],
  ): Promise<void> {
    const claimedEnrollmentId = job.config.workspaceWorkerEnrollmentId;
    const createdEnrollmentId = job.config.workerEnrollmentId;
    if (!claimedEnrollmentId && !createdEnrollmentId) {
      return;
    }
    const cleanupErrors: ProvisioningCleanupError[] = [];
    if (createdEnrollmentId) {
      const targetDirectory = job.state.targetDirectory ?? job.config.targetDirectory;
      if (targetDirectory) {
        let executor: CommandExecutor | undefined;
        try {
          executor = await this.remoteExecutor.acquireForRecovery(
            job,
            userId,
            targetDirectory,
          );
          await this.workerLifecycle.cleanupWorkerProcess(
            executor,
            targetDirectory,
            job.state.resolvedDirectory,
            userId,
            job.config.executionHostBinding.host,
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          cleanupErrors.push({
            resource: `workspace worker process for enrollment ${createdEnrollmentId}`,
            message,
          });
          log.error("Failed to clean up worker process after server restart", {
            provisioningJobId: job.config.id,
            enrollmentId: createdEnrollmentId,
            error: message,
          });
        } finally {
          if (executor) closeCommandExecutor(executor);
        }
      } else {
        const message = "The interrupted provisioning job has no target directory.";
        cleanupErrors.push({
          resource: `workspace worker process for enrollment ${createdEnrollmentId}`,
          message,
        });
        log.error("Unable to clean up worker process after server restart", {
          provisioningJobId: job.config.id,
          enrollmentId: createdEnrollmentId,
          error: message,
        });
      }
    }
    if (job.state.workspaceId && job.state.workspaceAction !== "reused") {
      try {
        const deletion = await workspaceManager.deleteWorkspace(job.state.workspaceId);
        if (!deletion.success) {
          const error = String(deletion.error);
          cleanupErrors.push({
            resource: `workspace ${job.state.workspaceId}`,
            message: error,
          });
          log.warn("Failed to remove workspace from interrupted dedicated-worker provisioning", {
            provisioningJobId: job.config.id,
            workspaceId: job.state.workspaceId,
            error,
          });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        cleanupErrors.push({
          resource: `workspace ${job.state.workspaceId}`,
          message,
        });
        log.warn("Failed to remove workspace from interrupted dedicated-worker provisioning", {
          provisioningJobId: job.config.id,
          workspaceId: job.state.workspaceId,
          error: message,
        });
      }
    }
    if (claimedEnrollmentId) {
      try {
        await releaseProvisioningTargetClaim(
          userId,
          claimedEnrollmentId,
          job.config.id,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        cleanupErrors.push({
          resource: `workspace worker enrollment claim ${claimedEnrollmentId}`,
          message,
        });
        log.error("Failed to release workspace worker claim after server restart", {
          provisioningJobId: job.config.id,
          enrollmentId: claimedEnrollmentId,
          error: message,
        });
      }
    }
    if (createdEnrollmentId) {
      try {
        const workspaceStillExists = job.state.workspaceId
          ? await workspaceManager.getWorkspace(job.state.workspaceId) !== null
          : false;
        await meshManager.cleanupDedicatedWorker(userId, createdEnrollmentId, {
          preserveRegistration: workspaceStillExists,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        cleanupErrors.push({
          resource: `workspace worker enrollment ${createdEnrollmentId}`,
          message,
        });
        log.error("Failed to clean up dedicated worker after server restart", {
          provisioningJobId: job.config.id,
          enrollmentId: createdEnrollmentId,
          error: message,
        });
      }
    }
    await this.persistCleanupErrors(userId, job.config.id, cleanupErrors);
  }

  private async persistCleanupErrors(
    userId: string,
    jobId: string,
    cleanupErrors: ProvisioningCleanupError[],
  ): Promise<void> {
    if (cleanupErrors.length === 0) {
      return;
    }
    const persisted = await loadProvisioningJob(userId, jobId);
    if (!persisted) {
      log.error("Unable to persist provisioning cleanup diagnostics", {
        provisioningJobId: jobId,
        userId,
        error: "Provisioning job was not found after startup reconciliation",
      });
      return;
    }
    const now = new Date().toISOString();
    try {
      await updateProvisioningJob(userId, {
        ...persisted.job,
        state: {
          ...persisted.job.state,
          cleanupErrors: [
            ...(persisted.job.state.cleanupErrors ?? []),
            ...cleanupErrors,
          ],
          updatedAt: now,
        },
      });
    } catch (error) {
      log.error("Unable to persist provisioning cleanup diagnostics", {
        provisioningJobId: jobId,
        userId,
        error: String(error),
      });
      return;
    }
    for (const cleanupError of cleanupErrors) {
      try {
        await appendProvisioningJobLog(userId, jobId, {
          id: crypto.randomUUID(),
          source: "system",
          text: `Cleanup failed for ${cleanupError.resource}: ${cleanupError.message}`,
          timestamp: now,
          ...(persisted.job.state.currentStep
            ? { step: persisted.job.state.currentStep }
            : {}),
        });
      } catch (error) {
        log.error("Unable to persist provisioning cleanup diagnostic log", {
          provisioningJobId: jobId,
          resource: cleanupError.resource,
          error: String(error),
        });
      }
    }
  }
}

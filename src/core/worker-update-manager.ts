import type { CurrentUser } from "@/platform/contracts";
import { createLogger } from "@pablozaiden/webapp/server";
import type { Chat } from "@/shared/chat";
import type { MeshWorkerRegistration } from "@/shared/mesh";
import type { WorkerUpdateJob, WorkerUpdateJobSnapshot, WorkerUpdateMode } from "@/shared/worker-update";
import {
  admitWorkerUpdateJob,
  appendWorkerUpdateJobLog,
  dismissWorkerUpdateJob,
  listWorkerUpdateJobs,
  loadWorkerUpdateJob,
  recoverWorkerUpdateJobs,
} from "../persistence/worker-update-jobs";
import { listActiveChatsByMeshWorkerForUser } from "../persistence/chats";
import { requireCurrentUser, requireCurrentUserId, runWithCurrentUser } from "../context/user-context";
import { meshManager } from "./mesh-manager";
import { isWorkerUpdateJobTerminal } from "@/shared/worker-update";
import { WorkerUpdateJobRunner } from "./worker-update/runner";
import { preferencesManager } from "./preferences-manager";
import {
  emitWorkerUpdateJobChanged,
  emitWorkerUpdateJobDeleted,
} from "./worker-update/job-events";

const log = createLogger("core:worker-update-manager");
const MAX_SKIPPED_CHAT_NAMES = 3;

function formatSkippedActiveWorkerMessage(activeChats: Chat[]): string {
  const names = activeChats
    .slice(0, MAX_SKIPPED_CHAT_NAMES)
    .map((chat) => chat.config.name.trim() || chat.config.id);
  const remaining = activeChats.length - names.length;
  const suffix = remaining > 0 ? `, and ${remaining} more` : "";
  return `Skipped update because this worker has active chat work: ${names.join(", ")}${suffix}.`;
}

export type WorkerUpdateAdmissionResult =
  | {
      workerNodeId: string;
      workerName: string;
      status: "started";
      jobId: string;
    }
  | {
      workerNodeId: string;
      workerName: string;
      status: "failed";
      error: string;
    }
  | {
      workerNodeId: string;
      workerName: string;
      status: "not_started";
      reason: "already_active";
      message: string;
    }
  | {
      workerNodeId: string;
      workerName: string;
      status: "skipped";
      reason: "worker_active";
      jobId: string;
      message: string;
    };

export interface StartWorkerUpdateJobsResult {
  totalWorkers: number;
  results: WorkerUpdateAdmissionResult[];
}

export type DismissWorkerUpdateJobResult =
  | "dismissed"
  | "not_found"
  | "not_terminal";

export class WorkerUpdateManager {
  private readonly runner = new WorkerUpdateJobRunner();
  private readonly runningJobs = new Set<string>();

  async reconcileStartupState(): Promise<number> {
    const recovered = await recoverWorkerUpdateJobs(requireCurrentUserId());
    if (recovered > 0) {
      log.info(`Reconciled ${recovered} worker update job outcomes`);
    }
    return recovered;
  }

  async startWorkerUpdates(channel?: WorkerUpdateMode): Promise<StartWorkerUpdateJobsResult> {
    const owner = requireCurrentUser();
    const previous = await preferencesManager.getWorkerUpdatePreferences();
    const mode = channel ?? previous.mode;
    const { workers } = await meshManager.getControllerStatus(owner.id);
    const targets = workers.filter(
      (worker) =>
        worker.grantStatus === "active",
    );
    await preferencesManager.rememberWorkerUpdateMode(mode);
    const activeChatsByWorker = await listActiveChatsByMeshWorkerForUser(owner.id);
    const results: WorkerUpdateAdmissionResult[] = [];
    for (const worker of targets) {
      const activeChats = activeChatsByWorker.get(worker.workerNodeId) ?? [];
      results.push(await this.admitJob(owner, worker, mode, activeChats));
    }
    return { totalWorkers: targets.length, results };
  }

  listJobs(): Promise<WorkerUpdateJob[]> {
    return listWorkerUpdateJobs(requireCurrentUserId());
  }

  getJobSnapshot(jobId: string): Promise<WorkerUpdateJobSnapshot | null> {
    return loadWorkerUpdateJob(requireCurrentUserId(), jobId);
  }

  async dismissJob(jobId: string): Promise<DismissWorkerUpdateJobResult> {
    const userId = requireCurrentUserId();
    const snapshot = await loadWorkerUpdateJob(userId, jobId);
    if (!snapshot) {
      return "not_found";
    }
    if (this.runningJobs.has(jobId) || !isWorkerUpdateJobTerminal(snapshot.job.state.status)) {
      return "not_terminal";
    }
    if (!await dismissWorkerUpdateJob(userId, jobId)) {
      return "not_found";
    }
    emitWorkerUpdateJobDeleted(jobId, userId);
    return "dismissed";
  }

  private async admitJob(
    owner: CurrentUser,
    worker: MeshWorkerRegistration,
    channel: WorkerUpdateMode,
    activeChats: Chat[],
  ): Promise<WorkerUpdateAdmissionResult> {
    const workerName = worker.workerInstanceName?.trim() || "Worker";
    const now = new Date().toISOString();
    const skippedForActivity = activeChats.length > 0;
    const job: WorkerUpdateJob = {
      config: {
        id: crypto.randomUUID(),
        workerNodeId: worker.workerNodeId,
        workerName,
        channel,
        createdAt: now,
      },
      state: skippedForActivity
        ? {
            status: "skipped_active",
            currentStep: null,
            steps: {
              update: { status: "skipped", execution: "not_started", completedAt: now },
              restart: { status: "skipped", execution: "not_started", completedAt: now },
            },
            completedAt: now,
            updatedAt: now,
          }
        : {
            status: "pending",
            currentStep: null,
            steps: {
              update: { status: "pending", execution: "not_started" },
              restart: { status: "pending", execution: "not_started" },
            },
            updatedAt: now,
          },
    };
    try {
      const admission = await admitWorkerUpdateJob(owner.id, job);
      if (admission === "already_active") {
        return {
          workerNodeId: worker.workerNodeId,
          workerName,
          status: "not_started",
          reason: "already_active",
          message: "An update job is already pending or running for this worker.",
        };
      }
      if (skippedForActivity) {
        const message = formatSkippedActiveWorkerMessage(activeChats);
        await appendWorkerUpdateJobLog(owner.id, job.config.id, {
          id: crypto.randomUUID(),
          source: "system",
          text: message,
          timestamp: now,
        });
        emitWorkerUpdateJobChanged(job, owner.id);
        return {
          workerNodeId: worker.workerNodeId,
          workerName,
          status: "skipped",
          reason: "worker_active",
          jobId: job.config.id,
          message,
        };
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const normalizedDetail = detail.trim().replace(/\s+/g, " ").slice(0, 240);
      log.error("Failed to admit worker update job", {
        workerNodeId: worker.workerNodeId,
        userId: owner.id,
        error,
      });
      return {
        workerNodeId: worker.workerNodeId,
        workerName,
        status: "failed",
        error: normalizedDetail
          ? `Could not save the update job: ${normalizedDetail}`
          : "Could not save the update job because of an unknown controller storage error.",
      };
    }

    this.runningJobs.add(job.config.id);
    emitWorkerUpdateJobChanged(job, owner.id);
    void runWithCurrentUser(owner, async () => {
      await this.runner.run(owner.id, job, worker);
    }).catch((error) => {
      log.error("Worker update runner rejected unexpectedly", {
        workerNodeId: worker.workerNodeId,
        jobId: job.config.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }).finally(() => {
      this.runningJobs.delete(job.config.id);
    });
    return {
      workerNodeId: worker.workerNodeId,
      workerName,
      status: "started",
      jobId: job.config.id,
    };
  }
}

export const workerUpdateManager = new WorkerUpdateManager();

import type { CurrentUser } from "@/platform/contracts";
import { createLogger } from "@pablozaiden/webapp/server";
import type { MeshWorkerRegistration } from "@/shared/mesh";
import type { WorkerUpdateJob, WorkerUpdateJobSnapshot, WorkerUpdateMode, WorkerUpdateStep } from "@/shared/worker-update";
import {
  admitWorkerUpdateJob,
  appendWorkerUpdateJobLog,
  dismissWorkerUpdateJob,
  listWorkerUpdateJobs,
  loadWorkerUpdateJob,
  recoverWorkerUpdateJobs,
} from "../persistence/worker-update-jobs";
import { listActiveChatsByMeshWorkerForUser } from "../persistence/chats";
import { listActiveAutomationRunsByMeshWorkerForUser } from "../persistence/automations";
import { requireCurrentUser, requireCurrentUserId, runWithCurrentUser } from "../context/user-context";
import { harnessActivityService } from "./harness-activity-service";
import { meshManager } from "./mesh-manager";
import { isWorkerUpdateJobTerminal } from "@/shared/worker-update";
import { WorkerUpdateJobRunner } from "./worker-update/runner";
import { preferencesManager } from "./preferences-manager";
import {
  emitWorkerUpdateJobChanged,
  emitWorkerUpdateJobDeleted,
} from "./worker-update/job-events";

const log = createLogger("core:worker-update-manager");
const MAX_SKIPPED_WORK_NAMES = 3;

interface ActiveWorkerWorkItem {
  name: string;
}

function formatSkippedActiveWorkerMessage(
  activeItems: ActiveWorkerWorkItem[],
  step: WorkerUpdateStep = "update",
): string {
  const names = activeItems
    .slice(0, MAX_SKIPPED_WORK_NAMES)
    .map((item) => item.name);
  const remaining = activeItems.length - names.length;
  const suffix = remaining > 0 ? `, and ${remaining} more` : "";
  const action = step === "restart" ? "worker service restart" : "update";
  return `Skipped ${action} because this worker has active work: ${names.join(", ")}${suffix}.`;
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

export interface StartWorkerUpdatesOptions {
  channel?: WorkerUpdateMode;
  workerNodeId?: string;
}

export type StartWorkerUpdatesOutcome = StartWorkerUpdateJobsResult | "not_found";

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

  async startWorkerUpdates(
    options: StartWorkerUpdatesOptions = {},
  ): Promise<StartWorkerUpdatesOutcome> {
    const owner = requireCurrentUser();
    const { workers } = await meshManager.getControllerStatus(owner.id);
    const activeWorkers = workers.filter(
      (worker) => worker.grantStatus === "active",
    );

    let mode: WorkerUpdateMode;
    let targets: MeshWorkerRegistration[];
    if (options.workerNodeId !== undefined) {
      const target = activeWorkers.find(
        (worker) => worker.workerNodeId === options.workerNodeId,
      );
      if (!target) {
        return "not_found";
      }
      mode = options.channel ?? "default";
      targets = [target];
    } else {
      const previous = await preferencesManager.getWorkerUpdatePreferences();
      mode = options.channel ?? previous.mode;
      targets = activeWorkers;
      await preferencesManager.rememberWorkerUpdateMode(mode);
    }

    if (targets.length === 0) {
      return { totalWorkers: 0, results: [] };
    }

    const activeWorkByWorker = await this.collectActiveWorkByMeshWorker(
      owner.id,
      options.workerNodeId,
    );
    const results: WorkerUpdateAdmissionResult[] = [];
    for (const worker of targets) {
      const activeWork = activeWorkByWorker.get(worker.workerNodeId) ?? [];
      results.push(await this.admitJob(owner, worker, mode, activeWork));
    }
    return { totalWorkers: targets.length, results };
  }

  private async collectActiveWorkByMeshWorker(
    userId: string,
    workerNodeId?: string,
  ): Promise<Map<string, ActiveWorkerWorkItem[]>> {
    await harnessActivityService.refreshObservedForUser(
      userId,
      workerNodeId !== undefined ? { meshWorkerNodeId: workerNodeId } : undefined,
    );
    const [activeChatsByWorker, activeRunsByWorker] = await Promise.all([
      listActiveChatsByMeshWorkerForUser(
        userId,
        (chatId) => harnessActivityService.hasActiveObservation({ kind: "chat", id: chatId }, userId),
      ),
      listActiveAutomationRunsByMeshWorkerForUser(userId),
    ]);

    const activeWorkByWorker = new Map<string, ActiveWorkerWorkItem[]>();
    const activeChatIdsByWorker = new Map<string, Set<string>>();

    for (const [workerNodeId, chats] of activeChatsByWorker) {
      const items: ActiveWorkerWorkItem[] = [];
      const chatIds = new Set<string>();
      for (const chat of chats) {
        chatIds.add(chat.config.id);
        items.push({ name: chat.config.name.trim() || chat.config.id });
      }
      activeWorkByWorker.set(workerNodeId, items);
      activeChatIdsByWorker.set(workerNodeId, chatIds);
    }

    for (const [workerNodeId, runs] of activeRunsByWorker) {
      const existingItems = activeWorkByWorker.get(workerNodeId) ?? [];
      const chatIds = activeChatIdsByWorker.get(workerNodeId);
      for (const run of runs) {
        if (run.chatId && chatIds?.has(run.chatId)) {
          continue;
        }
        existingItems.push({ name: run.name.trim() || run.automationId });
      }
      if (existingItems.length > 0) {
        activeWorkByWorker.set(workerNodeId, existingItems);
      }
    }

    return activeWorkByWorker;
  }

  private async getActiveWorkSkipMessage(
    userId: string,
    workerNodeId: string,
    step: WorkerUpdateStep,
  ): Promise<string | null> {
    const activeWorkByWorker = await this.collectActiveWorkByMeshWorker(userId, workerNodeId);
    const activeWork = activeWorkByWorker.get(workerNodeId) ?? [];
    if (activeWork.length === 0) {
      return null;
    }
    return formatSkippedActiveWorkerMessage(activeWork, step);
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
    activeWork: ActiveWorkerWorkItem[],
  ): Promise<WorkerUpdateAdmissionResult> {
    const workerName = worker.displayName?.trim() || worker.workerInstanceName?.trim() || "Worker";
    const now = new Date().toISOString();
    const skippedForActivity = activeWork.length > 0;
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
        const message = formatSkippedActiveWorkerMessage(activeWork);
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
      await this.runner.run(
        owner.id,
        job,
        worker,
        (step) => this.getActiveWorkSkipMessage(owner.id, worker.workerNodeId, step),
      );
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

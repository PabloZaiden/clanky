import type {
  WorkerUpdateJob,
  WorkerUpdateStep,
} from "@/shared/worker-update";

export function getWorkerUpdateStepLabel(step: WorkerUpdateStep): string {
  return step === "update" ? "Clanky update" : "Worker service restart";
}

export function getWorkerUpdateWorkerName(job: WorkerUpdateJob): string {
  return job.config.workerName === job.config.workerNodeId ? "Worker" : job.config.workerName;
}

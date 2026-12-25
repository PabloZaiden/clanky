import { provisioningEventEmitter } from "../event-emitter";
import type { ProvisioningJob, ProvisioningJobError } from "@/shared";

function emitJobEvent(
  type: "provisioning.started" | "provisioning.completed" | "provisioning.cancelled",
  job: ProvisioningJob,
): void {
  provisioningEventEmitter.emit({
    type,
    provisioningJobId: job.config.id,
    job: structuredClone(job),
    timestamp: job.state.updatedAt,
  });
}

export function emitJobStarted(job: ProvisioningJob): void {
  emitJobEvent("provisioning.started", job);
}

export function emitJobCompleted(job: ProvisioningJob): void {
  emitJobEvent("provisioning.completed", job);
}

export function emitJobFailed(job: ProvisioningJob, error: ProvisioningJobError): void {
  provisioningEventEmitter.emit({
    type: "provisioning.failed",
    provisioningJobId: job.config.id,
    job: structuredClone(job),
    error,
    timestamp: job.state.updatedAt,
  });
}

export function emitJobCancelled(job: ProvisioningJob): void {
  emitJobEvent("provisioning.cancelled", job);
}

export function emitJobDismissed(provisioningJobId: string): void {
  provisioningEventEmitter.emit({
    type: "provisioning.dismissed",
    provisioningJobId,
    timestamp: new Date().toISOString(),
  });
}

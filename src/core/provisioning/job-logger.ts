import { provisioningEventEmitter } from "../event-emitter";
import { appendProvisioningJobLog, updateProvisioningJob } from "../../persistence/provisioning-jobs";
import type { ProvisioningLogEntry, ProvisioningStep } from "@/shared";
import type { ProvisioningJobRecord } from "./types";
import { assertValidProvisioningTransition } from "./state-machine";

function redactLogText(record: ProvisioningJobRecord, text: string): string {
  return record.secretValues.reduce(
    (current, secret) => secret.length > 0 ? current.split(secret).join("[REDACTED]") : current,
    text,
  );
}

export async function appendLog(
  record: ProvisioningJobRecord,
  maxLogEntries: number,
  source: ProvisioningLogEntry["source"],
  text: string,
  step?: ProvisioningStep,
): Promise<void> {
  if (!text) {
    return;
  }

  const entry: ProvisioningLogEntry = {
    id: crypto.randomUUID(),
    source,
    text: redactLogText(record, text),
    timestamp: new Date().toISOString(),
    ...(step ? { step } : {}),
  };
  await appendProvisioningJobLog(record.owner.id, record.job.config.id, entry);
  record.logs.push(entry);
  if (record.logs.length > maxLogEntries) {
    record.logs.splice(0, record.logs.length - maxLogEntries);
  }
  record.version.advance();
  provisioningEventEmitter.emit({
    type: "provisioning.output",
    streamPosition: record.version.change,
    provisioningJobId: record.job.config.id,
    entry,
    timestamp: entry.timestamp,
  });
}

export function appendSystemLog(
  record: ProvisioningJobRecord,
  maxLogEntries: number,
  text: string,
  step?: ProvisioningStep,
): Promise<void> {
  return appendLog(record, maxLogEntries, "system", text, step);
}

export function setStep(
  record: ProvisioningJobRecord,
  maxLogEntries: number,
  step: ProvisioningStep,
  message?: string,
): Promise<void> {
  if (record.attempt) {
    return record.attempt.step(step, message);
  }
  return persistStep(record, maxLogEntries, step, message);
}

export async function persistStep(
  record: ProvisioningJobRecord,
  maxLogEntries: number,
  step: ProvisioningStep,
  message?: string,
): Promise<void> {
  await persistProvisioningState(
    record,
    {
      status: record.job.state.status === "verifying" ? "verifying" : "running",
      currentStep: step,
    },
    "setStep",
  );
  if (message) {
    await appendSystemLog(record, maxLogEntries, message, step);
  }
  record.version.advance();
  provisioningEventEmitter.emit({
    type: "provisioning.step",
    streamPosition: record.version.change,
    provisioningJobId: record.job.config.id,
    job: structuredClone(record.job),
    step,
    message,
    timestamp: record.job.state.updatedAt,
  });
}

export async function persistProvisioningState(
  record: ProvisioningJobRecord,
  updates: Partial<ProvisioningJobRecord["job"]["state"]>,
  context: string,
): Promise<void> {
  const currentStatus = record.job.state.status;
  const nextStatus = updates.status ?? currentStatus;
  assertValidProvisioningTransition(currentStatus, nextStatus, context);
  const state = {
    ...record.job.state,
    ...updates,
    updatedAt: new Date().toISOString(),
  };
  await updateProvisioningJob(record.owner.id, { ...record.job, state });
  record.job.state = state;
  record.version.advance();
  provisioningEventEmitter.emit({
    type: "provisioning.updated",
    streamPosition: record.version.change,
    provisioningJobId: record.job.config.id,
    job: structuredClone(record.job),
    timestamp: record.job.state.updatedAt,
  }, { userId: record.owner.id });
}

import type {
  ProvisioningCleanupError,
  ProvisioningJobError,
  ProvisioningJobStatus,
  ProvisioningStep,
} from "@/shared";
import { createLogger } from "@pablozaiden/webapp/server";
import { emitJobCancelled, emitJobCompleted, emitJobFailed } from "./job-events";
import { appendSystemLog, persistProvisioningState, persistStep } from "./job-logger";
import { buildError } from "./environment-utils";
import { ProvisioningCancelledError, ProvisioningFailedError } from "./errors";
import { isProvisioningJobTerminal } from "@/shared";
import type { ProvisioningJobRecord } from "./types";
import { DomainError } from "../../domain/domain-error";

const log = createLogger("core:provisioning-attempt");

export interface ProvisioningResourceHandle {
  commit(): void;
  disarm(): void;
}

interface ProvisioningCleanupAction {
  resource: string;
  cleanup: () => Promise<void> | void;
  committed: boolean;
  completed: boolean;
}

export interface ProvisioningAttemptOptions {
  record: ProvisioningJobRecord;
  maxLogEntries: number;
}

export class ProvisioningAttempt {
  readonly record: ProvisioningJobRecord;
  private readonly maxLogEntries: number;
  private readonly cleanupActions: ProvisioningCleanupAction[] = [];
  private finalizationPromise: Promise<void> | undefined;

  constructor(options: ProvisioningAttemptOptions) {
    this.record = options.record;
    this.maxLogEntries = options.maxLogEntries;
  }

  get signal(): AbortSignal {
    return this.record.abortController.signal;
  }

  async step(step: ProvisioningStep, message?: string): Promise<void> {
    if (this.isFinalized()) {
      return;
    }
    await persistStep(this.record, this.maxLogEntries, step, message);
  }

  async update(updates: Partial<ProvisioningJobRecord["job"]["state"]>): Promise<void> {
    if (this.isFinalized()) {
      return;
    }
    await persistProvisioningState(this.record, updates, "ProvisioningAttempt.update");
  }

  registerCleanup(
    resource: string,
    cleanup: () => Promise<void> | void,
  ): ProvisioningResourceHandle {
    const action: ProvisioningCleanupAction = {
      resource,
      cleanup,
      committed: false,
      completed: false,
    };
    this.cleanupActions.push(action);
    return {
      commit: () => {
        action.committed = true;
      },
      disarm: () => {
        action.completed = true;
      },
    };
  }

  async complete(message?: string, step?: ProvisioningStep): Promise<void> {
    if (this.isFinalized()) {
      return;
    }
    if (this.finalizationPromise) {
      return await this.finalizationPromise;
    }
    this.finalizationPromise = this.finishCompleted(message, step);
    return await this.finalizationPromise;
  }

  async fail(
    error: unknown,
    fallbackCode: string,
    fallbackStep: ProvisioningStep,
  ): Promise<void> {
    if (this.isFinalized()) {
      return;
    }
    if (this.finalizationPromise) {
      return await this.finalizationPromise;
    }
    this.finalizationPromise = this.finishFailed(error, fallbackCode, fallbackStep);
    return await this.finalizationPromise;
  }

  private async finishCompleted(
    message: string | undefined,
    step: ProvisioningStep | undefined,
  ): Promise<void> {
    if (this.isFinalized()) {
      return;
    }
    if (step) {
      try {
        await this.step(step);
      } catch (error) {
        await this.finishFailed(error, "provisioning_failed", step);
        return;
      }
    }
    const cleanupErrors = await this.runCleanup();
    await this.updateTerminalState("completed", undefined, cleanupErrors);
    if (message) {
      await appendSystemLog(this.record, this.maxLogEntries, message, step);
    }
    emitJobCompleted(this.record.job);
  }

  private async finishFailed(
    error: unknown,
    fallbackCode: string,
    fallbackStep: ProvisioningStep,
  ): Promise<void> {
    if (this.isFinalized()) {
      return;
    }
    const cancelled =
      error instanceof ProvisioningCancelledError
      || this.signal.aborted;
    const failure = cancelled
      ? buildError(
          "cancelled",
          this.record.job.state.currentStep ?? fallbackStep,
          "Provisioning job was cancelled",
        )
      : error instanceof ProvisioningFailedError
        ? buildError(error.code, error.step, error.message)
        : buildError(
            error instanceof DomainError ? error.code : fallbackCode,
            this.record.job.state.currentStep ?? fallbackStep,
            error instanceof Error ? error.message : String(error),
          );
    const cleanupErrors = await this.runCleanup();
    const status: ProvisioningJobStatus = cancelled ? "cancelled"
      : this.record.job.state.recovery?.status === "verifying" ? "unconfirmed"
        : failure.code === "provisioning_connection_failed" ? "connection_failed"
          : failure.code === "provisioning_execution_interrupted" ? "interrupted"
            : ["provisioning_execution_unconfirmed", "provisioning_persistence_failed"].includes(failure.code)
              ? "unconfirmed" : "failed";
    await this.updateTerminalState(
      status,
      failure,
      cleanupErrors,
    );
    await appendSystemLog(this.record, this.maxLogEntries, failure.message, failure.step);
    if (cancelled) {
      emitJobCancelled(this.record.job);
    } else {
      emitJobFailed(this.record.job, failure);
    }
  }

  private async runCleanup(): Promise<ProvisioningCleanupError[]> {
    const cleanupErrors: ProvisioningCleanupError[] = [];
    for (const action of [...this.cleanupActions].reverse()) {
      if (action.committed || action.completed) {
        continue;
      }
      action.completed = true;
      try {
        await action.cleanup();
      } catch (error) {
        const diagnostic: ProvisioningCleanupError = {
          resource: action.resource,
          message: error instanceof Error ? error.message : String(error),
        };
        cleanupErrors.push(diagnostic);
        try {
          await appendSystemLog(
            this.record,
            this.maxLogEntries,
            `Cleanup failed for ${action.resource}: ${diagnostic.message}`,
            this.record.job.state.currentStep,
          );
        } catch (logError) {
          log.error("Failed to persist provisioning cleanup diagnostic", {
            provisioningJobId: this.record.job.config.id,
            resource: action.resource,
            error: String(logError),
          });
        }
      }
    }
    return cleanupErrors;
  }

  private async updateTerminalState(
    status: Exclude<ProvisioningJobStatus, "pending" | "running" | "verifying">,
    error: ProvisioningJobError | undefined,
    cleanupErrors: ProvisioningCleanupError[],
  ): Promise<void> {
    const now = new Date().toISOString();
    const nextState = {
      ...this.record.job.state,
      status,
      ...(error ? { error } : { error: undefined }),
      ...(cleanupErrors.length > 0 ? { cleanupErrors } : { cleanupErrors: undefined }),
      completedAt: now,
      updatedAt: now,
      ...(this.record.job.state.recovery ? {
        recovery: {
          ...this.record.job.state.recovery,
          status: status === "completed" ? "confirmed" as const : "unconfirmed" as const,
        },
      } : {}),
    };
    if (isProvisioningJobTerminal(this.record.job.state.status)) {
      return;
    }
    await persistProvisioningState(this.record, nextState, "ProvisioningAttempt.updateTerminalState");
  }

  private isFinalized(): boolean {
    return isProvisioningJobTerminal(this.record.job.state.status);
  }
}

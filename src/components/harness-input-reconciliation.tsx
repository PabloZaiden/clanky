import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  HarnessInputAdmission,
  HarnessInputReceipt,
} from "@/shared/harness-control";
import { ApiError, isApiErrorCode } from "../lib/api-error";
import { apiRequest } from "../lib/api-client";

const RECONCILIATION_INTERVAL_MS = 2_000;
const MAX_RETRY_INTERVAL_MS = 30_000;
const MAX_FAILED_ATTEMPTS = 5;
const MIN_REQUEST_INTERVAL_MS = 250;
const MAX_RECONCILIATIONS_PER_REFRESH = 5;

type ReconciliationError = {
  kind: "reconciliation" | "refresh";
  message: string;
  retrying: boolean;
};

export interface HarnessInputReconciliationStatus {
  admission?: HarnessInputAdmission;
  error?: ReconciliationError;
}

export function formatReconciliationError(error: ReconciliationError, delivered: boolean): string {
  if (error.kind === "refresh") {
    return delivered
      ? `Delivery confirmed; entity refresh failed: ${error.message}`
      : `Entity refresh failed; delivery reconciliation continues: ${error.message}`;
  }
  return error.retrying
    ? `Delivery check failed; retrying automatically: ${error.message}`
    : `Delivery check failed; automatic retries stopped: ${error.message}`;
}

export function preserveDeliveredHarnessInputAdmission(
  current: HarnessInputAdmission | undefined,
  next: HarnessInputAdmission | undefined,
): HarnessInputAdmission | undefined {
  if (current?.status === "delivered" && next?.status !== "delivered") return current;
  return next ?? current;
}

export function getEffectiveHarnessInputAdmission(
  reconciliationAdmission: HarnessInputAdmission | undefined,
  receiptAdmission: HarnessInputAdmission | undefined,
): HarnessInputAdmission | undefined {
  const effectiveAdmission = preserveDeliveredHarnessInputAdmission(reconciliationAdmission, receiptAdmission);
  if (effectiveAdmission?.status === "delivered") return effectiveAdmission;
  if (receiptAdmission?.status === "rejected") return receiptAdmission;
  return reconciliationAdmission ?? receiptAdmission;
}

interface HarnessInputReconciliationContextValue {
  statuses: ReadonlyMap<string, HarnessInputReconciliationStatus>;
  reset: (inputId: string) => void;
  retry: (inputId: string) => void;
}

interface HarnessInputReconciliationProviderProps {
  entityId: string;
  inputs?: readonly HarnessInputReceipt[];
  onUpdated?: () => Promise<void>;
  children: ReactNode;
}

interface ActiveReconciliation {
  controller?: AbortController;
  failedAttempts: number;
  unresolvedAttempts: number;
  nextAttemptAt: number;
}

type StatusPublisher = (statuses: ReadonlyMap<string, HarnessInputReconciliationStatus>) => void;

const EMPTY_STATUSES: ReadonlyMap<string, HarnessInputReconciliationStatus> = new Map();
const EMPTY_CONTEXT: HarnessInputReconciliationContextValue = {
  statuses: EMPTY_STATUSES,
  reset: () => {},
  retry: () => {},
};
const HarnessInputReconciliationContext = createContext(EMPTY_CONTEXT);

function getRetryInterval(retryAttempts: number): number {
  return Math.min(
    RECONCILIATION_INTERVAL_MS * 2 ** Math.max(0, retryAttempts - 1),
    MAX_RETRY_INTERVAL_MS,
  );
}

function isTransientReconciliationError(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.status >= 500 || [408, 425, 429].includes(error.status);
  }
  return error instanceof TypeError;
}

class HarnessInputReconciliationController {
  private inputs = new Map<string, HarnessInputReceipt>();
  private readonly statuses = new Map<string, HarnessInputReconciliationStatus>();
  private readonly active = new Map<string, ActiveReconciliation>();
  private readonly missingReceipts = new Map<string, string>();
  private readonly refreshInputs = new Set<string>();
  private onUpdated?: () => Promise<void>;
  private pumpTimer?: ReturnType<typeof setTimeout>;
  private pumpScheduledAt = 0;
  private lastRequestStartedAt = 0;
  private requestsSinceRefresh = 0;
  private processing = false;
  private disposed = false;

  constructor(
    private readonly entityId: string,
    private readonly publish: StatusPublisher,
  ) {}

  update(inputs: readonly HarnessInputReceipt[], onUpdated?: () => Promise<void>): void {
    if (this.disposed) return;
    this.inputs = new Map(inputs.map((receipt) => [receipt.admission.inputId, receipt]));
    this.onUpdated = onUpdated;

    for (const [inputId, key] of this.missingReceipts) {
      const receipt = this.inputs.get(inputId);
      if (!receipt || this.receiptKey(receipt) !== key) {
        this.missingReceipts.delete(inputId);
      }
    }

    for (const [inputId, entry] of this.active) {
      const receipt = this.inputs.get(inputId);
      if (receipt && this.isUnresolved(inputId)) continue;
      entry.controller?.abort();
      this.active.delete(inputId);
      if (!receipt) {
        this.setStatus(inputId, undefined);
      } else {
        this.setStatus(inputId, { admission: receipt.admission, error: undefined });
      }
    }

    for (const [inputId, status] of this.statuses) {
      const receipt = this.inputs.get(inputId);
      if (!receipt) {
        this.setStatus(inputId, undefined);
      } else if (status.error?.kind === "reconciliation" && !this.isUnresolved(inputId)) {
        this.setStatus(inputId, { admission: receipt.admission });
      }
    }

    for (const inputId of this.inputs.keys()) {
      if (!this.isUnresolved(inputId) || this.active.has(inputId) || this.missingReceipts.has(inputId)) continue;
      const error = this.statuses.get(inputId)?.error;
      if (error?.kind === "reconciliation" && !error.retrying) continue;
      this.start(inputId);
    }

    this.scheduleNextPump();
  }

  reset(inputId: string): void {
    const entry = this.active.get(inputId);
    entry?.controller?.abort();
    this.active.delete(inputId);
    this.missingReceipts.delete(inputId);
    this.setStatus(inputId, undefined);
    this.scheduleNextPump();
  }

  retry(inputId: string): void {
    const status = this.statuses.get(inputId);
    if (
      status?.error?.kind !== "reconciliation"
      || status.error.retrying
      || !this.isUnresolved(inputId)
      || this.disposed
    ) return;

    this.setStatus(inputId, { admission: this.getAdmission(inputId) });
    this.start(inputId);
  }

  dispose(): void {
    this.disposed = true;
    if (this.pumpTimer !== undefined) clearTimeout(this.pumpTimer);
    for (const entry of this.active.values()) entry.controller?.abort();
    this.active.clear();
    this.missingReceipts.clear();
    this.refreshInputs.clear();
  }

  private receiptKey(receipt: HarnessInputReceipt): string {
    return `${receipt.conversation.nativeId}:${receipt.submittedAt}:${receipt.admission.status}`;
  }

  private getAdmission(inputId: string): HarnessInputAdmission | undefined {
    const receipt = this.inputs.get(inputId);
    if (!receipt) return undefined;
    return getEffectiveHarnessInputAdmission(
      this.statuses.get(inputId)?.admission,
      receipt.admission,
    );
  }

  private isUnresolved(inputId: string): boolean {
    const status = this.getAdmission(inputId)?.status;
    return status === "accepted" || status === "unknown";
  }

  private setStatus(
    inputId: string,
    status: HarnessInputReconciliationStatus | undefined,
  ): void {
    if (this.disposed) return;
    if (status) {
      const admission = preserveDeliveredHarnessInputAdmission(this.getAdmission(inputId), status.admission);
      if (admission !== status.admission) status = { ...status, admission };
    }
    if (status) this.statuses.set(inputId, status);
    else this.statuses.delete(inputId);
    this.publish(new Map(this.statuses));
  }

  private start(inputId: string): void {
    const entry: ActiveReconciliation = {
      failedAttempts: 0,
      unresolvedAttempts: 0,
      nextAttemptAt: Date.now(),
    };
    this.active.set(inputId, entry);
    this.scheduleNextPump();
  }

  private scheduleNextPump(): void {
    if (this.disposed || this.processing) return;

    let nextAttemptAt = Number.POSITIVE_INFINITY;
    for (const [inputId, entry] of this.active) {
      if (!entry.controller && this.isUnresolved(inputId)) {
        nextAttemptAt = Math.min(nextAttemptAt, entry.nextAttemptAt);
      }
    }

    if (!Number.isFinite(nextAttemptAt)) {
      if (this.refreshInputs.size > 0) this.schedulePump(0);
      return;
    }

    const nextRequestAt = Math.max(
      nextAttemptAt,
      this.lastRequestStartedAt + MIN_REQUEST_INTERVAL_MS,
    );
    this.schedulePump(Math.max(0, nextRequestAt - Date.now()));
  }

  private schedulePump(delayMs: number): void {
    if (this.disposed || this.processing) return;
    const scheduledAt = Date.now() + delayMs;
    if (this.pumpTimer !== undefined && this.pumpScheduledAt <= scheduledAt) return;
    if (this.pumpTimer !== undefined) clearTimeout(this.pumpTimer);
    this.pumpScheduledAt = scheduledAt;
    this.pumpTimer = setTimeout(() => {
      this.pumpTimer = undefined;
      this.pumpScheduledAt = 0;
      void this.runNext();
    }, delayMs);
  }

  private async runNext(): Promise<void> {
    if (this.disposed || this.processing) return;
    const now = Date.now();
    let next: [string, ActiveReconciliation] | undefined;

    for (const [inputId, entry] of this.active) {
      if (entry.controller || !this.isUnresolved(inputId)) continue;
      if (entry.nextAttemptAt <= now && (!next || entry.nextAttemptAt < next[1].nextAttemptAt)) {
        next = [inputId, entry];
      }
    }

    if (!next) {
      if (this.refreshInputs.size > 0) {
        this.processing = true;
        await this.refreshEntity();
        this.processing = false;
      }
      this.scheduleNextPump();
      return;
    }

    const nextRequestAt = this.lastRequestStartedAt + MIN_REQUEST_INTERVAL_MS;
    if (nextRequestAt > now) {
      this.schedulePump(nextRequestAt - now);
      return;
    }

    this.processing = true;
    this.lastRequestStartedAt = Date.now();
    await this.reconcile(next[0], next[1]);
    this.processing = false;
    if (this.disposed) return;
    this.requestsSinceRefresh += 1;

    const hasDueInput = [...this.active].some(([inputId, entry]) =>
      !entry.controller && entry.nextAttemptAt <= Date.now() && this.isUnresolved(inputId));
    if (
      this.refreshInputs.size > 0
      && (this.requestsSinceRefresh >= MAX_RECONCILIATIONS_PER_REFRESH || !hasDueInput)
    ) {
      this.processing = true;
      await this.refreshEntity();
      this.processing = false;
      if (this.disposed) return;
    }

    this.scheduleNextPump();
  }

  private async reconcile(inputId: string, entry: ActiveReconciliation): Promise<void> {
    const controller = new AbortController();
    entry.controller = controller;
    const requestedReceipt = this.inputs.get(inputId);
    const requestedReceiptKey = requestedReceipt ? this.receiptKey(requestedReceipt) : undefined;
    const currentStatus = this.statuses.get(inputId);
    this.setStatus(inputId, {
      admission: this.getAdmission(inputId),
      error: currentStatus?.error,
    });
    const path = `/api/chats/${encodeURIComponent(this.entityId)}/queued-messages/${encodeURIComponent(inputId)}/reconcile`;

    try {
      const { admission } = await apiRequest<{ admission: HarnessInputAdmission }>(path, {
        method: "POST",
        signal: controller.signal,
        action: "Check native input delivery",
      });
      if (controller.signal.aborted || this.disposed) return;
      if (admission.inputId !== inputId) {
        throw new Error("Input reconciliation returned an unrelated receipt.");
      }

      const previousAdmission = this.getAdmission(inputId);
      const nextAdmission = admission.status === "unknown" && previousAdmission?.status === "accepted"
        ? previousAdmission
        : admission;
      this.setStatus(inputId, { admission: nextAdmission });
      if (admission.status !== "unknown") this.refreshInputs.add(inputId);
      entry.failedAttempts = 0;
      entry.unresolvedAttempts = admission.status === "unknown"
        ? Math.min(entry.unresolvedAttempts + 1, MAX_FAILED_ATTEMPTS)
        : 0;
      entry.nextAttemptAt = Date.now() + getRetryInterval(Math.max(entry.failedAttempts, entry.unresolvedAttempts));
    } catch (error) {
      if (controller.signal.aborted || this.disposed) return;
      if (isApiErrorCode(error, "harness_input_not_found")) {
        const currentReceipt = this.inputs.get(inputId);
        const currentReceiptKey = currentReceipt ? this.receiptKey(currentReceipt) : undefined;
        this.setStatus(inputId, { admission: this.getAdmission(inputId) });
        if (currentReceiptKey && currentReceiptKey !== requestedReceiptKey) {
          entry.failedAttempts = 0;
          entry.unresolvedAttempts = 0;
          entry.nextAttemptAt = Date.now();
          return;
        }
        if (requestedReceiptKey && currentReceiptKey === requestedReceiptKey) {
          this.missingReceipts.set(inputId, requestedReceiptKey);
        }
        this.active.delete(inputId);
        this.refreshInputs.add(inputId);
        return;
      }
      const retrying = isTransientReconciliationError(error);
      this.setStatus(inputId, {
        admission: this.getAdmission(inputId),
        error: { kind: "reconciliation", message: String(error), retrying },
      });
      if (retrying) {
        entry.failedAttempts = Math.min(entry.failedAttempts + 1, MAX_FAILED_ATTEMPTS);
        entry.nextAttemptAt = Date.now() + getRetryInterval(entry.failedAttempts);
      } else {
        this.active.delete(inputId);
      }
    } finally {
      if (this.active.get(inputId) === entry) {
        entry.controller = undefined;
        if (!this.isUnresolved(inputId)) this.active.delete(inputId);
      }
    }
  }

  private async refreshEntity(): Promise<void> {
    const inputIds = [...this.refreshInputs];
    this.refreshInputs.clear();
    this.requestsSinceRefresh = 0;
    if (inputIds.length === 0 || !this.onUpdated || this.disposed) return;

    try {
      await this.onUpdated();
      for (const inputId of inputIds) {
        const status = this.statuses.get(inputId);
        if (status?.error?.kind === "refresh") {
          this.setStatus(inputId, { ...status, error: undefined });
        }
      }
    } catch (error) {
      if (this.disposed) return;
      for (const inputId of inputIds) {
        const status = this.statuses.get(inputId);
        if (!status) continue;
        this.setStatus(inputId, {
          ...status,
          error: { kind: "refresh", message: String(error), retrying: false },
        });
      }
    }
  }
}

export function useHarnessInputReconciliation(
  inputId: string,
): HarnessInputReconciliationStatus | undefined {
  return useContext(HarnessInputReconciliationContext).statuses.get(inputId);
}

export function useHarnessInputReconciliationStatuses(): ReadonlyMap<string, HarnessInputReconciliationStatus> {
  return useContext(HarnessInputReconciliationContext).statuses;
}

export function useResetHarnessInputReconciliation(): (inputId: string) => void {
  return useContext(HarnessInputReconciliationContext).reset;
}

function useRetryHarnessInputReconciliation(): (inputId: string) => void {
  return useContext(HarnessInputReconciliationContext).retry;
}

export function RetryReconciliationButton({ inputId, error }: { inputId: string; error?: ReconciliationError }) {
  const retry = useRetryHarnessInputReconciliation();
  if (error?.kind !== "reconciliation" || error.retrying) return null;
  return (
    <button
      type="button"
      onClick={() => retry(inputId)}
      className="font-medium text-gray-500 underline decoration-dotted underline-offset-2 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100"
    >
      Retry check
    </button>
  );
}

export function HarnessInputReconciliationProvider({
  entityId,
  inputs,
  onUpdated,
  children,
}: HarnessInputReconciliationProviderProps) {
  const [statuses, setStatuses] = useState<ReadonlyMap<string, HarnessInputReconciliationStatus>>(
    () => new Map(),
  );
  const controllerRef = useRef<HarnessInputReconciliationController | null>(null);

  useEffect(() => {
    setStatuses(new Map());
    const controller = new HarnessInputReconciliationController(entityId, setStatuses);
    controllerRef.current = controller;
    return () => {
      controller.dispose();
      if (controllerRef.current === controller) controllerRef.current = null;
    };
  }, [entityId]);

  useEffect(() => {
    controllerRef.current?.update(inputs ?? [], onUpdated);
  }, [entityId, inputs, onUpdated]);

  const reset = useCallback((inputId: string) => {
    controllerRef.current?.reset(inputId);
  }, []);
  const retry = useCallback((inputId: string) => {
    controllerRef.current?.retry(inputId);
  }, []);
  const contextValue = useMemo(() => ({ statuses, reset, retry }), [reset, retry, statuses]);

  return (
    <HarnessInputReconciliationContext.Provider value={contextValue}>
      {children}
    </HarnessInputReconciliationContext.Provider>
  );
}

import { executionHostBindingsEqual, type ExecutionHostBinding } from "@/shared/execution-host";
import type { Workspace } from "@/shared/workspace";
import { requireExecutionOwnerUserId } from "../context/user-context";
import { closeCommandExecutor, type CommandExecutor } from "./command-executor";
import { executionHostService } from "./execution-host-service";
import { HarnessError } from "../backends/harness-errors";

const READONLY_EXECUTOR_IDLE_TTL_MS = 5 * 60 * 1000;
const READONLY_EXECUTOR_SWEEP_INTERVAL_MS = 60 * 1000;

interface CachedReadOnlyExecutor {
  executor: CommandExecutor;
  workspaceId: string;
  userId: string;
  executionTargetRevision: number;
  executionHostBinding: ExecutionHostBinding;
  capabilitySnapshot: string | null;
  activeBorrowers: number;
  idleSince: number | null;
}

interface PendingReadOnlyCreation {
  key: string;
  workspaceId: string;
  userId: string;
  executionTargetRevision: number;
  executionHostBinding: ExecutionHostBinding;
  capabilitySnapshot: string | null;
  invalidated: boolean;
  promise: Promise<CachedReadOnlyExecutor>;
}

const executors = new Map<string, CachedReadOnlyExecutor>();
const pendingCreations = new Map<string, PendingReadOnlyCreation>();
let sweepTimer: ReturnType<typeof setInterval> | null = null;

function buildCacheKey(userId: string, workspaceId: string, directory: string): string {
  return `${userId}\0${workspaceId}\0${directory}`;
}

function matchesExpectedTarget(
  entry: {
    executionTargetRevision: number;
    capabilitySnapshot: string | null;
    executionHostBinding: ExecutionHostBinding;
  },
  workspace: Workspace,
  capabilitySnapshot: string | null,
): boolean {
  return (
    entry.executionTargetRevision === workspace.executionTargetRevision
    && entry.capabilitySnapshot === capabilitySnapshot
    && executionHostBindingsEqual(entry.executionHostBinding, workspace.executionHostBinding)
  );
}

function evictKey(key: string): void {
  const cached = executors.get(key);
  if (!cached) return;
  executors.delete(key);
  try {
    closeCommandExecutor(cached.executor);
  } catch {
    // Best-effort cleanup on eviction.
  }
  if (executors.size === 0 && sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
}

function retirePending(pending: PendingReadOnlyCreation): void {
  pending.invalidated = true;
  if (pendingCreations.get(pending.key) === pending) {
    pendingCreations.delete(pending.key);
  }
}

function ensureSweepTimer(): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    const cutoff = Date.now() - READONLY_EXECUTOR_IDLE_TTL_MS;
    for (const [key, cached] of executors) {
      if (cached.activeBorrowers === 0 && cached.idleSince !== null && cached.idleSince < cutoff) {
        evictKey(key);
      }
    }
  }, READONLY_EXECUTOR_SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();
}

async function acquireReadOnlyWorkspaceCommandExecutor(
  workspace: Workspace,
  directory: string,
): Promise<CachedReadOnlyExecutor> {
  const userId = requireExecutionOwnerUserId();
  const validated = await executionHostService.validateBinding(workspace.executionHostBinding, userId);
  const capabilitySnapshot = workspace.executionHostBinding.host.kind === "mesh"
    ? JSON.stringify(validated.runtime.capabilities)
    : null;
  const key = buildCacheKey(userId, workspace.id, directory);
  const existing = executors.get(key);
  if (existing) {
    if (matchesExpectedTarget(existing, workspace, capabilitySnapshot)) {
      existing.activeBorrowers += 1;
      existing.idleSince = null;
      return existing;
    }
    evictKey(key);
  }

  const inFlight = pendingCreations.get(key);
  if (inFlight) {
    if (matchesExpectedTarget(inFlight, workspace, capabilitySnapshot)) {
      const entry = await inFlight.promise;
      if (inFlight.invalidated || executors.get(key) !== entry) {
        throw new HarnessError(
          "harness_connection_aborted",
          "The workspace execution host changed while creating its command executor.",
        );
      }
      entry.activeBorrowers += 1;
      entry.idleSince = null;
      return entry;
    }
    retirePending(inFlight);
  }

  const bindingSnapshot = structuredClone(workspace.executionHostBinding);
  const pending: PendingReadOnlyCreation = {
    key,
    workspaceId: workspace.id,
    userId,
    executionTargetRevision: workspace.executionTargetRevision,
    executionHostBinding: bindingSnapshot,
    capabilitySnapshot,
    invalidated: false,
    promise: Promise.resolve() as unknown as Promise<CachedReadOnlyExecutor>,
  };

  const creation = (async () => {
    const executor = await executionHostService.getCommandExecutorForRef(
      bindingSnapshot.host,
      {
        directory,
        operationId: `readonly-workspace:${workspace.id}`,
        localUserId: userId,
        provider: workspace.serverSettings.agent.provider,
      },
    );
    if (pending.invalidated) {
      closeCommandExecutor(executor);
      throw new HarnessError(
        "harness_connection_aborted",
        "The workspace execution host changed while creating its command executor.",
      );
    }
    const concurrent = executors.get(key);
    if (concurrent) {
      if (matchesExpectedTarget(concurrent, workspace, capabilitySnapshot)) {
        closeCommandExecutor(executor);
        return concurrent;
      }
      evictKey(key);
    }
    const entry: CachedReadOnlyExecutor = {
      executor,
      workspaceId: workspace.id,
      userId,
      executionTargetRevision: workspace.executionTargetRevision,
      executionHostBinding: bindingSnapshot,
      capabilitySnapshot,
      activeBorrowers: 0,
      idleSince: Date.now(),
    };
    executors.set(key, entry);
    ensureSweepTimer();
    return entry;
  })().finally(() => {
    if (pendingCreations.get(key) === pending) {
      pendingCreations.delete(key);
    }
  });

  pending.promise = creation;
  pendingCreations.set(key, pending);

  const entry = await creation;
  if (pending.invalidated || executors.get(key) !== entry) {
    throw new HarnessError(
      "harness_connection_aborted",
      "The workspace execution host changed while creating its command executor.",
    );
  }
  entry.activeBorrowers += 1;
  entry.idleSince = null;
  return entry;
}

export async function withReadOnlyWorkspaceCommandExecutor<T>(
  workspace: Workspace,
  directory: string,
  operation: (executor: CommandExecutor) => Promise<T>,
): Promise<T> {
  const entry = await acquireReadOnlyWorkspaceCommandExecutor(workspace, directory);
  try {
    return await operation(entry.executor);
  } finally {
    entry.activeBorrowers = Math.max(0, entry.activeBorrowers - 1);
    if (entry.activeBorrowers === 0) {
      entry.idleSince = Date.now();
    }
  }
}

export function clearReadOnlyWorkspaceCommandExecutors(workspaceId?: string): void {
  for (const pending of [...pendingCreations.values()]) {
    if (!workspaceId || pending.workspaceId === workspaceId) {
      retirePending(pending);
    }
  }
  for (const [key, cached] of [...executors.entries()]) {
    if (!workspaceId || cached.workspaceId === workspaceId) {
      evictKey(key);
    }
  }
}

export function invalidateReadOnlyWorkspaceCommandExecutorsForMeshWorkers(
  userId: string,
  workerNodeIds: readonly string[],
): void {
  const matches = (entry: { userId: string; executionHostBinding: ExecutionHostBinding }): boolean =>
    entry.userId === userId
    && entry.executionHostBinding.host.kind === "mesh"
    && workerNodeIds.includes(entry.executionHostBinding.host.nodeId);

  for (const pending of [...pendingCreations.values()]) {
    if (matches(pending)) {
      retirePending(pending);
    }
  }
  for (const [key, cached] of [...executors.entries()]) {
    if (matches(cached)) {
      evictKey(key);
    }
  }
}

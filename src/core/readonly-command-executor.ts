import { executionHostBindingsEqual, type ExecutionHostBinding } from "@/shared/execution-host";
import type { Workspace } from "@/shared/workspace";
import { requireExecutionOwnerUserId } from "../context/user-context";
import { closeCommandExecutor, type CommandExecutor } from "./command-executor";
import { executionHostService } from "./execution-host-service";

const READONLY_EXECUTOR_IDLE_TTL_MS = 5 * 60 * 1000;
const READONLY_EXECUTOR_SWEEP_INTERVAL_MS = 60 * 1000;

interface CachedReadOnlyExecutor {
  executor: CommandExecutor;
  workspaceId: string;
  userId: string;
  executionTargetRevision: number;
  executionHostBinding: ExecutionHostBinding;
  capabilitySnapshot: string | null;
  lastUsedAt: number;
}

const executors = new Map<string, CachedReadOnlyExecutor>();
const pendingCreations = new Map<string, Promise<CommandExecutor>>();
let cacheGeneration = 0;
let sweepTimer: ReturnType<typeof setInterval> | null = null;

function buildCacheKey(userId: string, workspaceId: string, directory: string): string {
  return `${userId}\0${workspaceId}\0${directory}`;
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

function ensureSweepTimer(): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    const cutoff = Date.now() - READONLY_EXECUTOR_IDLE_TTL_MS;
    for (const [key, cached] of executors) {
      if (cached.lastUsedAt < cutoff) {
        evictKey(key);
      }
    }
  }, READONLY_EXECUTOR_SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();
}

export async function getReadOnlyWorkspaceCommandExecutor(
  workspace: Workspace,
  directory: string,
  allowRetry = true,
): Promise<CommandExecutor> {
  const userId = requireExecutionOwnerUserId();
  const validated = await executionHostService.validateBinding(workspace.executionHostBinding, userId);
  const capabilitySnapshot = workspace.executionHostBinding.host.kind === "mesh"
    ? JSON.stringify(validated.runtime.capabilities)
    : null;
  const key = buildCacheKey(userId, workspace.id, directory);
  const existing = executors.get(key);
  if (existing) {
    if (
      existing.executionTargetRevision === workspace.executionTargetRevision
      && existing.capabilitySnapshot === capabilitySnapshot
      && executionHostBindingsEqual(existing.executionHostBinding, workspace.executionHostBinding)
    ) {
      existing.lastUsedAt = Date.now();
      return existing.executor;
    }
    evictKey(key);
  }

  const inFlight = pendingCreations.get(key);
  if (inFlight) {
    return await inFlight;
  }

  const generation = cacheGeneration;
  const creation = (async () => {
    const executor = await executionHostService.getCommandExecutorForRef(
      workspace.executionHostBinding.host,
      {
        directory,
        operationId: `readonly-workspace:${workspace.id}`,
        localUserId: userId,
        provider: workspace.serverSettings.agent.provider,
      },
    );
    if (generation !== cacheGeneration) {
      closeCommandExecutor(executor);
      if (allowRetry) {
        return await getReadOnlyWorkspaceCommandExecutor(workspace, directory, false);
      }
      return await executionHostService.getCommandExecutorForRef(
        workspace.executionHostBinding.host,
        {
          directory,
          operationId: `readonly-workspace:${workspace.id}`,
          localUserId: userId,
          provider: workspace.serverSettings.agent.provider,
        },
      );
    }
    const concurrent = executors.get(key);
    if (concurrent) {
      if (
        concurrent.executionTargetRevision === workspace.executionTargetRevision
        && concurrent.capabilitySnapshot === capabilitySnapshot
        && executionHostBindingsEqual(concurrent.executionHostBinding, workspace.executionHostBinding)
      ) {
        closeCommandExecutor(executor);
        concurrent.lastUsedAt = Date.now();
        return concurrent.executor;
      }
      evictKey(key);
    }
    executors.set(key, {
      executor,
      workspaceId: workspace.id,
      userId,
      executionTargetRevision: workspace.executionTargetRevision,
      executionHostBinding: structuredClone(workspace.executionHostBinding),
      capabilitySnapshot,
      lastUsedAt: Date.now(),
    });
    ensureSweepTimer();
    return executor;
  })().finally(() => {
    pendingCreations.delete(key);
  });

  pendingCreations.set(key, creation);
  return await creation;
}

export function clearReadOnlyWorkspaceCommandExecutors(workspaceId?: string): void {
  cacheGeneration += 1;
  for (const [key, cached] of executors) {
    if (!workspaceId || cached.workspaceId === workspaceId) {
      evictKey(key);
    }
  }
}

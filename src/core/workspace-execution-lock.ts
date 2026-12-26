/**
 * Serializes workspace execution-target mutations with terminal lifecycle
 * operations inside this Clanky process.
 */

const workspaceExecutionLocks = new Map<string, Promise<void>>();
const workspaceRuntimeLocks = new Map<string, Promise<void>>();
const workspaceTrashMoves = new Map<string, Set<Promise<void>>>();

export async function withWorkspaceExecutionLock<T>(
  workspaceId: string,
  operation: () => Promise<T>,
): Promise<T> {
  // Snapshot before queueing: later moves wait for this exclusive operation.
  const moves = workspaceTrashMoves.get(workspaceId);
  if (!moves) return await withLock(workspaceExecutionLocks, workspaceId, operation);
  const drained = Promise.all(moves);
  return await withLock(workspaceExecutionLocks, workspaceId, async () => {
    await drained;
    return await operation();
  });
}

/** Trash moves share the workspace, but still exclude target changes and removal. */
export async function withWorkspaceTrashMove<T>(workspaceId: string, operation: () => Promise<T>): Promise<T> {
  const moves = workspaceTrashMoves.get(workspaceId) ?? new Set<Promise<void>>();
  const { promise, resolve } = Promise.withResolvers<void>();
  moves.add(promise);
  workspaceTrashMoves.set(workspaceId, moves);
  try {
    await workspaceExecutionLocks.get(workspaceId);
    return await operation();
  } finally {
    resolve();
    moves.delete(promise);
    if (!moves.size) workspaceTrashMoves.delete(workspaceId);
  }
}

/** Keeps runtime saves and automated container lifecycle jobs consistent. */
export async function withWorkspaceRuntimeLock<T>(workspaceId: string, operation: () => Promise<T>): Promise<T> {
  return await withLock(workspaceRuntimeLocks, workspaceId, operation);
}

export async function withLock<T>(
  locks: Map<string, Promise<void>>,
  key: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = locks.get(key);
  const { promise: queued, resolve: release } = Promise.withResolvers<void>();
  locks.set(key, queued);

  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (locks.get(key) === queued) {
      locks.delete(key);
    }
  }
}

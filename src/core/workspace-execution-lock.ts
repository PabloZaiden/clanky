/**
 * Serializes workspace execution-target mutations with terminal lifecycle
 * operations inside this Clanky process.
 */

const workspaceExecutionLocks = new Map<string, Promise<void>>();
const workspaceRuntimeLocks = new Map<string, Promise<void>>();

export async function withWorkspaceExecutionLock<T>(
  workspaceId: string,
  operation: () => Promise<T>,
): Promise<T> {
  return await withLock(workspaceExecutionLocks, workspaceId, operation);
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

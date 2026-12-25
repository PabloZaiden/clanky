function startupAbortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("Chat startup was aborted.");
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw startupAbortReason(signal);
  }
}

export async function raceWithAbort<T>(
  operation: Promise<T>,
  signal?: AbortSignal,
  abortReason = startupAbortReason,
): Promise<T> {
  if (!signal) {
    return await operation;
  }
  if (signal.aborted) {
    throw abortReason(signal);
  }
  let abortHandler: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    abortHandler = () => reject(abortReason(signal));
    signal.addEventListener("abort", abortHandler, { once: true });
  });
  try {
    return await Promise.race([operation, abortPromise]);
  } finally {
    if (abortHandler) {
      signal.removeEventListener("abort", abortHandler);
    }
  }
}

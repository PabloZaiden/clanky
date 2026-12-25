export const SNAPSHOT_REQUEST_TIMEOUT_MS = 10_000;

export function isAbortError(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "name" in error
    && error.name === "AbortError";
}

export function isTimeoutError(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "name" in error
    && error.name === "TimeoutError";
}

export function isNetworkError(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "name" in error
    && error.name === "NetworkError";
}

/**
 * Return true for transient transport failures (network errors, timeouts, or
 * browser/WebKit suspension aborts) as opposed to explicit caller cancellation
 * or HTTP/application errors.
 */
export function isTransientTransportError(error: unknown, callerSignal?: AbortSignal): boolean {
  if (callerSignal?.aborted && !isTimeoutError(callerSignal.reason)) {
    return false;
  }
  if (isTimeoutError(error) || isTimeoutError(callerSignal?.reason)) {
    return true;
  }
  return error instanceof TypeError || isNetworkError(error) || isAbortError(error);
}

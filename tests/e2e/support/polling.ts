/**
 * Shared bounded polling primitives for asynchronous tests.
 */

import { OPERATION_TIMEOUT_MS } from "./timeouts";

const DEFAULT_POLL_INTERVAL_MS = 20;

export interface PollUntilOptions<T> {
  description: string;
  timeoutMs?: number;
  intervalMs?: number;
  formatLastObserved?: (value: T) => string;
}

/**
 * Poll an asynchronous observation until its predicate succeeds.
 */
export function pollUntil<T, U extends T>(
  probe: (signal: AbortSignal) => T | Promise<T>,
  predicate: (value: T) => value is U,
  options: PollUntilOptions<T>,
): Promise<U>;
export function pollUntil<T>(
  probe: (signal: AbortSignal) => T | Promise<T>,
  predicate: (value: T) => boolean | Promise<boolean>,
  options: PollUntilOptions<T>,
): Promise<T>;
export async function pollUntil<T>(
  probe: (signal: AbortSignal) => T | Promise<T>,
  predicate: (value: T) => boolean | Promise<boolean>,
  options: PollUntilOptions<T>,
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? OPERATION_TIMEOUT_MS;
  const intervalMs = options.intervalMs ?? DEFAULT_POLL_INTERVAL_MS;

  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new RangeError(`Polling timeout must be a finite non-negative number: ${timeoutMs}`);
  }
  if (!Number.isFinite(intervalMs) || intervalMs < 0) {
    throw new RangeError(`Polling interval must be a finite non-negative number: ${intervalMs}`);
  }

  const deadline = performance.now() + timeoutMs;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(controller.signal.reason);
    }, timeoutMs);
  });
  let lastObserved: { value: T } | undefined;
  try {
    while (performance.now() < deadline) {
      const value = await Promise.race([probe(controller.signal), expired]);
      lastObserved = { value };
      if (await Promise.race([predicate(value), expired]) && performance.now() <= deadline) {
        return value;
      }
      const remainingMs = deadline - performance.now();
      if (remainingMs > 0) await Bun.sleep(Math.min(intervalMs, remainingMs));
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    clearTimeout(timer!);
  }

  const formatLastObserved = options.formatLastObserved ?? String;
  const observation = lastObserved ? formatLastObserved(lastObserved.value) : "no completed probe";
  throw new Error(
    `Timed out waiting for ${options.description} within ${timeoutMs}ms. Last observed: ${observation}`,
  );
}

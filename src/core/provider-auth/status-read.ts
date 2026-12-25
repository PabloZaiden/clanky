import { createLogger } from "@pablozaiden/webapp/server";

const log = createLogger("core:provider-auth:status-read");

export async function readProviderAuthStatus<Runtime, Result>(options: {
  timeoutMs: number;
  signal?: AbortSignal;
  open: (signal: AbortSignal) => Promise<Runtime>;
  read: (runtime: Runtime, signal: AbortSignal) => Promise<Result>;
  close: (runtime: Runtime) => Promise<unknown>;
}): Promise<Result> {
  const deadline = new AbortController();
  const timer = setTimeout(() => {
    deadline.abort(new DOMException("Provider authentication status check timed out.", "TimeoutError"));
  }, options.timeoutMs);
  const signal = options.signal
    ? AbortSignal.any([options.signal, deadline.signal])
    : deadline.signal;
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(signal.reason);
  let runtime: Runtime | undefined;
  try {
    signal.throwIfAborted();
    runtime = await options.open(signal);
    signal.throwIfAborted();
    // Some SDK reads cannot take a signal. Stop waiting and close their dedicated runtime.
    signal.addEventListener("abort", onAbort, { once: true });
    return await Promise.race([options.read(runtime, signal), aborted.promise]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    if (runtime !== undefined) {
      try {
        await options.close(runtime);
      } catch (error) {
        log.warn("Provider status runtime cleanup failed", {
          error: error instanceof Error ? error.name : "unexpected_error",
        });
      }
    }
  }
}

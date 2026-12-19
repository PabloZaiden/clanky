/**
 * Owns an authenticated stdio-lifetime OpenCode 2 server and isolated v2 data.
 */

import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { resolveAppDataDir } from "@pablozaiden/webapp/server";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { HarnessError } from "../harness-errors";

export function resolveOpenCodeExecutable(env?: NodeJS.ProcessEnv): string | undefined {
  const pathEnv = env?.["PATH"] ?? process.env["PATH"];
  return Bun.which("opencode2", { PATH: pathEnv })
    ?? Bun.which("opencode", { PATH: pathEnv })
    ?? undefined;
}

export class OpenCodeRuntime {
  private closing?: Promise<void>;
  private locationReady?: Promise<void>;
  private readonly failures = new Set<(error: Error) => void>();

  private constructor(
    readonly directory: string,
    readonly client: OpenCodeClient,
    private readonly process: Bun.Subprocess<"pipe", "pipe", "pipe">,
    private readonly stdout: Promise<void>,
    private readonly stderr: Promise<void>,
    readonly profileDirectory: string,
    private readonly requestAbort: AbortController,
    private synchronousActivation = false,
  ) {}

  static async open(options: {
    directory: string;
    env?: NodeJS.ProcessEnv;
    executable?: string;
    profileDirectory?: string;
    isolateProfile?: boolean;
  }, signal?: AbortSignal): Promise<OpenCodeRuntime> {
    if (signal?.aborted) throw new HarnessError("harness_connection_aborted", "OpenCode startup was cancelled.");
    const executable = options.executable ?? resolveOpenCodeExecutable(options.env);
    if (!executable) throw new HarnessError("harness_runtime_unavailable", "OpenCode 2 CLI is not installed on the execution host.");
    const isolateProfile = options.isolateProfile ?? true;
    const profile = isolateProfile
      ? (options.profileDirectory ?? join(resolveAppDataDir({ envPrefix: "CLANKY", appDirectoryName: ".clanky" }), "native", "opencode2"))
      : (options.profileDirectory ?? "");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...options.env,
      OPENCODE_DISABLE_AUTOUPDATE: "1",
    };
    if (isolateProfile) {
      const data = join(profile, "data");
      const cache = join(profile, "cache");
      const state = join(profile, "state");
      await Promise.all([data, cache, state].map((path) => mkdir(path, { recursive: true, mode: 0o700 })));
      env["XDG_DATA_HOME"] = data;
      env["XDG_CACHE_HOME"] = cache;
      env["XDG_STATE_HOME"] = state;
    }
    const password = crypto.randomUUID();
    env["OPENCODE_SERVER_PASSWORD"] = password;
    const subprocess = Bun.spawn([executable, "serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0", "--log-level", "error"], {
      cwd: options.directory,
      env,
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    const ready = Promise.withResolvers<string>();
    const requestAbort = new AbortController();
    let runtime: OpenCodeRuntime | undefined;
    const stdout = (async () => {
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        for await (const chunk of subprocess.stdout) {
          buffer += decoder.decode(chunk, { stream: true });
          let index: number;
          while ((index = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, index);
            buffer = buffer.slice(index + 1);
            if (line.length > 100_000) throw new HarnessError("harness_event_gap", "OpenCode exceeded its startup frame limit.");
            if (!line.startsWith("{")) continue;
            const frame = z.object({ url: z.string().optional() }).parse(JSON.parse(line));
            if (!frame.url) continue;
            const endpoint = new URL(frame.url);
            if (endpoint.hostname !== "127.0.0.1" || endpoint.protocol !== "http:" || !endpoint.port || endpoint.username || endpoint.password) {
              throw new HarnessError("harness_event_gap", "OpenCode published an unexpected native endpoint.");
            }
            ready.resolve(frame.url);
          }
          if (buffer.length > 100_000) throw new HarnessError("harness_event_gap", "OpenCode exceeded its startup frame limit.");
        }
        if (!runtime?.closing) throw new HarnessError("harness_transport_closed", "OpenCode exited unexpectedly.");
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        ready.reject(failure);
        if (runtime && !runtime.closing) for (const listener of runtime.failures) listener(failure);
      }
    })();
    const stderr = (async () => {
      try { for await (const _chunk of subprocess.stderr) {} } catch (error) {
        const failure = new HarnessError("harness_transport_closed", "OpenCode stderr observation failed.", { cause: error });
        ready.reject(failure);
        if (runtime && !runtime.closing) for (const listener of runtime.failures) listener(failure);
      }
    })();
    const startupAbort = new AbortController();
    const failStartup = (error: Error): void => {
      startupAbort.abort(error);
      ready.reject(error);
    };
    const onAbort = (): void => failStartup(new HarnessError("harness_connection_aborted", "OpenCode startup was cancelled."));
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    const timeout = setTimeout(() => failStartup(new HarnessError("harness_request_failed", "OpenCode startup timed out.")), 30_000);
    try {
      const baseUrl = await ready.promise;
      runtime = new OpenCodeRuntime(options.directory, OpenCode.make({
        baseUrl, headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` },
        fetch: createNativeFetch(requestAbort.signal),
      }), subprocess, stdout, stderr, profile, requestAbort);
      const info = await runtime.client.server.info({ signal: startupAbort.signal });
      runtime.synchronousActivation = isSynchronousOpenCodeVersion(info.version);
      if (signal?.aborted) throw new HarnessError("harness_connection_aborted", "OpenCode startup was cancelled.");
      return runtime;
    } catch (error) {
      if (!runtime) {
        subprocess.stdin.end();
        subprocess.kill("SIGTERM");
        const force = setTimeout(() => subprocess.kill("SIGKILL"), 10_000);
        try { await subprocess.exited; } finally { clearTimeout(force); }
        await Promise.all([stdout, stderr]);
      } else {
        try { await runtime.close(); } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], "OpenCode startup and teardown failed.");
        }
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  isOpen(): boolean { return !this.closing && this.process.exitCode === null; }
  onFailure(listener: (error: Error) => void): () => void {
    this.failures.add(listener);
    return () => this.failures.delete(listener);
  }
  ensureLocationReady(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new HarnessError("harness_connection_aborted", "OpenCode location readiness was cancelled."));
    }
    if (!this.isOpen()) {
      return Promise.reject(new HarnessError("harness_transport_closed", "Native OpenCode is disconnected."));
    }
    this.locationReady ??= this.waitForLocationReady().catch((error: unknown) => {
      this.locationReady = undefined;
      throw error;
    });
    if (!signal) return this.locationReady;
    return raceWithSignal(
      this.locationReady,
      signal,
      () => new HarnessError("harness_connection_aborted", "OpenCode location readiness was cancelled."),
    );
  }
  close(): Promise<void> {
    this.closing ??= (async () => {
      this.requestAbort.abort(new HarnessError("harness_transport_closed", "The owned native runtime is closing."));
      this.process.stdin.end();
      const terminate = setTimeout(() => this.process.kill("SIGTERM"), 5_000);
      const force = setTimeout(() => this.process.kill("SIGKILL"), 10_000);
      try { await this.process.exited; } finally { clearTimeout(terminate); clearTimeout(force); }
      await Promise.all([this.stdout, this.stderr]);
      this.failures.clear();
    })();
    return this.closing;
  }

  private async waitForLocationReady(): Promise<void> {
    const location = { directory: this.directory };
    const subscriptionAbort = new AbortController();
    const subscribed = Promise.withResolvers<void>();
    const hydrated = Promise.withResolvers<void>();
    void subscribed.promise.catch(() => {});
    void hydrated.promise.catch(() => {});
    const rejectPending = (failure: Error): void => {
      subscribed.reject(failure);
      hydrated.reject(failure);
    };
    const timeout = setTimeout(() => {
      const failure = new HarnessError("harness_request_failed", "OpenCode location activation timed out.");
      rejectPending(failure);
      subscriptionAbort.abort(failure);
    }, 30_000);

    const observing = (async () => {
      try {
        for await (const event of this.client.event.subscribe({ signal: subscriptionAbort.signal })) {
          subscribed.resolve();
          if (event.type === "plugin.updated") {
            hydrated.resolve();
            return;
          }
        }
        if (this.requestAbort.signal.aborted) {
          const reason = this.requestAbort.signal.reason;
          rejectPending(reason instanceof Error
            ? reason
            : new HarnessError("harness_transport_closed", "The owned native runtime is closing."));
          return;
        }
        if (subscriptionAbort.signal.aborted) {
          const reason = subscriptionAbort.signal.reason;
          rejectPending(reason instanceof Error
            ? reason
            : new HarnessError("harness_request_failed", "OpenCode location activation aborted."));
          return;
        }
        rejectPending(new HarnessError("harness_event_gap", "OpenCode event stream ended before location activation completed."));
      } catch (error) {
        if (this.requestAbort.signal.aborted) {
          const reason = this.requestAbort.signal.reason;
          rejectPending(reason instanceof Error
            ? reason
            : new HarnessError("harness_transport_closed", "The owned native runtime is closing.", { cause: error }));
          return;
        }
        if (subscriptionAbort.signal.aborted) {
          const reason = subscriptionAbort.signal.reason;
          rejectPending(reason instanceof Error
            ? reason
            : new HarnessError("harness_request_failed", "OpenCode location activation aborted.", { cause: error }));
          return;
        }
        rejectPending(new HarnessError("harness_event_gap", "OpenCode event stream failed during location activation.", { cause: error }));
      }
    })();

    try {
      await subscribed.promise;
      const [integrations, plugins] = await Promise.all([
        this.client.integration.list({ location }),
        this.client.plugin.list({ location }),
      ]);
      // OpenCode >= 2.6 commits plugins only after async setup completes; keep the integration-only
      // fast path restricted to older synchronous runtimes.
      if (plugins.data.length > 0 || (this.synchronousActivation && integrations.data.length > 0)) {
        return;
      }
      await hydrated.promise;
    } finally {
      clearTimeout(timeout);
      subscriptionAbort.abort();
      await observing;
    }
  }

}

function isSynchronousOpenCodeVersion(version: string | undefined): boolean {
  if (!version) return false;
  const match = /^v?(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return false;
  const major = Number.parseInt(match[1]!, 10);
  const minor = Number.parseInt(match[2]!, 10);
  return major < 2 || (major === 2 && minor < 6);
}

function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  createAbortError: () => Error,
): Promise<T> {
  if (signal.aborted) return Promise.reject(createAbortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(createAbortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function createNativeFetch(lifetime: AbortSignal): typeof fetch {
  return Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const deadline = new AbortController();
    const signals = [lifetime, deadline.signal];
    if (input instanceof Request) signals.push(input.signal);
    if (init?.signal) signals.push(init.signal);
    const timer = setTimeout(() => deadline.abort(new HarnessError("harness_request_failed", "The native request timed out.")), 30_000);
    try {
      const response = await fetch(input, { ...init, signal: AbortSignal.any(signals) });
      if (response.headers.get("content-type")?.startsWith("text/event-stream")) return response;
      const body = await response.arrayBuffer();
      return new Response([204, 205, 304].includes(response.status) ? null : body, {
        status: response.status, statusText: response.statusText, headers: response.headers,
      });
    } finally { clearTimeout(timer); }
  }, { preconnect: fetch.preconnect });
}

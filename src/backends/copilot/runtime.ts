/**
 * Owns one attached Copilot SDK runtime and its deterministic shutdown.
 */

import {
  CopilotClient,
  RuntimeConnection,
  type GetStatusResponse,
} from "@microsoft/copilot-sdk";
import { createLogger } from "@pablozaiden/webapp/server";
import { HarnessError } from "../harness-errors";

const log = createLogger("backend:copilot:runtime");
const COPILOT_GRACEFUL_STOP_TIMEOUT_MS = 10_000;

async function stopCopilotClient(
  client: CopilotClient,
  options?: { force?: boolean },
): Promise<void> {
  if (options?.force) {
    await client.forceStop();
    return;
  }
  const graceful = client.stop();
  void graceful.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopErrors: Error[] | undefined;
  let timedOut = false;
  try {
    const outcome = await Promise.race([
      graceful.then((errors) => ({ kind: "stopped" as const, errors })),
      new Promise<{ kind: "timeout" }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: "timeout" }), COPILOT_GRACEFUL_STOP_TIMEOUT_MS);
      }),
    ]);
    if (outcome.kind === "timeout") {
      timedOut = true;
    } else {
      stopErrors = outcome.errors;
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (!timedOut && (!stopErrors || stopErrors.length === 0)) {
    return;
  }
  log.warn("Escalating Copilot runtime shutdown to forceStop", {
    timedOut,
    errorCount: stopErrors?.length ?? 0,
    ...(stopErrors?.length ? { errors: stopErrors.map((error) => error.message) } : {}),
  });
  await client.forceStop();
}

export interface CopilotRuntimeOptions {
  directory: string;
  executable?: string;
  args?: readonly string[];
  env?: NodeJS.ProcessEnv;
}

export class CopilotRuntime {
  private disposal?: Promise<void>;

  private constructor(
    readonly client: CopilotClient,
    readonly directory: string,
    readonly status: GetStatusResponse,
  ) {}

  static async open(options: CopilotRuntimeOptions, signal?: AbortSignal): Promise<CopilotRuntime> {
    if (!options.directory.trim()) {
      throw new HarnessError("harness_request_failed", "Copilot runtime requires an execution-host directory.");
    }
    if (options.executable !== undefined && !options.executable.trim()) {
      throw new HarnessError("harness_runtime_unavailable", "Copilot runtime executable is empty.");
    }
    const executable = options.executable ?? Bun.which("copilot", {
      PATH: options.env?.["PATH"] ?? process.env["PATH"],
      cwd: options.directory,
    });
    if (!executable) {
      throw new HarnessError("harness_runtime_unavailable", "Copilot CLI is not installed on the execution host.");
    }
    const environment: Record<string, string> = {};
    for (const [key, value] of Object.entries({ ...process.env, ...options.env })) {
      if (value !== undefined) environment[key] = value;
    }
    const client = new CopilotClient({
      mode: "coding-agent",
      runtime: RuntimeConnection.forSpawnedStdio({
        path: executable,
        args: options.args,
        env: environment,
        workingDirectory: options.directory,
      }),
      observability: { logLevel: "error" },
    });
    const aborted = Promise.withResolvers<never>();
    const onAbort = (): void => {
      aborted.reject(new HarnessError("harness_connection_aborted", "Copilot runtime startup was cancelled."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const startup = async (): Promise<GetStatusResponse> => {
      if (signal?.aborted) {
        throw new HarnessError("harness_connection_aborted", "Copilot runtime startup was cancelled.");
      }
      await client.start();
      const [authResult, statusResult] = await Promise.allSettled([
        client.getAuthStatus(),
        client.getStatus(),
      ]);
      if (authResult.status === "rejected") {
        throw authResult.reason;
      }
      if (!authResult.value.isAuthenticated) {
        throw new HarnessError("harness_authentication_required", "Copilot CLI requires authentication.", {
          details: { provider: "copilot", adapter: "copilot" },
        });
      }
      if (statusResult.status === "rejected") {
        throw statusResult.reason;
      }
      return statusResult.value;
    };
    try {
      const status = await Promise.race([startup(), aborted.promise]);
      if (signal?.aborted) {
        throw new HarnessError("harness_connection_aborted", "Copilot runtime startup was cancelled.");
      }
      return new CopilotRuntime(client, options.directory, status);
    } catch (error) {
      try {
        await stopCopilotClient(client, { force: signal?.aborted === true });
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Copilot startup and runtime cleanup failed.");
      }
      if (error instanceof HarnessError) throw error;
      throw new HarnessError("harness_request_failed", "Copilot runtime startup failed.", { cause: error });
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  isOpen(): boolean {
    return this.disposal === undefined;
  }

  close(options?: { force?: boolean }): Promise<void> {
    this.disposal ??= stopCopilotClient(this.client, options);
    return this.disposal;
  }
}

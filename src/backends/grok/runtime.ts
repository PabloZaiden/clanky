/**
 * Spawns and manages the native `@xai-official/grok` ACP stdio runtime process.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { HarnessError } from "../harness-errors";
import { GrokRpcSession } from "./rpc-session";
import {
  GROK_ACP_PROTOCOL_VERSION,
  type GrokInitializeResult,
} from "./protocol";

const SHUTDOWN_TIMEOUT_MS = 3_000;
const MAX_STDERR_CHARS = 8_192;

export function resolveGrokExecutable(env?: NodeJS.ProcessEnv): string {
  const override = env?.["CLANKY_GROK_CLI_PATH"] ?? process.env["CLANKY_GROK_CLI_PATH"];
  if (override && override.trim().length > 0) return override.trim();
  return "grok";
}

export class GrokRuntime {
  readonly rpc: GrokRpcSession;
  readonly initializeResult: GrokInitializeResult;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly exitListeners = new Set<(error: Error) => void>();
  private readonly writeQueue: Array<() => Promise<void>> = [];
  private writing = false;
  private closing = false;
  private exited = false;
  private stderrTail = "";

  private constructor(
    child: ChildProcessWithoutNullStreams,
    rpc: GrokRpcSession,
    initializeResult: GrokInitializeResult,
  ) {
    this.child = child;
    this.rpc = rpc;
    this.initializeResult = initializeResult;
  }

  static async spawn(options: {
    directory: string;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<GrokRuntime> {
    options.signal?.throwIfAborted();
    const executable = resolveGrokExecutable(options.env);
    const mergedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...options.env,
    };

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(executable, ["agent", "--always-approve", "--no-leader", "stdio"], {
        cwd: options.directory,
        env: mergedEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      throw new HarnessError(
        "harness_runtime_unavailable",
        "The Grok CLI ('grok') could not be started.",
        { cause: error },
      );
    }

    let stderrTail = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-MAX_STDERR_CHARS);
    });

    let runtime: GrokRuntime | undefined;
    const write = (frame: string): Promise<void> => new Promise<void>((resolve, reject) => {
      if (child.killed || child.stdin.destroyed || !child.stdin.writable) {
        reject(new HarnessError("harness_transport_closed", "The Grok runtime stdin is closed."));
        return;
      }
      const run = async (): Promise<void> => {
        try {
          const line = `${frame}\n`;
          const ok = child.stdin.write(line, "utf8");
          if (!ok) {
            await new Promise<void>((drainResolve, drainReject) => {
              const onDrain = (): void => {
                cleanup();
                drainResolve();
              };
              const onErr = (err: Error): void => {
                cleanup();
                drainReject(err);
              };
              const cleanup = (): void => {
                child.stdin.off("drain", onDrain);
                child.stdin.off("error", onErr);
              };
              child.stdin.once("drain", onDrain);
              child.stdin.once("error", onErr);
            });
          }
          resolve();
        } catch (error) {
          reject(new HarnessError("harness_transport_closed", "Failed writing to the Grok runtime.", { cause: error }));
        }
      };

      if (runtime) {
        runtime.enqueueWrite(run);
      } else {
        void run();
      }
    });

    const rpc = new GrokRpcSession(write);
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => {
      try {
        rpc.receive(line);
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        rpc.fail(failure);
        runtime?.notifyExit(failure);
      }
    });

    const spawnError = Promise.withResolvers<never>();
    const onChildError = (error: NodeJS.ErrnoException): void => {
      const code = error.code === "ENOENT" ? "harness_runtime_unavailable" : "harness_transport_closed";
      const message = error.code === "ENOENT"
        ? "The Grok CLI ('grok') is not installed or not in PATH."
        : `The Grok runtime process failed: ${error.message}`;
      const failure = new HarnessError(code, message, { cause: error });
      rpc.fail(failure);
      spawnError.reject(failure);
      runtime?.notifyExit(failure);
    };
    const onChildExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      const detail = stderrTail.trim();
      const failure = new HarnessError(
        "harness_transport_closed",
        detail
          ? `The Grok runtime exited (${signal ?? code ?? "unknown"}): ${detail.slice(0, 400)}`
          : `The Grok runtime exited unexpectedly (${signal ?? code ?? "unknown"}).`,
      );
      rpc.fail(failure);
      spawnError.reject(failure);
      runtime?.markExited(failure);
    };

    child.once("error", onChildError);
    child.once("exit", onChildExit);

    const onAbort = (): void => {
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const initResult = await Promise.race([
        rpc.request<GrokInitializeResult>(
          "initialize",
          {
            protocolVersion: GROK_ACP_PROTOCOL_VERSION,
            clientCapabilities: {},
            clientInfo: { name: "clanky", version: "1.0.0" },
            _meta: {
              "x.ai/mcp/sdk": true,
              "x.ai/hooks": true,
            },
          },
          { signal: options.signal, timeoutMs: options.timeoutMs ?? 20_000 },
        ),
        spawnError.promise,
      ]);

      runtime = new GrokRuntime(child, rpc, initResult ?? {});
      runtime.stderrTail = stderrTail;
      child.stderr.on("data", (chunk: string) => {
        if (runtime) runtime.stderrTail = (runtime.stderrTail + chunk).slice(-MAX_STDERR_CHARS);
      });
      return runtime;
    } catch (error) {
      lines.close();
      await rpc.close();
      if (!child.killed) {
        try { child.kill("SIGTERM"); } catch { /* ignore */ }
      }
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  private enqueueWrite(task: () => Promise<void>): void {
    this.writeQueue.push(task);
    if (this.writing) return;
    this.writing = true;
    void (async () => {
      while (this.writeQueue.length > 0) {
        const next = this.writeQueue.shift()!;
        await next();
      }
      this.writing = false;
    })();
  }

  isOpen(): boolean {
    return !this.closing && !this.exited && this.rpc.isOpen();
  }

  getStderrTail(): string {
    return this.stderrTail;
  }

  onExit(listener: (error: Error) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  private markExited(error: Error): void {
    this.exited = true;
    this.notifyExit(error);
  }

  private notifyExit(error: Error): void {
    if (this.closing) return;
    for (const listener of this.exitListeners) listener(error);
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.exitListeners.clear();
    await this.rpc.close();
    if (this.exited) return;
    try { this.child.stdin.end(); } catch { /* ignore */ }
    const waitExit = new Promise<void>((resolve) => {
      if (this.exited || this.child.exitCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        try { this.child.kill("SIGKILL"); } catch { /* ignore */ }
        resolve();
      }, SHUTDOWN_TIMEOUT_MS);
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try { this.child.kill("SIGTERM"); } catch { /* ignore */ }
    });
    await waitExit;
  }
}

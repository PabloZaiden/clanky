/**
 * Process primitives for black-box E2E scenarios.
 */

import { randomInt } from "node:crypto";
import { createServer, type AddressInfo } from "node:net";
import {
  LIFECYCLE_TIMEOUT_MS,
  OPERATION_TIMEOUT_MS,
  operationSignal,
} from "./timeouts";

const SHUTDOWN_TIMEOUT_MS = 3_000;
const POLL_INTERVAL_MS = 20;
// Stay below the Linux (32768-60999) and macOS/Windows (49152-65535) ephemeral ranges.
const DEFAULT_PORT_RANGE_START = 16_000;
const DEFAULT_PORT_RANGE_END = 31_999;

let portCursorRangeKey: string | undefined;
let portCursorOffset = 0;
let portAllocationQueue: Promise<void> = Promise.resolve();

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface ManagedProcess {
  child: Bun.Subprocess;
  command: readonly string[];
  stdoutPath: string;
  stderrPath: string;
  untrack?: () => void;
}

interface TrackedSubprocess {
  child: Bun.Subprocess;
  group: boolean;
}

const trackedSubprocesses = new Set<TrackedSubprocess>();
let lifecycleHooksInstalled = false;

const TERMINATION_SIGNALS: readonly NodeJS.Signals[] = process.platform === "win32"
  ? ["SIGINT", "SIGTERM"]
  : ["SIGINT", "SIGTERM", "SIGHUP"];

function killTrackedSubprocess(entry: TrackedSubprocess): void {
  const running = entry.child.exitCode === null && entry.child.signalCode === null;
  if (!running && !entry.group) {
    return;
  }
  try {
    if (entry.group && process.platform !== "win32") {
      globalThis.process.kill(-entry.child.pid, "SIGKILL");
    } else if (running) {
      entry.child.kill("SIGKILL");
    }
  } catch (error) {
    if (!isMissingProcess(error) && running) {
      try {
        entry.child.kill("SIGKILL");
      } catch {
        // Best-effort cleanup during shutdown.
      }
    }
  }
}

function cleanupTrackedSubprocesses(): void {
  for (const entry of trackedSubprocesses) {
    killTrackedSubprocess(entry);
  }
  trackedSubprocesses.clear();
}

function installLifecycleHooks(): void {
  if (lifecycleHooksInstalled) {
    return;
  }
  lifecycleHooksInstalled = true;
  globalThis.process.on("exit", cleanupTrackedSubprocesses);
  for (const signal of TERMINATION_SIGNALS) {
    const handler = (): void => {
      cleanupTrackedSubprocesses();
      globalThis.process.off(signal, handler);
      try {
        globalThis.process.kill(globalThis.process.pid, signal);
      } catch {
        const code = signal === "SIGHUP" ? 1 : signal === "SIGINT" ? 2 : 15;
        globalThis.process.exit(128 + code);
      }
    };
    globalThis.process.on(signal, handler);
  }
}

export function trackSubprocess(
  child: Bun.Subprocess,
  options: { group?: boolean } = {},
): () => void {
  installLifecycleHooks();
  const entry: TrackedSubprocess = {
    child,
    group: options.group ?? false,
  };
  trackedSubprocesses.add(entry);
  const untrack = (): void => {
    trackedSubprocesses.delete(entry);
  };
  if (!entry.group) {
    void child.exited.then(untrack, untrack);
  }
  return untrack;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  const code = (error as { code?: unknown })["code"];
  return typeof code === "string" ? code : undefined;
}

function isMissingProcess(error: unknown): boolean {
  return errorCode(error) === "ESRCH";
}

export function currentEnvironment(overrides: Record<string, string | undefined> = {}): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !name.startsWith("CLANKY_WORKER_") && !name.startsWith("CLANKY_E2E_")) {
      environment[name] = value;
    }
  }
  if (overrides["HOME"]) {
    const home = overrides["HOME"];
    environment["XDG_CONFIG_HOME"] = `${home}/.config`;
    environment["XDG_DATA_HOME"] = `${home}/.local/share`;
    environment["XDG_CACHE_HOME"] = `${home}/.cache`;
    environment["XDG_STATE_HOME"] = `${home}/.local/state`;
  }
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete environment[name];
    } else {
      environment[name] = value;
    }
  }
  return environment;
}

function resolvePortRange(): { start: number; end: number } {
  const configured = process.env["CLANKY_E2E_PORT_RANGE"]?.trim();
  const match = configured ? /^(\d+)-(\d+)$/.exec(configured) : null;
  if (match) {
    const start = Number.parseInt(match[1]!, 10);
    const end = Number.parseInt(match[2]!, 10);
    if (Number.isInteger(start) && Number.isInteger(end) && start >= 1024 && start <= end && end <= 65_535) {
      return { start, end };
    }
  }
  return { start: DEFAULT_PORT_RANGE_START, end: DEFAULT_PORT_RANGE_END };
}

async function tryBindLoopbackPort(port: number): Promise<number | null> {
  const server = createServer();
  const listening = await new Promise<boolean>((resolvePromise, reject) => {
    const onError = (error: Error): void => {
      const code = errorCode(error);
      if (port !== 0 && (code === "EADDRINUSE" || code === "EACCES")) {
        resolvePromise(false);
        return;
      }
      reject(error);
    };
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", onError);
      resolvePromise(true);
    });
  });
  if (!listening) {
    return null;
  }
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("Unable to determine a free loopback port");
  }
  const boundPort = (address as AddressInfo).port;
  await new Promise<void>((resolvePromise, reject) => {
    server.close((error) => error ? reject(error) : resolvePromise());
  });
  return boundPort;
}

async function allocateFreeLoopbackPort(): Promise<number> {
  const { start, end } = resolvePortRange();
  const span = end - start + 1;
  const rangeKey = `${String(start)}-${String(end)}`;
  if (portCursorRangeKey !== rangeKey) {
    portCursorRangeKey = rangeKey;
    portCursorOffset = span > 1 ? randomInt(0, span) : 0;
  }
  for (let attempt = 0; attempt < span; attempt += 1) {
    const candidate = start + ((portCursorOffset + attempt) % span);
    const bound = await tryBindLoopbackPort(candidate);
    if (bound !== null) {
      portCursorOffset = (portCursorOffset + attempt + 1) % span;
      return bound;
    }
  }
  const fallback = await tryBindLoopbackPort(0);
  if (fallback === null) {
    throw new Error("Unable to determine a free loopback port");
  }
  return fallback;
}

export function findFreeLoopbackPort(): Promise<number> {
  const result = portAllocationQueue.then(() => allocateFreeLoopbackPort());
  portAllocationQueue = result.then(() => undefined, () => undefined);
  return result;
}

export function startManagedProcess(
  command: readonly string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    stdoutPath: string;
    stderrPath: string;
  },
): ManagedProcess {
  const child = Bun.spawn({
    cmd: [...command],
    cwd: options.cwd,
    env: options.env,
    stdin: "ignore",
    stdout: Bun.file(options.stdoutPath),
    stderr: Bun.file(options.stderrPath),
    detached: true,
  });
  const untrack = trackSubprocess(child, { group: true });
  return {
    child,
    command,
    stdoutPath: options.stdoutPath,
    stderrPath: options.stderrPath,
    untrack,
  };
}

export async function waitForExit(child: Bun.Subprocess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null) {
    return true;
  }
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      child.exited.then(() => true),
      new Promise<boolean>((resolvePromise) => {
        timeout = setTimeout(() => resolvePromise(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
}

function signalManagedProcess(process: ManagedProcess, signal: NodeJS.Signals, group = true): void {
  try {
    if (group) {
      globalThis.process.kill(-process.child.pid, signal);
    } else {
      process.child.kill(signal);
    }
  } catch (error) {
    if (!isMissingProcess(error)) {
      throw new Error(`Unable to send ${signal} to process ${String(process.child.pid)}`, { cause: error });
    }
  }
}

export async function stopManagedProcess(process: ManagedProcess): Promise<void> {
  // Let the application own provider teardown before cleaning up its process group.
  if (process.child.exitCode === null) {
    signalManagedProcess(process, "SIGTERM", false);
    await waitForExit(process.child, SHUTDOWN_TIMEOUT_MS);
  }
  signalManagedProcess(process, "SIGKILL");
  if (!(await waitForExit(process.child, SHUTDOWN_TIMEOUT_MS))) {
    throw new Error(`Process ${String(process.child.pid)} did not exit after SIGKILL`);
  }
  process.untrack?.();
}

export async function readProcessDiagnostics(process: ManagedProcess): Promise<string> {
  const sections: string[] = [
    `command: ${process.command.join(" ")}`,
    `exit code: ${String(process.child.exitCode)}`,
  ];
  for (const [label, path] of [["stdout", process.stdoutPath], ["stderr", process.stderrPath]] as const) {
    const file = Bun.file(path);
    if (await file.exists()) {
      const contents = (await file.text()).trim();
      if (contents.length > 0) {
        sections.push(`${label}:\n${contents}`);
      }
    }
  }
  return sections.join("\n");
}

export async function runCommand(
  command: readonly string[],
  options: {
    cwd: string;
    env?: Record<string, string>;
    timeoutMs?: number;
  },
): Promise<CommandResult> {
  const timeoutMs = options.timeoutMs ?? OPERATION_TIMEOUT_MS;
  const controller = new AbortController();
  const child = Bun.spawn({
    cmd: [...command],
    cwd: options.cwd,
    env: options.env ?? currentEnvironment(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    signal: controller.signal,
    killSignal: "SIGKILL",
  });
  const timer = setTimeout(() => {
    controller.abort(
      new Error(
        `Command timed out after ${String(timeoutMs)}ms: ${command.join(" ")}`,
      ),
    );
  }, timeoutMs);
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (controller.signal.aborted) throw controller.signal.reason;
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

export async function requireCommand(
  command: readonly string[],
  options: {
    cwd: string;
    env?: Record<string, string>;
    timeoutMs?: number;
  },
): Promise<CommandResult> {
  const result = await runCommand(command, options);
  if (result.exitCode !== 0) {
    throw new Error(
      `Command failed (${String(result.exitCode)}): ${command.join(" ")}\n${result.stderr.trim()}`,
    );
  }
  return result;
}

export async function waitForHttp(
  url: string,
  process: ManagedProcess,
): Promise<void> {
  const deadline = Date.now() + LIFECYCLE_TIMEOUT_MS;
  let lastFailure = "no request attempted";
  const endpoint = `GET ${new URL(url).pathname}`;
  while (Date.now() < deadline) {
    if (process.child.exitCode !== null) {
      throw new Error(`Process exited during startup\n${await readProcessDiagnostics(process)}`);
    }
    try {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const response = await fetch(url, { signal: operationSignal(undefined, Math.min(remaining, OPERATION_TIMEOUT_MS)) });
      await response.body?.cancel();
      if (response.ok) {
        return;
      }
      lastFailure = `HTTP ${String(response.status)}`;
    } catch (error) {
      lastFailure = String(error);
    }
    const remaining = deadline - Date.now();
    if (remaining > 0) await Bun.sleep(Math.min(POLL_INTERVAL_MS, remaining));
  }
  throw new Error(
    `Timed out waiting for ${endpoint}: ${lastFailure}\n${await readProcessDiagnostics(process)}`,
  );
}

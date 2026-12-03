/**
 * Native Bun PTY connection used for local and Mesh-peer terminals.
 */

import {
  resolveCommandExecutorDirectory,
  type CommandExecutor,
} from "../command-executor";
import { buildShellBootstrapCommand } from "./shell-bootstrap";
import { DEFAULT_TERM } from "./terminal-env";
import {
  DEFAULT_SESSION_READY_TIMEOUT_MS,
  SESSION_READY_POLL_INTERVAL_MS,
} from "./constants";
import type {
  InteractiveTerminalCallbacks,
  InteractiveTerminalConnection,
} from "./interactive-terminal-connection";
import { TerminalOutput } from "./terminal-output";
import { DomainError } from "../../domain/domain-error";
import { createLogger } from "@pablozaiden/webapp/server";
import {
  SubprocessTreeTerminationError,
  terminateSubprocessTree,
} from "../subprocess-termination";
import {
  buildLocalTerminalEnvironment,
  type LocalTerminalSpawnConfig,
} from "./local-terminal-runtime";

const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
const RETAINED_PROCESS_TERMINATION_RETRY_MS = 5_000;
const RETAINED_PROCESS_TERMINATION_MAX_ATTEMPTS = 5;
const MAX_QUARANTINED_TERMINALS = 8;
const log = createLogger("core:terminal:local");
const quarantinedTerminals: Bun.Terminal[] = [];

function quarantineTerminal(
  terminal: Bun.Terminal | null,
): void {
  if (!terminal) {
    return;
  }
  quarantinedTerminals.push(terminal);
  if (quarantinedTerminals.length > MAX_QUARANTINED_TERMINALS) {
    quarantinedTerminals.shift();
  }
}

export interface LocalTerminalConnectionConfig {
  sessionId: string;
  directory: string;
  executor: CommandExecutor;
  environment?: Record<string, string>;
  callbacks: InteractiveTerminalCallbacks;
  readyTimeoutMs?: number;
}

function quoteShell(value: string): string {
  return `'${value.replace(/'/g, `'\"'\"'`)}'`;
}

function buildDirectTtyFilePath(sessionId: string): string {
  return `/tmp/clanky-terminal-${sessionId}.tty`;
}

function buildDirectShellCommand(
  config: LocalTerminalConnectionConfig,
  executionDirectory: string,
): string {
  const ttyFile = quoteShell(buildDirectTtyFilePath(config.sessionId));
  return [
    `tty_file=${ttyFile}`,
    "tty_path=$(tty);",
    "if [ -z \"$tty_path\" ] || [ \"$tty_path\" = \"not a tty\" ]; then",
    "echo 'Failed to determine terminal tty.' >&2;",
    "exit 1;",
    "fi;",
    "printf '%s\\n' \"$tty_path\" > \"$tty_file\";",
    "trap 'rm -f \"$tty_file\"' EXIT HUP INT TERM;",
    buildShellBootstrapCommand(executionDirectory),
  ].join(" ");
}

function buildDirectReadyCommand(sessionId: string): string {
  const ttyFile = quoteShell(buildDirectTtyFilePath(sessionId));
  return [
    `tty_file=${ttyFile}`,
    "test -r \"$tty_file\"",
    "tty_path=$(cat \"$tty_file\" 2>/dev/null || true)",
    "test -n \"$tty_path\"",
  ].join("\n");
}

function normalizeSize(value: number, minimum: number): number {
  return Math.max(minimum, Math.floor(value));
}

export class LocalTerminalConnection implements InteractiveTerminalConnection {
  private terminal: Bun.Terminal | null = null;
  private process: Bun.Subprocess | null = null;
  private connectPromise: Promise<void> | null = null;
  private disposePromise: Promise<void> | null = null;
  private disposed = false;
  private ready = false;
  private output: TerminalOutput;
  private clientTtyCleanupDone = false;
  private retainedProcess: Bun.Subprocess | null = null;
  private retainedProcessRetryTimer?: ReturnType<typeof setInterval>;
  private retainedProcessTermination: Promise<void> | null = null;
  private retainedProcessTerminationAttempts = 0;
  private processTreeCleanupInProgress: Bun.Subprocess | null = null;
  private processTreeCleanupFailure: Bun.Subprocess | null = null;
  private processTreeCleanupError: unknown | null = null;

  constructor(private readonly config: LocalTerminalConnectionConfig) {
    this.output = new TerminalOutput(config.callbacks);
  }

  async connect(): Promise<void> {
    this.assertNotDisposed();
    if (this.ready && this.process?.exitCode === null) {
      return;
    }
    if (this.connectPromise) {
      return await this.connectPromise;
    }
    const pending = this.connectInternal();
    this.connectPromise = pending;
    try {
      return await pending;
    } finally {
      if (this.connectPromise === pending) {
        this.connectPromise = null;
      }
    }
  }

  private async connectInternal(): Promise<void> {
    if (this.disposed) {
      throw new DomainError("terminal_connection_closed", "The terminal connection is closed.");
    }
    const executionDirectory = await resolveCommandExecutorDirectory(
      this.config.executor,
      this.config.directory,
    );
    if (!await this.config.executor.directoryExists(executionDirectory)) {
      throw new DomainError(
        "terminal_directory_unavailable",
        "The terminal working directory does not exist on the execution host.",
        { details: { directory: this.config.directory } },
      );
    }
    await this.connectPty(executionDirectory);
  }

  private async connectPty(executionDirectory: string): Promise<void> {
    this.assertNotDisposed();
    const environment = buildLocalTerminalEnvironment(this.config.environment);
    const spawnConfig = this.buildSpawnConfig(
      executionDirectory,
      environment,
    );
    let processHandle: Bun.Subprocess;
    try {
      processHandle = Bun.spawn([
        spawnConfig.command,
        ...spawnConfig.args,
      ], {
        cwd: spawnConfig.cwd,
        env: spawnConfig.env,
        // Inline options give the child a controlling TTY and foreground job control.
        terminal: {
          cols: 80,
          rows: 24,
          name: DEFAULT_TERM,
          data: (_terminal, data) => {
            if (!this.disposed) this.output.write(data);
          },
        },
      });
    } catch (error) {
      throw new DomainError(
        "terminal_process_spawn_failed",
        "Failed to start the terminal process.",
        { cause: error },
      );
    }
    this.process = processHandle;
    const terminal = processHandle.terminal;
    this.terminal = terminal ?? null;
    if (!terminal) {
      throw new DomainError("terminal_process_spawn_failed", "The terminal process has no PTY.");
    }
    void processHandle.exited.then((exitCode) => {
      this.handleProcessExit(processHandle, exitCode);
    }).catch((error: Error) => {
      if (!this.disposed) {
        this.config.callbacks.onError?.(error);
      }
    });

    try {
      await this.waitUntilReady(processHandle, executionDirectory);
      this.assertNotDisposed();
      this.ready = true;
    } catch (error) {
      this.ready = false;
      if (processHandle.exitCode === null) {
        try {
          await this.terminateProcess(processHandle);
        } catch (terminationError) {
          this.disposed = true;
          this.watchRetainedProcess(processHandle);
          log.error("Failed to terminate terminal process after startup failure", {
            sessionId: this.config.sessionId,
            pid: processHandle.pid,
            error: String(terminationError),
          });
        }
      }
      throw error;
    }
  }

  sendInput(data: string): void {
    if (!this.ready || !this.terminal || this.terminal.closed) {
      throw new DomainError("terminal_connection_unavailable", "The terminal connection is not writable.");
    }
    this.terminal.write(data);
  }

  async resize(cols: number, rows: number): Promise<void> {
    if (!this.ready || !this.terminal || this.terminal.closed) {
      throw new DomainError("terminal_connection_unavailable", "The terminal connection is not connected.");
    }
    this.terminal.resize(normalizeSize(cols, 2), normalizeSize(rows, 1));
  }

  async dispose(): Promise<void> {
    if (this.disposePromise) {
      return await this.disposePromise;
    }
    const pending = this.disposeInternal();
    this.disposePromise = pending;
    try {
      await pending;
    } finally {
      if (this.disposePromise === pending) {
        this.disposePromise = null;
      }
    }
  }

  private async disposeInternal(): Promise<void> {
    this.disposed = true;
    this.ready = false;
    const processHandle = this.process;
    const cleanupErrors: unknown[] = [];
    if (
      processHandle
      && this.retainedProcess === processHandle
      && this.retainedProcessTermination
    ) {
      await this.retainedProcessTermination;
    }
    if (
      processHandle
      && (
        processHandle.exitCode === null
        || this.processTreeCleanupFailure === processHandle
      )
    ) {
      try {
        await this.terminateProcess(processHandle);
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    if (
      processHandle
      && (
        processHandle.exitCode === null
        || this.processTreeCleanupFailure === processHandle
      )
    ) {
      this.watchRetainedProcess(processHandle);
    } else {
      if (processHandle) {
        this.clearRetainedProcessWatch(processHandle);
      }
      const terminal = this.terminal;
      const terminalCloseErrors: unknown[] = [];
      this.closeTerminal(terminalCloseErrors);
      this.quarantineFailedTerminalClose(
        terminal,
        terminalCloseErrors,
        processHandle,
        "Failed to close terminal while disposing",
      );
      this.process = null;
      cleanupErrors.push(...terminalCloseErrors);
    }
    try {
      await this.cleanupClientTtyFile();
    } catch (error) {
      log.warn("Failed to clean up the terminal client tty file", {
        sessionId: this.config.sessionId,
        error: String(error),
      });
    }
    this.output.flush();
    if (cleanupErrors.length === 1) {
      throw cleanupErrors[0];
    }
    if (cleanupErrors.length > 1) {
      throw new AggregateError(
        cleanupErrors,
        "Failed to fully clean up the local terminal.",
      );
    }
  }

  private closeTerminal(errors: unknown[]): void {
    const terminal = this.terminal;
    if (this.closeTerminalResource(terminal, errors)) {
      this.terminal = null;
    }
  }

  private closeTerminalResource(
    terminal: Bun.Terminal | null,
    errors: unknown[],
  ): boolean {
    if (!terminal || terminal.closed) {
      return true;
    }
    try {
      terminal.close();
      return true;
    } catch (error) {
      errors.push(error);
      return false;
    }
  }

  private quarantineFailedTerminalClose(
    terminal: Bun.Terminal | null,
    errors: unknown[],
    processHandle: Bun.Subprocess | null,
    message: string,
  ): void {
    if (errors.length === 0) {
      return;
    }
    quarantineTerminal(terminal);
    if (this.terminal === terminal) {
      this.terminal = null;
    }
    log.error(message, {
      sessionId: this.config.sessionId,
      ...(processHandle ? { pid: processHandle.pid } : {}),
      error: String(errors[0]),
    });
  }

  private watchRetainedProcess(processHandle: Bun.Subprocess): void {
    if (this.retainedProcess === processHandle) {
      return;
    }
    if (this.retainedProcessRetryTimer) {
      clearInterval(this.retainedProcessRetryTimer);
    }
    this.retainedProcess = processHandle;
    void processHandle.exited.then(
      () => {
        if (this.processTreeCleanupInProgress === processHandle) {
          return;
        }
        if (this.processTreeCleanupFailure === processHandle) {
          this.abandonRetainedProcess(
            processHandle,
            this.processTreeCleanupError,
          );
        } else {
          this.finalizeRetainedProcess(processHandle);
        }
      },
      (error) => {
        log.warn("Failed to observe retained terminal process exit", {
          sessionId: this.config.sessionId,
          pid: processHandle.pid,
          error: String(error),
        });
        if (
          processHandle.exitCode !== null
          && this.processTreeCleanupFailure !== processHandle
        ) {
          this.finalizeRetainedProcess(processHandle);
        }
      },
    );
    this.retainedProcessRetryTimer = setInterval(() => {
      this.retryRetainedProcessTermination(processHandle);
    }, RETAINED_PROCESS_TERMINATION_RETRY_MS);
    this.retainedProcessRetryTimer.unref?.();
  }

  private retryRetainedProcessTermination(
    processHandle: Bun.Subprocess,
  ): void {
    if (this.retainedProcess !== processHandle) {
      return;
    }
    if (
      this.retainedProcessTermination
      || this.processTreeCleanupInProgress === processHandle
    ) {
      return;
    }
    if (
      processHandle.exitCode !== null
      && this.processTreeCleanupFailure !== processHandle
    ) {
      this.finalizeRetainedProcess(processHandle);
      return;
    }
    if (
      this.retainedProcessTerminationAttempts
        >= RETAINED_PROCESS_TERMINATION_MAX_ATTEMPTS
    ) {
      this.abandonRetainedProcess(
        processHandle,
        this.processTreeCleanupError,
      );
      return;
    }
    this.retainedProcessTerminationAttempts += 1;
    const pending = this.terminateProcess(processHandle)
      .catch((error: Error) => {
        log.warn("Failed to retry retained terminal process termination", {
          sessionId: this.config.sessionId,
          pid: processHandle.pid,
          error: String(error),
        });
        if (
          (
            error instanceof SubprocessTreeTerminationError
            && !error.retryable
          )
          || processHandle.exitCode !== null
          || this.retainedProcessTerminationAttempts
            >= RETAINED_PROCESS_TERMINATION_MAX_ATTEMPTS
        ) {
          this.abandonRetainedProcess(processHandle, error);
        }
      })
      .finally(() => {
        if (this.retainedProcessTermination === pending) {
          this.retainedProcessTermination = null;
        }
        if (
          processHandle.exitCode !== null
          && this.processTreeCleanupFailure !== processHandle
        ) {
          this.finalizeRetainedProcess(processHandle);
        }
      });
    this.retainedProcessTermination = pending;
  }

  private abandonRetainedProcess(
    processHandle: Bun.Subprocess,
    error: unknown,
  ): void {
    if (this.retainedProcess !== processHandle) {
      return;
    }
    const attempts = this.retainedProcessTerminationAttempts;
    const terminal = this.terminal;
    this.clearRetainedProcessWatch(processHandle);
    if (this.process === processHandle) {
      this.process = null;
    }
    this.ready = false;
    this.terminal = null;
    const cleanupErrors: unknown[] = [];
    this.closeTerminalResource(terminal, cleanupErrors);
    this.quarantineFailedTerminalClose(
      terminal,
      cleanupErrors,
      processHandle,
      "Failed to close the abandoned terminal",
    );
    log.error("Abandoned terminal resources after bounded process-tree cleanup failed", {
      sessionId: this.config.sessionId,
      pid: processHandle.pid,
      attempts,
      error: String(error ?? "Process-tree cleanup could not be confirmed"),
    });
  }

  private finalizeRetainedProcess(processHandle: Bun.Subprocess): void {
    if (
      this.retainedProcess !== processHandle
      || processHandle.exitCode === null
      || this.processTreeCleanupInProgress === processHandle
      || this.processTreeCleanupFailure === processHandle
    ) {
      return;
    }
    this.clearRetainedProcessWatch(processHandle);
    if (this.process === processHandle) {
      this.process = null;
    }
    const terminal = this.terminal;
    this.releaseTerminalAfterProcessExit(
      terminal,
      processHandle,
      "Failed to close terminal after retained process exit",
    );
  }

  private clearRetainedProcessWatch(processHandle: Bun.Subprocess): void {
    if (this.retainedProcess !== processHandle) {
      return;
    }
    if (this.retainedProcessRetryTimer) {
      clearInterval(this.retainedProcessRetryTimer);
      this.retainedProcessRetryTimer = undefined;
    }
    this.retainedProcess = null;
    this.retainedProcessTerminationAttempts = 0;
    if (this.processTreeCleanupFailure === processHandle) {
      this.processTreeCleanupFailure = null;
      this.processTreeCleanupError = null;
    }
  }

  private async waitUntilReady(
    processHandle: Bun.Subprocess,
    executionDirectory: string,
  ): Promise<void> {
    const deadline = Date.now() + (this.config.readyTimeoutMs ?? DEFAULT_SESSION_READY_TIMEOUT_MS);
    const command = buildDirectReadyCommand(this.config.sessionId);
    while (Date.now() < deadline) {
      this.assertNotDisposed();
      if (processHandle.exitCode !== null) {
        throw new DomainError(
          "terminal_process_exited",
          `The terminal process exited before it became ready (code ${String(processHandle.exitCode)}).`,
        );
      }
      const result = await this.config.executor.exec("bash", ["-lc", command], {
        cwd: executionDirectory,
        timeout: Math.min(DEFAULT_COMMAND_TIMEOUT_MS, Math.max(1, deadline - Date.now())),
        logFailures: false,
      });
      if (result.success) {
        return;
      }
      this.assertNotDisposed();
      await Bun.sleep(SESSION_READY_POLL_INTERVAL_MS);
    }
    throw new DomainError("terminal_ready_timeout", "Timed out waiting for the terminal shell to become ready.");
  }

  private handleProcessExit(processHandle: Bun.Subprocess, exitCode: number): void {
    if (
      this.process !== processHandle
      || this.processTreeCleanupInProgress === processHandle
      || this.processTreeCleanupFailure === processHandle
    ) {
      return;
    }
    this.clearRetainedProcessWatch(processHandle);
    this.ready = false;
    this.process = null;
    this.output.flush();
    const terminal = this.terminal;
    this.releaseTerminalAfterProcessExit(
      terminal,
      processHandle,
      "Failed to close terminal after process exit",
    );
    void this.cleanupClientTtyFile().catch((error: Error) => {
      log.warn("Failed to clean up the terminal client tty file after process exit", {
        sessionId: this.config.sessionId,
        error: String(error),
      });
    });
    if (!this.disposed) {
      const signal = processHandle.signalCode;
      this.config.callbacks.onExit?.(exitCode, signal === null ? null : String(signal));
    }
  }

  private releaseTerminalAfterProcessExit(
    terminal: Bun.Terminal | null,
    processHandle: Bun.Subprocess,
    closeErrorMessage: string,
  ): void {
    const cleanupErrors: unknown[] = [];
    this.closeTerminal(cleanupErrors);
    this.quarantineFailedTerminalClose(
      terminal,
      cleanupErrors,
      processHandle,
      closeErrorMessage,
    );
  }

  private async cleanupClientTtyFile(): Promise<void> {
    if (this.clientTtyCleanupDone) {
      return;
    }
    const result = await this.config.executor.exec(
      "rm",
      ["-f", buildDirectTtyFilePath(this.config.sessionId)],
      {
        cwd: this.config.directory,
        timeout: DEFAULT_COMMAND_TIMEOUT_MS,
        logFailures: false,
      },
    );
    if (!result.success) {
      throw new Error(result.stderr.trim() || result.stdout.trim() || "Failed to remove the terminal client tty file");
    }
    this.clientTtyCleanupDone = true;
  }

  private async terminateProcess(processHandle: Bun.Subprocess): Promise<void> {
    this.processTreeCleanupInProgress = processHandle;
    let terminated = false;
    try {
      await terminateSubprocessTree(processHandle, {
        gracefulWaitMs: 1_000,
        forceWaitMs: 1_000,
        requireExit: true,
      });
      terminated = true;
      if (this.processTreeCleanupFailure === processHandle) {
        this.processTreeCleanupFailure = null;
        this.processTreeCleanupError = null;
      }
    } catch (error) {
      this.processTreeCleanupFailure = processHandle;
      this.processTreeCleanupError = error;
      throw error;
    } finally {
      if (this.processTreeCleanupInProgress === processHandle) {
        this.processTreeCleanupInProgress = null;
      }
      if (terminated && processHandle.exitCode !== null) {
        this.handleProcessExit(processHandle, processHandle.exitCode);
      }
    }
  }

  private buildSpawnConfig(
    executionDirectory: string,
    environment: Record<string, string>,
  ): LocalTerminalSpawnConfig {
    return {
      command: "bash",
      args: ["-lc", buildDirectShellCommand(this.config, executionDirectory)],
      cwd: "/",
      env: environment,
    };
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new DomainError("terminal_connection_closed", "The terminal connection is closed.");
    }
  }
}

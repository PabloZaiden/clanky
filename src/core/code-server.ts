/**
 * Owns one execution-host VS Code process tree and its temporary credentials.
 */

import { posix as paths } from "node:path";
import type { CommandExecutor, CommandResult } from "./command-executor";
import { DomainError, isDomainError } from "../domain/domain-error";
import { CODE_PROCESS_CLEANUP, CODE_PROCESS_LISTENER, CODE_PROCESS_WRAPPER } from "./code-process-supervision";
import type { CodePreviewCleanup } from "@/shared/preview";
import { prepareCodeSession, cleanupCodeSession } from "./code-session-resources";

const MAX_OUTPUT_BYTES = 1024 * 1024;
const CODE_ENV = { DONT_PROMPT_WSL_INSTALL: "1" };

export interface CodeServer {
  port: number;
  directory: string;
  token: string;
  exited: Promise<void>;
  close(): Promise<void>;
}

async function assertCodeAvailable(executor: CommandExecutor, directory: string, signal: AbortSignal): Promise<void> {
  const lookup = await executor.exec("sh", ["-c", "command -v code >/dev/null"], {
    cwd: directory, timeout: 5_000, signal, logFailures: false,
  });
  signal.throwIfAborted();
  if (!lookup.success) {
    if ([1, 127].includes(lookup.exitCode) && lookup.termination === undefined) {
      throw new DomainError("code_unavailable", "The code CLI was not found in PATH on the selected workspace host. Install a VS Code CLI that supports serve-web or update the host's PATH.");
    }
    throw new DomainError(
      "code_probe_failed",
      `The workspace host could not look up the code CLI (exit ${lookup.exitCode}). Check the host's PATH and shell.`,
    );
  }
  const bash = await executor.exec("bash", ["--version"], { cwd: directory, timeout: 5_000, signal, logFailures: false });
  if (!bash.success) {
    throw new DomainError("code_runtime_unavailable", "VS Code sessions require bash on workspace hosts for process-tree cleanup.");
  }
}

function launchCodeProcess(options: {
  executor: CommandExecutor;
  directory: string;
  args: string[];
  pidPath: string;
  cleanupPath: string;
  signal: AbortSignal;
}): Promise<CommandResult> {
  return options.executor.exec(
    "bash",
    ["-c", CODE_PROCESS_WRAPPER, "clanky-code", "code", ...options.args],
    {
      cwd: options.directory, timeout: null, signal: options.signal,
      env: { ...CODE_ENV, CLANKY_CODE_PID_FILE: options.pidPath, CLANKY_CODE_CLEANUP_FILE: options.cleanupPath },
      longRunning: true, logFailures: false, maxOutputBytes: MAX_OUTPUT_BYTES,
    },
  );
}

async function findCodePort(executor: CommandExecutor, directory: string, pidPath: string, signal: AbortSignal): Promise<number> {
  const result = await executor.exec("bash", ["-c", CODE_PROCESS_LISTENER, "clanky-code-listener", pidPath], {
    cwd: directory, signal, timeout: null, longRunning: true, logFailures: false, maxOutputBytes: 16 * 1024,
  });
  signal.throwIfAborted();
  if (!result.success) {
    const message = result.exitCode === 74
      ? "The VS Code session opened more than one loopback listener."
      : `Unable to inspect the VS Code listener (exit ${result.exitCode}). Check the host's process-inspection tools.`;
    throw new DomainError("code_start_failed", message);
  }
  const text = result.stdout.trim();
  const port = Number(text);
  if (!/^[1-9]\d{0,4}$/.test(text) || port > 65_535) {
    throw new DomainError("code_start_failed", "The VS Code listener probe returned an invalid port.");
  }
  return port;
}

async function stopCodeProcess(options: {
  executor: CommandExecutor;
  directory: string;
  pidPath: string;
  cleanupPath: string;
  controller: AbortController;
  run: Promise<CommandResult> | undefined;
}): Promise<void> {
  const { executor, directory, pidPath, cleanupPath, controller, run } = options;
  let stopped = false;
  if (run) {
    const result = await executor.exec("bash", [cleanupPath, pidPath], {
      cwd: directory, timeout: 5_000, logFailures: false,
    });
    if (!result.success) {
      throw new DomainError("code_cleanup_failed", "VS Code process-tree cleanup could not be confirmed.");
    }
    stopped = true;
  } else {
    controller.abort();
  }
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const result = await run;
    if (!stopped && result?.termination === "failed") {
      throw new DomainError("code_cleanup_failed", "VS Code process-tree cleanup could not be confirmed.");
    }
  } catch (error) {
    const confirmedCancellation = isDomainError(error)
      && error.code === "mesh_execution_aborted"
      && (stopped || error.details["terminationConfirmed"] === true);
    if (!stopped && !(controller.signal.aborted && confirmedCancellation)) {
      throw error;
    }
  } finally {
    clearTimeout(timer);
  }
}

export async function startCodeServer(options: {
  id: string;
  persistOwnership: (ownership: CodePreviewCleanup | undefined) => Promise<void>;
  executor: CommandExecutor;
  directory: string;
  signal: AbortSignal;
}): Promise<CodeServer> {
  const { executor, directory, signal } = options;
  signal.throwIfAborted();
  await assertCodeAvailable(executor, directory, signal);
  const ownership = await prepareCodeSession({
    executor, directory, id: options.id, persist: options.persistOwnership,
  });
  const temporaryDirectory = ownership.temporaryDirectory;
  const token = crypto.randomUUID().replaceAll("-", "");
  const tokenPath = paths.join(temporaryDirectory, "token");
  const pidPath = paths.join(temporaryDirectory, "process");
  const cleanupPath = paths.join(temporaryDirectory, "cleanup.sh");
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  let run: Promise<CommandResult> | undefined;
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => closing ??= (async () => {
    try {
      await stopCodeProcess({ executor, directory, pidPath, cleanupPath, controller, run });
      await cleanupCodeSession({ executor, id: options.id, ownership });
    } finally {
      controller.abort();
      signal.removeEventListener("abort", abort);
    }
  })().catch((error) => {
    closing = undefined;
    throw error;
  });

  try {
    if (!(await executor.writeFile(tokenPath, token))) {
      throw new DomainError("code_start_failed", "Unable to write the VS Code session credential.");
    }
    if (!(await executor.writeFile(cleanupPath, CODE_PROCESS_CLEANUP))) {
      throw new DomainError("code_start_failed", "Unable to write the VS Code process cleanup script.");
    }
    const cleanupCheck = await executor.exec("bash", [cleanupPath, pidPath], {
      cwd: directory, timeout: 5_000, signal: controller.signal, logFailures: false,
    });
    if (!cleanupCheck.success) {
      throw new DomainError("code_runtime_unavailable", `VS Code sessions require process inspection with bash, ps, awk, and sort on this workspace host (exit ${cleanupCheck.exitCode}).`);
    }
    controller.signal.throwIfAborted();
    const args = [
      "serve-web", "--host", "127.0.0.1", "--port", "0",
      "--connection-token-file", tokenPath,
      "--server-data-dir", paths.join(temporaryDirectory, "server"),
      "--default-folder", directory, "--log", "warn",
      "--accept-server-license-terms",
    ];
    run = launchCodeProcess({ executor, directory, args, pidPath, cleanupPath, signal: controller.signal });
    // The owner handles every exit identically; close still awaits the original outcome.
    const exited = run.then(() => undefined, () => undefined);
    const port = await Promise.race([
      findCodePort(executor, directory, pidPath, controller.signal),
      run.then((result) => {
        throw new DomainError(
          "code_start_failed",
          `VS Code stopped before its web listener was ready (exit ${result.exitCode}). Check that the host's code CLI supports serve-web and its required options, and that it can download the server.`,
        );
      }),
    ]);
    return { port, directory, token, exited, close };
  } catch (error) {
    try {
      await close();
      await options.persistOwnership(undefined);
    } catch (cleanupError) {
      throw new DomainError("code_cleanup_failed", "Failed VS Code startup could not clean up its owned resources.", {
        cause: new AggregateError([error, cleanupError]),
      });
    }
    signal.throwIfAborted();
    throw error;
  }
}

export async function waitForCodeEditor(server: CodeServer, baseUrl: string, signal: AbortSignal): Promise<void> {
  let cookie = "";
  while (!signal.aborted) {
    const url = new URL(baseUrl);
    if (!cookie) url.searchParams.set("tkn", server.token);
    const response = await fetch(url, {
      headers: cookie ? { cookie } : undefined,
      redirect: "manual",
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
    });
    await response.body?.cancel();
    if (response.status === 200) {
      const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
      if (type === "text/html") return;
      throw new DomainError("code_start_failed", "VS Code did not serve its editor.");
    }
    if (response.status === 302) {
      cookie = response.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
      if (cookie) continue;
    }
    if (response.status !== 202) {
      throw new DomainError("code_start_failed", "VS Code editor initialization failed. Check the workspace host's network access and system requirements.");
    }
    await Bun.sleep(100);
  }
  signal.throwIfAborted();
}

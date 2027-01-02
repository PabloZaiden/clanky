/**
 * Runs deterministic automation code on the selected workspace host.
 *
 * The host-side runner is a small Node.js program. It starts the user module
 * in a child process and uses IPC for context requests and explicit output.
 * This keeps arbitrary user stdout/stderr away from the control protocol and
 * makes only ctx.stdout.write()/ctx.stderr.write() visible to Clanky.
 */

import { z } from "zod";
import type { AutomationValue } from "@/shared/automation-workflow";
import type { CommandExecutor } from "./command-executor";
import type { DeterministicAutomationRuntimeOptions } from "./deterministic-automation-runtime";
import { joinExecutionPath, normalizeExecutionRoot } from "./execution-path";
import { controlToolSchemas, toolMethod } from "./control-tool-contracts";
import { automationSdk } from "./automation-sdk";
import { createLogger } from "@pablozaiden/webapp/server";
import { requestControlTool, controlToolTransportFailure, type ExecutionControlConnection } from "./control-tool-transport";

const log = createLogger("deterministic-automation-runner");

const MIN_NODE_MAJOR_VERSION = 24;

/** Runner control-message types emitted by the workspace-side Node.js process. */
export type RunnerMessage =
  | { type: "stdout"; text: string }
  | { type: "stderr"; text: string }
  | { type: "done" }
  | { type: "error"; message: string }
  | { type: "aborted" }
  | { type: "control"; id: string; name: string; input: unknown }
  | { type: "request.cancel"; id: string };

// ---------------------------------------------------------------------------
// Runner script — embedded as a string and written to the workspace host.
// ---------------------------------------------------------------------------

/**
 * Plain Node.js 24+ ESM runner.
 *
 * The controller owns execution authority; the host adapts exec and typed
 * control requests. User code runs in a forked worker with inherited
 * CLI credentials removed. The worker's direct stdout/stderr are drained
 * and intentionally ignored; only explicit context output is forwarded.
 */
const runnerScript = () => `
// Clanky deterministic automation runner — Node.js 24+
// This generated file is executed on the workspace host.
import { execFile, fork } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { mkdir, watch, readFile, writeFile, unlink } from "node:fs/promises";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";

const execFileAsync = promisify(execFile);
const CONTROL_MODE = process.argv[2] !== "--worker";
const directory = import.meta.dirname;
const MAX_EXPLICIT_OUTPUT_CHUNK = 16 * 1024;
const CONTROL_TOOLS = new Map(${JSON.stringify(Object.keys(controlToolSchemas).map(name => [name, toolMethod(name)]))});
const OPERATION_GROUPS = ${JSON.stringify(automationSdk().namespaces)};

function sendControl(message) {
  process.stdout.write(JSON.stringify(message) + "\\n");
}

function sendIpc(message) {
  if (typeof process.send !== "function") {
    return Promise.reject(new Error("Runner worker IPC is unavailable"));
  }
  return new Promise((resolve, reject) => {
    process.send(message, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function isRecord(value) {
  return typeof value === "object" && value !== null;
}

function errorMessage(error) {
  if (error && typeof error.message === "string") {
    const name = typeof error.name === "string" ? error.name.trim() : "";
    const message = error.message.trim();
    if (name && name !== "Error" && !message.startsWith(name + ":")) {
      return message ? name + ": " + message : name;
    }
    return message || name || String(error);
  }
  return String(error);
}

function userEnvironment() {
  const env = { ...process.env };
  delete env["CLANKY_BASE_URL"];
  delete env["CLANKY_API_KEY"];
  delete env["CLANKY_CHAT_ID"];
  return env;
}

function controlRequestBody(message) {
  if (typeof message.name !== "string" || !CONTROL_TOOLS.has(message.name)) {
    throw new Error("Unknown Clanky control tool");
  }
  if (!isRecord(message.input) || Array.isArray(message.input)) {
    throw new Error("Clanky control input must be an object");
  }
  JSON.stringify({ input: message.input });
}

class ControlRequestError extends Error {}

async function executeControllerRequest(message, signal) {
  controlRequestBody(message);
  if (signal.aborted) throw new Error("Aborted");
  const id = crypto.randomUUID();
  const filename = "response-" + id + ".json";
  const changes = watch(directory, { signal });
  let completed = false;
  try {
    const first = changes.next();
    sendControl({ type: "control", id, name: message.name, input: message.input });
    let change = await first;
    while (!change.done) {
      if (change.value.filename === filename) {
        const content = await readFile(join(directory, filename), "utf8");
        const response = JSON.parse(content);
        await unlink(join(directory, filename));
        if (!isRecord(response) || typeof response.ok !== "boolean") {
          throw new ControlRequestError("The controller returned an invalid response.");
        }
        completed = true;
        if (!response.ok) throw new ControlRequestError(response.error);
        return response.value;
      }
      change = await changes.next();
    }
    throw new ControlRequestError("The execution response channel closed.");
  } catch (error) {
    if (signal.aborted) throw new Error("Aborted");
    if (error instanceof ControlRequestError) throw error;
    throw new Error("Execution response failed; outcome may be unknown, inspect current state before retrying");
  } finally {
    if (!completed) sendControl({ type: "request.cancel", id });
    await changes.return();
  }
}

async function executeWorkspaceCommand(message, signal) {
  const command = typeof message.command === "string" ? message.command : "";
  const args = Array.isArray(message.args)
    ? message.args.filter((arg) => typeof arg === "string")
    : [];
  const options = isRecord(message.options) ? message.options : {};
  if (!command) {
    return {
      success: false,
      stdout: "",
      stderr: "workspace.exec requires a command",
      exitCode: 2,
    };
  }
  if (signal.aborted) {
    return { success: false, stdout: "", stderr: "Aborted", exitCode: 130 };
  }

  try {
    const result = await execFileAsync(command, args, {
      cwd: typeof options.cwd === "string" ? options.cwd : process.cwd(),
      timeout: typeof options.timeout === "number" ? options.timeout : undefined,
      maxBuffer: Infinity,
      signal,
      env: userEnvironment(),
    });
    return {
      success: true,
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: 0,
    };
  } catch (error) {
    if (signal.aborted || (isRecord(error) && error.name === "AbortError")) {
      return {
        success: false,
        stdout: isRecord(error) && typeof error.stdout === "string" ? error.stdout : "",
        stderr: "Aborted",
        exitCode: 130,
      };
    }
    return {
      success: false,
      stdout: isRecord(error) && typeof error.stdout === "string" ? error.stdout : "",
      stderr: isRecord(error) && typeof error.stderr === "string"
        ? error.stderr
        : errorMessage(error),
      exitCode: isRecord(error) && typeof error.code === "number" ? error.code : 1,
    };
  }
}

async function loadStep(signal) {
  const step = JSON.parse(await readFile(join(directory, "step.json"), { encoding: "utf8", signal }));
  const root = join(directory, "package");
  await writeFile(join(directory, "package.json"), '{"type":"module"}', { flag: "wx", signal });
  for (const [path, source] of Object.entries(step.files)) {
    signal.throwIfAborted();
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, source, { flag: "wx", signal });
  }

  // Keep relative imports in the frozen package. Resolve bare imports as if
  // requested from the workspace, including hoisted dependencies.
  const packageURL = pathToFileURL(root + "/").href;
  const workspaceURL = pathToFileURL(join(process.cwd(), "automation.mjs")).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith(packageURL) && !/^(?:[./#]|[a-z][\\w+.-]*:)/i.test(specifier)) {
        return nextResolve(specifier, { ...context, parentURL: workspaceURL });
      }
      return nextResolve(specifier, context);
    },
  });
  signal.throwIfAborted();
  const entry = await import(pathToFileURL(join(root, step.module)).href);
  if (typeof entry.default !== "function") {
    throw new Error("The step module must export a default function");
  }
  return {
    execute: entry.default,
    run: step.run,
    stepKey: step.stepKey,
    stepInput: step.stepInput,
    input: step.input,
  };
}

// Do not let JSON.stringify silently drop values, run conversions or replace
// unsupported numbers with null before the controller validates the schema.
function serializeJson(result, subject) {
  return JSON.stringify(result, function(key, value) {
    if (this[key] === value) {
      if (value === null || typeof value === "boolean" || typeof value === "string" || Number.isFinite(value)) {
        return value;
      }
      if (typeof value === "object") {
        const keys = Reflect.ownKeys(value);
        if (Array.isArray(value)) {
          if (keys.length === value.length + 1) return value;
        } else if ((Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
          && keys.length === Object.keys(value).length) {
          return value;
        }
      }
    }
    throw new Error(subject + " must be a JSON value");
  });
}

async function runWorker() {
  const abortController = new AbortController();
  const pending = new Map();
  let requestId = 0;
  let writes = Promise.resolve();
  let writeError;

  abortController.signal.addEventListener("abort", () => {
    for (const [id, request] of pending) {
      if (request.action === "exec") continue;
      request.reject(new Error("Aborted"));
      pending.delete(id);
    }
  }, { once: true });

  process.on("message", (message) => {
    if (!isRecord(message)) return;
    if (message.type === "abort") {
      abortController.abort();
      return;
    }
    if (message.type !== "response" || typeof message.id !== "number") return;
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.ok) request.resolve(message.value);
    else request.reject(new Error(typeof message.error === "string" ? message.error : "Runner request failed"));
  });
  process.on("disconnect", () => abortController.abort());

  const request = (action, payload) => {
    if (abortController.signal.aborted) {
      return Promise.reject(new Error("Aborted"));
    }
    const id = ++requestId;
    return new Promise((resolve, reject) => {
      pending.set(id, { action, resolve, reject });
      void sendIpc({ type: "request", id, action, ...payload }).catch((error) => {
        pending.delete(id);
        reject(error);
      });
    });
  };

  const sendOutput = (stream, text) => {
    for (let offset = 0; offset < text.length;) {
      let end = Math.min(offset + MAX_EXPLICIT_OUTPUT_CHUNK, text.length);
      // Each chunk becomes a separate log entry. Keep surrogate pairs together.
      if (text.codePointAt(end - 1) > 0xffff) end--;
      const chunk = text.slice(offset, end);
      writes = writes.then(() => sendIpc({ type: "output", stream, text: chunk }))
        .catch(error => { writeError = error; });
      offset = end;
    }
  };

  const call = async (name, input) => {
    controlRequestBody({ name, input });
    return await request("control", { name, input });
  };
  const namedValues = (values) => Object.entries(values ?? {})
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => ({ name, value: String(value) }));
  const execute = async (operationId, { parameters, query, body, bodyFile, headersFile, responseFile, confirmationDescription, ...other }) => {
    if (Object.keys(other).length) throw new Error("Unknown operation options: " + Object.keys(other).join(", "));
    return await call("clanky_execute_operation", {
      operationId, parameters: namedValues(parameters), query: namedValues(query),
      bodyJson: body === undefined ? null : serializeJson(body, "The operation body"),
      bodyFile: bodyFile ?? null,
      headersFile: headersFile ?? null,
      responseFile: responseFile ?? null,
      confirmationDescription: confirmationDescription ?? null,
    });
  };
  const context = {
    clanky: {
      ...Object.fromEntries(OPERATION_GROUPS.map(([group, methods]) => [
        group, Object.fromEntries(methods.map(([method, id]) => [method, input => execute(id, input)])),
      ])),
      ...Object.fromEntries(Array.from(CONTROL_TOOLS, ([name, method]) => [method, input => call(name, input)])),
      call, execute,
    },
    workspace: {
      async exec(command, args, options) {
        return await request("exec", {
          command,
          args: args ?? [],
          options: options ?? {},
        });
      },
    },
    stdout: {
      write(text) {
        sendOutput("stdout", String(text));
      },
    },
    stderr: {
      write(text) {
        sendOutput("stderr", String(text));
      },
    },
    signal: abortController.signal,
  };

  try {
    const { execute, run, stepKey, stepInput, input } = await loadStep(context.signal);
    context.signal.throwIfAborted();
    const runContext = stepInput === undefined
      ? { ...context, run, stepKey }
      : { ...context, run, stepKey, stepInput };
    const result = await execute(runContext, input);
    context.signal.throwIfAborted();
    await writeFile(join(directory, "result.json"), serializeJson(result, "The step result"), { flag: "wx", signal: context.signal });
    await writes;
    if (writeError) throw writeError;
    await sendIpc({ type: context.signal.aborted ? "aborted" : "done" });
  } catch (error) {
    await writes;
    if (abortController.signal.aborted) {
      await sendIpc({ type: "aborted" });
    } else {
      await sendIpc({ type: "error", message: errorMessage(error) });
    }
    process.exitCode = 1;
  } finally {
    if (process.connected) {
      process.disconnect();
    }
  }
}

async function runController() {
  const abortController = new AbortController();
  const requestAbortController = new AbortController();
  let terminalMessageSeen = false;
  let workerStderr = "";
  let abortTimer;

  const worker = fork(new URL(import.meta.url), ["--worker"], {
    env: userEnvironment(),
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });

  const sendWorker = (message) => {
    if (!worker.connected) return;
    worker.send(message, () => {});
  };

  const finishWithError = (message) => {
    if (terminalMessageSeen) return;
    terminalMessageSeen = true;
    sendControl({ type: "error", message });
  };

  worker.stdout?.on("data", () => {
    // Direct process.stdout/console output from user code is intentionally not
    // part of the deterministic output contract.
  });
  worker.stderr?.on("data", (chunk) => {
    workerStderr += String(chunk);
  });
  worker.on("message", (message) => {
    if (!isRecord(message)) return;
    if (message.type === "output") {
      if (message.stream === "stdout" || message.stream === "stderr") {
        sendControl({ type: message.stream, text: String(message.text ?? "") });
      }
      return;
    }
    if (message.type === "done") {
      terminalMessageSeen = true;
      sendControl({ type: "done" });
      return;
    }
    if (message.type === "aborted") {
      terminalMessageSeen = true;
      sendControl({ type: "aborted" });
      return;
    }
    if (message.type === "error") {
      finishWithError(typeof message.message === "string" ? message.message : "Deterministic automation failed");
      return;
    }
    if (message.type !== "request" || !Number.isSafeInteger(message.id) || message.id <= 0) return;

    const operation = message.action === "control"
      ? executeControllerRequest(message, requestAbortController.signal)
      : message.action === "exec"
        ? executeWorkspaceCommand(message, requestAbortController.signal)
        : Promise.reject(new Error("Unknown runner request"));
    void operation.then(
      (value) => sendWorker({ type: "response", id: message.id, ok: true, value }),
      (error) => sendWorker({
        type: "response",
        id: message.id,
        ok: false,
        error: errorMessage(error),
      }),
    );
  });
  worker.on("error", (error) => {
    finishWithError(errorMessage(error));
  });
  worker.on("disconnect", () => requestAbortController.abort());

  const onAbort = () => {
    if (abortController.signal.aborted) return;
    abortController.abort();
    requestAbortController.abort();
    sendWorker({ type: "abort" });
    // Stop an unresponsive worker before the executor force-stops this controller.
    abortTimer = setTimeout(() => {
      try {
        worker.kill("SIGKILL");
      } catch {
        // The worker may already have exited.
      }
    }, 125);
  };
  process.on("SIGTERM", onAbort);
  process.on("SIGINT", onAbort);

  const workerExitCode = await new Promise((resolve) => {
    worker.on("close", (code) => resolve(typeof code === "number" ? code : 1));
  });
  requestAbortController.abort();
  if (abortTimer) clearTimeout(abortTimer);
  process.off("SIGTERM", onAbort);
  process.off("SIGINT", onAbort);

  if (abortController.signal.aborted) {
    if (!terminalMessageSeen) sendControl({ type: "aborted" });
    return;
  }
  if (!terminalMessageSeen) {
    finishWithError(workerStderr.trim() || "Deterministic automation worker exited unexpectedly");
  }
  if (workerExitCode !== 0) {
    process.exitCode = 1;
  }
}

if (CONTROL_MODE) {
  await runController();
} else {
  await runWorker();
}
`;

/**
 * Verify that the workspace host has Node.js >= MIN_NODE_MAJOR_VERSION.
 * Throws if Node.js is absent or too old.
 */
export async function assertNodeVersionOnHost(executor: CommandExecutor, signal?: AbortSignal): Promise<void> {
  const result = await executor.exec("node", ["--version"], { logFailures: false, signal });
  signal?.throwIfAborted();
  if (!result.success) {
    throw new Error(
      `Node.js ${MIN_NODE_MAJOR_VERSION} or newer is required on the workspace host, but 'node --version' failed: ${result.stderr || result.stdout || `exit code ${result.exitCode}`}`,
    );
  }
  const raw = result.stdout.trim();
  const match = raw.match(/^v(\d+)\./);
  const major = match?.[1] ? parseInt(match[1], 10) : 0;
  if (major < MIN_NODE_MAJOR_VERSION) {
    throw new Error(
      `Node.js ${MIN_NODE_MAJOR_VERSION} or newer is required on the workspace host (found ${raw})`,
    );
  }
}

export interface LaunchRunnerOptions extends DeterministicAutomationRuntimeOptions {
  control: ExecutionControlConnection;
  executor: CommandExecutor;
}

function stepPayload({ files, module, run, runDirectory, stepKey, input, stepInput }: LaunchRunnerOptions): string {
  const entry = module.replace(/^\.\//, "");
  if (!Object.hasOwn(files, entry)) throw new Error(`Missing automation module: ${entry}`);
  for (const [path, source] of Object.entries(files)) {
    if (typeof source !== "string" || /[\\\0]/.test(path)
      || path.split("/").some(part => !part || part === "." || part === "..")) {
      throw new Error(`Invalid automation package file: ${path}`);
    }
  }
  return JSON.stringify({
    files,
    module: entry,
    stepKey,
    input,
    ...(stepInput !== undefined ? { stepInput } : {}),
    run: { id: run.id, directory: runDirectory, trigger: run.trigger, scheduledFor: run.scheduledFor },
  });
}

async function createRunnerDirectory(executor: CommandExecutor, signal: AbortSignal): Promise<string> {
  // Keep private inputs and IPC out of the checkout, even when the step runs Git.
  const home = await executor.getEnvironmentVariable("HOME");
  if (!home) throw new Error("The workspace host has no home directory for the automation runner");
  const root = joinExecutionPath(normalizeExecutionRoot(home), `.automation-${crypto.randomUUID()}`);
  signal.throwIfAborted();
  const result = await executor.exec("mkdir", ["-m", "700", root], { logFailures: false });
  if (!result.success) throw new Error(`Failed to create the automation runner directory: ${result.stderr}`);
  return root;
}

export async function checkAutomationModules(executor: CommandExecutor, files: Record<string, string>, signal: AbortSignal) {
  await assertNodeVersionOnHost(executor, signal);
  const root = await createRunnerDirectory(executor, signal);
  await using directory = {
    root,
    async [Symbol.asyncDispose]() {
      if (!await executor.deletePath(root, { kind: "directory", recursive: true })) {
        throw new Error("Could not remove the automation validation directory.");
      }
    },
  };
  const sources = Object.entries(files).filter(([path]) => /\.(m?ts)$/.test(path) && !path.endsWith(".d.ts"));
  const results = await Promise.allSettled(sources.map(async ([name, text], index) => {
    const path = joinExecutionPath(directory.root, `${index}.mts`);
    if (!await executor.writeFile(path, text)) throw new Error(`Could not check ${name} on the workspace host.`);
    const check = await executor.exec("node", ["--check", path], { logFailures: false, signal });
    if (!check.success) throw new Error(`${name}: ${check.stderr.replaceAll(path, name)}`);
  }));
  const failed = results.find(result => result.status === "rejected");
  if (failed) throw failed.reason;
}

/**
 * The worker owns result.json. Only read it after both a completion frame and
 * successful process exit. No console output or control frame contains a result.
 */
export async function launchDeterministicAutomationOnHost(
  options: LaunchRunnerOptions,
): Promise<AutomationValue> {
  const {
    run,
    stepKey,
    control,
    directory,
    signal,
    output,
    executor,
  } = options;

  const payload = stepPayload(options);
  const tempDir = await createRunnerDirectory(executor, signal);
  let outcome: { ok: true; value: AutomationValue } | { ok: false; error: unknown };
  const controlLifetime = new AbortController();
  const executionSignal = AbortSignal.any([signal, controlLifetime.signal]);
  const controlRequests = new Map<string, { abort: AbortController; operation: Promise<void> }>();
  try {
    signal.throwIfAborted();
    const runnerPath = `${tempDir}/runner.mjs`;
    const stepPath = `${tempDir}/step.json`;
    if (!await executor.writeFile(runnerPath, runnerScript())) {
      throw new Error("Failed to write runner script to workspace host");
    }
    const written = executor.writeFileStream
      ? (await executor.writeFileStream(stepPath, new Blob([payload]).stream(), {
        signal,
        createRetryStream: () => new Blob([payload]).stream(),
      })).success
      : await executor.writeFile(stepPath, payload);
    signal.throwIfAborted();
    if (!written) throw new Error("Failed to send the frozen automation step to the workspace host");

    let lineBuffer = "";
    let runnerError: string | undefined;
    let runnerAborted = false;
    let runnerDone = false;

    const handleChunk = (chunk: string): void => {
      lineBuffer += chunk;
      const lines = lineBuffer.split("\n");
      lineBuffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let message: RunnerMessage;
        try {
          message = JSON.parse(trimmed) as RunnerMessage;
        } catch {
          log.debug("Ignoring malformed runner control line", { runId: run.id });
          continue;
        }
        switch (message.type) {
          case "control": {
            if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(message.id)
              || controlRequests.has(message.id)) {
              runnerError = "Invalid runner control request";
              controlLifetime.abort();
              break;
            }
            const abort = new AbortController();
            const requestSignal = AbortSignal.any([executionSignal, abort.signal]);
            const operation = (async () => {
              let value: unknown;
              try {
                value = await requestControlTool(control, {
                  operation: "call", name: message.name, input: message.input,
                }, requestSignal);
              } catch (error) {
                value = controlToolTransportFailure(error);
              }
              if (requestSignal.aborted) return;
              const responsePath = `${tempDir}/response-${message.id}.json`;
              const stagingPath = `${responsePath}.pending`;
              const serializedResponse = JSON.stringify({ ok: true, value });
              const responseWritten = executor.writeFileStream
                ? (await executor.writeFileStream(stagingPath, new Blob([serializedResponse]).stream(), {
                  signal: requestSignal,
                  createRetryStream: () => new Blob([serializedResponse]).stream(),
                })).success
                : await executor.writeFile(stagingPath, serializedResponse);
              if (!responseWritten) {
                throw new Error("Failed to write the runner control result on its execution host.");
              }
              const moved = await executor.movePath(stagingPath, responsePath);
              if (!moved.success) throw new Error("Failed to publish the runner control result on its execution host.");
            })().catch((error: unknown) => {
              runnerError = "The runner control response could not be delivered; inspect the target before repeating a mutation.";
              log.error("Runner control response delivery failed", { runId: run.id, error: String(error) });
              controlLifetime.abort();
            }).finally(() => { controlRequests.delete(message.id); });
            controlRequests.set(message.id, { abort, operation });
            break;
          }
          case "request.cancel":
            controlRequests.get(message.id)?.abort.abort();
            break;
          case "stdout":
          case "stderr":
            output.append(message.type, message.text, stepKey);
            break;
          case "error":
            runnerError = message.message;
            break;
          case "aborted":
            runnerAborted = true;
            break;
          case "done":
            runnerDone = true;
            break;
        }
      }
    };

    const execResult = await executor.exec(
      "node",
      [runnerPath],
      {
        cwd: directory,
        signal: executionSignal,
        timeout: null,
        longRunning: true,
        retryStart: false,
        logFailures: false,
        onStdoutChunk: handleChunk,
      },
    );

    if (lineBuffer.trim()) {
      try {
        handleChunk(`${lineBuffer.trim()}\n`);
      } catch {
        // Ignore an incomplete trailing protocol line after process exit.
      }
    }

    if (execResult.termination === "failed") {
      throw new Error("Automation runner termination could not be confirmed");
    }
    signal.throwIfAborted();
    if (runnerError !== undefined) {
      throw new Error(runnerError);
    }
    if (runnerAborted) {
      throw Object.assign(new Error("Deterministic automation run interrupted"), { cause: "aborted" });
    }
    if (!execResult.success) {
      const detail = execResult.stderr?.trim()
        || `exit code ${execResult.exitCode}`;
      throw new Error(`Runner process failed: ${detail}`);
    }
    if (!runnerDone) throw new Error("The automation runner did not confirm completion");
    const stream = await executor.streamFile(`${tempDir}/result.json`, { signal });
    if (!stream) throw new Error("The automation step did not provide a result");
    const value = z.json().parse(JSON.parse(await Bun.readableStreamToText(stream)));
    signal.throwIfAborted();
    outcome = { ok: true, value };
  } catch (error) {
    outcome = { ok: false, error };
  }

  controlLifetime.abort();
  await Promise.allSettled([...controlRequests.values()].map((request) => request.operation));
  try {
    if (!await executor.deletePath(tempDir, { kind: "directory", recursive: true })) {
      throw new Error("The workspace host could not remove the automation runner directory");
    }
  } catch (error) {
    log.error("Failed to clean up deterministic automation runner directory", {
      runId: run.id, tempDir, error: String(error),
    });
    if (!outcome.ok) {
      throw new AggregateError(
        [outcome.error, error],
        "Deterministic automation execution and workspace cleanup failed",
        { cause: error },
      );
    }
    throw error;
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

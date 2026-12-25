/**
 * Shared CLI parsing and HTTP handling for one-shot command execution.
 */

import { CommandExecResultSchema, WorkspaceExecResponseSchema } from "@/contracts/schemas";
import type { CliCommandResult } from "@/platform/cli";
import { parseOptions } from "./options";
import {
  fetchCliApi,
  readCliResponseBody,
  responseErrorMessage,
  type CliApiAuth,
  type CliApiContext,
} from "./remote-api";

export interface ParsedExecCommand {
  target: string;
  cwd?: string;
  timeoutMs?: number;
  command: string;
  args: string[];
}

function parseTimeout(value: string): number {
  const timeoutMs = Number(value);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30 * 60 * 1000) {
    throw new Error("--timeout must be an integer between 1 and 1800000");
  }
  return timeoutMs;
}

export function parseExecCommandArgs(
  args: readonly string[],
  usageName: string,
  targetLabel: string,
): ParsedExecCommand {
  const separator = args.indexOf("--");
  if (separator < 0) {
    throw new Error(`${usageName} requires -- before COMMAND`);
  }
  const controls = args.slice(0, separator);
  const commandArgs = args.slice(separator + 1);
  const { positionals, options } = parseOptions(controls, ["--cwd", "--timeout"], targetLabel);
  if (positionals.length !== 1 || !positionals[0]) {
    throw new Error(`${usageName} requires one ${targetLabel} ID or name`);
  }
  const command = commandArgs[0];
  if (!command) {
    throw new Error(`${usageName} requires a command after --`);
  }
  return {
    target: positionals[0],
    cwd: options["--cwd"],
    timeoutMs: options["--timeout"] === undefined
      ? undefined
      : parseTimeout(options["--timeout"]),
    command,
    args: commandArgs.slice(1),
  };
}

export interface CliExecOutput {
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
}

function writeCliOutput(output: { write(chunk: string): unknown }, text: string): void {
  if (text) {
    output.write(text);
  }
}

function parseExecResponse(target: "server" | "workspace", body: unknown) {
  if (target === "workspace") return WorkspaceExecResponseSchema.safeParse(body);
  const record = body && typeof body === "object" && !Array.isArray(body)
    ? body as Record<string, unknown>
    : undefined;
  return CommandExecResultSchema.safeParse({
    success: record?.["success"],
    stdout: record?.["stdout"],
    stderr: record?.["stderr"],
    exitCode: record?.["exitCode"],
  });
}

export async function runCliExecRequest(
  input: CliApiContext,
  auth: CliApiAuth,
  endpoint: string,
  command: Omit<ParsedExecCommand, "target">,
  output: CliExecOutput,
  target: "server" | "workspace",
  signal?: AbortSignal,
): Promise<CliCommandResult> {
  const response = await fetchCliApi(
    input,
    auth,
    endpoint,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        command: command.command,
        args: command.args,
        ...(command.cwd === undefined ? {} : { cwd: command.cwd }),
        ...(command.timeoutMs === undefined ? {} : { timeoutMs: command.timeoutMs }),
      }),
      signal,
    },
  );
  const body = await readCliResponseBody(response);
  if (!response.ok) {
    const label = target === "workspace" ? "Workspace" : "server";
    return {
      exitCode: 1,
      error: responseErrorMessage(body, `${label} command failed (HTTP ${String(response.status)})`),
    };
  }
  const parsed = parseExecResponse(target, body);
  if (!parsed.success) {
    return { exitCode: 1, error: `The ${target} exec response is invalid` };
  }
  if (parsed.data.success !== (parsed.data.exitCode === 0)) {
    return { exitCode: 1, error: `The ${target} exec response is inconsistent` };
  }
  writeCliOutput(output.stdout, parsed.data.stdout);
  writeCliOutput(output.stderr, parsed.data.stderr);
  return {
    exitCode: parsed.data.success ? 0 : parsed.data.exitCode,
  };
}

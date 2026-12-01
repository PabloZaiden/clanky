/**
 * Internal core helpers for Git commands and errors.
 * These are NOT exported from the package public API.
 */

import {
  resolveCommandExecutorDirectory,
  type CommandExecutor,
  type GitCommandScope,
} from "../command-executor";
import { log } from "@pablozaiden/webapp/server";
import { GitCommandError } from "./git-types";
import type { GitCommandResult } from "./git-types";

/**
 * Run a git command in the specified directory using the given executor.
 */
export async function resolveGitDirectory(
  executor: CommandExecutor,
  directory: string,
): Promise<string> {
  return resolveCommandExecutorDirectory(executor, directory);
}

export async function runGitCommand(
  executor: CommandExecutor,
  directory: string,
  args: string[],
  options: {
    allowFailure?: boolean;
    scope?: GitCommandScope;
  } = {},
): Promise<GitCommandResult> {
  const { allowFailure = false } = options;
  const cmdStr = `git ${args.join(" ")}`;
  const gitDirectory = await resolveGitDirectory(executor, directory);
  log.trace(`[GitService] Running: ${cmdStr} in ${gitDirectory}`);
  const result = await executor.execGit(gitDirectory, args, {
    scope: options.scope ?? "repository",
    logFailures: false,
  });

  if (!result.success) {
    if (allowFailure) {
      log.trace(`[GitService] Command failed (expected): ${cmdStr}`);
      log.trace(`[GitService]   exitCode: ${result.exitCode}`);
      log.trace(`[GitService]   stderr: ${result.stderr || "(empty)"}`);
      if (result.stdout) {
        log.trace(`[GitService]   stdout: ${result.stdout.slice(0, 300)}${result.stdout.length > 300 ? "..." : ""}`);
      }
    } else {
      log.error(`[GitService] Command failed: ${cmdStr}`);
      log.error(`[GitService]   exitCode: ${result.exitCode}`);
      log.error(`[GitService]   stderr: ${result.stderr || "(empty)"}`);
      if (result.stdout) {
        log.error(`[GitService]   stdout: ${result.stdout.slice(0, 300)}${result.stdout.length > 300 ? "..." : ""}`);
      }
    }
  } else {
    log.trace(`[GitService] Command succeeded: ${cmdStr}`);
  }

  return {
    success: result.success,
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exitCode,
  };
}

/**
 * Create a GitCommandError from a failed git command result.
 */
export function gitError(message: string, result: GitCommandResult, args: string[]): GitCommandError {
  const command = `git ${args.join(" ")}`;
  return new GitCommandError(
    `${message}: ${result.stderr || "(no stderr)"}`,
    command,
    result.exitCode,
    result.stderr,
  );
}

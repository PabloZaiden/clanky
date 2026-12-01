/**
 * Git remote operations: fetch, push, pull.
 */

import type { CommandExecutor } from "../command-executor";
import { log } from "@pablozaiden/webapp/server";
import { runGitCommand, gitError } from "./git-core";
import { getCurrentBranch } from "./git-repo-query";

export interface RemoteBranchReference {
  remote: string;
  branch: string;
  ref: string;
}

export async function getRemoteUrl(
  executor: CommandExecutor,
  directory: string,
  remote = "origin"
): Promise<string> {
  const args = ["remote", "get-url", remote];
  const result = await runGitCommand(executor, directory, args);
  if (!result.success) {
    throw gitError(`Failed to get remote URL for ${remote}`, result, args);
  }
  return result.stdout.trim();
}

export async function parseRemoteBranchReference(
  executor: CommandExecutor,
  directory: string,
  branchRef: string,
): Promise<RemoteBranchReference | null> {
  const args = ["remote"];
  const result = await runGitCommand(executor, directory, args);
  if (!result.success) {
    throw gitError("Failed to list Git remotes", result, args);
  }

  const remote = result.stdout
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((name) => name.trim())
    .filter((name) => name.length > 0 && branchRef.startsWith(`${name}/`))
    .sort((left, right) => right.length - left.length)[0];
  if (remote) {
    const branch = branchRef.slice(remote.length + 1);
    return branch ? { remote, branch, ref: branchRef } : null;
  }

  const remoteRefArgs = [
    "for-each-ref",
    "--format=%(refname:short)",
    "refs/remotes",
  ];
  const remoteRefsResult = await runGitCommand(executor, directory, remoteRefArgs);
  if (!remoteRefsResult.success) {
    throw gitError("Failed to list remote-tracking branches", remoteRefsResult, remoteRefArgs);
  }
  const remoteRefs = remoteRefsResult.stdout
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((ref) => ref.trim());
  if (!remoteRefs.includes(branchRef)) {
    return null;
  }

  const separator = branchRef.indexOf("/");
  if (separator <= 0 || separator === branchRef.length - 1) {
    return null;
  }
  return {
    remote: branchRef.slice(0, separator),
    branch: branchRef.slice(separator + 1),
    ref: branchRef,
  };
}

export async function hasRemote(
  executor: CommandExecutor,
  directory: string,
  remote = "origin",
): Promise<boolean> {
  const args = ["remote", "get-url", remote];
  const result = await runGitCommand(executor, directory, args, {
    allowFailure: true,
  });
  if (result.success) return result.stdout.trim().length > 0;
  if (result.exitCode === 2) return false;
  throw gitError(`Failed to check remote ${remote}`, result, args);
}

async function fetchConfiguredBranch(
  executor: CommandExecutor,
  directory: string,
  branchName: string,
  remote: string,
): Promise<boolean> {
  const ref = `refs/heads/${branchName}`;
  const fetchArgs = ["fetch", "--", remote, ref];
  const result = await runGitCommand(executor, directory, fetchArgs, { allowFailure: true });
  if (result.success) return true;

  const lookupArgs = ["ls-remote", "--exit-code", "--heads", "--", remote, ref];
  const lookup = await runGitCommand(executor, directory, lookupArgs, { allowFailure: true });
  // ls-remote patterns can also match a slash-delimited suffix of a ref.
  const refs = lookup.stdout.trimEnd().split("\n").map((line) => line.split("\t")[1]);
  if (lookup.exitCode === 2
    || (lookup.success && refs.every((name) => name?.startsWith("refs/heads/") && name !== ref))) {
    log.debug(`[GitService] Remote branch '${branchName}' does not exist on '${remote}'`);
    return false;
  }
  throw gitError(`Failed to fetch ${remote}/${branchName}`, result, fetchArgs);
}

export async function pushBranch(
  executor: CommandExecutor,
  directory: string,
  branchName: string,
  remote = "origin"
): Promise<string> {
  const pushArgs = ["push", "-u", remote, branchName];
  const result = await runGitCommand(executor, directory, pushArgs);
  if (!result.success) {
    throw gitError(`Failed to push branch ${branchName} to ${remote}`, result, pushArgs);
  }
  return `${remote}/${branchName}`;
}

export async function fetchBranch(
  executor: CommandExecutor,
  directory: string,
  branchName: string,
  remote = "origin"
): Promise<boolean> {
  if (!(await hasRemote(executor, directory, remote))) {
    log.debug(`[GitService] No remote '${remote}' configured, skipping fetch`);
    return false;
  }

  return await fetchConfiguredBranch(executor, directory, branchName, remote);
}

export async function pull(
  executor: CommandExecutor,
  directory: string,
  branchName?: string,
  remote = "origin"
): Promise<boolean> {
  if (!(await hasRemote(executor, directory, remote))) {
    log.debug(`[GitService] No remote '${remote}' configured, skipping pull`);
    return false;
  }

  const branch = branchName ?? (await getCurrentBranch(executor, directory));

  if (!(await fetchConfiguredBranch(executor, directory, branch, remote))) return false;

  const mergeResult = await runGitCommand(executor, directory, [
    "merge",
    "--ff-only",
    `${remote}/${branch}`,
  ]);

  if (!mergeResult.success) {
    log.debug(`[GitService] Fast-forward merge not possible for '${branch}': ${mergeResult.stderr}`);
    return false;
  }

  return true;
}

export async function fetchRemoteBranches(
  executor: CommandExecutor,
  directory: string,
  remote: string,
): Promise<void> {
  const args = ["fetch", "--prune", remote];
  const result = await runGitCommand(executor, directory, args);
  if (!result.success) {
    throw gitError(`Failed to refresh remote branches from ${remote}`, result, args);
  }
}

export async function pullBranch(
  executor: CommandExecutor,
  directory: string,
  branchName: string,
  remote = "origin",
): Promise<void> {
  await getRemoteUrl(executor, directory, remote);

  await fetchRemoteBranches(executor, directory, remote);

  const mergeArgs = ["merge", "--ff-only", `${remote}/${branchName}`];
  const mergeResult = await runGitCommand(executor, directory, mergeArgs);
  if (!mergeResult.success) {
    throw gitError(`Failed to fast-forward merge ${remote}/${branchName}`, mergeResult, mergeArgs);
  }
}

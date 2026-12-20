/**
 * Read-only git repository query operations.
 */

import type { CommandExecutor } from "../command-executor";
import { log } from "@pablozaiden/webapp/server";
import { joinExecutionPath, resolveExecutionPathFromDirectory } from "../execution-path";
import { runGitCommand, gitError, resolveGitDirectory } from "./git-core";
import type {
  GitCommandResult,
  BranchVerificationResult,
} from "./git-types";

export async function isGitRepo(executor: CommandExecutor, directory: string): Promise<boolean> {
  const result = await runGitCommand(executor, directory, ["rev-parse", "--is-inside-work-tree"]);
  return result.success && result.stdout.trim() === "true";
}

// On exit 128, look for repository markers only where Git would discover them.
// Run on the execution host to use the same environment and filesystem as Git.
const GIT_DISCOVERY_DIRECTORIES = [
  '[ "${GIT_DIR+x}" != x ] || exit 1',
  'CDPATH=; export CDPATH',
  'cd -P . || exit 1',
  'directory=${PWD%/}; directory=${directory:-/}',
  'remaining=${GIT_CEILING_DIRECTORIES-}:',
  'ceiling=; canonicalize=true',
  'while [ -n "$remaining" ]; do',
  '  entry=${remaining%%:*}; remaining=${remaining#*:}',
  '  case "$entry" in "" ) canonicalize=false; continue ;; /*) ;; *) continue ;; esac',
  '  if "$canonicalize"; then',
  '    entry=$(cd -P -- "$entry" 2>/dev/null && printf "%s/." "$PWD") || continue',
  '    entry=${entry%/.}',
  '  fi',
  '  case "$directory" in',
  '    "$entry"/*) if [ "${#entry}" -gt "${#ceiling}" ]; then ceiling=$entry; fi ;;',
  '  esac',
  '  if [ "$entry" = / ] && [ -z "$ceiling" ]; then ceiling=/; fi',
  'done',
  'cross=$(git config --file /dev/null --type=bool --default "${GIT_DISCOVERY_ACROSS_FILESYSTEM-}" --get discovery.acrossfilesystem) || exit 1',
  'case "$cross" in true|false) ;; *) exit 1 ;; esac',
  'if [ "$cross" = false ]; then',
  '  case "$(uname -s)" in',
  '    Linux) device() { stat -c %d -- "$1"; } ;;',
  '    Darwin) device() { stat -f %d "$1"; } ;;',
  '    *) exit 1 ;;',
  '  esac',
  '  start_device=$(device "$directory") || exit 1',
  'fi',
  'while :; do',
  '  printf "%s\\0" "$directory"',
  '  [ "$directory" != / ] || break',
  '  parent=${directory%/*}; parent=${parent:-/}',
  '  [ "$parent" != "$ceiling" ] || break',
  '  if [ "$cross" = false ]; then',
  '    parent_device=$(device "$parent") || exit 1',
  '    [ "$parent_device" = "$start_device" ] || break',
  '  fi',
  '  directory=$parent',
  'done',
].join("\n");

export async function inspectGitWorkingTree(executor: CommandExecutor, directory: string): Promise<boolean> {
  const args = ["rev-parse", "--is-inside-work-tree"];
  const result = await runGitCommand(executor, directory, args, { allowFailure: true });
  const status = result.stdout.trim();
  if (result.success && (status === "true" || status === "false")) return status === "true";
  const failure = gitError("Could not inspect the Git working tree", result, args);
  if (result.exitCode !== 128) throw failure;

  const cwd = await resolveGitDirectory(executor, directory);
  const probe = await executor.exec("sh", ["-c", GIT_DISCOVERY_DIRECTORIES], { cwd, logFailures: false });
  if (!probe.success || !probe.stdout.endsWith("\0")) throw failure;
  for (const candidate of probe.stdout.slice(0, -1).split("\0")) {
    if (!candidate.startsWith("/")) throw failure;
    const exists = (name: string) => executor.getFileMetadata(
      joinExecutionPath(executor.pathStyle, candidate, name), { includeContentHash: false },
    );
    if (await exists(".git") || (await exists("HEAD") && (await exists("objects"))?.kind === "directory")) {
      throw failure;
    }
  }
  const config = await runGitCommand(executor, directory, ["config", "--list", "--name-only", "--null"], { allowFailure: true });
  if (!config.success) throw failure;
  return false;
}

export async function getCommonGitDirectory(
  executor: CommandExecutor,
  directory: string,
): Promise<string> {
  const resolvedDirectory = await resolveGitDirectory(executor, directory);
  const args = ["rev-parse", "--git-common-dir"];
  const result = await runGitCommand(executor, resolvedDirectory, args);
  if (!result.success) {
    throw gitError("Failed to get common Git directory", result, args);
  }

  const commonGitDirectory = result.stdout.trim();
  if (!commonGitDirectory) {
    throw new Error("Git did not return a common directory for the repository.");
  }
  return resolveExecutionPathFromDirectory(
    resolvedDirectory,
    commonGitDirectory,
    executor.pathStyle,
  );
}

export async function getCurrentBranch(executor: CommandExecutor, directory: string): Promise<string> {
  const symbolicArgs = ["symbolic-ref", "--short", "HEAD"];
  const symbolicResult = await runGitCommand(executor, directory, symbolicArgs, { allowFailure: true });
  if (symbolicResult.success && symbolicResult.stdout.trim()) {
    return symbolicResult.stdout.trim();
  }

  const args = ["rev-parse", "--abbrev-ref", "HEAD"];
  const result = await runGitCommand(executor, directory, args);
  if (!result.success) {
    throw gitError("Failed to get current branch", result, args);
  }
  return result.stdout.trim();
}

export async function getBranches(
  executor: CommandExecutor,
  directory: string,
): Promise<{ name: string; current: boolean }[]> {
  const localArgs = ["branch", "--format=%(refname:short)|%(HEAD)"];
  const localResult = await runGitCommand(executor, directory, localArgs);
  if (!localResult.success) {
    throw gitError("Failed to get local branches", localResult, localArgs);
  }

  const localLines = localResult.stdout.replace(/\r\n?/g, "\n").trim().split("\n").filter(Boolean);
  const localBranches = localLines.map((line) => {
    const [name, head] = line.split("|");
    return {
      name: name?.trim() ?? "",
      current: head?.trim() === "*",
    };
  }).filter((b) => b.name.length > 0);

  // Handle newly initialized repos with no commits.
  if (localBranches.length === 0) {
    const symbolicResult = await runGitCommand(executor, directory, ["symbolic-ref", "--short", "HEAD"]);
    if (symbolicResult.success && symbolicResult.stdout.trim()) {
      localBranches.push({ name: symbolicResult.stdout.trim(), current: true });
    }
  }

  const remoteArgs = [
    "for-each-ref",
    "--format=%(refname:short)%09%(symref)",
    "refs/remotes",
  ];
  const remoteResult = await runGitCommand(executor, directory, remoteArgs);
  if (!remoteResult.success) {
    throw gitError("Failed to get remote branches", remoteResult, remoteArgs);
  }

  const remoteLines = remoteResult.stdout.replace(/\r\n?/g, "\n").trim().split("\n").filter(Boolean);
  const remoteBranches = remoteLines.map((line) => {
    const [name, symbolicRef] = line.split("\t");
    return {
      name: name?.trim() ?? "",
      current: false,
      symbolicRef: symbolicRef?.trim() ?? "",
    };
  }).filter((branch) => branch.name.length > 0 && branch.symbolicRef.length === 0)
    .map(({ name, current }) => ({ name, current }));

  const branches = [...localBranches, ...remoteBranches];
  branches.sort((a, b) => a.name.localeCompare(b.name));
  return branches;
}

export async function getDefaultBranch(executor: CommandExecutor, directory: string): Promise<string> {
  // Strategy 1: Try to get origin/HEAD reference
  const originHeadResult = await runGitCommand(
    executor,
    directory,
    ["symbolic-ref", "refs/remotes/origin/HEAD"],
    { allowFailure: true }
  );
  if (originHeadResult.success) {
    const ref = originHeadResult.stdout.trim();
    const match = ref.match(/^refs\/remotes\/origin\/(.+)$/);
    if (match?.[1]) {
      log.debug(`[GitService] Default branch from origin/HEAD: ${match[1]}`);
      return match[1];
    }
  }

  // Strategy 2: Check if 'main' branch exists locally
  const mainExists = await branchExists(executor, directory, "main");
  if (mainExists) {
    log.debug(`[GitService] Default branch: main (exists locally)`);
    return "main";
  }

  // Strategy 3: Check if 'master' branch exists locally
  const masterExists = await branchExists(executor, directory, "master");
  if (masterExists) {
    log.debug(`[GitService] Default branch: master (exists locally)`);
    return "master";
  }

  // Strategy 4: Fall back to current branch
  const currentBranch = await getCurrentBranch(executor, directory);
  log.debug(`[GitService] Default branch fallback to current: ${currentBranch}`);
  return currentBranch;
}

export async function verifyBranch(
  executor: CommandExecutor,
  directory: string,
  expectedBranch: string
): Promise<BranchVerificationResult> {
  const currentBranch = await getCurrentBranch(executor, directory);
  const matches = currentBranch === expectedBranch;

  if (!matches) {
    log.debug(`[GitService] Branch verification failed: expected '${expectedBranch}' but on '${currentBranch}'`);
  } else {
    log.debug(`[GitService] Branch verification passed: on '${currentBranch}'`);
  }

  return { matches, currentBranch, expectedBranch };
}

export async function hasUncommittedChanges(executor: CommandExecutor, directory: string): Promise<boolean> {
  const result = await runGitCommand(executor, directory, ["status", "--porcelain"]);
  if (!result.success) {
    throw gitError("Failed to check git status", result, ["status", "--porcelain"]);
  }
  const hasChanges = result.stdout.trim().length > 0;
  log.trace(`[GitService] hasUncommittedChanges: ${hasChanges}`);
  log.trace(`[GitService]   stdout length: ${result.stdout.length}`);
  log.trace(`[GitService]   stdout trimmed length: ${result.stdout.trim().length}`);
  if (hasChanges) {
    log.trace(`[GitService]   stdout (raw): ${JSON.stringify(result.stdout)}`);
    log.trace(`[GitService]   stdout (visible): "${result.stdout.trim()}"`);
  }
  return hasChanges;
}

export async function getChangedFiles(executor: CommandExecutor, directory: string): Promise<string[]> {
  const args = ["status", "--porcelain"];
  const result = await runGitCommand(executor, directory, args);
  if (!result.success) {
    throw gitError("Failed to get changed files", result, args);
  }

  const lines = result.stdout.replace(/\r\n/g, "\n").trimEnd().split("\n").filter(Boolean);
  return lines.map((line) => {
    const match = line.match(/^..\s+(.+?)(?:\s+->\s+(.+))?$/);
    if (match) {
      return match[2] ?? match[1] ?? line.slice(3).trim();
    }
    return line.slice(3).trim();
  });
}

export async function branchExists(
  executor: CommandExecutor,
  directory: string,
  branchName: string,
  options: { allowFailure?: boolean } = { allowFailure: true }
): Promise<boolean> {
  const result = await runGitCommand(
    executor,
    directory,
    ["rev-parse", "--verify", branchName],
    { allowFailure: options.allowFailure ?? true }
  );
  return result.success;
}

export async function getSymbolicBranch(
  executor: CommandExecutor,
  directory: string,
): Promise<string | null> {
  const args = ["symbolic-ref", "--quiet", "--short", "HEAD"];
  const result = await runGitCommand(executor, directory, args, { allowFailure: true });
  if (result.success) {
    return result.stdout.trim() || null;
  }
  if (result.exitCode === 1) {
    return null;
  }
  throw gitError("Failed to inspect current symbolic HEAD", result, args);
}

function mapFetchRefspec(refspec: string, sourceRef: string): string | null {
  const trimmed = refspec.trim();
  if (!trimmed || trimmed.startsWith("^")) {
    return null;
  }
  const normalized = trimmed.startsWith("+") ? trimmed.slice(1) : trimmed;
  const separatorIndex = normalized.indexOf(":");
  if (separatorIndex <= 0 || separatorIndex !== normalized.lastIndexOf(":")) {
    return null;
  }
  const src = normalized.slice(0, separatorIndex);
  const dst = normalized.slice(separatorIndex + 1);
  if (!src || !dst) {
    return null;
  }

  const srcStar = src.indexOf("*");
  const dstStar = dst.indexOf("*");
  if (srcStar === -1 && dstStar === -1) {
    return src === sourceRef ? dst : null;
  }
  if (
    srcStar === -1
    || dstStar === -1
    || srcStar !== src.lastIndexOf("*")
    || dstStar !== dst.lastIndexOf("*")
  ) {
    return null;
  }

  const srcPrefix = src.slice(0, srcStar);
  const srcSuffix = src.slice(srcStar + 1);
  if (
    !sourceRef.startsWith(srcPrefix)
    || !sourceRef.endsWith(srcSuffix)
    || sourceRef.length < srcPrefix.length + srcSuffix.length
  ) {
    return null;
  }

  const matched = sourceRef.slice(srcPrefix.length, sourceRef.length - srcSuffix.length);
  return `${dst.slice(0, dstStar)}${matched}${dst.slice(dstStar + 1)}`;
}

export async function hasRemoteTrackingBranch(
  executor: CommandExecutor,
  directory: string,
  branchName: string,
): Promise<boolean> {
  const refsArgs = ["for-each-ref", "--format=%(refname)%09%(symref)", "refs/remotes"];
  const refsResult = await runGitCommand(executor, directory, refsArgs);
  if (!refsResult.success) {
    throw gitError("Failed to list remote-tracking references", refsResult, refsArgs);
  }

  const remoteTrackingRefs = new Set<string>();
  const lines = refsResult.stdout.replace(/\r\n/g, "\n").split("\n");
  for (const line of lines) {
    if (!line) {
      continue;
    }
    const [refName, symref = ""] = line.split("\t");
    if (!refName || symref) {
      continue;
    }
    remoteTrackingRefs.add(refName);
  }

  const sourceRef = `refs/heads/${branchName}`;
  const configArgs = ["config", "--get-regexp", "^remote\\..*\\.fetch$"];
  const configResult = await runGitCommand(executor, directory, configArgs, { allowFailure: true });
  if (!configResult.success && configResult.exitCode !== 1) {
    throw gitError("Failed to inspect Git fetch refspecs", configResult, configArgs);
  }

  if (configResult.success) {
    const configLines = configResult.stdout.replace(/\r\n/g, "\n").split("\n");
    for (const line of configLines) {
      const separatorIndex = line.indexOf(" ");
      if (separatorIndex <= 0) {
        continue;
      }
      const refspec = line.slice(separatorIndex + 1);
      const mappedDestination = mapFetchRefspec(refspec, sourceRef);
      if (!mappedDestination) {
        continue;
      }
      if (remoteTrackingRefs.has(mappedDestination)) {
        return true;
      }
      if (!mappedDestination.startsWith("refs/remotes/")) {
        const refArgs = ["rev-parse", "--verify", "--quiet", mappedDestination];
        const refResult = await runGitCommand(executor, directory, refArgs, { allowFailure: true });
        if (refResult.success) {
          return true;
        }
        if (refResult.exitCode !== 1) {
          throw gitError(`Failed to inspect mapped remote branch ${mappedDestination}`, refResult, refArgs);
        }
      }
    }
  }

  const remotesArgs = ["remote"];
  const remotesResult = await runGitCommand(executor, directory, remotesArgs);
  if (!remotesResult.success) {
    throw gitError("Failed to list Git remotes", remotesResult, remotesArgs);
  }
  const remotes = remotesResult.stdout.replace(/\r\n/g, "\n").trim().split("\n").filter(Boolean);
  for (const remote of remotes) {
    if (remoteTrackingRefs.has(`refs/remotes/${remote}/${branchName}`)) {
      return true;
    }
  }

  for (const refName of remoteTrackingRefs) {
    const withoutPrefix = refName.slice("refs/remotes/".length);
    const firstSlash = withoutPrefix.indexOf("/");
    if (firstSlash > 0 && withoutPrefix.slice(firstSlash + 1) === branchName) {
      return true;
    }
  }

  return false;
}

export async function getBranchUpstream(
  executor: CommandExecutor,
  directory: string,
  branchName: string,
): Promise<string | null> {
  const args = [
    "for-each-ref",
    "--format=%(upstream:short)",
    `refs/heads/${branchName}`,
  ];
  const result = await runGitCommand(executor, directory, args);
  if (!result.success) {
    throw gitError(`Failed to get upstream for branch ${branchName}`, result, args);
  }
  return result.stdout.trim() || null;
}

export async function hasStagedChanges(executor: CommandExecutor, directory: string): Promise<boolean> {
  const args = ["diff", "--cached", "--quiet"];
  const result = await runGitCommand(
    executor,
    directory,
    args,
    { allowFailure: true },
  );
  if (result.exitCode === 0) {
    return false;
  }
  if (result.exitCode === 1) {
    return true;
  }
  throw gitError("Failed to check for staged changes", result, args);
}

export async function isAncestor(
  executor: CommandExecutor,
  directory: string,
  ancestorRef: string,
  descendantRef: string
): Promise<boolean> {
  const result = await runGitCommand(
    executor,
    directory,
    ["merge-base", "--is-ancestor", ancestorRef, descendantRef],
    { allowFailure: true }
  );
  return result.success;
}

export async function getConflictedFiles(executor: CommandExecutor, directory: string): Promise<string[]> {
  const args = ["diff", "--name-only", "--diff-filter=U", "-z", "--"];
  const result = await runGitCommand(executor, directory, args);
  if (!result.success) throw gitError("Could not inspect unmerged paths", result, args);
  return result.stdout.split("\0").filter(Boolean);
}

// Re-export GitCommandResult for use in other git sub-modules
export type { GitCommandResult };

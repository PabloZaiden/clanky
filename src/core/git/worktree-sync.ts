import type { CommandExecutor } from "../command-executor";
import { executionPathsEqual } from "../execution-path";
import type { GitService } from "../git";
import { runGitCommand } from "./git-core";

interface SyncMainCheckoutBeforeWorktreeOptions {
  git: Pick<
    GitService,
    | "getCurrentBranch"
    | "checkoutBranch"
    | "pull"
    | "parseRemoteBranchReference"
  >;
  directory: string;
  baseBranch: string;
  onInfo?: (message: string) => void;
  onDebug?: (message: string) => void;
}

export async function syncMainCheckoutBeforeWorktree(
  options: SyncMainCheckoutBeforeWorktreeOptions,
): Promise<void> {
  const {
    git,
    directory,
    baseBranch,
    onInfo,
    onDebug,
  } = options;

  const remoteBase = await git.parseRemoteBranchReference(directory, baseBranch);
  if (remoteBase) {
    onInfo?.(`Using fetched remote branch as worktree base: ${remoteBase.ref}`);
    return;
  }

  const currentBranch = await git.getCurrentBranch(directory);
  if (currentBranch !== baseBranch) {
    onInfo?.(`Checking out base branch in main checkout: ${baseBranch}`);
    await git.checkoutBranch(directory, baseBranch);
  }

  onInfo?.(`Pulling latest changes from remote for branch: ${baseBranch}`);
  const pullSucceeded = await git.pull(directory, baseBranch);
  if (pullSucceeded) {
    onInfo?.(`Successfully pulled latest changes for ${baseBranch}`);
  } else {
    onDebug?.(`Skipped pull for ${baseBranch} (no remote or upstream configured)`);
  }
}

async function resolveCommit(
  executor: CommandExecutor,
  directory: string,
  ref: string,
): Promise<string | null> {
  const result = await runGitCommand(executor, directory, ["rev-parse", "--verify", `${ref}^{commit}`], {
    allowFailure: true,
  });
  const commit = result.stdout.trim();
  return result.success && commit ? commit : null;
}

async function isCommitAncestor(
  executor: CommandExecutor,
  directory: string,
  older: string,
  newer: string,
): Promise<boolean> {
  const result = await runGitCommand(executor, directory, ["merge-base", "--is-ancestor", older, newer], {
    allowFailure: true,
  });
  return result.success;
}

async function isWorkingTreeClean(
  executor: CommandExecutor,
  directory: string,
): Promise<boolean> {
  const status = await runGitCommand(executor, directory, ["status", "--porcelain", "--untracked-files=normal"], {
    allowFailure: true,
  });
  return status.success && status.stdout.trim().length === 0;
}

async function fetchRemoteBranchRef(
  executor: CommandExecutor,
  directory: string,
  remote: string,
  remoteBranch: string,
): Promise<string | null> {
  const remoteTrackingRef = `refs/remotes/${remote}/${remoteBranch}`;
  const result = await runGitCommand(
    executor,
    directory,
    [
      "fetch",
      "--no-tags",
      "--no-prune",
      "--no-recurse-submodules",
      "--",
      remote,
      `refs/heads/${remoteBranch}:${remoteTrackingRef}`,
    ],
    { allowFailure: true },
  );
  if (!result.success) {
    return null;
  }
  return await resolveCommit(executor, directory, remoteTrackingRef);
}

async function fastForwardLocalBranchSafely(
  executor: CommandExecutor,
  git: Pick<GitService, "listWorktrees">,
  directory: string,
  branchName: string,
  targetCommit: string,
): Promise<void> {
  const localRef = `refs/heads/${branchName}`;
  const localCommit = await resolveCommit(executor, directory, localRef);
  if (!localCommit || localCommit === targetCommit) return;
  if (!(await isCommitAncestor(executor, directory, localCommit, targetCommit))) return;

  const worktrees = (await git.listWorktrees(directory)).filter((tree) => tree.branch === branchName);
  if (worktrees.some((tree) => !executionPathsEqual(tree.path, directory))) {
    return;
  }
  if (worktrees.length > 0) {
    if (!(await isWorkingTreeClean(executor, directory))) return;
    const head = await runGitCommand(executor, directory, ["symbolic-ref", "--quiet", "HEAD"], {
      allowFailure: true,
    });
    if (!head.success || head.stdout.trim() !== localRef) return;
    await runGitCommand(
      executor,
      directory,
      ["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", targetCommit],
      { allowFailure: true },
    );
    return;
  }
  await runGitCommand(
    executor,
    directory,
    [
      "fetch",
      "--no-tags",
      "--no-prune",
      "--no-write-fetch-head",
      "--no-recurse-submodules",
      "--",
      ".",
      `${targetCommit}:${localRef}`,
    ],
    { allowFailure: true },
  );
}

async function resolveRemoteTargetForLocalBranch(
  git: Pick<GitService, "getBranchUpstream" | "parseRemoteBranchReference" | "hasRemote">,
  directory: string,
  branchName: string,
): Promise<{ remote: string; remoteBranch: string } | null> {
  const upstream = await git.getBranchUpstream(directory, branchName);
  if (upstream) {
    const parsed = await git.parseRemoteBranchReference(directory, upstream);
    if (parsed) {
      const remote = parsed.ref.slice(0, parsed.ref.length - parsed.branch.length - 1);
      if (remote) {
        return { remote, remoteBranch: parsed.branch };
      }
    }
  }
  if (await git.hasRemote(directory, "origin")) {
    return { remote: "origin", remoteBranch: branchName };
  }
  return null;
}

export async function refreshBaseBranchAndFastForwardWorktree(options: {
  executor: CommandExecutor;
  git: Pick<
    GitService,
    | "getBranchUpstream"
    | "hasRemote"
    | "listWorktrees"
    | "parseRemoteBranchReference"
  >;
  repoDirectory: string;
  worktreeDirectory: string;
  baseBranch: string;
  directBranch?: boolean;
  onInfo?: (message: string) => void;
  onDebug?: (message: string) => void;
}): Promise<{ updated: boolean; targetCommit: string | null }> {
  const {
    executor,
    git,
    repoDirectory,
    worktreeDirectory,
    baseBranch,
    directBranch = false,
    onInfo,
    onDebug,
  } = options;

  if (!(await isWorkingTreeClean(executor, worktreeDirectory))) {
    onDebug?.(`Skipped base-branch pull for dirty worktree: ${worktreeDirectory}`);
    return { updated: false, targetCommit: null };
  }

  let targetCommit: string | null = null;
  const normalizedBase = baseBranch.startsWith("refs/remotes/")
    ? baseBranch.slice("refs/remotes/".length)
    : baseBranch.startsWith("refs/heads/")
      ? baseBranch.slice("refs/heads/".length)
      : baseBranch;
  const remoteBase = baseBranch.startsWith("refs/heads/")
    ? null
    : await git.parseRemoteBranchReference(repoDirectory, normalizedBase);

  if (remoteBase) {
    const remote = remoteBase.ref.slice(0, remoteBase.ref.length - remoteBase.branch.length - 1);
    if (remote) {
      onInfo?.(`Fetching remote base branch ${remoteBase.ref} before sending first draft message`);
      targetCommit = await fetchRemoteBranchRef(executor, repoDirectory, remote, remoteBase.branch);
    }
    if (!targetCommit) {
      targetCommit = await resolveCommit(executor, repoDirectory, `refs/remotes/${remoteBase.ref}`);
    }
  } else {
    const remoteTarget = await resolveRemoteTargetForLocalBranch(git, repoDirectory, normalizedBase);
    let remoteCommit: string | null = null;
    if (remoteTarget) {
      onInfo?.(
        `Pulling latest changes for base branch ${normalizedBase} (${remoteTarget.remote}/${remoteTarget.remoteBranch})`,
      );
      remoteCommit = await fetchRemoteBranchRef(
        executor,
        repoDirectory,
        remoteTarget.remote,
        remoteTarget.remoteBranch,
      );
      if (remoteCommit && !directBranch) {
        await fastForwardLocalBranchSafely(executor, git, repoDirectory, normalizedBase, remoteCommit);
      }
    }

    const localCommit = await resolveCommit(executor, repoDirectory, `refs/heads/${normalizedBase}`);
    if (remoteCommit && (!localCommit || (await isCommitAncestor(executor, repoDirectory, localCommit, remoteCommit)))) {
      targetCommit = remoteCommit;
    } else {
      targetCommit = localCommit;
    }
  }

  if (!targetCommit) {
    onDebug?.(`No target commit resolved while refreshing base branch '${baseBranch}'`);
    return { updated: false, targetCommit: null };
  }

  const headBefore = await resolveCommit(executor, worktreeDirectory, "HEAD");
  if (headBefore === targetCommit) {
    return { updated: false, targetCommit };
  }

  const mergeResult = await runGitCommand(
    executor,
    worktreeDirectory,
    ["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", targetCommit],
    { allowFailure: true },
  );
  if (!mergeResult.success) {
    onDebug?.(`Fast-forward merge of base branch '${baseBranch}' into worktree skipped: ${mergeResult.stderr}`);
    return { updated: false, targetCommit: null };
  }

  onInfo?.(`Fast-forwarded worktree to latest base branch '${baseBranch}' (${targetCommit.slice(0, 8)})`);
  return { updated: true, targetCommit };
}

export async function pullStandaloneBranchSafely(options: {
  executor: CommandExecutor;
  git: Pick<
    GitService,
    | "getBranchUpstream"
    | "getSymbolicBranch"
    | "hasRemote"
    | "parseRemoteBranchReference"
  >;
  directory: string;
  onInfo?: (message: string) => void;
  onDebug?: (message: string) => void;
}): Promise<boolean> {
  const { executor, git, directory, onInfo, onDebug } = options;

  if (!(await isWorkingTreeClean(executor, directory))) {
    onDebug?.(`Skipped base-branch pull for dirty checkout: ${directory}`);
    return false;
  }

  const branchName = await git.getSymbolicBranch(directory);
  if (!branchName) {
    onDebug?.(`Skipped base-branch pull for detached HEAD checkout: ${directory}`);
    return false;
  }

  const remoteTarget = await resolveRemoteTargetForLocalBranch(git, directory, branchName);
  if (!remoteTarget) {
    onDebug?.(`Skipped base-branch pull for '${branchName}' (no remote configured)`);
    return false;
  }

  onInfo?.(`Pulling latest changes for branch ${branchName} (${remoteTarget.remote}/${remoteTarget.remoteBranch})`);
  const remoteCommit = await fetchRemoteBranchRef(
    executor,
    directory,
    remoteTarget.remote,
    remoteTarget.remoteBranch,
  );
  if (!remoteCommit) {
    onDebug?.(`Could not fetch ${remoteTarget.remote}/${remoteTarget.remoteBranch}`);
    return false;
  }

  const headBefore = await resolveCommit(executor, directory, "HEAD");
  if (headBefore === remoteCommit) {
    return false;
  }

  const mergeResult = await runGitCommand(
    executor,
    directory,
    ["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", remoteCommit],
    { allowFailure: true },
  );
  if (!mergeResult.success) {
    onDebug?.(`Fast-forward pull skipped for '${branchName}': ${mergeResult.stderr}`);
    return false;
  }
  onInfo?.(`Fast-forwarded standalone checkout '${branchName}' to ${remoteCommit.slice(0, 8)}`);
  return true;
}

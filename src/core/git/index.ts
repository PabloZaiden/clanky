/**
 * Git service for Clanky.
 * Provides git operations using a CommandExecutor abstraction.
 * All operations are isolated to a specific directory.
 *
 * This file is the public facade — GitService delegates to sub-module functions.
 */

import type { CommandExecutor } from "../command-executor";

// Re-export all public types so callers can import from this module
export {
  GitCommandError,
  InvalidBranchNameError,
} from "./git-types";

import {
  isGitRepo,
  getCommonGitDirectory as getCommonGitDirectoryQuery,
  getCurrentBranch,
  getSymbolicBranch as getSymbolicBranchQuery,
  getBranches,
  getDefaultBranch,
  hasUncommittedChanges,
  branchExists,
  getBranchUpstream as getBranchUpstreamQuery,
  hasRemoteTrackingBranch as hasRemoteTrackingBranchQuery,
} from "./git-repo-query";
import {
  getRemoteUrl as getRemoteUrlRemote,
  hasRemote as hasRemoteRemote,
  parseRemoteBranchReference as parseRemoteBranchReferenceRemote,
  pull,
  pullBranch,
} from "./git-remote";
import type { RemoteBranchReference } from "./git-remote";
import {
  assertValidBranchName,
  checkoutBranch,
  checkoutRemoteBranch as checkoutRemoteBranchOperation,
  renameBranch as renameBranchOperation,
  deleteBranch,
  ensureBranch,
} from "./git-branch";
import {
  createWorktree,
  addWorktreeForExistingBranch,
  addWorktreeForRemoteBranch,
  ensureWorktreeRemoved,
  listWorktrees,
  ensureWorktreeExcluded,
  worktreeExists,
} from "./git-worktree";
import {
  ManagedPathService,
} from "../managed-path-service";
import { resolveGitDirectory } from "./git-core";

import type {
  EnsureBranchOptions,
  EnsureBranchResult,
} from "./git-types";

/**
 * GitService provides git operations for Clanky.
 * Uses a CommandExecutor for running git commands, allowing for both
 * local execution and remote execution through Mesh workers.
 */
export class GitService {
  private executor: CommandExecutor;
  private readonly managedPaths: ManagedPathService;

  constructor(executor: CommandExecutor) {
    this.executor = executor;
    this.managedPaths = new ManagedPathService();
  }

  static withExecutor(executor: CommandExecutor): GitService {
    return new GitService(executor);
  }

  // ─── Read-only queries ────────────────────────────────────────────────────

  async isGitRepo(directory: string): Promise<boolean> {
    return isGitRepo(this.executor, directory);
  }

  async getCommonGitDirectory(directory: string): Promise<string> {
    return getCommonGitDirectoryQuery(this.executor, directory);
  }

  async getCurrentBranch(directory: string): Promise<string> {
    return getCurrentBranch(this.executor, directory);
  }

  async getSymbolicBranch(directory: string): Promise<string | null> {
    return getSymbolicBranchQuery(this.executor, directory);
  }

  async getBranches(directory: string): Promise<{ name: string; current: boolean }[]> {
    return getBranches(this.executor, directory);
  }

  async getDefaultBranch(directory: string): Promise<string> {
    return getDefaultBranch(this.executor, directory);
  }

  async getRemoteUrl(directory: string, remote = "origin"): Promise<string> {
    return getRemoteUrlRemote(this.executor, directory, remote);
  }

  async hasRemote(directory: string, remote = "origin"): Promise<boolean> {
    return hasRemoteRemote(this.executor, directory, remote);
  }

  async parseRemoteBranchReference(
    directory: string,
    branchRef: string,
  ): Promise<RemoteBranchReference | null> {
    return parseRemoteBranchReferenceRemote(this.executor, directory, branchRef);
  }

  async hasUncommittedChanges(directory: string): Promise<boolean> {
    return hasUncommittedChanges(this.executor, directory);
  }

  async branchExists(directory: string, branchName: string): Promise<boolean> {
    return branchExists(this.executor, directory, branchName);
  }

  async getBranchUpstream(directory: string, branchName: string): Promise<string | null> {
    return getBranchUpstreamQuery(this.executor, directory, branchName);
  }

  async hasRemoteTrackingBranch(directory: string, branchName: string): Promise<boolean> {
    return hasRemoteTrackingBranchQuery(this.executor, directory, branchName);
  }

  // ─── Branch operations ────────────────────────────────────────────────────

  async assertValidBranchName(directory: string, branchName: string): Promise<void> {
    return assertValidBranchName(this.executor, directory, branchName);
  }

  async checkoutBranch(directory: string, branchName: string): Promise<void> {
    return checkoutBranch(this.executor, directory, branchName);
  }

  async checkoutRemoteBranch(
    directory: string,
    branchName: string,
    remoteRef: string,
  ): Promise<string> {
    return checkoutRemoteBranchOperation(this.executor, directory, branchName, remoteRef);
  }

  async renameBranch(directory: string, oldBranch: string, newBranch: string): Promise<void> {
    return renameBranchOperation(this.executor, directory, oldBranch, newBranch);
  }

  async deleteBranch(directory: string, branchName: string): Promise<void> {
    return deleteBranch(this.executor, directory, branchName);
  }

  async ensureBranch(
    directory: string,
    expectedBranch: string,
    options: EnsureBranchOptions = {}
  ): Promise<EnsureBranchResult> {
    return ensureBranch(this.executor, directory, expectedBranch, options);
  }

  // ─── Remote operations ────────────────────────────────────────────────────

  async pull(directory: string, branchName: string, remote = "origin"): Promise<boolean> {
    return pull(this.executor, directory, branchName, remote);
  }

  async pullBranch(directory: string, branchName: string, remote = "origin"): Promise<void> {
    return pullBranch(this.executor, directory, branchName, remote);
  }

  // ─── Worktree operations ──────────────────────────────────────────────────

  async getManagedWorktreePath(repoDirectory: string, identifier: string): Promise<string> {
    return this.managedPaths.getManagedWorktreePath(
      await resolveGitDirectory(this.executor, repoDirectory),
      identifier,
    );
  }

  async assertCanonicalManagedWorktreePath(
    repoDirectory: string,
    identifier: string,
    worktreePath: string,
  ): Promise<string> {
    return this.managedPaths.assertCanonicalManagedWorktreePath(
      await resolveGitDirectory(this.executor, repoDirectory),
      identifier,
      worktreePath,
    );
  }

  async createWorktree(
    repoDirectory: string,
    worktreePath: string,
    branchName: string,
    baseBranch?: string
  ): Promise<void> {
    return createWorktree(this.executor, repoDirectory, worktreePath, branchName, baseBranch);
  }

  async addWorktreeForExistingBranch(
    repoDirectory: string,
    worktreePath: string,
    branchName: string,
    options: { force?: boolean } = {},
  ): Promise<void> {
    return addWorktreeForExistingBranch(this.executor, repoDirectory, worktreePath, branchName, options);
  }

  async addWorktreeForRemoteBranch(
    repoDirectory: string,
    worktreePath: string,
    localBranchName: string,
    remoteBranchRef: string,
  ): Promise<void> {
    return addWorktreeForRemoteBranch(
      this.executor,
      repoDirectory,
      worktreePath,
      localBranchName,
      remoteBranchRef,
    );
  }

  async ensureWorktreeRemoved(
    repoDirectory: string,
    worktreePath: string,
    options?: { force?: boolean }
  ): Promise<void> {
    return ensureWorktreeRemoved(this.executor, repoDirectory, worktreePath, options);
  }

  async listWorktrees(
    repoDirectory: string
  ): Promise<Array<{ path: string; branch: string }>> {
    return listWorktrees(this.executor, repoDirectory);
  }

  async worktreeExists(repoDirectory: string, worktreePath: string): Promise<boolean> {
    return worktreeExists(this.executor, repoDirectory, worktreePath);
  }

  async ensureWorktreeExcluded(repoDirectory: string): Promise<void> {
    return ensureWorktreeExcluded(this.executor, repoDirectory);
  }
}

// Note: No singleton instance - GitService must be created with an executor
// Use backendManager.getCommandExecutorAsync() to get an executor

/**
 * Error thrown when the current branch doesn't match the expected branch.
 * Used for branch safety verification before git operations.
 */
export class BranchMismatchError extends Error {
  readonly code = "BRANCH_MISMATCH";
  readonly currentBranch: string;
  readonly expectedBranch: string;

  constructor(currentBranch: string, expectedBranch: string) {
    super(`Branch mismatch: expected '${expectedBranch}' but on '${currentBranch}'`);
    this.name = "BranchMismatchError";
    this.currentBranch = currentBranch;
    this.expectedBranch = expectedBranch;
  }
}

/**
 * Error thrown when a git command fails.
 * Preserves the command, exit code, and stderr for debugging.
 */
export class GitCommandError extends Error {
  readonly code = "GIT_COMMAND_FAILED";
  readonly command: string;
  readonly exitCode: number;
  readonly gitStderr: string;

  constructor(message: string, command: string, exitCode: number, stderr: string) {
    super(message);
    this.name = "GitCommandError";
    this.command = command;
    this.exitCode = exitCode;
    this.gitStderr = stderr;
  }
}

/**
 * Error thrown when a branch name fails git ref validation.
 */
export class InvalidBranchNameError extends Error {
  readonly code = "INVALID_BRANCH_NAME";
  readonly branchName: string;

  constructor(branchName: string, message = `Invalid git branch name: '${branchName}'`) {
    super(message);
    this.name = "InvalidBranchNameError";
    this.branchName = branchName;
  }
}

export interface GitCommandResult {
  success: boolean;
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface BranchVerificationResult {
  /** Whether the current branch matches the expected branch */
  matches: boolean;
  currentBranch: string;
  expectedBranch: string;
}

export interface EnsureBranchOptions {
  /** If true, checkout the expected branch if mismatch (default: false) */
  autoCheckout?: boolean;
}

export interface EnsureBranchResult {
  /** The current branch name (before any checkout) */
  currentBranch: string;
  expectedBranch: string;
  /** True if auto-checkout was performed */
  checkedOut?: boolean;
}

export interface FileDiff {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  additions: number | null;
  deletions: number | null;
  oldPath?: string;
}

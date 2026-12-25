import type { CommandExecutor } from "../command-executor";
import { runGitCommand, gitError } from "./git-core";
import type { FileDiff } from "./git-types";

async function getDiffForBase(
  executor: CommandExecutor,
  directory: string,
  diffBase: string,
  replacementPath?: string,
): Promise<FileDiff[]> {
  const args = [
    "diff", "--no-ext-diff", "--no-textconv", "--find-renames", "--raw", "--numstat", "-z",
    ...(replacementPath ? replacementTarget(diffBase, replacementPath) : [diffBase, "--"]),
  ];
  const result = await runGitCommand(executor, directory, args);
  if (!result.success) {
    throw gitError("Failed to get diff", result, args);
  }

  const entries = result.stdout.split("\0");
  const diffs: Array<Omit<FileDiff, "additions" | "deletions">> = [];
  let index = 0;
  while (entries[index]?.startsWith(":")) {
    const header = entries[index++]!;
    const change = header.slice(header.lastIndexOf(" ") + 1).charAt(0);
    const sourcePath = entries[index++];
    const path = change === "R" || change === "C" ? entries[index++] : sourcePath;
    if (!path) throw new Error("Git returned an invalid changed-file record.");
    diffs.push({
      path,
      status: change === "A" || change === "C" ? "added"
        : change === "D" ? "deleted" : change === "R" ? "renamed" : "modified",
      ...(change === "R" ? { oldPath: sourcePath } : {}),
    });
  }
  const stats = parseNullDelimitedNumstat(entries, index);
  return diffs.map((file) => {
    const counts = stats.get(file.path);
    if (!counts) throw new Error("Git returned a changed file without its statistics.");
    return { ...file, ...counts };
  });
}

function parseNullDelimitedNumstat(entries: string[], index: number): Map<string, { additions: number; deletions: number }> {
  const stats = new Map<string, { additions: number; deletions: number }>();
  while (index < entries.length - 1) {
    const entry = entries[index++]!;
    const firstTab = entry.indexOf("\t");
    const secondTab = entry.indexOf("\t", firstTab + 1);
    if (firstTab < 0 || secondTab < 0) continue;
    let path = entry.slice(secondTab + 1);
    if (!path) {
      index++;
      path = entries[index++] ?? "";
    }
    stats.set(path, {
      additions: Number.parseInt(entry.slice(0, firstTab), 10) || 0,
      deletions: Number.parseInt(entry.slice(firstTab + 1, secondTab), 10) || 0,
    });
  }
  return stats;
}

async function getWorkingTreeDiffBase(
  executor: CommandExecutor,
  directory: string,
  baseBranch: string,
): Promise<{ repository: string; base: string; baseRef: string }> {
  const rootArgs = ["rev-parse", "--show-toplevel"];
  const root = await runGitCommand(executor, directory, rootArgs);
  if (!root.success) throw gitError("Failed to locate the repository", root, rootArgs);
  const repository = root.stdout.trim();
  let baseRef: string;
  let base: string;
  const headArgs = ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"];
  const head = await runGitCommand(executor, repository, headArgs, { allowFailure: true });
  if (head.success) {
    const resolved = await resolveDiffBaseRef(executor, repository, baseBranch);
    if (!resolved) throw new Error(`The comparison branch '${baseBranch}' is unavailable.`);
    baseRef = resolved;
    const baseArgs = ["merge-base", "HEAD", baseRef];
    const mergeBase = await runGitCommand(executor, repository, baseArgs);
    if (!mergeBase.success || !mergeBase.stdout.trim()) {
      throw gitError("Failed to determine the branch comparison base", mergeBase, baseArgs);
    }
    base = mergeBase.stdout.trim();
  } else {
    const symbolic = await runGitCommand(executor, repository, ["symbolic-ref", "--quiet", "HEAD"], { allowFailure: true });
    const ref = symbolic.success
      ? await runGitCommand(executor, repository, ["show-ref", "--verify", "--quiet", symbolic.stdout.trim()], { allowFailure: true })
      : undefined;
    if (ref?.exitCode !== 1) throw gitError("The repository HEAD could not be read", head, headArgs);
    // hash-object without -w computes the empty tree without writing an object or index.
    const emptyArgs = ["hash-object", "-t", "tree", "--", "/dev/null"];
    const empty = await runGitCommand(executor, repository, emptyArgs);
    if (!empty.success) throw gitError("Failed to compare the initial files", empty, emptyArgs);
    base = empty.stdout.trim();
    baseRef = "empty tree";
  }
  return { repository, base, baseRef };
}

async function getUntrackedPaths(executor: CommandExecutor, repository: string): Promise<Set<string>> {
  const args = ["ls-files", "--others", "--exclude-standard", "-z"];
  const result = await runGitCommand(executor, repository, args);
  if (!result.success) throw gitError("Failed to read untracked files", result, args);
  return new Set(result.stdout.split("\0").filter(Boolean));
}

// After `git rm --cached`, compare the base blob directly with the remaining
// working copy so the index deletion doesn't hide it or create a second row.
function replacementTarget(base: string, path: string): string[] {
  return [`${base}:${path}`, "--", `:(literal)${path}`];
}

export async function getWorkingTreeDiff(
  executor: CommandExecutor,
  directory: string,
  baseBranch: string,
  baseCommit?: string,
): Promise<{ files: FileDiff[]; base: string; baseRef: string }> {
  const { repository, base, baseRef } = baseCommit
    ? { repository: directory, base: baseCommit, baseRef: baseBranch }
    : await getWorkingTreeDiffBase(executor, directory, baseBranch);
  const tracked = await getDiffForBase(executor, repository, base);
  const untracked = await getUntrackedPaths(executor, repository);
  const files: FileDiff[] = [];
  for (const file of tracked) {
    if (file.status === "deleted" && untracked.delete(file.path)) {
      files.push(...await getDiffForBase(executor, repository, base, file.path));
    } else {
      files.push(file);
    }
  }
  for (const path of untracked) {
    files.push({ path, status: "added", additions: null, deletions: null });
  }
  return { files, base, baseRef };
}

export async function getWorkingTreeFileDiff(
  executor: CommandExecutor,
  directory: string,
  base: string,
  path: string,
) {
  const rootArgs = ["rev-parse", "--show-toplevel"];
  const root = await runGitCommand(executor, directory, rootArgs);
  if (!root.success) throw gitError("Failed to locate the repository", root, rootArgs);
  const repository = root.stdout.trim();
  const tracked = (await getDiffForBase(executor, repository, base)).find((file) => file.path === path);
  const untracked = (!tracked || tracked.status === "deleted")
    && (await getUntrackedPaths(executor, repository)).has(path);
  if (!tracked && !untracked) return null;
  let target: string[];
  if (!tracked) {
    target = ["--", "/dev/null", path];
  } else if (untracked) {
    target = replacementTarget(base, path);
    tracked.status = "modified";
  } else {
    target = [base, "--", `:(literal)${path}`];
    if (tracked.oldPath) target.push(`:(literal)${tracked.oldPath}`);
  }
  const args = [
    "diff",
    ...(!tracked ? ["--no-index"] : ["--find-renames"]),
    "--no-ext-diff", "--no-textconv", "--no-color", "--numstat", "--patch", "-z",
    ...target,
  ];
  const result = await runGitCommand(executor, repository, args, { allowFailure: !tracked });
  if (!result.success && !(!tracked && result.exitCode === 1)) {
    throw gitError("Failed to read the file patch", result, args);
  }
  if (tracked && untracked && !result.stdout) return null;
  const entries = result.stdout.split("\0");
  const stats = parseNullDelimitedNumstat(entries, 0).get(path);
  if (!stats) throw new Error("The file changed while its patch was being read; refresh the change list.");
  return {
    ...(tracked ?? { path, status: "added" as const }), ...stats,
    patch: entries.at(-1)!,
  };
}

async function resolveDiffBaseRef(
  executor: CommandExecutor,
  directory: string,
  baseBranch: string,
): Promise<string | null> {
  const verifyResult = await runGitCommand(
    executor,
    directory,
    ["rev-parse", "--verify", "--quiet", `${baseBranch}^{commit}`],
    { allowFailure: true },
  );
  if (verifyResult.success) {
    return baseBranch;
  }

  const localBranch = localBranchNameForRemoteRef(baseBranch);
  if (!localBranch) {
    return null;
  }

  const localVerifyResult = await runGitCommand(
    executor,
    directory,
    ["rev-parse", "--verify", "--quiet", `refs/heads/${localBranch}^{commit}`],
    { allowFailure: true },
  );
  return localVerifyResult.success ? localBranch : null;
}

function localBranchNameForRemoteRef(ref: string): string | null {
  const fullRemoteMatch = ref.match(/^refs\/remotes\/[^/]+\/(.+)$/);
  if (fullRemoteMatch?.[1]) {
    return fullRemoteMatch[1];
  }

  const shortRemoteMatch = ref.match(/^origin\/(.+)$/);
  if (shortRemoteMatch?.[1]) {
    return shortRemoteMatch[1];
  }

  return null;
}

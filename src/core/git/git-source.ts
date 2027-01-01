import { createHash } from "node:crypto";
import { DomainError } from "../../domain/domain-error";
import type { CommandExecutor } from "../command-executor";
import { normalizeExecutionRoot } from "../execution-path";
import { gitError, runGitCommand } from "./git-core";

const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function unavailable(message: string, cause?: unknown) {
  return new DomainError("git_source_unavailable", message, { cause });
}

async function read(executor: CommandExecutor, directory: string, args: string[], message: string) {
  const result = await runGitCommand(executor, directory, args, { allowFailure: true });
  if (!result.success) throw unavailable(message, gitError(message, result, args));
  return result.stdout;
}

export async function gitSourceRoot(executor: CommandExecutor, directory: string): Promise<string> {
  const root = await read(executor, directory, ["rev-parse", "--show-toplevel"], "The repository root is unavailable.");
  return normalizeExecutionRoot(root.replace(/\n$/, ""));
}

export async function readBranchRevision(executor: CommandExecutor, directory: string, ref: string) {
  const message = "The selected Git branch is unavailable.";
  if (!/^refs\/(?:heads|remotes)\//.test(ref)) throw unavailable(message);
  await read(executor, directory, ["check-ref-format", ref], message);
  const commit = (await read(executor, directory, ["rev-parse", "--verify", `${ref}^{commit}`], message)).trim();
  if (!objectId.test(commit)) throw unavailable(message);
  return { ref, commit };
}

export async function fetchDefaultRevision(executor: CommandExecutor, directory: string, localBase?: string) {
  const names = await read(executor, directory, ["remote"], "Could not list Git remotes.");
  const remotes = names.split(/\r?\n/).filter(Boolean);
  const remote = remotes.includes("origin") ? "origin" : remotes[0];
  let ref: string;
  let expected: string | undefined;
  if (remote) {
    if (remote !== "origin" && remotes.length !== 1) throw unavailable("Choose a default Git remote.");
    const head = await read(executor, directory, ["ls-remote", "--symref", "--", remote, "HEAD"],
      "Could not contact the default Git remote.");
    const branch = head.match(/^ref: refs\/heads\/([^\t\r\n]+)\tHEAD$/m)?.[1];
    expected = head.match(/^([0-9a-f]+)\tHEAD$/m)?.[1];
    if (!branch || !expected || !objectId.test(expected)) throw unavailable("The remote default branch is unknown.");
    ref = `refs/remotes/${remote}/${branch}`;
    const current = await runGitCommand(executor, directory, ["rev-parse", "--verify", `${ref}^{commit}`], { allowFailure: true });
    if (current.success && current.stdout.trim() === expected) {
      return { ref, commit: expected };
    }
    // Ignore configured mappings and never update FETCH_HEAD, local branches or the checkout.
    await read(executor, directory, [
      "fetch", "--no-tags", "--no-prune", "--no-recurse-submodules", "--no-write-fetch-head", "--refmap=",
      "--", remote, `+refs/heads/${branch}:${ref}`,
    ], "Could not fetch the remote default branch.");
  } else {
    const message = "Configure init.defaultBranch for this local Git repository.";
    if (localBase) {
      ref = localBase;
    } else {
      const branch = await read(executor, directory, ["config", "--get", "init.defaultBranch"], message);
      ref = `refs/heads/${branch.replace(/\n$/, "")}`;
    }
    if (!ref.startsWith("refs/heads/")) throw unavailable(message);
    await read(executor, directory, ["check-ref-format", ref], message);
  }
  const commit = (await read(executor, directory, ["rev-parse", "--verify", `${ref}^{commit}`],
    "The default branch does not point to a commit.")).trim();
  if (!objectId.test(commit) || (expected && expected !== commit)) {
    throw unavailable("The default branch changed while it was being fetched.");
  }
  return { ref, commit };
}

export async function listRevisionTree(executor: CommandExecutor, directory: string, commit: string, path: string) {
  if (!objectId.test(commit)) throw unavailable("Invalid Git commit.");
  const tree = await read(executor, directory, ["ls-tree", "--full-tree", "-rtz", commit, "--", path],
    "Could not list the Git source tree.");
  if (!tree) return [];
  if (!tree.endsWith("\0")) throw unavailable("Incomplete Git tree listing.");
  return tree.slice(0, -1).split("\0").map((entry) => {
    const [header, ...parts] = entry.split("\t");
    const [mode, type, id] = header!.split(" ");
    const name = parts.join("\t");
    if (!id || !objectId.test(id) || !name || name.includes("\uFFFD")) throw unavailable("Invalid Git tree entry.");
    return { path: name, id, directory: type === "tree", file: mode === "100644" || mode === "100755" };
  });
}

export async function readRevisionFile(executor: CommandExecutor, directory: string, id: string): Promise<string> {
  if (!objectId.test(id)) throw unavailable("Invalid Git blob.");
  const text = await read(executor, directory, ["cat-file", "blob", id], "Could not read a Git source file.");
  // Git RPC returns decoded text. Reject lossy decoding and restore a BOM stripped by the decoder.
  const matches = (value: string) => createHash(id.length === 40 ? "sha1" : "sha256")
    .update(`blob ${Buffer.byteLength(value)}\0`).update(value).digest("hex") === id;
  if (matches(text)) return text;
  if (matches(`\uFEFF${text}`)) return `\uFEFF${text}`;
  throw unavailable("A Git source file was not received as intact UTF-8.");
}

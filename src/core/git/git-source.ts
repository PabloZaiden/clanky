import { createHash } from "node:crypto";
import { DomainError } from "../../domain/domain-error";
import type { CommandExecutor } from "../command-executor";
import { normalizeExecutionRoot } from "../execution-path";
import { gitError, runGitCommand } from "./git-core";

const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const BATCH_CAT_FILE_LIMIT = 100;

function unavailable(message: string, cause?: unknown) {
  return new DomainError("git_source_unavailable", message, { cause });
}

function isValidBranchRef(ref: string): boolean {
  if (!/^refs\/(?:heads|remotes)\//.test(ref)) return false;
  if (ref.endsWith("/") || ref.endsWith(".") || ref.includes("//") || ref.includes("..") || ref.includes("@{")) {
    return false;
  }
  for (let i = 0; i < ref.length; i++) {
    const code = ref.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  if (/[~^:?*[\\]/.test(ref)) return false;
  const parts = ref.split("/");
  if (parts.length < 3) return false;
  for (const part of parts) {
    if (!part || part.startsWith(".") || part.endsWith(".lock")) return false;
  }
  return true;
}

function matchesGitBlob(id: string, value: string): boolean {
  return createHash(id.length === 40 ? "sha1" : "sha256")
    .update(`blob ${Buffer.byteLength(value)}\0`)
    .update(value)
    .digest("hex") === id;
}

function restoreValidatedBlob(id: string, text: string): string | null {
  if (matchesGitBlob(id, text)) return text;
  if (matchesGitBlob(id, `\uFEFF${text}`)) return `\uFEFF${text}`;
  return null;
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

export async function readBranchSourceRevision(executor: CommandExecutor, directory: string, ref: string) {
  const message = "The selected Git branch is unavailable.";
  if (!isValidBranchRef(ref)) throw unavailable(message);
  const output = await read(
    executor,
    directory,
    ["rev-parse", "--show-toplevel", "--verify", `${ref}^{commit}`],
    message,
  );
  const lines = output.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
  if (lines.length !== 2) throw unavailable(message);
  const root = normalizeExecutionRoot(lines[0]!);
  const commit = lines[1]!.trim();
  if (!root || !objectId.test(commit)) throw unavailable(message);
  return { directory: root, ref, commit };
}

export async function readBranchRevision(executor: CommandExecutor, directory: string, ref: string) {
  const message = "The selected Git branch is unavailable.";
  if (!isValidBranchRef(ref)) throw unavailable(message);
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
  const validated = restoreValidatedBlob(id, text);
  if (validated !== null) return validated;
  throw unavailable("A Git source file was not received as intact UTF-8.");
}

function parseBatchedBlobs(stdout: string, expectedIds: readonly string[]): Map<string, string> | null {
  const buffer = Buffer.from(stdout, "utf8");
  const result = new Map<string, string>();
  let offset = 0;

  for (const expectedId of expectedIds) {
    const headerEnd = buffer.indexOf(0x0a, offset);
    if (headerEnd < 0) return null;
    const header = buffer.subarray(offset, headerEnd).toString("utf8");
    const parts = header.split(" ");
    if (parts.length !== 3 || parts[0] !== expectedId || parts[1] !== "blob") return null;
    const size = Number(parts[2]);
    if (!Number.isSafeInteger(size) || size < 0) return null;
    const contentStart = headerEnd + 1;
    const contentEnd = contentStart + size;
    if (contentEnd >= buffer.length || buffer[contentEnd] !== 0x0a) return null;
    const text = buffer.subarray(contentStart, contentEnd).toString("utf8");
    if (!matchesGitBlob(expectedId, text)) return null;
    result.set(expectedId, text);
    offset = contentEnd + 1;
  }

  return offset === buffer.length ? result : null;
}

export async function readRevisionFiles(
  executor: CommandExecutor,
  directory: string,
  ids: readonly string[],
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(ids.filter((id) => objectId.test(id)))];
  const result = new Map<string, string>();
  if (uniqueIds.length === 0) return result;
  if (uniqueIds.length === 1) {
    try {
      result.set(uniqueIds[0]!, await readRevisionFile(executor, directory, uniqueIds[0]!));
    } catch {
      // Missing entries fall back to per-file error handling at the caller.
    }
    return result;
  }

  for (let start = 0; start < uniqueIds.length; start += BATCH_CAT_FILE_LIMIT) {
    const chunk = uniqueIds.slice(start, start + BATCH_CAT_FILE_LIMIT);
    let parsed: Map<string, string> | null = null;
    try {
      const batch = await executor.exec(
        "sh",
        ["-c", 'printf "%s\\n" "$@" | git cat-file --batch', "_", ...chunk],
        { cwd: directory, logFailures: false },
      );
      if (batch.success) {
        parsed = parseBatchedBlobs(batch.stdout, chunk);
      }
    } catch {
      parsed = null;
    }

    if (parsed) {
      for (const [id, content] of parsed) {
        result.set(id, content);
      }
      continue;
    }

    await Promise.all(chunk.map(async (id) => {
      try {
        result.set(id, await readRevisionFile(executor, directory, id));
      } catch {
        // Missing entries fall back to per-file error handling at the caller.
      }
    }));
  }

  return result;
}

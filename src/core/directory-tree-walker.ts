/**
 * Executor-backed traversal shared by native Mesh workers and explorer fallback.
 */

import { createLogger } from "@pablozaiden/webapp/server";
import type { FileSystemTreeEntry } from "@/shared/file-system";
import type { CommandExecutor, FileSystemTreeOptions } from "./command-executor";
import { joinExecutionPath } from "./execution-path";
import { DomainError } from "../domain/domain-error";

const DIRECTORY_CONCURRENCY = 8;
const log = createLogger("core:directory-tree-walker");

export function isDirectoryListingUnavailable(error: unknown): boolean {
  if (error instanceof DomainError) {
    return error.code === "directory_listing_unavailable";
  }
  return error instanceof Error && "code" in error && (
    error.code === "EACCES" || error.code === "EPERM"
    || error.code === "ENOENT" || error.code === "ENOTDIR"
  );
}

export function createDirectoryDeferralPredicate(
  options: Pick<FileSystemTreeOptions, "deferredDirectoryNames" | "deferDotDirectories">,
): (name: string) => boolean {
  const deferredNames = new Set(options.deferredDirectoryNames);
  return (name) => deferredNames.has(name) || (options.deferDotDirectories === true && name.startsWith("."));
}

export async function walkDirectoryTree(
  executor: CommandExecutor,
  rootDirectory: string,
  options: FileSystemTreeOptions & { maxResultBytes?: number },
): Promise<FileSystemTreeEntry[]> {
  const shouldDeferDirectory = createDirectoryDeferralPredicate(options);
  const result: FileSystemTreeEntry[] = [];
  const pendingDirectories = [""];
  const skippedDirectories = new Set<string>();
  let resultBytes = 2;

  while (pendingDirectories.length > 0) {
    options.signal?.throwIfAborted();
    const directories = pendingDirectories.splice(0, DIRECTORY_CONCURRENCY);
    const listings = await Promise.allSettled(directories.map(async (directory) => {
      try {
        const entries = await executor.listDirectoryEntries(
          joinExecutionPath(executor.pathStyle, rootDirectory, directory),
          { includeHidden: options.includeHidden, signal: options.signal },
        );
        return { directory, entries };
      } catch (error) {
        if (!directory || !isDirectoryListingUnavailable(error)) throw error;
        return { directory, entries: null };
      }
    }));
    options.signal?.throwIfAborted();
    for (const listing of listings) {
      if (listing.status === "rejected") {
        throw listing.reason;
      }
      const { directory, entries } = listing.value;
      if (entries === null) {
        skippedDirectories.add(directory);
        continue;
      }
      for (const entry of entries) {
        options.signal?.throwIfAborted();
        const path = joinExecutionPath(executor.pathStyle, directory, entry.name);
        const node: FileSystemTreeEntry = {
          path,
          kind: entry.kind,
          isSymbolicLink: entry.isSymbolicLink,
        };
        if (options.maxResultBytes !== undefined) {
          resultBytes += Buffer.byteLength(JSON.stringify(node), "utf8")
            + (result.length > 0 ? 1 : 0);
          if (resultBytes > options.maxResultBytes) {
            throw new DomainError(
              "directory_tree_size_limit_exceeded",
              "The directory tree exceeds the aggregate size limit.",
              { details: { maxResultBytes: options.maxResultBytes } },
            );
          }
        }
        result.push(node);
        if (
          entry.kind === "directory"
          && !entry.isSymbolicLink
          && !shouldDeferDirectory(entry.name)
        ) {
          pendingDirectories.push(path);
        }
      }
    }
  }
  if (skippedDirectories.size > 0) {
    log.warn("Skipped unavailable subdirectories while loading the file tree", {
      count: skippedDirectories.size,
    });
    return result.filter((entry) => !skippedDirectories.has(entry.path));
  }
  return result;
}

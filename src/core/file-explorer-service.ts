/**
 * Generic file explorer service for executor-backed roots.
 */

import { posix as pathPosix } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  ByteRange,
  WorkspaceFileKind,
  WorkspaceFileEntry,
  WorkspaceFileNode,
} from "@/shared";
import { isDomainError } from "../domain/domain-error";
import type {
  CommandExecutor,
  FileMoveResult,
  FileSystemMetadata,
} from "./command-executor";
import { createDirectoryDeferralPredicate, walkDirectoryTree } from "./directory-tree-walker";
import {
  FileExplorerConflictError,
  FileExplorerError,
  fileExplorerOperationError,
} from "./file-explorer-errors";
import {
  detectBrowserImageMimeType,
  getBrowserImageMimeType,
} from "../utils/workspace-file-images";
import {
  getBrowserVideoMimeType,
  type BrowserRenderableVideoMimeType,
} from "../utils/workspace-file-videos";
import { getPdfMimeType } from "../utils/workspace-file-pdfs";
import {
  basenameExecutionPath,
  executionPathsEqual,
  joinExecutionPath,
  normalizeExecutionPath,
  normalizeExecutionRoot,
  relativeExecutionPath,
  resolveExecutionPathUnscoped,
} from "./execution-path";
import { MANAGED_WORKTREE_DIRECTORY_NAME } from "./managed-path-service";

export { FileExplorerConflictError } from "./file-explorer-errors";

const FULL_TREE_DEFERRED_DIRECTORY_NAMES = [
  ".git",
  MANAGED_WORKTREE_DIRECTORY_NAME, // Also defer worktrees on Mesh workers that only match exact names.
  "node_modules",
  ".next",
  "dist",
  "build",
  "coverage",
  "vendor",
  "target",
  "obj",
  "bin",
  ".venv",
  "venv",
  "env",
  "__pycache__",
  ".tox",
  ".nox",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".gradle",
  ".terraform",
  ".dart_tool",
  ".pub-cache",
  ".nuget",
  "Pods",
] as const;
const FULL_TREE_OPTIONS = {
  includeHidden: true,
  deferredDirectoryNames: FULL_TREE_DEFERRED_DIRECTORY_NAMES,
  deferDotDirectories: true,
};
const shouldDeferFullTreeDirectory = createDirectoryDeferralPredicate(FULL_TREE_OPTIONS);

export interface FileExplorerTarget {
  id: string;
  /** Default navigation directory; it is not a filesystem access boundary. */
  rootDirectory: string;
  executor: CommandExecutor;
  commandExecutionAvailable?: boolean;
  fileSystemIdentity?: string;
  fileSystemTarget?: string;
}

export interface FileExplorerListResult {
  directory: string;
  entries: WorkspaceFileNode[];
}

export interface FileExplorerTreeResult {
  entriesByDirectory: Record<string, WorkspaceFileNode[]>;
}

export interface FileExplorerReadResult {
  file: WorkspaceFileEntry;
  content: string;
}

export interface FileExplorerImageReadResult {
  file: WorkspaceFileEntry;
  contentType: string;
  data: Uint8Array;
}

export interface FileExplorerVideoPreviewMetadataResult {
  file: WorkspaceFileEntry;
  contentType: BrowserRenderableVideoMimeType;
}

export interface FileExplorerVideoReadResult extends FileExplorerVideoPreviewMetadataResult {
  stream: ReadableStream<Uint8Array>;
  range: ByteRange | undefined;
  rangeFallback: boolean;
}

export interface FileExplorerDownloadReadResult {
  file: WorkspaceFileEntry;
  contentType: string;
  stream: ReadableStream<Uint8Array>;
}

export interface FileExplorerDownloadMetadataResult {
  file: WorkspaceFileEntry;
  contentType: string;
}

export interface FileExplorerWriteResult {
  success: true;
  file: WorkspaceFileEntry;
  overwritten: boolean;
}

export interface FileExplorerRenameResult {
  success: true;
  file: WorkspaceFileEntry;
  previousPath: string;
  overwritten: boolean;
}

export interface FileExplorerDeleteResult {
  success: true;
  deletedPath: string;
  kind: WorkspaceFileKind;
}

export interface FileExplorerUploadSessionResult {
  uploadId: string;
  path: string;
  directory: string;
  fileName: string;
  size: number;
}

export interface FileExplorerUploadChunkResult {
  success: true;
  uploadId: string;
  bytesWritten: number;
  nextOffset: number;
}

export interface FileExplorerUploadCompleteResult {
  success: true;
  file: WorkspaceFileEntry;
  overwritten: boolean;
}

export interface FileExplorerUploadCancelResult {
  success: true;
  uploadId: string;
}

interface FileExplorerUploadSession {
  id: string;
  targetId: string;
  rootDirectory: string;
  directory: string;
  fileName: string;
  relativePath: string;
  finalAbsolutePath: string;
  tempAbsolutePath: string;
  size: number;
  overwrite: boolean;
  bytesWritten: number;
  createdAt: number;
  lastTouchedAt: number;
}

const UPLOAD_TEMP_DIRECTORY_NAME = ".clanky-upload-tmp";
const UPLOAD_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_UPLOAD_SESSIONS = 100;
const FALLBACK_SEARCH_TIMEOUT_MS = 5_000;
const FALLBACK_SEARCH_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const uploadSessions = new Map<string, FileExplorerUploadSession>();

interface FileExplorerMetadataOptions {
  includeContentHash?: boolean;
  signal?: AbortSignal;
}

export async function resolveFileExplorerRootDirectory(
  executor: CommandExecutor,
  defaultRootDirectory: string,
  requestedStartDirectory?: string,
): Promise<string> {
  const normalizedDefaultRootDirectory = normalizeExecutionRoot(defaultRootDirectory);
  const trimmedStartDirectory = requestedStartDirectory?.trim();
  if (!trimmedStartDirectory) {
    return normalizedDefaultRootDirectory;
  }

  const normalizedRootDirectory = resolveExecutionPathUnscoped(
    normalizedDefaultRootDirectory,
    trimmedStartDirectory,
  );
  if (normalizedRootDirectory === normalizedDefaultRootDirectory) {
    return normalizedRootDirectory;
  }

  const metadata = await executor.getFileMetadata(normalizedRootDirectory, {
    includeContentHash: false,
  });
  if (metadata?.kind === "directory") {
    return normalizedRootDirectory;
  }
  if (metadata?.kind === "file") {
    throw new FileExplorerError(
      "invalid_start_directory_type",
      "Requested start directory is not a directory",
    );
  }
  throw new FileExplorerError(
    "start_directory_not_found",
    "Requested start directory does not exist",
  );
}

function toRelativePath(rootDirectory: string, absolutePath: string): string {
  const root = normalizeExecutionRoot(rootDirectory);
  const normalizedPath = normalizeExecutionPath(absolutePath);
  const relativePath = relativeExecutionPath(root, normalizedPath);
  return relativePath === "." ? "" : relativePath;
}

function assertOverwriteKindCompatible(
  existingFile: WorkspaceFileEntry | null,
  replacementKind: WorkspaceFileKind,
): void {
  if (!existingFile) {
    return;
  }
  if (existingFile.kind === "directory") {
    throw new FileExplorerConflictError("Destination already exists as a directory", existingFile);
  }
  if (existingFile.kind !== replacementKind) {
    throw new FileExplorerConflictError("Destination already exists with a different type", existingFile);
  }
}

async function throwMoveFailure(
  target: FileExplorerTarget,
  destinationAbsolutePath: string,
  result: Extract<FileMoveResult, { success: false }>,
  sourceMissingCode: "file_not_found" | "invalid_upload_state",
  operationMessage: string,
): Promise<never> {
  switch (result.errorCode) {
    case "source_not_found":
      throw new FileExplorerError(
        sourceMissingCode,
        sourceMissingCode === "file_not_found"
          ? "Requested path does not exist"
          : "The upload temporary file no longer exists",
      );
    case "destination_exists":
    case "incompatible_type": {
      const destination = await getFileMetadata(
        target.executor,
        destinationAbsolutePath,
        { includeContentHash: false },
      );
      throw new FileExplorerConflictError(
        result.errorCode === "destination_exists"
          ? "Destination already exists"
          : "Destination exists with an incompatible type",
        destination
          ? toFileEntry(target, destinationAbsolutePath, destination)
          : null,
      );
    }
    case "invalid_destination_parent":
      throw new FileExplorerError(
        "invalid_path_type",
        "Destination parent is not a directory",
      );
    case "operation_failed":
      throw fileExplorerOperationError(
        operationMessage,
        result.error ? new Error(result.error) : undefined,
      );
  }
}

function resolveTargetPath(target: FileExplorerTarget, requestedPath: string): string {
  const root = normalizeExecutionRoot(target.rootDirectory);
  const trimmedPath = requestedPath.trim();
  if (!trimmedPath || trimmedPath === ".") {
    return root;
  }
  if (trimmedPath.includes("\0")) {
    throw new FileExplorerError(
      "invalid_path",
      "Requested path contains an invalid NUL byte",
    );
  }

  try {
    return resolveExecutionPathUnscoped(root, trimmedPath);
  } catch (error) {
    throw new FileExplorerError(
      "invalid_path",
      "Requested path is invalid for the execution host",
      { cause: error },
    );
  }
}

function resolveUploadTempDirectory(target: FileExplorerTarget): string {
  return resolveTargetPath(target, UPLOAD_TEMP_DIRECTORY_NAME);
}

function assertSafeBaseName(name: string): string {
  const trimmedName = name.trim();
  if (!trimmedName) {
    throw new FileExplorerError("invalid_file_name", "File name is required");
  }
  if (
    trimmedName === "."
    || trimmedName === ".."
    || trimmedName.includes("/")
    || trimmedName.includes("\0")
  ) {
    throw new FileExplorerError(
      "invalid_file_name",
      "File name must not contain path separators",
    );
  }
  return trimmedName;
}

function assertMutablePath(requestedPath: string): void {
  if (!requestedPath.trim() || requestedPath.trim() === ".") {
    throw new FileExplorerError(
      "root_not_mutable",
      "Cannot modify the active explorer root",
    );
  }
}

function assertSameUploadTarget(target: FileExplorerTarget, session: FileExplorerUploadSession): void {
  if (
    session.targetId !== target.id
    || !executionPathsEqual(session.rootDirectory, normalizeExecutionRoot(target.rootDirectory))
  ) {
    throw new FileExplorerError(
      "upload_session_target_mismatch",
      "Upload session does not belong to the active explorer target",
    );
  }
}

function buildVersionToken(
  modifiedAtMs: number,
  size: number,
  contentHash?: string,
): string {
  return contentHash
    ? `${String(modifiedAtMs)}:${String(size)}:${contentHash}`
    : `${String(modifiedAtMs)}:${String(size)}`;
}

async function getFileMetadata(
  executor: CommandExecutor,
  absolutePath: string,
  options?: FileExplorerMetadataOptions,
): Promise<FileSystemMetadata | null> {
  return await executor.getFileMetadata(absolutePath, {
    includeContentHash: options?.includeContentHash,
    signal: options?.signal,
  });
}

function toFileNode(
  target: FileExplorerTarget,
  absolutePath: string,
  kind: "file" | "directory",
  options?: { loadOnExpand?: boolean },
): WorkspaceFileNode {
  return {
    name: basenameExecutionPath(absolutePath),
    path: toRelativePath(target.rootDirectory, absolutePath),
    kind,
    ...(options?.loadOnExpand ? { loadOnExpand: true } : {}),
  };
}

function toFileEntry(
  target: FileExplorerTarget,
  absolutePath: string,
  metadata: FileSystemMetadata,
): WorkspaceFileEntry {
  const imageMimeType = metadata.kind === "file" ? getBrowserImageMimeType(absolutePath) : null;
  const videoMimeType = metadata.kind === "file" ? getBrowserVideoMimeType(absolutePath) : null;
  const pdfMimeType = metadata.kind === "file" ? getPdfMimeType(absolutePath) : null;
  return {
    ...toFileNode(target, absolutePath, metadata.kind),
    absolutePath,
    size: metadata.size,
    modifiedAt: new Date(metadata.modifiedAtMs).toISOString(),
    versionToken: buildVersionToken(
      metadata.modifiedAtMs,
      metadata.size,
      metadata.contentHash,
    ),
    ...(imageMimeType ? { mimeType: imageMimeType, isImage: true } : {}),
    ...(videoMimeType ? { mimeType: videoMimeType, isVideo: true } : {}),
    ...(pdfMimeType ? { mimeType: pdfMimeType, isPdf: true } : {}),
  };
}

async function getFileEntryByAbsolutePath(
  target: FileExplorerTarget,
  absolutePath: string,
  options?: FileExplorerMetadataOptions,
): Promise<WorkspaceFileEntry | null> {
  const metadata = await getFileMetadata(target.executor, absolutePath, {
    ...options,
    includeContentHash: options?.includeContentHash
      ?? (getBrowserVideoMimeType(absolutePath) === null && getPdfMimeType(absolutePath) === null
        ? undefined
        : false),
  });
  return metadata ? toFileEntry(target, absolutePath, metadata) : null;
}

async function getFileEntry(
  target: FileExplorerTarget,
  requestedPath: string,
  options?: FileExplorerMetadataOptions,
): Promise<WorkspaceFileEntry | null> {
  return await getFileEntryByAbsolutePath(
    target,
    resolveTargetPath(target, requestedPath),
    options,
  );
}

function assertDownloadableFile(file: WorkspaceFileEntry | null): WorkspaceFileEntry {
  if (!file) {
    throw new FileExplorerError("file_not_found", "Requested file does not exist");
  }
  if (file.kind !== "file") {
    throw new FileExplorerError("invalid_path_type", "Requested path is not a file");
  }
  return file;
}

function sortEntries<T extends WorkspaceFileNode>(entries: T[]): T[] {
  return [...entries].sort((left, right) => {
    if (left.kind !== right.kind) {
      return left.kind === "directory" ? -1 : 1;
    }
    return left.name.localeCompare(right.name);
  });
}

function toEntriesByDirectory(entries: WorkspaceFileNode[]): Record<string, WorkspaceFileNode[]> {
  const entriesByDirectory: Record<string, WorkspaceFileNode[]> = {
    "": [],
  };

  for (const entry of entries) {
    const parentDirectory = pathPosix.dirname(entry.path);
    const directoryKey = parentDirectory === "." ? "" : parentDirectory;
    entriesByDirectory[directoryKey] ??= [];
    entriesByDirectory[directoryKey].push(entry);
    if (entry.kind === "directory" && !entry.loadOnExpand && !entriesByDirectory[entry.path]) {
      entriesByDirectory[entry.path] = [];
    }
  }

  for (const [directory, directoryEntries] of Object.entries(entriesByDirectory)) {
    entriesByDirectory[directory] = sortEntries(directoryEntries);
  }

  return entriesByDirectory;
}

async function loadFullTree(
  target: FileExplorerTarget,
  signal?: AbortSignal,
): Promise<WorkspaceFileNode[]> {
  const rootMetadata = await getFileMetadata(
    target.executor,
    target.rootDirectory,
    { includeContentHash: false, signal },
  );
  if (!rootMetadata) {
    throw new FileExplorerError(
      "file_not_found",
      "Requested path does not exist",
    );
  }
  if (rootMetadata.kind !== "directory") {
    throw new FileExplorerError(
      "invalid_path_type",
      "Requested path is not a directory",
    );
  }

  const options = { ...FULL_TREE_OPTIONS, signal };
  const entries = await target.executor.walkDirectoryTree?.(target.rootDirectory, options)
    ?? await walkDirectoryTree(target.executor, target.rootDirectory, options);
  return entries.map((entry) => {
    const absolutePath = joinExecutionPath(target.rootDirectory, entry.path);
    return toFileNode(target, absolutePath, entry.kind, {
      loadOnExpand: entry.kind === "directory"
        && shouldDeferFullTreeDirectory(basenameExecutionPath(absolutePath)),
    });
  });
}

function normalizeFallbackQuery(requestedPath: string): string | null {
  const trimmed = requestedPath.trim();
  if (
    !trimmed
    || trimmed.includes("\0")
    || trimmed.startsWith("/")
    || trimmed.endsWith("/")
    || /^[A-Za-z]:/.test(trimmed)
  ) {
    return null;
  }

  const normalized = pathPosix.normalize(trimmed.replace(/\\/g, "/"));
  if (
    !normalized
    || normalized === "."
    || normalized === ".."
    || normalized.startsWith("../")
    || normalized.startsWith("/")
  ) {
    return null;
  }

  return normalized;
}

function escapeGitGlobPathspec(value: string): string {
  return value.replace(/[\\*?[\]]/g, "\\$&");
}

function normalizeCandidateRelativePath(rawPath: string): string | null {
  if (
    !rawPath
    || rawPath.includes("\0")
    || rawPath.startsWith("/")
    || rawPath.includes("\\")
    || /^[A-Za-z]:/.test(rawPath)
  ) {
    return null;
  }

  const segments = rawPath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return null;
  }

  return rawPath;
}

function getSuffixMatchRank(candidate: string, query: string, lowerQuery: string): 0 | 1 | null {
  if (candidate === query || candidate.endsWith(`/${query}`)) {
    return 0;
  }
  const lowerCandidate = candidate.toLowerCase();
  if (lowerCandidate === lowerQuery || lowerCandidate.endsWith(`/${lowerQuery}`)) {
    return 1;
  }
  return null;
}

function countPathDepth(relativePath: string): number {
  let depth = 0;
  for (let index = 0; index < relativePath.length; index += 1) {
    if (relativePath[index] === "/") {
      depth += 1;
    }
  }
  return depth;
}

function rankFallbackFileCandidates(candidates: Iterable<string>, query: string): string[] {
  const lowerQuery = query.toLowerCase();
  const seen = new Set<string>();
  const ranked: Array<{ path: string; caseRank: 0 | 1; depth: number }> = [];

  for (const rawCandidate of candidates) {
    const candidate = normalizeCandidateRelativePath(rawCandidate);
    if (!candidate || seen.has(candidate)) {
      continue;
    }
    const caseRank = getSuffixMatchRank(candidate, query, lowerQuery);
    if (caseRank === null) {
      continue;
    }
    seen.add(candidate);
    ranked.push({
      path: candidate,
      caseRank,
      depth: countPathDepth(candidate),
    });
  }

  ranked.sort((left, right) => (
    left.caseRank - right.caseRank
    || left.depth - right.depth
    || left.path.length - right.path.length
    || (left.path < right.path ? -1 : Number(left.path > right.path))
  ));

  return ranked.map((entry) => entry.path);
}

type FallbackGitSearchResult =
  | { kind: "git"; candidates: string[] }
  | { kind: "non_git" };

async function isGitWorkTreeRoot(
  target: FileExplorerTarget,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const result = await target.executor.execGit(
      target.rootDirectory,
      ["rev-parse", "--is-inside-work-tree"],
      {
        scope: "repository",
        timeout: FALLBACK_SEARCH_TIMEOUT_MS,
        signal,
        logFailures: false,
      },
    );
    if (result.termination || signal?.aborted) {
      throw fileExplorerOperationError(
        result.stderr.trim() || "Repository check timed out or was aborted",
      );
    }
    return result.success && result.stdout.trim() === "true";
  } catch (error) {
    if (isDomainError(error) && error.code === "execution_host_capability_unavailable") {
      return false;
    }
    throw error;
  }
}

async function findFallbackCandidatesWithGit(
  target: FileExplorerTarget,
  normalizedQuery: string,
  signal?: AbortSignal,
): Promise<FallbackGitSearchResult> {
  const pathspec = `:(icase,glob)**/${escapeGitGlobPathspec(normalizedQuery)}`;
  let result;
  try {
    result = await target.executor.execGit(
      target.rootDirectory,
      [
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
        "--",
        pathspec,
      ],
      {
        scope: "repository",
        timeout: FALLBACK_SEARCH_TIMEOUT_MS,
        maxOutputBytes: FALLBACK_SEARCH_MAX_OUTPUT_BYTES,
        signal,
        logFailures: false,
      },
    );
  } catch (error) {
    if (isDomainError(error) && error.code === "execution_host_capability_unavailable") {
      return { kind: "non_git" };
    }
    throw error;
  }

  if (result.success) {
    return {
      kind: "git",
      candidates: result.stdout ? result.stdout.split("\0").filter(Boolean) : [],
    };
  }

  if (result.termination || signal?.aborted) {
    throw fileExplorerOperationError(
      result.stderr.trim() || "Repository file search timed out or was aborted",
    );
  }

  if (await isGitWorkTreeRoot(target, signal)) {
    throw fileExplorerOperationError(
      result.stderr.trim() || "Failed to search repository files",
    );
  }

  return { kind: "non_git" };
}

async function findFallbackCandidatesWithTreeWalk(
  target: FileExplorerTarget,
  signal?: AbortSignal,
): Promise<string[]> {
  const timeoutSignal = AbortSignal.timeout(FALLBACK_SEARCH_TIMEOUT_MS);
  const walkSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const rootMetadata = await getFileMetadata(
    target.executor,
    target.rootDirectory,
    { includeContentHash: false, signal: walkSignal },
  );
  if (!rootMetadata || rootMetadata.kind !== "directory") {
    return [];
  }

  const options = { ...FULL_TREE_OPTIONS, signal: walkSignal };
  const entries = await target.executor.walkDirectoryTree?.(target.rootDirectory, options)
    ?? await walkDirectoryTree(target.executor, target.rootDirectory, options);
  return entries
    .filter((entry) => entry.kind === "file")
    .map((entry) => entry.path);
}

async function resolveFallbackFileEntry(
  target: FileExplorerTarget,
  requestedPath: string,
  signal?: AbortSignal,
): Promise<WorkspaceFileEntry | null> {
  const normalizedQuery = normalizeFallbackQuery(requestedPath);
  if (!normalizedQuery) {
    return null;
  }

  const gitResult = await findFallbackCandidatesWithGit(target, normalizedQuery, signal);
  const rawCandidates = gitResult.kind === "git"
    ? gitResult.candidates
    : await findFallbackCandidatesWithTreeWalk(target, signal);
  const rankedCandidates = rankFallbackFileCandidates(rawCandidates, normalizedQuery);
  const normalizedRoot = normalizeExecutionRoot(target.rootDirectory);

  for (const candidate of rankedCandidates) {
    const entry = await getFileEntryByAbsolutePath(
      target,
      joinExecutionPath(normalizedRoot, candidate),
      { signal },
    );
    if (entry?.kind === "file") {
      return entry;
    }
  }

  return null;
}

function isNotDirectoryError(error: unknown): boolean {
  return error instanceof Error
    && "code" in error
    && (error as NodeJS.ErrnoException).code === "ENOTDIR";
}

async function readFileBytes(
  target: FileExplorerTarget,
  absolutePath: string,
): Promise<Uint8Array> {
  const stream = await target.executor.streamFile(absolutePath);
  if (!stream) {
    throw new FileExplorerError(
      "file_not_found",
      "Requested file does not exist",
    );
  }
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export class FileExplorerService {
  async listDirectory(
    target: FileExplorerTarget,
    requestedPath = "",
    options?: { includeHidden?: boolean },
  ): Promise<FileExplorerListResult> {
    const absolutePath = resolveTargetPath(target, requestedPath);
    const pathMetadata = await getFileMetadata(
      target.executor,
      absolutePath,
      { includeContentHash: false },
    );

    if (!pathMetadata) {
      throw new FileExplorerError("file_not_found", "Requested path does not exist");
    }
    if (pathMetadata.kind !== "directory") {
      throw new FileExplorerError("invalid_path_type", "Requested path is not a directory");
    }

    const includeHidden = options?.includeHidden ?? true;
    const directoryEntries = await target.executor.listDirectoryEntries(
      absolutePath,
      {
        includeHidden,
      },
    );
    const entries = directoryEntries.map((entry) => toFileNode(
      target,
      joinExecutionPath(absolutePath, entry.name),
      entry.kind,
    ));

    return {
      directory: toRelativePath(target.rootDirectory, absolutePath),
      entries: sortEntries(entries),
    };
  }

  async loadTree(
    target: FileExplorerTarget,
    options?: { signal?: AbortSignal },
  ): Promise<FileExplorerTreeResult> {
    const entries = await loadFullTree(target, options?.signal);
    return {
      entriesByDirectory: toEntriesByDirectory(entries),
    };
  }

  async readFile(target: FileExplorerTarget, requestedPath: string): Promise<FileExplorerReadResult> {
    const absolutePath = resolveTargetPath(target, requestedPath);
    const metadata = await getFileMetadata(target.executor, absolutePath);

    if (!metadata) {
      throw new FileExplorerError("file_not_found", "Requested file does not exist");
    }
    if (metadata.kind !== "file") {
      throw new FileExplorerError("invalid_path_type", "Requested path is not a file");
    }

    const content = await target.executor.readFile(absolutePath);
    if (content === null) {
      throw new FileExplorerError("file_not_found", "Requested file does not exist");
    }

    return {
      file: toFileEntry(target, absolutePath, metadata),
      content,
    };
  }

  async readImageFile(target: FileExplorerTarget, requestedPath: string): Promise<FileExplorerImageReadResult> {
    const absolutePath = resolveTargetPath(target, requestedPath);
    const metadata = await getFileMetadata(target.executor, absolutePath);

    if (!metadata) {
      throw new FileExplorerError("file_not_found", "Requested file does not exist");
    }
    if (metadata.kind !== "file") {
      throw new FileExplorerError("invalid_path_type", "Requested path is not a file");
    }

    const file = toFileEntry(target, absolutePath, metadata);
    if (!file.isImage || !file.mimeType) {
      throw new FileExplorerError(
        "invalid_preview_type",
        "Requested file is not a browser-renderable image",
      );
    }

    const data = await readFileBytes(target, absolutePath);
    const detectedMimeType = detectBrowserImageMimeType(data);
    if (!detectedMimeType) {
      throw new FileExplorerError(
        "invalid_preview_type",
        "Requested file is not a browser-renderable image",
      );
    }

    return {
      file: {
        ...file,
        isImage: true,
        mimeType: detectedMimeType,
      },
      contentType: detectedMimeType,
      data,
    };
  }

  async getVideoPreviewMetadata(
    target: FileExplorerTarget,
    requestedPath: string,
  ): Promise<FileExplorerVideoPreviewMetadataResult> {
    const file = assertDownloadableFile(await getFileEntry(target, requestedPath, {
      includeContentHash: false,
    }));
    const contentType = getBrowserVideoMimeType(file.path);
    if (!file.isVideo || !contentType) {
      throw new FileExplorerError(
        "invalid_preview_type",
        "Requested file is not a browser-renderable video",
      );
    }

    return { file, contentType };
  }

  async readVideoPreviewFile(
    target: FileExplorerTarget,
    preview: FileExplorerVideoPreviewMetadataResult,
    options?: {
      signal?: AbortSignal;
      range?: ByteRange;
    },
  ): Promise<FileExplorerVideoReadResult> {
    let range = options?.range;
    let rangeFallback = false;
    let stream: ReadableStream<Uint8Array> | null;

    try {
      stream = await target.executor.streamFile(preview.file.absolutePath, {
        signal: options?.signal,
        ...(range ? { range } : {}),
      });
    } catch (error) {
      if (
        !range
        || !isDomainError(error)
        || error.code !== "execution_host_capability_unavailable"
      ) {
        throw error;
      }
      stream = await target.executor.streamFile(preview.file.absolutePath, {
        signal: options?.signal,
      });
      range = undefined;
      rangeFallback = true;
    }

    if (!stream) {
      throw new FileExplorerError("file_not_found", "Requested file does not exist");
    }

    return {
      ...preview,
      stream,
      range,
      rangeFallback,
    };
  }

  async readDownloadFile(
    target: FileExplorerTarget,
    requestedPath: string,
    options?: { signal?: AbortSignal },
  ): Promise<FileExplorerDownloadReadResult> {
    const { file, contentType } = await this.getDownloadMetadata(target, requestedPath);
    const stream = await target.executor.streamFile(file.absolutePath, {
      signal: options?.signal,
    });
    if (!stream) {
      throw new FileExplorerError("file_not_found", "Requested file does not exist");
    }

    return {
      file,
      contentType,
      stream,
    };
  }

  async getDownloadMetadata(
    target: FileExplorerTarget,
    requestedPath: string,
  ): Promise<FileExplorerDownloadMetadataResult> {
    const file = assertDownloadableFile(await getFileEntry(target, requestedPath, {
      includeContentHash: false,
    }));
    return {
      file,
      contentType: file.mimeType ?? "application/octet-stream",
    };
  }

  async getMetadata(
    target: FileExplorerTarget,
    requestedPath: string,
    options?: {
      resolveFallback?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<WorkspaceFileEntry | null> {
    let deferredMeshAccessError: unknown;
    let directEntry: WorkspaceFileEntry | null;
    try {
      directEntry = await getFileEntry(target, requestedPath, {
        signal: options?.signal,
      });
    } catch (error) {
      if (!options?.resolveFallback) {
        throw error;
      }
      if (isNotDirectoryError(error)) {
        directEntry = null;
      } else if (isDomainError(error) && error.code === "file_access_unavailable") {
        // Older Mesh workers wrap ENOTDIR as file_access_unavailable; try fallback
        // and rethrow the original error if fallback finds nothing.
        directEntry = null;
        deferredMeshAccessError = error;
      } else {
        throw error;
      }
    }

    if (directEntry || !options?.resolveFallback) {
      return directEntry;
    }

    const fallbackEntry = await resolveFallbackFileEntry(target, requestedPath, options.signal);
    if (fallbackEntry) {
      return fallbackEntry;
    }
    if (deferredMeshAccessError !== undefined) {
      throw deferredMeshAccessError;
    }
    return null;
  }

  async writeFile(
    target: FileExplorerTarget,
    requestedPath: string,
    content: string,
    options?: {
      expectedVersionToken?: string | null;
      overwrite?: boolean;
    },
  ): Promise<FileExplorerWriteResult> {
    const absolutePath = resolveTargetPath(target, requestedPath);
    const currentFile = await this.getMetadata(target, requestedPath);

    if (currentFile && currentFile.kind !== "file") {
      throw new FileExplorerError("invalid_path_type", "Requested path is not a file");
    }

    if (
      !options?.overwrite
      && (currentFile?.versionToken ?? null) !== (options?.expectedVersionToken ?? null)
    ) {
      throw new FileExplorerConflictError("File changed outside the code explorer", currentFile);
    }

    const wroteFile = await target.executor.writeFile(absolutePath, content);
    if (!wroteFile) {
      throw fileExplorerOperationError("Failed to write file");
    }

    const updatedFile = await this.getMetadata(target, requestedPath);
    if (!updatedFile) {
      throw fileExplorerOperationError("File was written but metadata could not be read");
    }

    return {
      success: true,
      file: updatedFile,
      overwritten: Boolean(options?.overwrite && currentFile),
    };
  }

  async renameNode(
    target: FileExplorerTarget,
    requestedPath: string,
    newName: string,
    options?: {
      expectedVersionToken?: string | null;
      overwrite?: boolean;
    },
  ): Promise<FileExplorerRenameResult> {
    assertMutablePath(requestedPath);
    const safeName = assertSafeBaseName(newName);
    const sourceAbsolutePath = resolveTargetPath(target, requestedPath);
    const sourceFile = await this.getMetadata(target, requestedPath);
    if (!sourceFile) {
      throw new FileExplorerError("file_not_found", "Requested path does not exist");
    }
    if (
      sourceFile.kind === "file"
      && options?.expectedVersionToken !== undefined
      && sourceFile.versionToken !== options.expectedVersionToken
    ) {
      throw new FileExplorerConflictError("File changed outside the code explorer", sourceFile);
    }

    const destinationAbsolutePath = resolveTargetPath(
      target,
      pathPosix.join(pathPosix.dirname(sourceFile.path), safeName),
    );
    if (executionPathsEqual(sourceAbsolutePath, destinationAbsolutePath)) {
      return {
        success: true,
        file: sourceFile,
        previousPath: sourceFile.path,
        overwritten: false,
      };
    }

    const existingDestination = await getFileMetadata(target.executor, destinationAbsolutePath, {
      includeContentHash: false,
    });
    const existingDestinationFile = existingDestination
      ? toFileEntry(target, destinationAbsolutePath, existingDestination)
      : null;
    if (existingDestinationFile && !options?.overwrite) {
      throw new FileExplorerConflictError("Destination already exists", existingDestinationFile);
    }
    if (options?.overwrite) {
      assertOverwriteKindCompatible(existingDestinationFile, sourceFile.kind);
    }

    const moved = await target.executor.movePath(
      sourceAbsolutePath,
      destinationAbsolutePath,
      { overwrite: options?.overwrite },
    );
    if (!moved.success) {
      return await throwMoveFailure(
        target,
        destinationAbsolutePath,
        moved,
        "file_not_found",
        "Failed to rename file",
      );
    }

    const updatedFile = await this.getMetadata(
      target,
      toRelativePath(target.rootDirectory, destinationAbsolutePath),
    );
    if (!updatedFile) {
      throw fileExplorerOperationError("File was renamed but metadata could not be read");
    }

    return {
      success: true,
      file: updatedFile,
      previousPath: sourceFile.path,
      overwritten: Boolean(existingDestinationFile && options?.overwrite),
    };
  }

  async deleteNode(
    target: FileExplorerTarget,
    requestedPath: string,
    options?: {
      expectedVersionToken?: string | null;
      kind?: WorkspaceFileKind;
    },
  ): Promise<FileExplorerDeleteResult> {
    assertMutablePath(requestedPath);
    const absolutePath = resolveTargetPath(target, requestedPath);
    const file = await this.getMetadata(target, requestedPath);
    if (!file) {
      throw new FileExplorerError("file_not_found", "Requested path does not exist");
    }
    if (options?.kind && file.kind !== options.kind) {
      throw new FileExplorerError("invalid_path_type", `Requested path is not a ${options.kind}`);
    }
    if (
      file.kind === "file"
      && options?.expectedVersionToken !== undefined
      && file.versionToken !== options.expectedVersionToken
    ) {
      throw new FileExplorerConflictError("File changed outside the code explorer", file);
    }

    const deleted = await target.executor.deletePath(
      absolutePath,
      {
        kind: file.kind,
        recursive: file.kind === "directory",
      },
    );
    if (!deleted) {
      throw fileExplorerOperationError("Failed to delete file");
    }

    return {
      success: true,
      deletedPath: file.path,
      kind: file.kind,
    };
  }

  async createUploadSession(
    target: FileExplorerTarget,
    directory: string,
    fileName: string,
    size: number,
    options?: {
      overwrite?: boolean;
    },
  ): Promise<FileExplorerUploadSessionResult> {
    await this.cleanupExpiredUploadSessions(target);
    await this.cleanupAbandonedUploadTempFiles(target);
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new FileExplorerError("invalid_upload_state", "Invalid upload size");
    }
    const activeSessionsForTarget = Array.from(uploadSessions.values()).filter(
      (session) => (
        session.targetId === target.id
        && executionPathsEqual(session.rootDirectory, normalizeExecutionRoot(target.rootDirectory))
      ),
    ).length;
    if (activeSessionsForTarget >= MAX_UPLOAD_SESSIONS) {
      throw fileExplorerOperationError("Too many active upload sessions");
    }

    const safeName = assertSafeBaseName(fileName);
    const normalizedDirectory = directory.trim();
    const directoryAbsolutePath = resolveTargetPath(target, normalizedDirectory);
    const directoryMetadata = await getFileMetadata(
      target.executor,
      directoryAbsolutePath,
      { includeContentHash: false },
    );
    if (!directoryMetadata) {
      throw new FileExplorerError("file_not_found", "Requested path does not exist");
    }
    if (directoryMetadata.kind !== "directory") {
      throw new FileExplorerError("invalid_path_type", "Requested path is not a directory");
    }

    const finalAbsolutePath = resolveTargetPath(target, pathPosix.join(normalizedDirectory, safeName));
    const relativePath = toRelativePath(target.rootDirectory, finalAbsolutePath);
    const existingFile = await getFileMetadata(target.executor, finalAbsolutePath, {
      includeContentHash: false,
    });
    const existingFinalFile = existingFile ? toFileEntry(target, finalAbsolutePath, existingFile) : null;
    if (existingFinalFile && !options?.overwrite) {
      throw new FileExplorerConflictError("Destination already exists", existingFinalFile);
    }
    if (options?.overwrite) {
      assertOverwriteKindCompatible(existingFinalFile, "file");
    }

    const uploadId = randomUUID();
    const now = Date.now();
    const tempAbsolutePath = joinExecutionPath(
      resolveUploadTempDirectory(target),
      `${uploadId}-${safeName}`,
    );
    const session: FileExplorerUploadSession = {
      id: uploadId,
      targetId: target.id,
      rootDirectory: normalizeExecutionRoot(target.rootDirectory),
      directory: toRelativePath(target.rootDirectory, directoryAbsolutePath),
      fileName: safeName,
      relativePath,
      finalAbsolutePath,
      tempAbsolutePath,
      size,
      overwrite: Boolean(options?.overwrite),
      bytesWritten: 0,
      createdAt: now,
      lastTouchedAt: now,
    };
    uploadSessions.set(uploadId, session);

    return {
      uploadId,
      path: relativePath,
      directory: session.directory,
      fileName: safeName,
      size,
    };
  }

  async writeUploadChunk(
    target: FileExplorerTarget,
    uploadId: string,
    offset: number,
    stream: ReadableStream<Uint8Array>,
    options?: { signal?: AbortSignal },
  ): Promise<FileExplorerUploadChunkResult> {
    const session = await this.getActiveUploadSession(target, uploadId);
    if (offset !== session.bytesWritten) {
      throw new FileExplorerError(
        "invalid_upload_state",
        `Expected upload offset ${session.bytesWritten}, received ${offset}`,
      );
    }

    if (!target.executor.writeFileStream) {
      throw fileExplorerOperationError("Workspace host does not support streamed file uploads");
    }
    const result = await target.executor.writeFileStream(session.tempAbsolutePath, stream, {
      append: true,
      expectedOffset: offset,
      maxBytes: session.size - session.bytesWritten,
      signal: options?.signal,
    });
    if (!result.success) {
      if (result.errorCode === "size_limit") {
        throw new FileExplorerError(
          "upload_size_exceeded",
          "Upload chunk exceeds the remaining declared file size",
        );
      }
      throw new FileExplorerError(
        "invalid_upload_state",
        result.error ?? "Failed to write upload chunk",
      );
    }
    session.bytesWritten += result.bytesWritten;
    session.lastTouchedAt = Date.now();

    return {
      success: true,
      uploadId,
      bytesWritten: result.bytesWritten,
      nextOffset: session.bytesWritten,
    };
  }

  async completeUpload(
    target: FileExplorerTarget,
    uploadId: string,
  ): Promise<FileExplorerUploadCompleteResult> {
    const session = await this.getActiveUploadSession(target, uploadId);
    if (session.bytesWritten !== session.size) {
      throw new FileExplorerError(
        "invalid_upload_state",
        `Upload is incomplete: expected ${session.size} bytes, received ${session.bytesWritten}`,
      );
    }

    const existingFinalFile = await getFileMetadata(target.executor, session.finalAbsolutePath, {
      includeContentHash: false,
    });
    const existingFinalEntry = existingFinalFile ? toFileEntry(target, session.finalAbsolutePath, existingFinalFile) : null;
    if (existingFinalEntry && !session.overwrite) {
      throw new FileExplorerConflictError("Destination already exists", existingFinalEntry);
    }
    if (session.overwrite) {
      assertOverwriteKindCompatible(existingFinalEntry, "file");
    }

    if (session.size === 0) {
      const initialized = await target.executor.writeFile(session.tempAbsolutePath, "");
      if (!initialized) {
        throw fileExplorerOperationError("Failed to initialize empty upload");
      }
    }

    const moved = await target.executor.movePath(
      session.tempAbsolutePath,
      session.finalAbsolutePath,
      { overwrite: session.overwrite },
    );
    if (!moved.success) {
      return await throwMoveFailure(
        target,
        session.finalAbsolutePath,
        moved,
        "invalid_upload_state",
        "Failed to complete upload",
      );
    }

    const uploadedFile = await this.getMetadata(target, session.relativePath);
    uploadSessions.delete(uploadId);
    await this.cleanupUploadTempDirectory(target, session);
    if (!uploadedFile) {
      throw fileExplorerOperationError("Upload completed but metadata could not be read");
    }

    return {
      success: true,
      file: uploadedFile,
      overwritten: Boolean(existingFinalEntry && session.overwrite),
    };
  }

  async cancelUpload(
    target: FileExplorerTarget,
    uploadId: string,
  ): Promise<FileExplorerUploadCancelResult> {
    const session = await this.getActiveUploadSession(target, uploadId);
    uploadSessions.delete(uploadId);
    await target.executor.deletePath(session.tempAbsolutePath, {
      kind: "file",
    });
    await this.cleanupUploadTempDirectory(target, session);
    return {
      success: true,
      uploadId,
    };
  }

  private async getActiveUploadSession(
    target: FileExplorerTarget,
    uploadId: string,
  ): Promise<FileExplorerUploadSession> {
    await this.cleanupExpiredUploadSessions(target);
    const session = uploadSessions.get(uploadId);
    if (!session) {
      throw new FileExplorerError(
        "upload_session_not_found",
        "Upload session does not exist",
      );
    }
    assertSameUploadTarget(target, session);
    if (Date.now() - session.lastTouchedAt > UPLOAD_SESSION_TTL_MS) {
      uploadSessions.delete(uploadId);
      await this.deleteUploadTempFile(target, session);
      await this.cleanupUploadTempDirectory(target, session);
      throw new FileExplorerError(
        "upload_session_not_found",
        "Upload session does not exist",
      );
    }
    return session;
  }

  private async cleanupExpiredUploadSessions(target: FileExplorerTarget): Promise<void> {
    const now = Date.now();
    const normalizedRootDirectory = normalizeExecutionRoot(target.rootDirectory);
    const expiredSessions = Array.from(uploadSessions.values()).filter((session) => {
      return session.targetId === target.id
        && executionPathsEqual(session.rootDirectory, normalizedRootDirectory)
        && now - session.lastTouchedAt > UPLOAD_SESSION_TTL_MS;
    });
    for (const session of expiredSessions) {
      uploadSessions.delete(session.id);
      await this.deleteUploadTempFile(target, session);
      await this.cleanupUploadTempDirectory(target, session);
    }
  }

  private async cleanupAbandonedUploadTempFiles(target: FileExplorerTarget): Promise<void> {
    const tempDirectory = resolveUploadTempDirectory(target);
    if (!(await target.executor.directoryExists(tempDirectory))) {
      return;
    }
    const entries = await target.executor.listDirectoryEntries(tempDirectory, {
      includeHidden: true,
    });
    const expirationThreshold = Date.now() - UPLOAD_SESSION_TTL_MS;
    for (const entry of entries) {
      if (entry.kind !== "file") {
        continue;
      }
      const path = joinExecutionPath(tempDirectory, entry.name);
      const metadata = await getFileMetadata(target.executor, path, {
        includeContentHash: false,
      });
      if (metadata && metadata.modifiedAtMs < expirationThreshold) {
        await target.executor.deletePath(path, { kind: "file" });
      }
    }
    await target.executor.deletePath(tempDirectory, {
      kind: "directory",
      recursive: false,
    });
  }

  private async deleteUploadTempFile(
    target: FileExplorerTarget,
    session: FileExplorerUploadSession,
  ): Promise<void> {
    await target.executor.deletePath(session.tempAbsolutePath, {
      kind: "file",
    });
  }

  private async cleanupUploadTempDirectory(
    target: FileExplorerTarget,
    _session: FileExplorerUploadSession,
  ): Promise<void> {
    await target.executor.deletePath(resolveUploadTempDirectory(target), {
      kind: "directory",
      recursive: false,
    });
  }
}

export const fileExplorerService = new FileExplorerService();

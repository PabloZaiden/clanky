/**
 * Command execution abstraction for Clanky.
 * Provides a unified interface for running shell commands and file operations
 * that works both locally and on Mesh execution hosts.
 */

/**
 * Result of a command execution.
 */
import {
  isAbsoluteExecutionPath,
  normalizeExecutionRoot,
  type ExecutionPathStyle,
} from "./execution-path";
import type {
  CommandTerminationOutcome,
  GitCommandScope,
  GitEnvironmentVariableName,
} from "../shared/execution-host";
import type { AgentProvider } from "../shared/settings";
import type { ByteRange } from "../shared/byte-range";
import type { FileSystemTreeEntry } from "../shared/file-system";
import type { CommandExecutionState } from "../shared/job-execution";
import type { WorkerMcpOperation } from "../contracts/schemas/workspace-mcp";
import type { WorkerMcpOperationResult } from "./worker-mcp-operations";
import type {
  WorkerProviderAuthOperation,
  WorkerProviderAuthOperationResult,
} from "../shared/provider-auth";
import type {
  WorkerCliSessionOperation,
  WorkerCliSessionOperationResult,
} from "../shared/cli-session-import";

export type {
  GitCommandScope,
  GitEnvironmentVariableName,
} from "../shared/execution-host";

export interface CommandResult {
  success: boolean;
  stdout: string;
  stderr: string;
  exitCode: number;
  termination?: CommandTerminationOutcome;
}

/**
 * Options for command execution.
 */
export interface CommandOptions {
  /** Working directory for the command */
  cwd?: string;
  /** Timeout in milliseconds; null disables the executor timeout */
  timeout?: number | null;
  /** Whether failed commands should be logged by the executor */
  logFailures?: boolean;
  /** Environment variable overrides for the command */
  env?: Record<string, string>;
  /** Abort signal for cancelling the running process */
  signal?: AbortSignal;
  /** Maximum number of bytes to retain from each output stream */
  maxOutputBytes?: number;
  /** Optional callback for incremental stdout chunks */
  onStdoutChunk?: (chunk: string) => void;
  /** Optional callback for incremental stderr chunks */
  onStderrChunk?: (chunk: string) => void;
  /** Awaited before launch or delivery. Rejection prevents dispatch. */
  beforeDispatch?: () => Promise<void>;
  /**
   * Transport evidence only: dispatch does not establish remote process start.
   * A started notification requires command output or host process evidence.
   */
  onExecutionState?: (state: Exclude<CommandExecutionState, "not_started">) => void;
  /** Never retry an ambiguous async start when false; observation/cleanup remain transport-owned. */
  retryStart?: boolean;
  /**
   * Run the command through a transport-owned asynchronous execution path
   * when one is available instead of holding a single request open.
   */
  longRunning?: boolean;
  /**
   * For transport-owned asynchronous commands, dispatch start only once and
   * leave process ownership with the host if observation fails or is aborted.
   * Requires longRunning; signal then bounds observation, not the process.
   */
  preserveOnDisconnect?: boolean;
}

export interface GitCommandOptions extends CommandOptions {
  scope: GitCommandScope;
}

export class CommandOutputLimitError extends Error {
  readonly stream: "stdout" | "stderr";
  readonly maxBytes: number;

  constructor(
    stream: "stdout" | "stderr",
    maxBytes: number,
    options?: ErrorOptions,
  ) {
    super(
      `${stream} exceeded the ${String(maxBytes)} byte output limit`,
      options,
    );
    this.name = "CommandOutputLimitError";
    this.stream = stream;
    this.maxBytes = maxBytes;
  }
}

export function isCommandOutputLimitError(error: unknown): error is CommandOutputLimitError {
  return error instanceof CommandOutputLimitError;
}

export interface FileStreamOptions {
  /** Abort signal for cancelling the file stream */
  signal?: AbortSignal;
  /** Host-seeking inclusive interval for streamFile (not readFile). */
  range?: ByteRange;
}

export interface FileSystemListOptions {
  includeHidden?: boolean;
  signal?: AbortSignal;
}

export interface FileSystemMetadataOptions {
  includeContentHash?: boolean;
  signal?: AbortSignal;
}

export function isFilePathUnavailable(error: unknown): boolean {
  return error instanceof Error && "code" in error && (
    error.code === "EACCES" || error.code === "EPERM"
    || error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "ELOOP"
  );
}

export interface FileSystemTreeOptions extends FileSystemListOptions {
  /** These directory basenames are listed, but their contents are deferred. */
  deferredDirectoryNames: readonly string[];
  deferDotDirectories?: boolean;
}

export interface FileWriteStreamOptions {
  /** Abort signal for cancelling the file write */
  signal?: AbortSignal;
  /** Append to an existing file instead of replacing it */
  append?: boolean;
  /** Expected file size before writing; rejects when the current size differs */
  expectedOffset?: number;
  /** Maximum number of bytes accepted from this stream */
  maxBytes?: number;
}

export interface FileWriteStreamResult {
  success: boolean;
  bytesWritten: number;
  error?: string;
  errorCode?: "size_limit";
}

export type FileSystemNodeKind = "file" | "directory";

export interface FileSystemMetadata {
  kind: FileSystemNodeKind;
  size: number;
  modifiedAtMs: number;
  contentHash?: string;
  isSymbolicLink: boolean;
}

export interface FileSystemDirectoryEntry {
  name: string;
  kind: FileSystemNodeKind;
  isSymbolicLink: boolean;
}

export interface FileMoveOptions {
  overwrite?: boolean;
}

export type FileMoveErrorCode =
  | "source_not_found"
  | "destination_exists"
  | "incompatible_type"
  | "invalid_destination_parent"
  | "operation_failed";

export type FileMoveResult =
  | {
      success: true;
    }
  | {
      success: false;
      errorCode: FileMoveErrorCode;
      error?: string;
    };

export interface FileDeleteOptions {
  kind: FileSystemNodeKind;
  recursive?: boolean;
}

/**
 * CommandExecutor interface for running shell commands and file operations.
 * CommandExecutorImpl owns local processes; MeshCommandExecutor routes to a worker.
 */
export interface CommandExecutor {
  /** Path semantics used by the execution host. */
  readonly pathStyle: ExecutionPathStyle;

  /**
   * Release transport-owned resources when this executor is no longer used.
   * Stateless executors may omit the lifecycle hook.
   */
  close?(): void;

  /**
   * Return the configured execution directory as an absolute host path.
   */
  getExecutionDirectory(): Promise<string>;

  /**
   * Read one environment variable from the execution host.
   * Returns null when the variable is unset.
   */
  getEnvironmentVariable(name: string): Promise<string | null>;

  /**
   * Read an environment variable used by Git without requiring generic
   * command execution.
   */
  getGitEnvironmentVariable(
    name: GitEnvironmentVariableName,
  ): Promise<string | null>;

  /**
   * Execute Git through the host's Git capability boundary.
   * Arguments start with a subcommand and share scope/environment rules on every host.
   */
  execGit(
    directory: string,
    args: string[],
    options: GitCommandOptions,
  ): Promise<CommandResult>;

  /**
   * Check whether a native provider executable is installed on the execution host.
   */
  isAgentProviderAvailable(provider: AgentProvider): Promise<boolean>;

  /**
   * Execute an outbound HTTP/MCP discovery, OAuth, or tool-verification
   * operation from this execution host's network context.
   */
  executeWorkspaceMcpOperation(
    operation: WorkerMcpOperation,
    signal?: AbortSignal,
  ): Promise<WorkerMcpOperationResult>;

  /**
   * Check provider authentication status or drive an official interactive
   * sign-in session directly on this execution host.
   */
  executeProviderAuthOperation(
    operation: WorkerProviderAuthOperation,
    signal?: AbortSignal,
  ): Promise<WorkerProviderAuthOperationResult>;

  /**
   * List or read external provider CLI sessions on this execution host
   * using each provider's official SDK or RPC API.
   */
  executeCliSessionOperation(
    operation: WorkerCliSessionOperation,
    signal?: AbortSignal,
  ): Promise<WorkerCliSessionOperationResult>;

  /**
   * Execute a shell command.
   * @param command - The command to execute (e.g., "git status")
   * @param args - Arguments to pass to the command
   * @param options - Execution options (cwd, timeout, env overrides)
   * @returns The command result with stdout, stderr, and exit code
   */
  exec(command: string, args: string[], options?: CommandOptions): Promise<CommandResult>;

  /**
   * Check if a file exists.
   * @param path - Absolute path to the file
   * @returns true if the file exists
   */
  fileExists(path: string): Promise<boolean>;

  /**
   * Check if a directory exists.
   * @param path - Absolute path to the directory
   * @returns true if the directory exists
   */
  directoryExists(path: string): Promise<boolean>;

  /**
   * Read a file's contents.
   * @param path - Absolute path to the file
   * @returns The file contents, or null if the file doesn't exist
   */
  readFile(path: string, options?: FileStreamOptions): Promise<string | null>;

  /**
   * Stream a file's raw bytes without buffering the full file in memory.
   * @param path - Absolute path to the file
   * @param options - Streaming options
   * @returns A byte stream, or null if the file cannot be streamed
   */
  streamFile(path: string, options?: FileStreamOptions): Promise<ReadableStream<Uint8Array> | null>;

  /**
   * Write raw bytes from a stream without buffering the full content in memory.
   * @param path - Absolute path to the file
   * @param stream - Byte stream to write
   * @param options - Streaming write options
   */
  writeFileStream?(
    path: string,
    stream: ReadableStream<Uint8Array>,
    options?: FileWriteStreamOptions,
  ): Promise<FileWriteStreamResult>;

  /**
   * Copy a file on the execution host without streaming contents through Clanky.
   * @param sourcePath - Absolute path to the source file
   * @param destinationPath - Absolute path to the destination file
   * @returns true if the copy was successful
   */
  copyFile?(sourcePath: string, destinationPath: string): Promise<boolean>;

  /**
   * List files in a directory.
   * @param path - Absolute path to the directory
   * @param options - Listing options
   * @returns Array of file/directory names in the directory
   */
  listDirectory(path: string, options?: FileSystemListOptions): Promise<string[]>;

  /**
   * Read portable metadata for a file or directory.
   */
  getFileMetadata(
    path: string,
    options?: FileSystemMetadataOptions,
  ): Promise<FileSystemMetadata | null>;

  /**
   * List directory entries with their node type.
   */
  listDirectoryEntries(
    path: string,
    options?: FileSystemListOptions,
  ): Promise<FileSystemDirectoryEntry[]>;

  /**
   * Optional host-side aggregate. Null means unavailable or beyond the aggregate
   * size limit; callers retain their per-directory traversal. Other errors throw.
   * Descendant directory symlinks are listed without traversing their targets.
   */
  walkDirectoryTree?(
    path: string,
    options: FileSystemTreeOptions,
  ): Promise<FileSystemTreeEntry[] | null>;

  /**
   * Write content to a file on the server.
   * Creates the file if it doesn't exist, overwrites if it does.
   * @param path - Absolute path to the file
   * @param content - The content to write
   * @returns true if the write was successful
   */
  writeFile(path: string, content: string): Promise<boolean>;

  /**
   * Move a file or directory on the execution host.
   */
  movePath(
    sourcePath: string,
    destinationPath: string,
    options?: FileMoveOptions,
  ): Promise<FileMoveResult>;

  /**
   * Delete a file or directory on the execution host.
   */
  deletePath(path: string, options: FileDeleteOptions): Promise<boolean>;
}

/**
 * Preserve an explicit host-absolute directory, or resolve a relative
 * configured-directory representation through its executor.
 */
export async function resolveCommandExecutorDirectory(
  executor: CommandExecutor,
  directory: string,
): Promise<string> {
  if (isAbsoluteExecutionPath(directory, executor.pathStyle)) {
    return normalizeExecutionRoot(directory, executor.pathStyle);
  }
  return normalizeExecutionRoot(
    await executor.getExecutionDirectory(),
    executor.pathStyle,
  );
}

export function closeCommandExecutor(executor: CommandExecutor): void {
  executor.close?.();
}

export { MeshCommandExecutor, MeshCommandExecutorClient } from "./mesh-command-executor";

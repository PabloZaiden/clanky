import { basename as localBasename, dirname, posix as pathPosix } from "node:path";
import { link, mkdir, rename, rm, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type {
  CliCommandResult,
  WebAppCliCommandContext,
  WebAppCliCommandDefinition,
} from "@/platform/cli";
import { retryFileUploadChunk, uploadFileInChunks } from "@/shared";
import type { ClankyCliContext } from "./mesh";
import { parseExecCommandArgs, runCliExecRequest } from "./exec-command";
import { parseOptionValue } from "./options";
import {
  type CliApiAuth as WorkspaceCliAuth,
  type CliApiContext as WorkspaceCliContext,
  resolveCliApiAuth as resolveWorkspaceAuth,
  fetchCliApi as fetchWorkspaceApi,
  readCliResponseBody as readResponseBody,
  responseErrorMessage,
  resolveCliWorkspace as resolveWorkspace,
} from "./remote-api";
import { parseWebDavCommandArgs, runWorkspaceWebDav, type WebDavCommand } from "./webdav";

export interface WorkspaceExecCommand {
  operation: "exec";
  workspace: string;
  cwd?: string;
  timeoutMs?: number;
  command: string;
  args: string[];
}

export interface WorkspaceDownloadCommand {
  operation: "download";
  workspace: string;
  remotePath: string;
  output?: string;
  force: boolean;
}

export interface WorkspaceUploadCommand {
  operation: "upload";
  workspace: string;
  localPath: string;
  remotePath?: string;
  force: boolean;
}

export type WorkspaceCommand = WorkspaceExecCommand | WorkspaceDownloadCommand | WorkspaceUploadCommand | WebDavCommand;

interface WorkspaceSummary {
  id: string;
  name: string;
  directory: string;
}

interface BinaryCliOutput {
  write(chunk: string | Uint8Array): unknown;
  once?: (event: "drain", listener: () => void) => unknown;
}

function usageError(message: string): Error {
  return new Error(message);
}

function parseTransferOptions(
  args: readonly string[],
  pathOption: "--output" | "--remote-path",
): { positionals: string[]; path?: string; force: boolean } {
  const positionals: string[] = [];
  let path: string | undefined;
  let force = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg) continue;
    if (arg === "--force") {
      if (force) throw usageError("--force may only be specified once");
      force = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const [rawName, inlineValue] = arg.split("=", 2);
    const name = rawName ?? arg;
    if (name !== pathOption) {
      throw usageError(`Unknown workspace option: ${name}`);
    }
    if (path !== undefined) {
      throw usageError(`${name} may only be specified once`);
    }
    const parsed = parseOptionValue(args, index, name, inlineValue);
    path = parsed.value;
    index = parsed.nextIndex;
  }
  return { positionals, path, force };
}

export function parseWorkspaceCommandArgs(args: readonly string[]): WorkspaceCommand {
  const [operation, ...operationArgs] = args;
  if (operation === "webdav") return parseWebDavCommandArgs(operationArgs);
  if (operation === "exec") {
    const parsed = parseExecCommandArgs(
      operationArgs,
      "workspace exec",
      "workspace",
    );
    return {
      operation,
      workspace: parsed.target,
      cwd: parsed.cwd,
      timeoutMs: parsed.timeoutMs,
      command: parsed.command,
      args: parsed.args,
    };
  }

  if (operation === "download") {
    const { positionals, path: output, force } = parseTransferOptions(operationArgs, "--output");
    if (positionals.length !== 2 || !positionals[0] || !positionals[1]) {
      throw usageError("workspace download requires a workspace ID or name and a remote path");
    }
    return {
      operation,
      workspace: positionals[0],
      remotePath: positionals[1],
      output,
      force,
    };
  }

  if (operation === "upload") {
    const { positionals, path: remotePath, force } = parseTransferOptions(operationArgs, "--remote-path");
    if (positionals.length !== 2 || !positionals[0] || !positionals[1]) {
      throw usageError("workspace upload requires a workspace ID or name and a local file path");
    }
    return {
      operation,
      workspace: positionals[0],
      localPath: positionals[1],
      remotePath,
      force,
    };
  }

  throw usageError("workspace command must be exec, download, upload, or webdav");
}

async function runWorkspaceExec(
  command: WorkspaceExecCommand,
  input: WorkspaceCliContext,
  output: WebAppCliCommandContext<ClankyCliContext>,
  signal?: AbortSignal,
): Promise<CliCommandResult> {
  const auth = await resolveWorkspaceAuth(input);
  const workspace = await resolveWorkspace(input, auth, command.workspace, signal);
  return await runCliExecRequest(
    input,
    auth,
    `/api/workspaces/${encodeURIComponent(workspace.id)}/exec`,
    command,
    output,
    "workspace",
    signal,
  );
}

function defaultDownloadPath(remotePath: string): string {
  const trimmed = remotePath.replace(/\/+$/, "");
  const name = pathPosix.basename(trimmed);
  if (!name || name === "." || name === "/") {
    throw new Error("A local output path is required for this remote path");
  }
  return name;
}

async function writeResponseStreamToFile(
  stream: ReadableStream<Uint8Array>,
  writer: Bun.FileSink,
): Promise<void> {
  const reader = stream.getReader();
  let ended = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      await writer.write(value);
    }
    await writer.end();
    ended = true;
  } finally {
    if (!ended) {
      try {
        await reader.cancel();
      } catch {
        // Preserve the original download failure when cancelling the response stream.
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // The reader may already be released after cancellation.
    }
    if (!ended) {
      await writer.end();
    }
  }
}

async function writeResponseStreamToOutput(
  stream: ReadableStream<Uint8Array>,
  output: BinaryCliOutput,
): Promise<void> {
  const reader = stream.getReader();
  let ended = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        ended = true;
        break;
      }
      const canContinue = await output.write(value);
      if (canContinue === false && output.once) {
        await new Promise<void>((resolve) => {
          output.once!("drain", resolve);
        });
      }
    }
  } finally {
    if (!ended) {
      try {
        await reader.cancel();
      } catch {
        // The response stream may already be closed when output writing fails.
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // The reader may already be released after cancellation.
    }
  }
}

async function runWorkspaceDownload(
  command: WorkspaceDownloadCommand,
  input: WorkspaceCliContext,
  output: WebAppCliCommandContext<ClankyCliContext>,
  signal?: AbortSignal,
): Promise<CliCommandResult> {
  const auth = await resolveWorkspaceAuth(input);
  const workspace = await resolveWorkspace(input, auth, command.workspace, signal);
  const localPath = command.output ?? defaultDownloadPath(command.remotePath);
  const overwriteError = `Refusing to overwrite existing file: ${localPath} (use --force)`;

  if (localPath !== "-" && !command.force && await Bun.file(localPath).exists()) {
    return { exitCode: 1, error: overwriteError };
  }

  const url = new URL(
    `/api/workspaces/${encodeURIComponent(workspace.id)}/files/download`,
    `${auth.baseUrl}/`,
  );
  url.searchParams.set("path", command.remotePath);
  const response = await fetchWorkspaceApi(input, auth, url.pathname + url.search, { signal });
  if (!response.ok) {
    const body = await readResponseBody(response);
    return {
      exitCode: 1,
      error: responseErrorMessage(body, `Workspace download failed (HTTP ${String(response.status)})`),
    };
  }
  if (!response.body) {
    return { exitCode: 1, error: "The workspace download response has no body" };
  }

  if (localPath === "-") {
    await writeResponseStreamToOutput(
      response.body,
      output.stdout as unknown as BinaryCliOutput,
    );
    return { exitCode: 0 };
  }

  const directory = dirname(localPath);
  await mkdir(directory, { recursive: true });
  const temporaryPath = `${localPath}.clanky-download-${randomUUID()}.tmp`;
  let moved = false;
  try {
    await writeResponseStreamToFile(response.body, Bun.file(temporaryPath).writer());
    if (command.force) {
      await rename(temporaryPath, localPath);
      moved = true;
    } else {
      // Publish the complete file only if the destination is still absent.
      try {
        await link(temporaryPath, localPath);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
        return { exitCode: 1, error: overwriteError };
      }
    }
    return { exitCode: 0 };
  } finally {
    if (!moved) {
      await rm(temporaryPath, { force: true });
    }
  }
}

interface WorkspaceUploadDestination {
  absolutePath: string;
  startDirectory: string;
  fileName: string;
}

interface WorkspaceUploadChunk {
  bytesWritten: number;
  nextOffset: number;
}

function resolveWorkspaceUploadDestination(
  workspace: WorkspaceSummary,
  localPath: string,
  requestedRemotePath?: string,
): WorkspaceUploadDestination {
  if (!workspace.directory.startsWith("/")) {
    throw new Error("The workspace directory is not an absolute host path");
  }
  const localName = localBasename(localPath);
  const requestedPath = requestedRemotePath?.trim() || localName;
  if (!requestedPath || requestedPath.endsWith("/")) {
    throw new Error("The remote upload path must name a file");
  }
  const absolutePath = requestedPath.startsWith("/")
    ? pathPosix.normalize(requestedPath)
    : pathPosix.resolve(workspace.directory, requestedPath);
  const fileName = pathPosix.basename(absolutePath);
  if (!fileName || fileName === "." || fileName === "/") {
    throw new Error("The remote upload path must name a file");
  }
  return {
    absolutePath,
    startDirectory: pathPosix.dirname(absolutePath),
    fileName,
  };
}

function uploadResponseRecord(body: unknown, message: string): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error(message);
  }
  return body as Record<string, unknown>;
}

async function createWorkspaceUploadSession(
  input: WorkspaceCliContext,
  auth: WorkspaceCliAuth,
  workspace: WorkspaceSummary,
  destination: WorkspaceUploadDestination,
  size: number,
  overwrite: boolean,
  signal?: AbortSignal,
): Promise<string> {
  const response = await fetchWorkspaceApi(
    input,
    auth,
    `/api/workspaces/${encodeURIComponent(workspace.id)}/files/upload`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        directory: "",
        fileName: destination.fileName,
        size,
        overwrite,
        startDirectory: destination.startDirectory,
      }),
      signal,
    },
  );
  const body = await readResponseBody(response);
  if (!response.ok) {
    throw new Error(responseErrorMessage(body, `Workspace upload failed (HTTP ${String(response.status)})`));
  }
  const record = uploadResponseRecord(body, "The workspace upload session response is invalid");
  if (typeof record["uploadId"] !== "string" || record["uploadId"].length === 0) {
    throw new Error("The workspace upload session response is invalid");
  }
  return record["uploadId"];
}

async function uploadWorkspaceChunk(
  input: WorkspaceCliContext,
  auth: WorkspaceCliAuth,
  workspace: WorkspaceSummary,
  uploadId: string,
  startDirectory: string,
  offset: number,
  chunk: Blob,
  signal?: AbortSignal,
): Promise<WorkspaceUploadChunk> {
  return await retryFileUploadChunk(async () => {
    const url = new URL(
      `/api/workspaces/${encodeURIComponent(workspace.id)}/files/upload/chunk`,
      `${auth.baseUrl}/`,
    );
    url.searchParams.set("uploadId", uploadId);
    url.searchParams.set("offset", String(offset));
    url.searchParams.set("startDirectory", startDirectory);
    const response = await fetchWorkspaceApi(input, auth, url.pathname + url.search, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: chunk,
      signal,
    });
    const body = await readResponseBody(response);
    if (!response.ok) {
      throw new Error(responseErrorMessage(body, `Workspace upload chunk failed (HTTP ${String(response.status)})`));
    }
    const record = uploadResponseRecord(body, "The workspace upload chunk response is invalid");
    const bytesWritten = record["bytesWritten"];
    const nextOffset = record["nextOffset"];
    if (
      record["success"] !== true
      || typeof bytesWritten !== "number"
      || !Number.isSafeInteger(bytesWritten)
      || bytesWritten <= 0
      || bytesWritten > chunk.size
      || typeof nextOffset !== "number"
      || !Number.isSafeInteger(nextOffset)
      || nextOffset !== offset + bytesWritten
    ) {
      throw new Error("The workspace upload chunk response is invalid");
    }
    return { bytesWritten, nextOffset };
  }, { signal });
}

async function completeWorkspaceUpload(
  input: WorkspaceCliContext,
  auth: WorkspaceCliAuth,
  workspace: WorkspaceSummary,
  uploadId: string,
  startDirectory: string,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetchWorkspaceApi(
    input,
    auth,
    `/api/workspaces/${encodeURIComponent(workspace.id)}/files/upload/complete`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ uploadId, startDirectory }),
      signal,
    },
  );
  const body = await readResponseBody(response);
  if (!response.ok) {
    throw new Error(responseErrorMessage(body, `Workspace upload completion failed (HTTP ${String(response.status)})`));
  }
  const record = uploadResponseRecord(body, "The workspace upload completion response is invalid");
  if (record["success"] !== true) {
    throw new Error("The workspace upload completion response is invalid");
  }
}

async function cancelWorkspaceUpload(
  input: WorkspaceCliContext,
  auth: WorkspaceCliAuth,
  workspace: WorkspaceSummary,
  uploadId: string,
  startDirectory: string,
): Promise<void> {
  const response = await fetchWorkspaceApi(
    input,
    auth,
    `/api/workspaces/${encodeURIComponent(workspace.id)}/files/upload/cancel`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ uploadId, startDirectory }),
    },
  );
  const body = await readResponseBody(response);
  if (!response.ok) {
    throw new Error(responseErrorMessage(body, `Workspace upload cancellation failed (HTTP ${String(response.status)})`));
  }
}

async function runWorkspaceUpload(
  command: WorkspaceUploadCommand,
  input: WorkspaceCliContext,
  output: WebAppCliCommandContext<ClankyCliContext>,
  signal?: AbortSignal,
): Promise<CliCommandResult> {
  const auth = await resolveWorkspaceAuth(input);
  const workspace = await resolveWorkspace(input, auth, command.workspace, signal);
  let fileStat;
  try {
    fileStat = await stat(command.localPath);
  } catch (error) {
    throw new Error(`Unable to read local file: ${command.localPath}`, { cause: error });
  }
  if (!fileStat.isFile()) {
    throw new Error(`Local upload source is not a regular file: ${command.localPath}`);
  }
  if (!Number.isSafeInteger(fileStat.size) || fileStat.size < 0) {
    throw new Error(`Local upload source has an invalid size: ${command.localPath}`);
  }

  const destination = resolveWorkspaceUploadDestination(
    workspace,
    command.localPath,
    command.remotePath,
  );
  const uploadId = await createWorkspaceUploadSession(
    input,
    auth,
    workspace,
    destination,
    fileStat.size,
    command.force,
    signal,
  );
  try {
    const file = Bun.file(command.localPath);
    await uploadFileInChunks(
      fileStat.size,
      (offset, endOffset) => file.slice(offset, endOffset),
      async (offset, chunk) => await uploadWorkspaceChunk(
        input,
        auth,
        workspace,
        uploadId,
        destination.startDirectory,
        offset,
        chunk,
        signal,
      ),
      { signal },
    );
    await completeWorkspaceUpload(
      input,
      auth,
      workspace,
      uploadId,
      destination.startDirectory,
      signal,
    );
    output.stdout.write(`Uploaded ${command.localPath} to ${destination.absolutePath}\n`);
    return { exitCode: 0 };
  } catch (error) {
    try {
      await cancelWorkspaceUpload(
        input,
        auth,
        workspace,
        uploadId,
        destination.startDirectory,
      );
    } catch {
      // Preserve the original upload failure when cleanup cannot reach the server.
    }
    throw error;
  }
}

export async function runWorkspaceCommand(
  context: WebAppCliCommandContext<ClankyCliContext>,
): Promise<CliCommandResult> {
  const command = parseWorkspaceCommandArgs(context.args);
  const input: WorkspaceCliContext = {
    fetchFn: context.fetchFn,
    environment: context.environment,
    envPrefix: context.envPrefix,
    credentials: context.profiles.credentials(context.profile),
  };
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    if (command.operation === "webdav") {
      return await runWorkspaceWebDav(context, command, controller.signal);
    }
    if (command.operation === "exec") {
      return await runWorkspaceExec(command, input, context, controller.signal);
    }
    if (command.operation === "download") {
      return await runWorkspaceDownload(command, input, context, controller.signal);
    }
    return await runWorkspaceUpload(command, input, context, controller.signal);
  } catch (error) {
    if (controller.signal.aborted) {
      return { exitCode: 130, error: "Workspace operation was aborted" };
    }
    return {
      exitCode: 1,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

export function createWorkspaceCommand(): WebAppCliCommandDefinition<ClankyCliContext> {
  return {
    description: "Execute commands, transfer files, or expose a local WebDAV volume from a workspace host.",
    usage: "workspace <exec|download|upload|webdav> ...",
    handler: runWorkspaceCommand,
  };
}

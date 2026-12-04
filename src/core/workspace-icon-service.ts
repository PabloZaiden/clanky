/**
 * Workspace icon discovery, validation, and private persistence.
 */

import ipaddr = require("ipaddr.js");
import { Buffer } from "node:buffer";
import type { LookupAddress } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import pngToIco from "png-to-ico";
import { PNG, type PNGWithMetadata } from "pngjs";
import type {
  Workspace,
  WorkspaceIconMetadata,
  WorkspaceIconMimeType,
} from "@/shared/workspace";
import type { WorkspaceIconCandidate } from "@/contracts/schemas";
import { isPublicIpAddress } from "@/shared/ip-address";
import { detectBrowserImageMimeType } from "@/utils/workspace-file-images";
import { createLogger } from "@pablozaiden/webapp/server";
import { DomainError } from "../domain/domain-error";
import { deleteWorkspaceIcon, getWorkspaceIcon, saveWorkspaceIcon } from "../persistence/workspaces";
import { backendManager } from "./backend-manager";
import {
  isFilePathUnavailable,
  resolveCommandExecutorDirectory,
  type CommandExecutor,
  type CommandResult,
} from "./command-executor";
import { isAbsoluteExecutionPath, joinExecutionPath } from "./execution-path";

const log = createLogger("core:workspace-icons");

export interface WorkspaceIconContent {
  content: Uint8Array;
  mimeType: WorkspaceIconMimeType;
}

export interface WorkspaceIconCandidateContent {
  content: Uint8Array;
  mimeType: WorkspaceIconCandidate["mimeType"];
}

export interface WorkspaceIconCandidateList {
  candidates: WorkspaceIconCandidate[];
  truncated: boolean;
}

export const WORKSPACE_ICON_MAX_BYTES = 4 * 1024 * 1024;

const MAX_CANDIDATES = 200;
const MAX_CANDIDATE_LIST_BYTES = 2 * 1024 * 1024;
const ICON_CANDIDATE_GIT_ARGS = [
  "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--",
  ":(icase,glob)**/*.svg",
  ":(icase,glob)**/*.ico",
  ":(icase,glob)**/*.png",
];
const AUTOMATIC_ICON_TIMEOUT_MS = 5_000;
const MAX_PNG_DIMENSION = 8192;
const MAX_PNG_PIXELS = 4_194_304;
const PNG_ICON_CANVAS_SIZE = 256;
const WORKSPACE_ICON_URL_TIMEOUT_MS = 5_000;
const WORKSPACE_ICON_URL_MAX_REDIRECTS = 3;
export const WORKSPACE_ICON_MULTIPART_BODY_LIMIT = WORKSPACE_ICON_MAX_BYTES + 32 * 1024;

const INVALID_ICON_MESSAGE = "The selected file is not a valid SVG, PNG, or ICO image.";

function invalidIcon(cause?: unknown): DomainError {
  return new DomainError(
    "workspace_icon_invalid",
    INVALID_ICON_MESSAGE,
    cause === undefined ? {} : { cause },
  );
}

function validateIco(content: Uint8Array): Uint8Array {
  if (content.byteLength < 22) {
    throw invalidIcon();
  }
  const view = new DataView(content.buffer, content.byteOffset, content.byteLength);
  const reserved = view.getUint16(0, true);
  const type = view.getUint16(2, true);
  const count = view.getUint16(4, true);
  const directoryEnd = 6 + count * 16;
  if (reserved !== 0 || type !== 1 || count < 1 || count > 256 || directoryEnd > content.byteLength) {
    throw invalidIcon();
  }

  for (let index = 0; index < count; index++) {
    const entryOffset = 6 + index * 16;
    const imageLength = view.getUint32(entryOffset + 8, true);
    const imageOffset = view.getUint32(entryOffset + 12, true);
    const imageEnd = imageOffset + imageLength;
    if (
      imageLength < 8
      || imageOffset < directoryEnd
      || imageEnd > content.byteLength
    ) {
      throw invalidIcon();
    }
    const png = imageLength >= 8
      && content[imageOffset] === 0x89
      && content[imageOffset + 1] === 0x50
      && content[imageOffset + 2] === 0x4e
      && content[imageOffset + 3] === 0x47
      && content[imageOffset + 4] === 0x0d
      && content[imageOffset + 5] === 0x0a
      && content[imageOffset + 6] === 0x1a
      && content[imageOffset + 7] === 0x0a;
    if (png) {
      const ihdr = String.fromCharCode(
        content[imageOffset + 12] ?? 0,
        content[imageOffset + 13] ?? 0,
        content[imageOffset + 14] ?? 0,
        content[imageOffset + 15] ?? 0,
      );
      if (
        imageLength < 33
        || view.getUint32(imageOffset + 8, false) !== 13
        || ihdr !== "IHDR"
        || view.getUint32(imageOffset + 16, false) === 0
        || view.getUint32(imageOffset + 20, false) === 0
      ) {
        throw invalidIcon();
      }
      continue;
    }
    const bitmapHeaderSize = view.getUint32(imageOffset, true);
    if (
      bitmapHeaderSize === 12
        ? imageLength <= bitmapHeaderSize
        : bitmapHeaderSize < 40
          || bitmapHeaderSize >= imageLength
          || view.getUint32(imageOffset + 20, true) > imageLength - bitmapHeaderSize
    ) {
      throw invalidIcon();
    }
  }
  return new Uint8Array(content);
}

function validateIconContent(
  content: Uint8Array,
  mimeType: WorkspaceIconMimeType,
): Uint8Array {
  if (content.byteLength === 0 || content.byteLength > WORKSPACE_ICON_MAX_BYTES) {
    throw new DomainError(
      "workspace_icon_too_large",
      "Workspace icons must be 4 MB or smaller.",
    );
  }
  if (mimeType === "image/svg+xml") {
    if (detectBrowserImageMimeType(content) !== mimeType) {
      throw invalidIcon();
    }
    return new Uint8Array(content);
  }
  return validateIco(content);
}

function decodePng(content: Uint8Array): PNGWithMetadata {
  if (content.byteLength === 0 || content.byteLength > WORKSPACE_ICON_MAX_BYTES) {
    throw new DomainError(
      "workspace_icon_too_large",
      "Workspace icons must be 4 MB or smaller.",
    );
  }
  if (content.byteLength < 33) {
    throw invalidIcon();
  }
  const view = new DataView(content.buffer, content.byteOffset, content.byteLength);
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (
    signature.some((byte, index) => content[index] !== byte)
    || view.getUint32(8, false) !== 13
    || String.fromCharCode(content[12]!, content[13]!, content[14]!, content[15]!) !== "IHDR"
    || view.getUint32(16, false) === 0
    || view.getUint32(20, false) === 0
  ) {
    throw invalidIcon();
  }
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (
    width > MAX_PNG_DIMENSION
    || height > MAX_PNG_DIMENSION
    || width * height > MAX_PNG_PIXELS
  ) {
    throw new DomainError(
      "workspace_icon_too_large",
      "PNG dimensions exceed the supported workspace icon limits.",
    );
  }
  try {
    const png = PNG.sync.read(Buffer.from(content), { checkCRC: true });
    if (png.width !== width || png.height !== height) {
      throw invalidIcon();
    }
    return png;
  } catch (error) {
    if (error instanceof DomainError) {
      throw error;
    }
    throw invalidIcon(error);
  }
}

function fitPngToSquare(source: PNGWithMetadata): Buffer {
  const output = new PNG({
    width: PNG_ICON_CANVAS_SIZE,
    height: PNG_ICON_CANVAS_SIZE,
    colorType: 6,
    inputColorType: 6,
    inputHasAlpha: true,
  });
  const scale = Math.min(
    PNG_ICON_CANVAS_SIZE / source.width,
    PNG_ICON_CANVAS_SIZE / source.height,
  );
  const drawWidth = Math.max(1, Math.round(source.width * scale));
  const drawHeight = Math.max(1, Math.round(source.height * scale));
  const offsetX = Math.floor((PNG_ICON_CANVAS_SIZE - drawWidth) / 2);
  const offsetY = Math.floor((PNG_ICON_CANVAS_SIZE - drawHeight) / 2);

  for (let y = 0; y < drawHeight; y++) {
    const sourceY = Math.max(
      0,
      Math.min(source.height - 1, (y + 0.5) * source.height / drawHeight - 0.5),
    );
    const y0 = Math.floor(sourceY);
    const y1 = Math.min(source.height - 1, y0 + 1);
    const weightY = sourceY - y0;
    for (let x = 0; x < drawWidth; x++) {
      const sourceX = Math.max(
        0,
        Math.min(source.width - 1, (x + 0.5) * source.width / drawWidth - 0.5),
      );
      const x0 = Math.floor(sourceX);
      const x1 = Math.min(source.width - 1, x0 + 1);
      const weightX = sourceX - x0;
      const weights = [
        (1 - weightX) * (1 - weightY),
        weightX * (1 - weightY),
        (1 - weightX) * weightY,
        weightX * weightY,
      ];
      const sourceOffsets = [
        (y0 * source.width + x0) * 4,
        (y0 * source.width + x1) * 4,
        (y1 * source.width + x0) * 4,
        (y1 * source.width + x1) * 4,
      ];
      const destinationOffset = (
        (offsetY + y) * PNG_ICON_CANVAS_SIZE + offsetX + x
      ) * 4;
      let alpha = 0;
      for (let index = 0; index < weights.length; index++) {
        alpha += weights[index]! * source.data[sourceOffsets[index]! + 3]! / 255;
      }
      for (let channel = 0; channel < 3; channel++) {
        let premultiplied = 0;
        for (let index = 0; index < weights.length; index++) {
          const pixelOffset = sourceOffsets[index]!;
          premultiplied += weights[index]!
            * source.data[pixelOffset + channel]!
            * source.data[pixelOffset + 3]!
            / 255;
        }
        output.data[destinationOffset + channel] = alpha === 0
          ? 0
          : Math.round(premultiplied / alpha);
      }
      output.data[destinationOffset + 3] = Math.round(alpha * 255);
    }
  }
  return PNG.sync.write(output);
}

async function normalizePngToIco(content: Uint8Array): Promise<Uint8Array> {
  const png = decodePng(content);
  try {
    const ico = await pngToIco(fitPngToSquare(png));
    return validateIco(new Uint8Array(ico));
  } catch (error) {
    if (error instanceof DomainError) {
      throw error;
    }
    throw invalidIcon(error);
  }
}

function validatePngCandidate(content: Uint8Array): Uint8Array {
  decodePng(content);
  return new Uint8Array(content);
}

function getCandidateMimeType(path: string): WorkspaceIconCandidate["mimeType"] | null {
  const filename = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  if (filename.endsWith(".svg")) {
    return "image/svg+xml";
  }
  if (filename.endsWith(".ico")) {
    return "image/x-icon";
  }
  if (filename.endsWith(".png")) {
    return "image/png";
  }
  return null;
}

function normalizeCandidatePath(path: string): string {
  const normalizedPath = tryNormalizeCandidatePath(path);
  if (normalizedPath === null) {
    throw invalidIcon();
  }
  return normalizedPath;
}

function tryNormalizeCandidatePath(path: string): string | null {
  const segments = path.split("/");
  const filename = segments[segments.length - 1] ?? "";
  if (
    path.length > 2048
    || filename.length > 255
    || path.startsWith("/")
    || path.includes("\\")
    || /^[A-Za-z]:/.test(path)
    || /[\u0000-\u001f]/.test(path)
    || segments.some((segment) => segment === "" || segment === "." || segment === "..")
    || !getCandidateMimeType(path)
  ) {
    return null;
  }
  return path;
}

function isExpectedMeshExecutionAbort(error: unknown): boolean {
  return error instanceof DomainError
    && error.code === "mesh_execution_aborted"
    && error.details["terminationConfirmed"] === true;
}

async function getWorkspaceExecutor(workspace: Workspace): Promise<CommandExecutor> {
  return await backendManager.getCommandExecutorAsync(workspace.id, workspace.directory);
}

async function readBoundedStream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const abort = (): void => {
    void reader.cancel().catch(() => {
      // Cancellation is best-effort; the request abort remains authoritative.
    });
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    while (true) {
      if (signal?.aborted) {
        throw new DOMException("The workspace icon read was aborted.", "AbortError");
      }
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > WORKSPACE_ICON_MAX_BYTES) {
        void reader.cancel().catch(() => {
          // Keep the size violation as the authoritative error.
        });
        throw new DomainError(
          "workspace_icon_too_large",
          "Workspace icons must be 4 MB or smaller.",
        );
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    reader.releaseLock();
  }

  const content = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    content.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return content;
}

async function readCandidate(
  executor: CommandExecutor,
  directory: string,
  relativePath: string,
  signal?: AbortSignal,
): Promise<WorkspaceIconCandidateContent> {
  const mimeType = getCandidateMimeType(relativePath)!;
  const sourcePath = joinExecutionPath(
    executor.pathStyle,
    directory,
    ...relativePath.split("/"),
  );
  const stream = await executor.streamFile(sourcePath, { signal });
  if (!stream) {
    throw new DomainError(
      "workspace_icon_candidate_not_found",
      "The selected workspace icon candidate is unavailable.",
    );
  }
  const content = await readBoundedStream(stream, signal);
  return {
    mimeType,
    content: mimeType === "image/png"
      ? validatePngCandidate(content)
      : validateIconContent(content, mimeType),
  };
}

function workspaceIconUrlError(
  code: string,
  message: string,
  cause?: unknown,
): DomainError {
  return new DomainError(code, message, { cause });
}

function parseWorkspaceIconUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    throw workspaceIconUrlError(
      "workspace_icon_url_invalid",
      "Enter a valid public HTTP(S) URL for an SVG, PNG, or ICO icon.",
      error,
    );
  }
  if (
    !["http:", "https:"].includes(url.protocol)
    || !url.hostname
    || url.username
    || url.password
    || url.href.length > 2_048
  ) {
    throw workspaceIconUrlError(
      "workspace_icon_url_invalid",
      "Enter a valid public HTTP(S) URL for an SVG, PNG, or ICO icon.",
    );
  }
  url.hash = "";
  return url;
}

function normalizeUrlHostname(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

function isBlockedHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/, "");
  return !normalized.includes(".")
    || normalized === "localhost"
    || [".localhost", ".local", ".internal", ".test", ".example", ".invalid"]
      .some((suffix) => normalized.endsWith(suffix));
}

function waitForAbortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted.", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const cleanup = (): void => signal.removeEventListener("abort", onAbort);
    const onAbort = (): void => {
      cleanup();
      reject(signal.reason ?? new DOMException("Aborted.", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

async function resolvePublicAddress(url: URL, signal: AbortSignal): Promise<LookupAddress> {
  const hostname = normalizeUrlHostname(url.hostname);
  if (ipaddr.isValid(hostname)) {
    const parsedAddress = ipaddr.process(hostname);
    if (!isPublicIpAddress(hostname)) {
      throw workspaceIconUrlError(
        "workspace_icon_url_blocked",
        "The icon URL must point to a public internet host.",
      );
    }
    return {
      address: parsedAddress.toString(),
      family: parsedAddress.kind() === "ipv4" ? 4 : 6,
    };
  }
  if (isBlockedHostname(hostname)) {
    throw workspaceIconUrlError(
      "workspace_icon_url_blocked",
      "The icon URL must point to a public internet host.",
    );
  }

  let addresses: LookupAddress[];
  try {
    addresses = await waitForAbortable(
      dnsLookup(hostname, { all: true, verbatim: true }),
      signal,
    );
  } catch (error) {
    if (signal.aborted) {
      throw error;
    }
    throw workspaceIconUrlError(
      "workspace_icon_url_fetch_failed",
      "Unable to resolve the icon URL host.",
      error,
    );
  }
  if (addresses.length === 0 || addresses.some(({ address }) => !isPublicIpAddress(address))) {
    throw workspaceIconUrlError(
      "workspace_icon_url_blocked",
      "The icon URL must point to a public internet host.",
    );
  }
  return addresses[0]!;
}

function requestWorkspaceIconUrl(
  url: URL,
  address: LookupAddress,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<IncomingMessage> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted.", "AbortError"));
  }

  const pinnedLookup: NonNullable<RequestOptions["lookup"]> = (_hostname, options, callback) => {
    if (options.all) {
      callback(null, [address]);
    } else {
      callback(null, address.address, address.family);
    }
  };
  const requestOptions: RequestOptions = {
    hostname: normalizeUrlHostname(url.hostname),
    port: url.port || undefined,
    path: `${url.pathname}${url.search}`,
    method: "GET",
    headers: {
      accept: "image/svg+xml,image/png,image/x-icon,image/vnd.microsoft.icon,application/octet-stream",
      "accept-encoding": "identity",
    },
    agent: false,
    lookup: pinnedLookup,
  };

  return new Promise((resolve, reject) => {
    let response: IncomingMessage | undefined;
    const onResponse = (incomingResponse: IncomingMessage): void => {
      response = incomingResponse;
      incomingResponse.once("close", removeAbortListener);
      incomingResponse.once("end", removeAbortListener);
      resolve(incomingResponse);
    };
    const request = url.protocol === "https:"
      ? httpsRequest(requestOptions, onResponse)
      : httpRequest(requestOptions, onResponse);
    const onAbort = (): void => {
      const reason = signal.reason;
      const error = reason instanceof Error ? reason : new DOMException("Aborted.", "AbortError");
      request.destroy(error);
      response?.destroy(error);
    };
    const removeAbortListener = (): void => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    request.once("error", (error) => {
      removeAbortListener();
      reject(error);
    });
    if (signal.aborted) {
      onAbort();
    }
    request.setTimeout(timeoutMs, () => {
      request.destroy(new Error("Icon URL request timed out."));
    });
    request.end();
  });
}

function getResponseHeader(response: IncomingMessage, name: string): string | undefined {
  const value = response.headers[name.toLowerCase()];
  return Array.isArray(value) ? value.join(",") : value;
}

function getWorkspaceIconUrlMimeType(
  url: URL,
  contentType: string | undefined,
  content: Uint8Array,
): WorkspaceIconCandidate["mimeType"] {
  const declaredType = contentType?.split(";", 1)[0]?.trim().toLowerCase();
  if (declaredType === "image/svg+xml") {
    return "image/svg+xml";
  }
  if (declaredType === "image/png") {
    return "image/png";
  }
  if (declaredType === "image/x-icon" || declaredType === "image/vnd.microsoft.icon") {
    return "image/x-icon";
  }
  const genericTypes = new Set([
    "",
    "application/octet-stream",
    "binary/octet-stream",
    "application/xml",
    "text/plain",
    "text/xml",
  ]);
  if (declaredType && !genericTypes.has(declaredType)) {
    throw invalidIcon();
  }

  const extensionMimeType = getCandidateMimeType(url.pathname);
  if (extensionMimeType) {
    return extensionMimeType;
  }
  const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (pngSignature.every((byte, index) => content[index] === byte)) {
    return "image/png";
  }
  if (content[0] === 0 && content[1] === 0 && content[2] === 1 && content[3] === 0) {
    return "image/x-icon";
  }
  if (detectBrowserImageMimeType(content) === "image/svg+xml") {
    return "image/svg+xml";
  }
  throw invalidIcon();
}

async function readWorkspaceIconUrlResponse(
  response: IncomingMessage,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const contentEncoding = getResponseHeader(response, "content-encoding");
  if (contentEncoding && contentEncoding.toLowerCase() !== "identity") {
    response.destroy();
    throw invalidIcon();
  }
  const contentLength = getResponseHeader(response, "content-length");
  if (contentLength !== undefined) {
    if (!/^\d+$/.test(contentLength)) {
      response.destroy();
      throw invalidIcon();
    }
    if (Number(contentLength) > WORKSPACE_ICON_MAX_BYTES) {
      response.destroy();
      throw new DomainError(
        "workspace_icon_too_large",
        "Workspace icons must be 4 MB or smaller.",
      );
    }
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of response) {
    if (signal.aborted) {
      response.destroy();
      throw signal.reason ?? new DOMException("Aborted.", "AbortError");
    }
    const bytes = Buffer.from(chunk);
    total += bytes.byteLength;
    if (total > WORKSPACE_ICON_MAX_BYTES) {
      response.destroy();
      throw new DomainError(
        "workspace_icon_too_large",
        "Workspace icons must be 4 MB or smaller.",
      );
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, total);
}

export async function fetchWorkspaceIconFromUrl(
  value: string,
  requestSignal?: AbortSignal,
): Promise<WorkspaceIconCandidateContent> {
  const controller = new AbortController();
  const startedAt = Date.now();
  let timedOut = false;
  const abortForRequest = (): void => controller.abort(requestSignal?.reason);
  if (requestSignal?.aborted) {
    abortForRequest();
  } else {
    requestSignal?.addEventListener("abort", abortForRequest, { once: true });
  }
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException("Timed out.", "TimeoutError"));
  }, WORKSPACE_ICON_URL_TIMEOUT_MS);

  try {
    let url = parseWorkspaceIconUrl(value);
    for (let redirectCount = 0; redirectCount <= WORKSPACE_ICON_URL_MAX_REDIRECTS; redirectCount++) {
      const address = await resolvePublicAddress(url, controller.signal);
      const remainingTimeout = Math.max(
        1,
        WORKSPACE_ICON_URL_TIMEOUT_MS - (Date.now() - startedAt),
      );
      const response = await requestWorkspaceIconUrl(
        url,
        address,
        controller.signal,
        remainingTimeout,
      );
      const status = response.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(status)) {
        const location = getResponseHeader(response, "location");
        response.destroy();
        if (!location || redirectCount === WORKSPACE_ICON_URL_MAX_REDIRECTS) {
          throw workspaceIconUrlError(
            "workspace_icon_url_fetch_failed",
            "Unable to retrieve an icon from the supplied URL.",
          );
        }
        try {
          url = parseWorkspaceIconUrl(new URL(location, url).href);
        } catch (error) {
          if (error instanceof DomainError) {
            throw error;
          }
          throw workspaceIconUrlError(
            "workspace_icon_url_invalid",
            "The icon URL redirected to an invalid address.",
            error,
          );
        }
        continue;
      }
      if (status < 200 || status >= 300) {
        response.destroy();
        throw workspaceIconUrlError(
          "workspace_icon_url_fetch_failed",
          "Unable to retrieve an icon from the supplied URL.",
        );
      }

      const content = await readWorkspaceIconUrlResponse(response, controller.signal);
      const mimeType = getWorkspaceIconUrlMimeType(
        url,
        getResponseHeader(response, "content-type"),
        content,
      );
      return {
        mimeType,
        content: mimeType === "image/png"
          ? validatePngCandidate(content)
          : validateIconContent(content, mimeType),
      };
    }
    throw workspaceIconUrlError(
      "workspace_icon_url_fetch_failed",
      "Unable to retrieve an icon from the supplied URL.",
    );
  } catch (error) {
    if (requestSignal?.aborted) {
      throw requestSignal.reason ?? error;
    }
    if (timedOut) {
      throw workspaceIconUrlError(
        "workspace_icon_url_fetch_failed",
        "The icon URL request timed out.",
        error,
      );
    }
    if (error instanceof DomainError) {
      throw error;
    }
    throw workspaceIconUrlError(
      "workspace_icon_url_fetch_failed",
      "Unable to retrieve an icon from the supplied URL.",
      error,
    );
  } finally {
    clearTimeout(timeout);
    requestSignal?.removeEventListener("abort", abortForRequest);
  }
}

export async function listWorkspaceIconCandidates(
  workspace: Workspace,
  signal?: AbortSignal,
): Promise<WorkspaceIconCandidateList> {
  if (workspace.workspaceType !== "git") {
    throw new DomainError(
      "workspace_git_required",
      "Icon discovery requires a Git workspace.",
    );
  }

  const executor = await getWorkspaceExecutor(workspace);
  const repositoryCheck = await executor.exec(
    "git",
    ["-C", workspace.directory, "rev-parse", "--is-inside-work-tree"],
    { timeout: 5_000, signal, logFailures: false },
  );
  if (!repositoryCheck.success || repositoryCheck.stdout.trim() !== "true") {
    throw new DomainError("not_git_repo", "The workspace directory is not a Git repository.");
  }

  const paths: Array<{ path: string; mimeType: WorkspaceIconCandidate["mimeType"] }> = [];
  const seenPaths = new Set<string>();
  const executionController = new AbortController();
  const abortForRequest = (): void => {
    executionController.abort(signal?.reason);
  };
  if (signal?.aborted) {
    abortForRequest();
  } else {
    signal?.addEventListener("abort", abortForRequest, { once: true });
  }
  let pendingPath = "";
  let truncated = false;
  let result: CommandResult | undefined;

  const addCandidate = (path: string): void => {
    const normalizedPath = tryNormalizeCandidatePath(path);
    if (!normalizedPath || seenPaths.has(normalizedPath)) {
      return;
    }
    const mimeType = getCandidateMimeType(normalizedPath);
    if (!mimeType) {
      return;
    }
    seenPaths.add(normalizedPath);
    paths.push({ path: normalizedPath, mimeType });
    if (paths.length > MAX_CANDIDATES) {
      truncated = true;
      executionController.abort();
    }
  };

  try {
    result = await executor.exec(
      "git",
      ["-C", workspace.directory, ...ICON_CANDIDATE_GIT_ARGS],
      {
        timeout: 5_000,
        signal: executionController.signal,
        maxOutputBytes: MAX_CANDIDATE_LIST_BYTES,
        longRunning: true,
        logFailures: false,
        onStdoutChunk: (chunk) => {
          if (truncated) {
            return;
          }
          let chunkOffset = 0;
          while (chunkOffset < chunk.length) {
            const delimiterOffset = chunk.indexOf("\0", chunkOffset);
            if (delimiterOffset < 0) {
              pendingPath += chunk.slice(chunkOffset);
              return;
            }
            addCandidate(pendingPath + chunk.slice(chunkOffset, delimiterOffset));
            pendingPath = "";
            if (truncated) {
              return;
            }
            chunkOffset = delimiterOffset + 1;
          }
        },
      },
    );
  } catch (error) {
    if (!truncated || signal?.aborted || !isExpectedMeshExecutionAbort(error)) {
      throw error;
    }
  } finally {
    signal?.removeEventListener("abort", abortForRequest);
  }

  const expectedLocalAbort = result?.exitCode === 130
    && result.termination === "confirmed";
  if (
    signal?.aborted
    || (!truncated && !result?.success)
    || (truncated && result && !result.success && !expectedLocalAbort)
  ) {
    throw new DomainError(
      "workspace_icon_discovery_failed",
      "Cannot discover workspace icons on the selected execution host.",
    );
  }

  const candidates = paths
    .slice(0, MAX_CANDIDATES)
    .sort((left, right) => left.path.localeCompare(right.path))
    .map(({ path, mimeType }) => ({
      path,
      name: path.slice(path.lastIndexOf("/") + 1),
      mimeType,
    }));
  return { candidates, truncated };
}

function getAutomaticCandidatePriority(path: string) {
  const filename = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const nameParts = filename.slice(0, filename.lastIndexOf(".")).split(/[ ._-]+/);
  return {
    nested: Number(path.includes("/")),
    name: nameParts.includes("logo") ? 0
      : nameParts.includes("icon") ? 1
      : nameParts.includes("favicon") ? 2 : 3,
    format: filename.endsWith(".svg") ? 0 : filename.endsWith(".png") ? 1 : 2,
  };
}

async function isRegularRepositoryFile(
  executor: CommandExecutor,
  directory: string,
  path: string,
  signal: AbortSignal,
): Promise<boolean> {
  const segments = path.split("/");
  for (const [index, segment] of segments.entries()) {
    directory = joinExecutionPath(executor.pathStyle, directory, segment);
    const metadata = await executor.getFileMetadata(directory, { includeContentHash: false, signal });
    signal.throwIfAborted();
    const expectedKind = index === segments.length - 1 ? "file" : "directory";
    if (metadata?.kind !== expectedKind || metadata.isSymbolicLink) return false;
    if (expectedKind === "file" && metadata.size > WORKSPACE_ICON_MAX_BYTES) {
      throw new DomainError("workspace_icon_too_large", "Workspace icons must be 4 MB or smaller.");
    }
  }
  return true;
}

export async function initializeWorkspaceIcon(
  workspace: Workspace,
): Promise<WorkspaceIconMetadata | undefined> {
  if (workspace.workspaceType !== "git") return;

  const executor = await getWorkspaceExecutor(workspace);
  const signal = AbortSignal.timeout(AUTOMATIC_ICON_TIMEOUT_MS);
  const directory = await resolveCommandExecutorDirectory(executor, workspace.directory);
  const gitOptions = {
    scope: "repository",
    timeout: AUTOMATIC_ICON_TIMEOUT_MS,
    signal,
    logFailures: false,
  } as const;
  const rootResult = await executor.execGit(directory, ["rev-parse", "--show-toplevel"], gitOptions);
  const repository = rootResult.stdout.replace(/\r?\n$/, "");
  if (!rootResult.success || !isAbsoluteExecutionPath(repository, executor.pathStyle)) {
    throw new DomainError("not_git_repo", "The workspace directory is not a Git repository.");
  }
  const files = await executor.execGit(repository, ICON_CANDIDATE_GIT_ARGS, {
    ...gitOptions,
    maxOutputBytes: MAX_CANDIDATE_LIST_BYTES,
  });
  if (!files.success) {
    throw new DomainError(
      "workspace_icon_discovery_failed",
      "Cannot discover workspace icons on the selected execution host.",
    );
  }
  const paths = new Set(files.stdout.split("\0").map(tryNormalizeCandidatePath).filter((path) => path !== null));
  const candidates = Array.from(paths, (path) => ({ path, ...getAutomaticCandidatePriority(path) }))
    .sort((left, right) => left.nested - right.nested
      || left.name - right.name
      || left.format - right.format
      || (left.path < right.path ? -1 : Number(left.path > right.path)));

  for (const { path } of candidates.slice(0, MAX_CANDIDATES)) {
    signal.throwIfAborted();
    let icon: WorkspaceIconContent;
    try {
      if (!await isRegularRepositoryFile(executor, repository, path, signal)) continue;
      const candidate = await readCandidate(executor, repository, path, signal);
      icon = await normalizeCandidateIcon(candidate);
    } catch (error) {
      signal.throwIfAborted();
      const code = error instanceof DomainError ? error.code : "";
      if (!isFilePathUnavailable(error) && ![
        "file_access_unavailable", "file_not_found", "workspace_icon_candidate_not_found",
        "workspace_icon_invalid", "workspace_icon_too_large",
      ].includes(code)) throw error;
      log.debug("Skipped unusable automatic workspace icon", {
        workspaceId: workspace.id, error: String(error),
      });
      continue;
    }
    signal.throwIfAborted();
    return await saveWorkspaceIcon(workspace.id, icon.mimeType, icon.content);
  }
}

export async function previewWorkspaceIconCandidate(
  workspace: Workspace,
  path: string,
  signal?: AbortSignal,
): Promise<WorkspaceIconCandidateContent> {
  const relativePath = normalizeCandidatePath(path);
  const executor = await getWorkspaceExecutor(workspace);
  return await readCandidate(executor, workspace.directory, relativePath, signal);
}

async function normalizeCandidateIcon(
  candidate: WorkspaceIconCandidateContent,
): Promise<WorkspaceIconContent> {
  if (candidate.mimeType === "image/png") {
    return { mimeType: "image/x-icon", content: await normalizePngToIco(candidate.content) };
  }
  return { mimeType: candidate.mimeType, content: candidate.content };
}

export async function selectWorkspaceIconCandidate(
  workspace: Workspace,
  path: string,
  signal?: AbortSignal,
): Promise<WorkspaceIconMetadata> {
  const icon = await normalizeCandidateIcon(await previewWorkspaceIconCandidate(workspace, path, signal));
  return await saveWorkspaceIcon(workspace.id, icon.mimeType, icon.content);
}

export async function selectWorkspaceIconUrl(
  workspace: Workspace,
  url: string,
  signal?: AbortSignal,
): Promise<WorkspaceIconMetadata> {
  const icon = await normalizeCandidateIcon(await fetchWorkspaceIconFromUrl(url, signal));
  return await saveWorkspaceIcon(workspace.id, icon.mimeType, icon.content);
}

export async function uploadWorkspaceIcon(
  workspace: Workspace,
  filename: string,
  declaredMimeType: string,
  content: Uint8Array,
): Promise<WorkspaceIconMetadata> {
  const extension = filename.slice(filename.lastIndexOf(".")).toLowerCase();
  const mimeType: WorkspaceIconCandidate["mimeType"] | null = extension === ".svg"
    ? "image/svg+xml"
    : extension === ".ico"
      ? "image/x-icon"
      : extension === ".png"
        ? "image/png"
        : null;
  if (
    !mimeType
    || (
      declaredMimeType
      && declaredMimeType !== mimeType
      && !(mimeType === "image/x-icon" && declaredMimeType === "image/vnd.microsoft.icon")
    )
  ) {
    throw invalidIcon();
  }
  const iconContent = mimeType === "image/png"
    ? await normalizePngToIco(content)
    : validateIconContent(content, mimeType);
  const savedMimeType = mimeType === "image/png" ? "image/x-icon" : mimeType;
  return await saveWorkspaceIcon(workspace.id, savedMimeType, iconContent);
}

export async function getWorkspaceIconContent(
  workspaceId: string,
): Promise<WorkspaceIconContent | null> {
  const stored = await getWorkspaceIcon(workspaceId);
  if (!stored) {
    return null;
  }
  return {
    mimeType: stored.mimeType,
    content: validateIconContent(stored.content, stored.mimeType),
  };
}

export async function removeWorkspaceIcon(workspaceId: string): Promise<void> {
  await deleteWorkspaceIcon(workspaceId);
}

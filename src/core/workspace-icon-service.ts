/**
 * Workspace icon discovery, validation, and private persistence.
 */

import ipaddr = require("ipaddr.js");
import { Buffer } from "node:buffer";
import type { LookupAddress } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { PNG, type PNGWithMetadata } from "pngjs";
import {
  WORKSPACE_ICON_MAX_BYTES,
  type Workspace,
  type WorkspaceIconMetadata,
  type WorkspaceIconMimeType,
} from "@/shared/workspace";
import type { WorkspaceIconCandidate } from "@/contracts/schemas";
import { isPublicIpAddress } from "@/shared/ip-address";
import { detectBrowserImageMimeType, hasPngSignature } from "@/utils/workspace-file-images";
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

export { WORKSPACE_ICON_MAX_BYTES };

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
const PNG_ICON_ICO_SIZES = [16, 32, 48, 256] as const;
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

function readPngDimensions(content: Uint8Array): { width: number; height: number } {
  if (content.byteLength < 33) throw invalidIcon();
  const view = new DataView(content.buffer, content.byteOffset, content.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (
    view.getUint32(8, false) !== 13
    || String.fromCharCode(content[12]!, content[13]!, content[14]!, content[15]!) !== "IHDR"
    || width === 0
    || height === 0
  ) {
    throw invalidIcon();
  }
  return { width, height };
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
    const image = content.subarray(imageOffset, imageEnd);
    if (hasPngSignature(image)) {
      readPngDimensions(image);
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

function validateIconSize(content: Uint8Array): void {
  if (content.byteLength === 0 || content.byteLength > WORKSPACE_ICON_MAX_BYTES) {
    throw new DomainError(
      "workspace_icon_too_large",
      "Workspace icons must be 4 MB or smaller.",
    );
  }
}

function validateIconContent(
  content: Uint8Array,
  mimeType: WorkspaceIconMimeType,
): Uint8Array {
  validateIconSize(content);
  if (mimeType === "image/svg+xml") {
    if (detectBrowserImageMimeType(content) !== mimeType) {
      throw invalidIcon();
    }
    return new Uint8Array(content);
  }
  return validateIco(content);
}

function decodePng(content: Uint8Array): PNGWithMetadata {
  validateIconSize(content);
  if (!hasPngSignature(content)) throw invalidIcon();
  const { width, height } = readPngDimensions(content);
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

interface AxisSample {
  readonly index: number;
  readonly weight: number;
}

function buildAxisSamples(sourceLength: number, targetLength: number): AxisSample[][] {
  const samples: AxisSample[][] = new Array(targetLength);
  if (targetLength < sourceLength) {
    const scale = sourceLength / targetLength;
    for (let target = 0; target < targetLength; target++) {
      const start = target * scale;
      const end = (target + 1) * scale;
      const first = Math.max(0, Math.floor(start));
      const last = Math.min(sourceLength - 1, Math.ceil(end) - 1);
      const axis: AxisSample[] = [];
      let total = 0;
      for (let index = first; index <= last; index++) {
        const overlap = Math.min(index + 1, end) - Math.max(index, start);
        if (overlap > 0) {
          axis.push({ index, weight: overlap });
          total += overlap;
        }
      }
      samples[target] = axis.map((entry) => ({
        index: entry.index,
        weight: entry.weight / total,
      }));
    }
    return samples;
  }

  for (let target = 0; target < targetLength; target++) {
    const sourcePosition = Math.max(
      0,
      Math.min(sourceLength - 1, (target + 0.5) * sourceLength / targetLength - 0.5),
    );
    const first = Math.floor(sourcePosition);
    const second = Math.min(sourceLength - 1, first + 1);
    const secondWeight = sourcePosition - first;
    samples[target] = first === second || secondWeight === 0
      ? [{ index: first, weight: 1 }]
      : [
          { index: first, weight: 1 - secondWeight },
          { index: second, weight: secondWeight },
        ];
  }
  return samples;
}

function fitPngToSquare(source: PNGWithMetadata, canvasSize: number): Buffer {
  const output = new PNG({
    width: canvasSize,
    height: canvasSize,
    colorType: 6,
    inputColorType: 6,
    inputHasAlpha: true,
  });
  const scale = Math.min(
    canvasSize / source.width,
    canvasSize / source.height,
  );
  const drawWidth = Math.max(1, Math.round(source.width * scale));
  const drawHeight = Math.max(1, Math.round(source.height * scale));
  const offsetX = Math.floor((canvasSize - drawWidth) / 2);
  const offsetY = Math.floor((canvasSize - drawHeight) / 2);
  const xSamples = buildAxisSamples(source.width, drawWidth);
  const ySamples = buildAxisSamples(source.height, drawHeight);

  for (let y = 0; y < drawHeight; y++) {
    const rowSamples = ySamples[y]!;
    for (let x = 0; x < drawWidth; x++) {
      const colSamples = xSamples[x]!;
      let alpha = 0;
      let red = 0;
      let green = 0;
      let blue = 0;
      for (const row of rowSamples) {
        const rowOffset = row.index * source.width;
        for (const col of colSamples) {
          const weight = row.weight * col.weight;
          const pixelOffset = (rowOffset + col.index) * 4;
          const pixelAlpha = weight * source.data[pixelOffset + 3]! / 255;
          alpha += pixelAlpha;
          red += pixelAlpha * source.data[pixelOffset]!;
          green += pixelAlpha * source.data[pixelOffset + 1]!;
          blue += pixelAlpha * source.data[pixelOffset + 2]!;
        }
      }
      const destinationOffset = (
        (offsetY + y) * canvasSize + offsetX + x
      ) * 4;
      if (alpha === 0) {
        output.data[destinationOffset] = 0;
        output.data[destinationOffset + 1] = 0;
        output.data[destinationOffset + 2] = 0;
        output.data[destinationOffset + 3] = 0;
      } else {
        output.data[destinationOffset] = Math.min(255, Math.round(red / alpha));
        output.data[destinationOffset + 1] = Math.min(255, Math.round(green / alpha));
        output.data[destinationOffset + 2] = Math.min(255, Math.round(blue / alpha));
        output.data[destinationOffset + 3] = Math.min(255, Math.round(alpha * 255));
      }
    }
  }
  return PNG.sync.write(output);
}

function encodePngsToIco(
  entries: ReadonlyArray<{ size: number; png: Uint8Array }>,
): Uint8Array {
  const headerAndDirLength = 6 + entries.length * 16;
  let totalLength = headerAndDirLength;
  for (const entry of entries) {
    totalLength += entry.png.byteLength;
  }
  const ico = new Uint8Array(totalLength);
  const view = new DataView(ico.buffer, ico.byteOffset, ico.byteLength);
  view.setUint16(0, 0, true);
  view.setUint16(2, 1, true);
  view.setUint16(4, entries.length, true);

  let dataOffset = headerAndDirLength;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    const dirOffset = 6 + index * 16;
    const dimension = entry.size >= 256 ? 0 : entry.size;
    ico[dirOffset] = dimension;
    ico[dirOffset + 1] = dimension;
    ico[dirOffset + 2] = 0;
    ico[dirOffset + 3] = 0;
    view.setUint16(dirOffset + 4, 1, true);
    view.setUint16(dirOffset + 6, 32, true);
    view.setUint32(dirOffset + 8, entry.png.byteLength, true);
    view.setUint32(dirOffset + 12, dataOffset, true);
    ico.set(entry.png, dataOffset);
    dataOffset += entry.png.byteLength;
  }
  return ico;
}

function normalizePngToIco(content: Uint8Array): Uint8Array {
  const png = decodePng(content);
  try {
    const entries = PNG_ICON_ICO_SIZES.map((size) => ({
      size,
      png: fitPngToSquare(png, size),
    }));
    return validateIco(encodePngsToIco(entries));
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
  if (hasPngSignature(content)) {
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
    for (let redirectCount = 0; ; redirectCount++) {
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
    seenPaths.add(normalizedPath);
    paths.push({ path: normalizedPath, mimeType: getCandidateMimeType(normalizedPath)! });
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
    directory = joinExecutionPath(directory, segment);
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
  if (!rootResult.success || !isAbsoluteExecutionPath(repository)) {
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
      icon = normalizeCandidateIcon(candidate);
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

function normalizeCandidateIcon(
  candidate: WorkspaceIconCandidateContent,
): WorkspaceIconContent {
  if (candidate.mimeType === "image/png") {
    return { mimeType: "image/x-icon", content: normalizePngToIco(candidate.content) };
  }
  return { mimeType: candidate.mimeType, content: candidate.content };
}

export async function selectWorkspaceIconCandidate(
  workspace: Workspace,
  path: string,
  signal?: AbortSignal,
): Promise<WorkspaceIconMetadata> {
  const icon = normalizeCandidateIcon(await previewWorkspaceIconCandidate(workspace, path, signal));
  return await saveWorkspaceIcon(workspace.id, icon.mimeType, icon.content);
}

export async function selectWorkspaceIconUrl(
  workspace: Workspace,
  url: string,
  signal?: AbortSignal,
): Promise<WorkspaceIconMetadata> {
  const icon = normalizeCandidateIcon(await fetchWorkspaceIconFromUrl(url, signal));
  return await saveWorkspaceIcon(workspace.id, icon.mimeType, icon.content);
}

export async function uploadWorkspaceIcon(
  workspace: Workspace,
  filename: string,
  declaredMimeType: string,
  content: Uint8Array,
): Promise<WorkspaceIconMetadata> {
  const mimeType = getCandidateMimeType(filename);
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
    ? normalizePngToIco(content)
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

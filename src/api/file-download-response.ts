/**
 * Helpers for returning file download responses.
 */

import type { WorkspaceFileEntry } from "@/shared";
import type { ByteRange } from "@/shared";

function contentDisposition(disposition: "inline" | "attachment", fileName: string): string {
  const safe = fileName.replace(/[^\x20-\x7E]|["\\]/g, "_") || "download";
  const encoded = encodeURIComponent(fileName).replace(/[!'()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `${disposition}; filename="${safe}"; filename*=UTF-8''${encoded}`;
}

function createFileDownloadHeaders(
  contentType: string,
  file: Pick<WorkspaceFileEntry, "name">,
  options?: { contentLength?: number },
): Headers {
  const headers = new Headers({
    "Access-Control-Expose-Headers": "Content-Disposition, Content-Length, X-Clanky-Download-Size",
    "Cache-Control": "no-store",
    "Content-Disposition": contentDisposition("attachment", file.name),
    "Content-Type": contentType,
    "X-Content-Type-Options": "nosniff",
  });
  if (options?.contentLength !== undefined) {
    const contentLength = String(options.contentLength);
    headers.set("Content-Length", contentLength);
    headers.set("X-Clanky-Download-Size", contentLength);
  }
  return headers;
}

export function createFileDownloadResponse(
  body: BodyInit,
  contentType: string,
  file: Pick<WorkspaceFileEntry, "name">,
  options?: { contentLength?: number },
): Response {
  const headers = createFileDownloadHeaders(contentType, file, options);
  return new Response(body, {
    headers,
  });
}

export function createInlineImageResponse(
  data: Uint8Array,
  contentType: string,
  fileName: string,
): Response {
  const body = new ArrayBuffer(data.byteLength);
  new Uint8Array(body).set(data);
  return new Response(body, {
    headers: {
      "Cache-Control": "no-store",
      "Content-Disposition": contentDisposition("inline", fileName || "image"),
      "Content-Type": contentType,
    },
  });
}

export function createInlineVideoResponse(
  body: ReadableStream<Uint8Array>,
  contentType: string,
  file: WorkspaceFileEntry,
  options?: {
    range?: ByteRange;
    rangeFallback?: boolean;
  },
): Response {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Content-Disposition": contentDisposition("inline", file.name),
    "Content-Type": contentType,
    "X-Content-Type-Options": "nosniff",
  });
  const range = options?.range;

  if (range) {
    headers.set("Accept-Ranges", "bytes");
    headers.set("Content-Range", `bytes ${String(range.start)}-${String(range.end)}/${String(file.size)}`);
    headers.set("Content-Length", String(range.end - range.start + 1));
  } else {
    headers.set("Content-Length", String(file.size));
    if (options?.rangeFallback) {
      headers.set("Accept-Ranges", "none");
    }
  }

  return new Response(body, {
    status: range ? 206 : 200,
    headers,
  });
}

export function createFileDownloadHeadResponse(
  contentType: string,
  file: WorkspaceFileEntry,
  options?: { contentLength?: number },
): Response {
  const headers = createFileDownloadHeaders(contentType, file, options);
  return new Response(null, {
    headers,
  });
}

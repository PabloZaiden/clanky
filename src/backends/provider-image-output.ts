import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { HarnessEventPayload } from "@/shared/harness-events";
import {
  getBase64DecodedByteLength,
  isValidAttachmentBase64,
  MESSAGE_IMAGE_ALLOWED_MIME_TYPES,
  type InlineMessageAttachment,
} from "@/shared/message-attachments";
import type { ToolCallExtra } from "@/shared/tool-call";
import { detectBrowserImageMimeType } from "../utils/workspace-file-images";

const IMAGE_MIME_TYPES: readonly string[] = MESSAGE_IMAGE_ALLOWED_MIME_TYPES;
const OMIT_IMAGE_PAYLOAD = Symbol("omit-image-payload");

type ImageCandidate = {
  data: string;
};

type CandidateCollection = {
  candidates: ImageCandidate[];
  rejectedImageCount: number;
};

export interface ProviderImageOutputProjection {
  output: unknown;
  events: HarnessEventPayload[];
}

export interface ToolOutputImageProjection {
  output: unknown;
  extras?: ToolCallExtra[];
  events: HarnessEventPayload[];
}

export function isImageViewingToolName(toolName: string | undefined): boolean {
  const normalized = toolName?.trim().toLowerCase().replace(/^general tool:\s*/i, "");
  return normalized === "view"
    || normalized === "read"
    || normalized === "read_file"
    || normalized === "view_image"
    || normalized === "image_view"
    || normalized === "imageview";
}

function getToolSourcePath(input: unknown): string | undefined {
  if (!isRecord(input)) {
    return undefined;
  }
  for (const key of ["path", "filePath", "file_path"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInlineImageDataUri(value: string): boolean {
  return /^data:image\//i.test(value);
}

function parseInlineImageDataUri(value: string): ImageCandidate | null {
  const comma = value.indexOf(",");
  if (comma < 0 || !isInlineImageDataUri(value)) {
    return null;
  }

  const metadata = value.slice(5, comma).split(";");
  if (!metadata.slice(1).some((parameter) => parameter.toLowerCase() === "base64")) {
    return null;
  }

  return {
    data: value.slice(comma + 1),
  };
}

function isImageMimeType(value: unknown): value is string {
  return typeof value === "string"
    && value.split(";", 1)[0]?.trim().toLowerCase().startsWith("image/") === true;
}

function isInlineImageType(type: string): boolean {
  return type === "image" || type === "image_url" || type === "inputimage";
}

function isGeneratedImageType(type: string): boolean {
  return type === "imagegeneration" || type === "image_generation_call" || type === "output_image";
}

function isImagePayloadRecord(value: Record<string, unknown>): boolean {
  const type = typeof value["type"] === "string" ? value["type"].toLowerCase() : "";
  if (isInlineImageType(type) || isGeneratedImageType(type)) {
    return true;
  }
  return isImageMimeType(value["mimeType"])
    && (typeof value["data"] === "string" || typeof value["url"] === "string");
}

function collectImageCandidates(value: unknown): CandidateCollection {
  const collection: CandidateCollection = { candidates: [], rejectedImageCount: 0 };
  const seen = new WeakSet<object>();
  const pending = [value];
  while (pending.length) {
    const current = pending.pop();
    if (typeof current === "string") {
      if (isInlineImageDataUri(current)) collection.candidates.push({ data: current });
      continue;
    }
    if (current === null || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    if (Array.isArray(current)) {
      for (let index = current.length - 1; index >= 0; index--) pending.push(current[index]);
      continue;
    }
    if (!isRecord(current)) continue;

    const type = typeof current["type"] === "string" ? current["type"].toLowerCase() : "";
    if (isInlineImageType(type)) {
      const imageUrl = isRecord(current["image_url"]) ? current["image_url"] : undefined;
      const source = isRecord(current["source"]) ? current["source"] : undefined;
      const file = isRecord(current["file"]) ? current["file"] : undefined;
      const data = typeof current["data"] === "string"
        ? current["data"]
        : source?.["type"] === "base64" && typeof source["data"] === "string"
          ? source["data"]
          : isImageMimeType(file?.["type"]) && typeof file?.["base64"] === "string"
            ? file["base64"]
            : typeof current["url"] === "string" && isInlineImageDataUri(current["url"])
              ? current["url"]
              : typeof imageUrl?.["url"] === "string" && isInlineImageDataUri(imageUrl["url"])
                ? imageUrl["url"]
                : typeof current["imageUrl"] === "string" && isInlineImageDataUri(current["imageUrl"])
                  ? current["imageUrl"]
                  : undefined;
      if (data !== undefined) collection.candidates.push({ data });
      else collection.rejectedImageCount += 1;
      continue;
    }
    if (isGeneratedImageType(type)) {
      const data = typeof current["result"] === "string"
        ? current["result"]
        : typeof current["data"] === "string" ? current["data"] : undefined;
      if (data !== undefined) collection.candidates.push({ data });
      else collection.rejectedImageCount += 1;
      continue;
    }
    if (typeof current["data"] === "string"
      && (isImageMimeType(current["mimeType"]) || isInlineImageDataUri(current["data"]))) {
      collection.candidates.push({ data: current["data"] });
      continue;
    }
    const imageUrl = isRecord(current["image_url"]) ? current["image_url"]["url"] : undefined;
    const url = typeof current["url"] === "string" ? current["url"] : imageUrl;
    if (isImageMimeType(current["mimeType"]) && typeof url === "string") {
      if (isInlineImageDataUri(url)) collection.candidates.push({ data: url });
      else collection.rejectedImageCount += 1;
      continue;
    }
    const keys = [
      "attachments", "content", "contents", "contentItems", "binaryResultsForLlm",
      "images", "items", "output", "parts", "result", "toolOutput", "update",
    ];
    for (let index = keys.length - 1; index >= 0; index--) {
      const key = keys[index]!;
      if (key in current) pending.push(current[key]);
    }
  }
  return collection;
}

function sanitizeImagePayloads(value: unknown): unknown | typeof OMIT_IMAGE_PAYLOAD {
  type Sanitized = unknown | typeof OMIT_IMAGE_PAYLOAD;
  type Job = { value: unknown; write: (result: Sanitized) => void } | { finish: () => void };
  let result: Sanitized = OMIT_IMAGE_PAYLOAD;
  const pending: Job[] = [{ value, write: (value) => { result = value; } }];
  const seen = new WeakSet<object>();
  while (pending.length) {
    const job = pending.pop()!;
    if ("finish" in job) {
      job.finish();
      continue;
    }
    const current = job.value;
    if (typeof current === "string") {
      job.write(isInlineImageDataUri(current) ? OMIT_IMAGE_PAYLOAD : current);
      continue;
    }
    if (current === null || typeof current !== "object") {
      job.write(current);
      continue;
    }
    if (seen.has(current) || (isRecord(current) && isImagePayloadRecord(current))) {
      job.write(OMIT_IMAGE_PAYLOAD);
      continue;
    }
    seen.add(current);
    if (Array.isArray(current)) {
      const sanitized: unknown[] = [];
      pending.push({ finish: () => job.write(sanitized) });
      for (let index = current.length - 1; index >= 0; index--) {
        pending.push({ value: current[index], write: (value) => {
          if (value !== OMIT_IMAGE_PAYLOAD) sanitized.push(value);
        } });
      }
      continue;
    }
    const sanitized: Record<string, unknown> = {};
    pending.push({ finish: () => {
      const keys = Object.keys(sanitized);
      job.write(keys.length === 0 || (sanitized["type"] === "content" && keys.length === 1)
        ? OMIT_IMAGE_PAYLOAD : sanitized);
    } });
    const entries = Object.entries(current);
    for (let index = entries.length - 1; index >= 0; index--) {
      const [key, child] = entries[index]!;
      pending.push({ value: child, write: (value) => {
        if (value !== OMIT_IMAGE_PAYLOAD) sanitized[key] = value;
      } });
    }
  }
  return result;
}

export function redactProviderImagePayloads(value: unknown): unknown {
  const collection = collectImageCandidates(value);
  if (collection.candidates.length === 0 && collection.rejectedImageCount === 0) {
    return value;
  }
  return redactCollectedProviderImagePayloads(value);
}

function redactCollectedProviderImagePayloads(value: unknown): unknown {
  const sanitized = sanitizeImagePayloads(value);
  return sanitized === OMIT_IMAGE_PAYLOAD ? null : sanitized;
}

function stableOutputId(prefix: string, sourceId: string, index: number): string {
  const digest = createHash("sha256")
    .update(sourceId.slice(0, 2_048))
    .update("\0")
    .update(String(index))
    .digest("hex")
    .slice(0, 24);
  return `${prefix}-${digest}`;
}

function decodeImageAttachment(
  candidate: ImageCandidate,
  sourceId: string,
  candidateIndex: number,
  options: { idPrefix?: string; filename?: string } = {},
): InlineMessageAttachment | null {
  const inlineData = parseInlineImageDataUri(candidate.data);
  const rawBase64 = inlineData?.data ?? candidate.data;
  const data = rawBase64.replace(/\s/g, "");
  // Providers may omit padding. Do not repair malformed existing padding.
  const base64 = data.includes("=") ? data : data.padEnd(Math.ceil(data.length / 4) * 4, "=");
  if (!isValidAttachmentBase64(base64)) return null;

  const size = getBase64DecodedByteLength(base64);
  if (size === 0) {
    return null;
  }

  const bytes = Buffer.from(base64, "base64");
  if (bytes.byteLength !== size) {
    return null;
  }

  const mimeType = detectBrowserImageMimeType(bytes);
  if (!mimeType || !IMAGE_MIME_TYPES.includes(mimeType)) {
    return null;
  }

  const extension = mimeType === "image/jpeg" ? "jpg" : mimeType.slice("image/".length);
  return {
    id: stableOutputId(options.idPrefix ?? "provider-image", sourceId, candidateIndex),
    filename: options.filename ?? `generated-image-${candidateIndex + 1}.${extension}`,
    mimeType,
    data: base64,
    size,
  };
}

function buildOmissionWarning(count: number): HarnessEventPayload {
  const subject = count === 1
    ? "A provider-generated image was"
    : `${String(count)} provider-generated images were`;
  const reason = count === 1
    ? "its format is unsupported"
    : "their format is unsupported";
  return {
    type: "request.error",
    code: "provider_image_omitted",
    message: `${subject} omitted because ${reason}.`,
  };
}

export function projectProviderImageOutput(
  value: unknown,
  sourceId: string,
): ProviderImageOutputProjection {
  const collection = collectImageCandidates(value);

  const events: HarnessEventPayload[] = [];
  for (const [candidateIndex, candidate] of collection.candidates.entries()) {
    const attachment = decodeImageAttachment(
      candidate,
      sourceId,
      candidateIndex,
    );
    if (!attachment) {
      collection.rejectedImageCount += 1;
      continue;
    }
    const messageId = stableOutputId(
      "provider-image-message",
      sourceId,
      candidateIndex,
    );
    events.push({ type: "message.start", messageId });
    events.push({
      type: "message.complete",
      messageId,
      content: "",
      attachments: [attachment],
    });
  }
  if (collection.rejectedImageCount > 0) {
    events.push(buildOmissionWarning(collection.rejectedImageCount));
  }

  return {
    output: collection.candidates.length > 0 || collection.rejectedImageCount > 0
      ? redactCollectedProviderImagePayloads(value)
      : value,
    events,
  };
}

export function projectToolImageExtras(
  value: unknown,
  sourceId: string,
  sourcePath?: string,
): ToolOutputImageProjection {
  const collection = collectImageCandidates(value);
  const baseFilename = sourcePath ? basename(sourcePath) || undefined : undefined;
  const extras: ToolCallExtra[] = [];
  const events: HarnessEventPayload[] = [];

  for (const [candidateIndex, candidate] of collection.candidates.entries()) {
    const attachment = decodeImageAttachment(
      candidate,
      sourceId,
      candidateIndex,
      {
        idPrefix: "tool-image",
        ...(baseFilename ? { filename: baseFilename } : {}),
      },
    );
    if (!attachment) {
      collection.rejectedImageCount += 1;
      continue;
    }
    extras.push({
      id: stableOutputId("tool-extra", sourceId, candidateIndex),
      type: "image_preview",
      image: attachment,
      ...(sourcePath ? { sourcePath } : {}),
    });
  }
  if (collection.rejectedImageCount > 0) {
    events.push(buildOmissionWarning(collection.rejectedImageCount));
  }

  return {
    output: collection.candidates.length > 0 || collection.rejectedImageCount > 0
      ? redactCollectedProviderImagePayloads(value)
      : value,
    ...(extras.length > 0 ? { extras } : {}),
    events,
  };
}

export function projectToolOutputImages(
  toolName: string,
  output: unknown,
  sourceId: string,
  input?: unknown,
): ToolOutputImageProjection {
  if (isImageViewingToolName(toolName)) {
    return projectToolImageExtras(output, sourceId, getToolSourcePath(input));
  }
  return projectProviderImageOutput(output, sourceId);
}

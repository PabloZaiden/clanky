import { createHash } from "node:crypto";
import { basename } from "node:path";
import { backendManager } from "./backend/backend-manager";
import { quoteShell } from "./remote-executor/utils";
import type { ToolCallExtra } from "@/shared/tool-call";
import { isRecord, isViewRange } from "@/shared/tool-call-presentation";
import {
  MESSAGE_IMAGE_ALLOWED_MIME_TYPES,
  type InlineMessageAttachment,
} from "@/shared/message-attachments";
import { detectBrowserImageMimeType } from "../utils/workspace-file-images";

const TOOL_CALL_IMAGE_PREVIEW_MAX_BYTES = 20 * 1024 * 1024;

const VIEW_ALLOWED_INPUT_KEYS = new Set(["path", "filePath", "file_path", "view_range", "forceReadLargeFiles"]);
const READ_ALLOWED_INPUT_KEYS = new Set(["path", "filePath", "file_path", "view_range", "forceReadLargeFiles", "offset", "limit", "encoding", "pages"]);
const IMAGE_VIEW_ALLOWED_INPUT_KEYS = new Set(["path", "filePath", "file_path", "type", "id"]);

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function hasOnlyAllowedKeys(input: Record<string, unknown>, allowedKeys: Set<string>): boolean {
  return Object.keys(input).every((key) => allowedKeys.has(key));
}

function getFileTargetPath(input: Record<string, unknown>): string | null {
  for (const key of ["path", "filePath", "file_path"]) {
    const value = input[key];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }

  return null;
}

function isImageViewAlias(toolName: string): boolean {
  return toolName === "view_image" || toolName === "image_view" || toolName === "imageview";
}

function isReadToolAlias(toolName: string): boolean {
  return toolName === "read" || toolName === "read_file";
}

function hasValidImagePreviewInput(toolName: string, input: Record<string, unknown>): boolean {
  const allowedKeys = isImageViewAlias(toolName)
    ? IMAGE_VIEW_ALLOWED_INPUT_KEYS
    : toolName === "view"
      ? VIEW_ALLOWED_INPUT_KEYS
      : READ_ALLOWED_INPUT_KEYS;
  if (!hasOnlyAllowedKeys(input, allowedKeys)) {
    return false;
  }

  if (isImageViewAlias(toolName)) {
    const type = input["type"];
    if (type !== undefined && typeof type !== "string") {
      return false;
    }
    const id = input["id"];
    if (id !== undefined && typeof id !== "string") {
      return false;
    }
    return true;
  }

  const range = input["view_range"];
  if (range !== undefined && !isViewRange(range)) {
    return false;
  }

  const forceReadLargeFiles = input["forceReadLargeFiles"];
  if (forceReadLargeFiles !== undefined && typeof forceReadLargeFiles !== "boolean") {
    return false;
  }

  if (isReadToolAlias(toolName)) {
    const offset = input["offset"];
    if (offset !== undefined && !isFiniteNumber(offset)) {
      return false;
    }

    const limit = input["limit"];
    if (limit !== undefined && !isFiniteNumber(limit)) {
      return false;
    }

    const encoding = input["encoding"];
    if (encoding !== undefined && typeof encoding !== "string") {
      return false;
    }

    const pages = input["pages"];
    if (pages !== undefined && typeof pages !== "string") {
      return false;
    }
  }

  return true;
}

function createStablePreviewToken(toolCallId: string, path: string): string {
  return createHash("sha256")
    .update(toolCallId)
    .update("\0")
    .update(path)
    .digest("hex")
    .slice(0, 24);
}

export function getImageViewToolPath(toolName: string, input: unknown): string | null {
  const normalizedToolName = toolName.trim().toLowerCase().replace(/^general tool:\s*/i, "");
  if (
    normalizedToolName !== "view"
    && !isReadToolAlias(normalizedToolName)
    && !isImageViewAlias(normalizedToolName)
  ) {
    return null;
  }
  if (!isRecord(input) || !hasValidImagePreviewInput(normalizedToolName, input)) {
    return null;
  }
  return getFileTargetPath(input);
}

function createImagePreviewExtra(
  toolCallId: string,
  path: string,
  mimeType: string,
  data: string,
  size: number,
): ToolCallExtra {
  const previewToken = createStablePreviewToken(toolCallId, path);
  const attachment: InlineMessageAttachment = {
    id: `tool-image-${previewToken}`,
    filename: basename(path) || "image",
    mimeType,
    data,
    size,
  };

  return {
    id: `tool-extra-${previewToken}`,
    type: "image_preview",
    image: attachment,
    sourcePath: path,
  };
}

interface ResolveToolCallImagePreviewOptions {
  workspaceId: string;
  directory: string;
  path: string;
  toolCallId: string;
}

export async function resolveToolCallImagePreview(
  options: ResolveToolCallImagePreviewOptions,
): Promise<ToolCallExtra | null> {
  const executor = await backendManager.getCommandExecutorAsync(options.workspaceId, options.directory);
  const result = await executor.exec("bash", [
    "-lc",
    [
      `path=${quoteShell(options.path)}`,
      "if [ ! -f \"$path\" ]; then",
      "  exit 0",
      "fi",
      "size=$(wc -c < \"$path\" | tr -d '[:space:]')",
      `if [ \"$size\" -gt ${TOOL_CALL_IMAGE_PREVIEW_MAX_BYTES} ]; then`,
      "  exit 0",
      "fi",
      "printf '%s\\n' '__OK__'",
      "printf '%s\\n' \"$size\"",
      "base64 < \"$path\" | tr -d '\\n'",
    ].join("\n"),
  ], {
    cwd: options.directory,
    timeout: 15_000,
    logFailures: false,
  });

  if (!result.success || !result.stdout) {
    return null;
  }

  const [status, sizeLine, ...base64Lines] = result.stdout.split("\n");
  if (status !== "__OK__") {
    return null;
  }

  const size = Number.parseInt(sizeLine ?? "", 10);
  if (!Number.isFinite(size) || size <= 0 || size > TOOL_CALL_IMAGE_PREVIEW_MAX_BYTES) {
    return null;
  }

  const data = base64Lines.join("");
  if (!data) {
    return null;
  }

  const mimeType = detectBrowserImageMimeType(Buffer.from(data, "base64"));
  if (
    !mimeType
    || !(MESSAGE_IMAGE_ALLOWED_MIME_TYPES as readonly string[]).includes(mimeType)
  ) {
    return null;
  }

  return createImagePreviewExtra(options.toolCallId, options.path, mimeType, data, size);
}

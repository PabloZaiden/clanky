/**
 * Browser-renderable video file detection for the file explorer.
 */

import { getMessageAttachmentExtension } from "@/shared/message-attachments";

export type BrowserRenderableVideoMimeType = "video/mp4" | "video/webm";

const VIDEO_MIME_TYPES_BY_EXTENSION: Readonly<Record<string, BrowserRenderableVideoMimeType>> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
};

export function getBrowserVideoMimeType(path: string): BrowserRenderableVideoMimeType | null {
  return VIDEO_MIME_TYPES_BY_EXTENSION[getMessageAttachmentExtension(path)] ?? null;
}

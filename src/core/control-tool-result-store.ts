/**
 * Session-scoped private file storage and chunked lossless reader for large control tool results.
 */

import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DomainError } from "../domain/domain-error";

export const CONTROL_INLINE_RESULT_MAX_BYTES = 200_000;
export const CONTROL_RESULT_PREVIEW_BYTES = 4_000;
export const CONTROL_RESULT_DEFAULT_READ_BYTES = 120_000;
export const CONTROL_RESULT_MAX_READ_BYTES = 180_000;
export const CONTROL_RESULT_DEFAULT_READ_LINES = 200;
export const CONTROL_RESULT_MAX_READ_LINES = 2_000;
const WRITE_CHUNK_CHARS = 256 * 1024;
const LINE_READ_BUFFER_BYTES = 64 * 1024;

export interface StoredToolResultArtifact {
  readonly artifactId: string;
  readonly toolName: string;
  readonly path: string;
  readonly contentType: "application/json";
  readonly totalBytes: number;
  readonly totalLines: number;
  readonly createdAt: number;
}

export interface SpilledToolResultEnvelope {
  readonly ok: true;
  readonly storedAsArtifact: true;
  readonly artifactId: string;
  readonly toolName: string;
  readonly contentType: "application/json";
  readonly totalBytes: number;
  readonly totalLines: number;
  readonly inlineLimitBytes: number;
  readonly preview: string;
  readonly readTool: "clanky_read_tool_result";
  readonly hint: string;
}

export interface ReadToolResultInput {
  artifactId: string;
  byteOffset: number | null;
  maxBytes: number | null;
  lineStart: number | null;
  maxLines: number | null;
}

export interface ReadToolResultResponse {
  readonly ok: true;
  readonly artifactId: string;
  readonly toolName: string;
  readonly contentType: "application/json";
  readonly totalBytes: number;
  readonly totalLines: number;
  readonly byteOffset: number;
  readonly returnedBytes: number;
  readonly nextByteOffset: number | null;
  readonly eof: boolean;
  readonly content: string;
  readonly lineStart?: number;
  readonly returnedLines?: number;
  readonly nextLine?: number | null;
  readonly lineTruncated?: boolean;
  readonly hint?: string;
}

function utf8CharacterLength(lead: number): number {
  if ((lead & 0x80) === 0) return 1;
  if ((lead & 0xe0) === 0xc0) return 2;
  if ((lead & 0xf0) === 0xe0) return 3;
  if ((lead & 0xf8) === 0xf0) return 4;
  return 1;
}

function alignUtf16SliceEnd(text: string, end: number, preferExtend: boolean): number {
  if (end <= 0 || end >= text.length) return end;
  const prev = text.charCodeAt(end - 1);
  const next = text.charCodeAt(end);
  if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    return preferExtend ? end + 1 : end - 1;
  }
  return end;
}

/**
 * Trim up to 3 trailing bytes when a byte slice ends in the middle of a multi-byte UTF-8 sequence.
 */
function alignUtf8SliceEnd(buffer: Uint8Array, length: number, hasMoreBytes: boolean): number {
  if (!hasMoreBytes || length === 0) return length;
  let end = length;
  let continuations = 0;
  while (end > 0 && (buffer[end - 1]! & 0xc0) === 0x80 && continuations < 3) {
    end -= 1;
    continuations += 1;
  }
  if (end === 0) return length;
  const lead = buffer[end - 1]!;
  if ((lead & 0xc0) === 0x80) return length;
  const expectedLength = utf8CharacterLength(lead);
  const available = length - (end - 1);
  return available < expectedLength ? end - 1 : length;
}

function utf8Prefix(text: string, maxBytes: number): string {
  const sliceEnd = alignUtf16SliceEnd(text, Math.min(maxBytes, text.length), false);
  const slice = text.slice(0, sliceEnd);
  const bytes = Buffer.from(slice, "utf8");
  if (bytes.byteLength <= maxBytes) return slice;
  const aligned = alignUtf8SliceEnd(bytes, maxBytes, true);
  return bytes.subarray(0, aligned).toString("utf8");
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = 1;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) lines += 1;
  }
  return lines;
}

export class ControlToolResultStore {
  private directoryPromise: Promise<string> | null = null;
  private directoryPath: string | null = null;
  private readonly artifacts = new Map<string, StoredToolResultArtifact>();
  private disposed = false;

  private async ensureDirectory(): Promise<string> {
    if (this.disposed) {
      throw new DomainError("control_unavailable", "The control session has closed.");
    }
    if (this.directoryPath) return this.directoryPath;
    this.directoryPromise ??= mkdtemp(join(tmpdir(), "clanky-tool-results-")).then((dir) => {
      this.directoryPath = dir;
      return dir;
    });
    const dir = await this.directoryPromise;
    if (this.disposed) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      throw new DomainError("control_unavailable", "The control session has closed.");
    }
    return dir;
  }

  async spillSerialized(
    toolName: string,
    serialized: string,
    totalBytes: number,
  ): Promise<SpilledToolResultEnvelope> {
    const dir = await this.ensureDirectory();
    const artifactId = crypto.randomUUID();
    const path = join(dir, `${artifactId}.json`);
    const handle = await open(path, "w", 0o600);
    let writtenBytes = 0;
    try {
      let offset = 0;
      while (offset < serialized.length) {
        const end = alignUtf16SliceEnd(
          serialized,
          Math.min(offset + WRITE_CHUNK_CHARS, serialized.length),
          true,
        );
        const chunk = Buffer.from(serialized.slice(offset, end), "utf8");
        let chunkOffset = 0;
        while (chunkOffset < chunk.byteLength) {
          const { bytesWritten } = await handle.write(chunk, chunkOffset, chunk.byteLength - chunkOffset);
          chunkOffset += bytesWritten;
          writtenBytes += bytesWritten;
        }
        offset = end;
      }
    } finally {
      await handle.close();
    }
    const finalBytes = writtenBytes || totalBytes;
    const totalLines = countLines(serialized);
    const artifact: StoredToolResultArtifact = {
      artifactId,
      toolName,
      path,
      contentType: "application/json",
      totalBytes: finalBytes,
      totalLines,
      createdAt: Date.now(),
    };
    this.artifacts.set(artifactId, artifact);
    return {
      ok: true,
      storedAsArtifact: true,
      artifactId,
      toolName,
      contentType: "application/json",
      totalBytes: finalBytes,
      totalLines,
      inlineLimitBytes: CONTROL_INLINE_RESULT_MAX_BYTES,
      preview: utf8Prefix(serialized, CONTROL_RESULT_PREVIEW_BYTES),
      readTool: "clanky_read_tool_result",
      hint: "Result stored as a session artifact because it exceeded the inline delivery threshold. Call clanky_read_tool_result with artifactId and byteOffset/maxBytes (or lineStart/maxLines) to read the complete result without loss.",
    };
  }

  async read(input: ReadToolResultInput): Promise<ReadToolResultResponse> {
    if (this.disposed) {
      throw new DomainError("control_artifact_unavailable", "The control session has closed.");
    }
    const artifact = this.artifacts.get(input.artifactId);
    if (!artifact) {
      throw new DomainError(
        "control_artifact_unavailable",
        "The requested tool result artifact is unavailable in this session.",
      );
    }
    const maxBytes = Math.min(
      input.maxBytes ?? CONTROL_RESULT_DEFAULT_READ_BYTES,
      CONTROL_RESULT_MAX_READ_BYTES,
    );
    if (input.lineStart !== null) {
      if (input.byteOffset !== null) {
        throw new DomainError("invalid_arguments", "Specify either byteOffset or lineStart, not both.");
      }
      return await this.readLines(
        artifact,
        input.lineStart,
        Math.min(input.maxLines ?? CONTROL_RESULT_DEFAULT_READ_LINES, CONTROL_RESULT_MAX_READ_LINES),
        maxBytes,
      );
    }
    const byteOffset = input.byteOffset ?? 0;
    if (byteOffset < 0 || byteOffset > artifact.totalBytes) {
      throw new DomainError(
        "invalid_arguments",
        `byteOffset must be between 0 and ${artifact.totalBytes}.`,
      );
    }
    return await this.readBytes(artifact, byteOffset, maxBytes);
  }

  private async readBytes(
    artifact: StoredToolResultArtifact,
    byteOffset: number,
    maxBytes: number,
  ): Promise<ReadToolResultResponse> {
    const remaining = artifact.totalBytes - byteOffset;
    if (remaining <= 0) {
      return {
        ok: true,
        artifactId: artifact.artifactId,
        toolName: artifact.toolName,
        contentType: artifact.contentType,
        totalBytes: artifact.totalBytes,
        totalLines: artifact.totalLines,
        byteOffset,
        returnedBytes: 0,
        nextByteOffset: null,
        eof: true,
        content: "",
      };
    }
    const toRead = Math.min(maxBytes, remaining);
    const buffer = Buffer.allocUnsafe(toRead);
    const handle = await open(artifact.path, "r");
    let totalRead = 0;
    try {
      while (totalRead < toRead) {
        const { bytesRead } = await handle.read(buffer, totalRead, toRead - totalRead, byteOffset + totalRead);
        if (bytesRead === 0) break;
        totalRead += bytesRead;
      }
    } finally {
      await handle.close();
    }
    if (totalRead > 0 && (buffer[0]! & 0xc0) === 0x80) {
      throw new DomainError(
        "invalid_arguments",
        "byteOffset must fall on a UTF-8 character boundary.",
      );
    }
    const hasMore = byteOffset + totalRead < artifact.totalBytes;
    const aligned = alignUtf8SliceEnd(buffer, totalRead, hasMore);
    if (totalRead > 0 && aligned === 0) {
      const requiredBytes = utf8CharacterLength(buffer[0]!);
      throw new DomainError(
        "invalid_arguments",
        `maxBytes (${maxBytes}) is too small to read the next UTF-8 character (${requiredBytes} bytes).`,
      );
    }
    const nextByteOffset = byteOffset + aligned < artifact.totalBytes ? byteOffset + aligned : null;
    return {
      ok: true,
      artifactId: artifact.artifactId,
      toolName: artifact.toolName,
      contentType: artifact.contentType,
      totalBytes: artifact.totalBytes,
      totalLines: artifact.totalLines,
      byteOffset,
      returnedBytes: aligned,
      nextByteOffset,
      eof: nextByteOffset === null,
      content: buffer.subarray(0, aligned).toString("utf8"),
    };
  }

  private async readLines(
    artifact: StoredToolResultArtifact,
    lineStart: number,
    maxLines: number,
    maxBytes: number,
  ): Promise<ReadToolResultResponse> {
    if (lineStart < 1) {
      throw new DomainError("invalid_arguments", "lineStart must be at least 1.");
    }
    if (lineStart > artifact.totalLines) {
      return {
        ok: true,
        artifactId: artifact.artifactId,
        toolName: artifact.toolName,
        contentType: artifact.contentType,
        totalBytes: artifact.totalBytes,
        totalLines: artifact.totalLines,
        lineStart,
        returnedLines: 0,
        nextLine: null,
        byteOffset: artifact.totalBytes,
        returnedBytes: 0,
        nextByteOffset: null,
        eof: true,
        lineTruncated: false,
        content: "",
      };
    }

    const handle = await open(artifact.path, "r");
    const scratch = Buffer.allocUnsafe(LINE_READ_BUFFER_BYTES);
    let filePos = 0;
    let currentLine = 1;
    let startByteOffset = -1;
    const completedBuffers: Buffer[] = [];
    let completedBytes = 0;
    let currentLineBuffers: Buffer[] = [];
    let currentLineBytes = 0;
    let returnedLines = 0;
    let lineTruncated = false;

    try {
      while (filePos < artifact.totalBytes) {
        const { bytesRead } = await handle.read(scratch, 0, scratch.byteLength, filePos);
        if (bytesRead === 0) break;
        let idx = 0;
        while (idx < bytesRead) {
          if (currentLine < lineStart) {
            const nl = scratch.indexOf(10, idx);
            if (nl === -1 || nl >= bytesRead) {
              idx = bytesRead;
              break;
            }
            currentLine += 1;
            idx = nl + 1;
            continue;
          }
          if (startByteOffset === -1) {
            startByteOffset = filePos + idx;
          }
          const nl = scratch.indexOf(10, idx);
          const hasNewline = nl !== -1 && nl < bytesRead;
          const segEnd = hasNewline ? nl + 1 : bytesRead;
          const segLen = segEnd - idx;
          const totalWithSegment = completedBytes + currentLineBytes + segLen;

          if (totalWithSegment <= maxBytes) {
            const segment = Buffer.from(scratch.subarray(idx, segEnd));
            idx = segEnd;
            if (hasNewline) {
              if (currentLineBuffers.length > 0) {
                completedBuffers.push(...currentLineBuffers);
                completedBytes += currentLineBytes;
                currentLineBuffers = [];
                currentLineBytes = 0;
              }
              completedBuffers.push(segment);
              completedBytes += segLen;
              returnedLines += 1;
              currentLine += 1;
              if (returnedLines >= maxLines) {
                filePos = artifact.totalBytes;
                break;
              }
            } else {
              currentLineBuffers.push(segment);
              currentLineBytes += segLen;
            }
            continue;
          }

          if (returnedLines === 0) {
            const remainingBudget = maxBytes - currentLineBytes;
            if (remainingBudget > 0) {
              currentLineBuffers.push(Buffer.from(scratch.subarray(idx, idx + remainingBudget)));
              currentLineBytes += remainingBudget;
            }
            lineTruncated = true;
          } else {
            currentLineBuffers = [];
            currentLineBytes = 0;
          }
          filePos = artifact.totalBytes;
          break;
        }
        if (filePos < artifact.totalBytes) {
          filePos += bytesRead;
        }
      }
    } finally {
      await handle.close();
    }

    if (startByteOffset === -1) startByteOffset = artifact.totalBytes;
    let contentBuffer: Buffer;
    let finalBytes: number;
    if (lineTruncated) {
      const combined = Buffer.concat(currentLineBuffers, currentLineBytes);
      const hasMore = startByteOffset + combined.byteLength < artifact.totalBytes;
      const aligned = alignUtf8SliceEnd(combined, combined.byteLength, hasMore);
      if (combined.byteLength > 0 && aligned === 0) {
        const requiredBytes = utf8CharacterLength(combined[0]!);
        throw new DomainError(
          "invalid_arguments",
          `maxBytes (${maxBytes}) is too small to read the next UTF-8 character (${requiredBytes} bytes).`,
        );
      }
      contentBuffer = combined.subarray(0, aligned);
      finalBytes = aligned;
    } else {
      if (currentLineBytes > 0) {
        completedBuffers.push(...currentLineBuffers);
        completedBytes += currentLineBytes;
        returnedLines += 1;
      }
      contentBuffer = Buffer.concat(completedBuffers, completedBytes);
      finalBytes = completedBytes;
    }
    const nextByte = startByteOffset + finalBytes;
    const eof = nextByte >= artifact.totalBytes;
    return {
      ok: true,
      artifactId: artifact.artifactId,
      toolName: artifact.toolName,
      contentType: artifact.contentType,
      totalBytes: artifact.totalBytes,
      totalLines: artifact.totalLines,
      lineStart,
      returnedLines,
      nextLine: eof || lineTruncated ? null : lineStart + returnedLines,
      byteOffset: startByteOffset,
      returnedBytes: finalBytes,
      nextByteOffset: eof ? null : nextByte,
      eof,
      lineTruncated,
      ...(lineTruncated
        ? { hint: "Line exceeded maxBytes; continue reading from nextByteOffset using byteOffset." }
        : {}),
      content: contentBuffer.toString("utf8"),
    };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.artifacts.clear();
    const dir = this.directoryPath ?? (this.directoryPromise ? await this.directoryPromise.catch(() => null) : null);
    this.directoryPath = null;
    this.directoryPromise = null;
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

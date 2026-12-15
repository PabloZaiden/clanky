/**
 * Shared normalization, pagination, and error-mapping utilities for
 * official-API external CLI session readers.
 */

import {
  CLI_SESSION_LIST_DEFAULT_LIMIT,
  CLI_SESSION_LIST_MAX_LIMIT,
  CLI_SESSION_READ_DEFAULT_LIMIT,
  CLI_SESSION_READ_MAX_LIMIT,
  type CliSessionSummary,
  type CliSessionTranscriptEntry,
  type ListCliSessionsResult,
} from "@/shared/cli-session-import";
import type { AgentProvider } from "@/shared/settings";
import { DomainError } from "../../domain/domain-error";
import { HarnessError } from "../../backends/harness-errors";

/**
 * Per-page serialized byte ceiling kept well below MESH_EXECUTION_MAX_RESULT_BYTES (8 MiB)
 * so large transcripts paginate safely over Mesh without overflowing response limits.
 */
export const CLI_SESSION_READ_MAX_PAGE_BYTES = 2 * 1024 * 1024;
const SINGLE_ENTRY_SOFT_BYTES = 1_500_000;
const MAX_TITLE_LENGTH = 140;
const MAX_PREVIEW_LENGTH = 400;

export function parseOffsetCursor(cursor?: string): number {
  if (cursor === undefined) return 0;
  if (!/^(?:0|[1-9][0-9]*)$/.test(cursor)) {
    throw new DomainError(
      "cli_session_cursor_invalid",
      "The CLI session pagination cursor is invalid.",
    );
  }
  const offset = Number(cursor);
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new DomainError(
      "cli_session_cursor_invalid",
      "The CLI session pagination cursor is invalid.",
    );
  }
  return offset;
}

export function normalizeTimestamp(
  value: string | number | Date | null | undefined,
  fallbackIso: string,
): string {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : fallbackIso;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    // Distinguish Unix seconds (< 1e12) from Unix milliseconds.
    const ms = value > 0 && value < 1_000_000_000_000 ? value * 1000 : value;
    const date = new Date(ms);
    return Number.isFinite(date.getTime()) ? date.toISOString() : fallbackIso;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = new Date(value);
    if (Number.isFinite(parsed.getTime())) {
      return parsed.toISOString();
    }
  }
  return fallbackIso;
}

export function optionalIsoTimestamp(
  value: string | number | Date | null | undefined,
): string | undefined {
  if (value === null || value === undefined) return undefined;
  const fallback = "__invalid__";
  const normalized = normalizeTimestamp(value, fallback);
  return normalized === fallback ? undefined : normalized;
}

export function deriveSessionTitle(
  candidates: ReadonlyArray<string | null | undefined>,
  fallback = "Untitled CLI session",
): string {
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const collapsed = candidate.replace(/\s+/g, " ").trim();
    if (!collapsed) continue;
    if (collapsed.length <= MAX_TITLE_LENGTH) return collapsed;
    return `${collapsed.slice(0, MAX_TITLE_LENGTH - 1).trimEnd()}…`;
  }
  return fallback;
}

export function normalizePreview(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  if (collapsed.length <= MAX_PREVIEW_LENGTH) return collapsed;
  return `${collapsed.slice(0, MAX_PREVIEW_LENGTH - 1).trimEnd()}…`;
}

function normalizePathForMatch(value: string): string {
  const trimmed = value.trim().replace(/[\\/]+$/, "");
  return trimmed || value.trim();
}

export function paginateSessions(
  sessions: readonly CliSessionSummary[],
  options: {
    search?: string;
    directory?: string;
    cursor?: string;
    limit?: number;
  },
): ListCliSessionsResult {
  const offset = parseOffsetCursor(options.cursor);
  const limit = Math.min(
    Math.max(options.limit ?? CLI_SESSION_LIST_DEFAULT_LIMIT, 1),
    CLI_SESSION_LIST_MAX_LIMIT,
  );
  const directoryFilter = options.directory?.trim()
    ? normalizePathForMatch(options.directory)
    : undefined;
  const searchFilter = options.search?.trim().toLowerCase() || undefined;

  const filtered = sessions.filter((session) => {
    if (directoryFilter) {
      if (!session.directory) return false;
      if (normalizePathForMatch(session.directory) !== directoryFilter) return false;
    }
    if (searchFilter) {
      const haystacks = [
        session.title,
        session.preview,
        session.directory,
        session.model,
        session.sourceClient,
        session.sessionId,
      ];
      const matched = haystacks.some(
        (field) => typeof field === "string" && field.toLowerCase().includes(searchFilter),
      );
      if (!matched) return false;
    }
    return true;
  });

  const sorted = [...filtered].sort((left, right) => {
    const leftMs = Date.parse(left.updatedAt ?? left.createdAt ?? "") || 0;
    const rightMs = Date.parse(right.updatedAt ?? right.createdAt ?? "") || 0;
    if (rightMs !== leftMs) return rightMs - leftMs;
    return left.sessionId.localeCompare(right.sessionId);
  });

  const page = sorted.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  return {
    sessions: page,
    nextCursor: nextOffset < sorted.length ? String(nextOffset) : null,
  };
}

export function ensureMonotonicTimestamps(
  entries: readonly CliSessionTranscriptEntry[],
): CliSessionTranscriptEntry[] {
  let previousMs = -Infinity;
  return entries.map((entry) => {
    let ms = Date.parse(entry.timestamp);
    if (!Number.isFinite(ms)) {
      ms = Number.isFinite(previousMs) ? previousMs + 1 : Date.now();
    }
    if (ms <= previousMs) {
      ms = previousMs + 1;
    }
    previousMs = ms;
    return {
      ...entry,
      timestamp: new Date(ms).toISOString(),
    };
  });
}

function truncateOversizedString(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n…[truncated during CLI session import]`;
}

function fitSingleEntry(entry: CliSessionTranscriptEntry): CliSessionTranscriptEntry {
  const serialized = JSON.stringify(entry);
  if (Buffer.byteLength(serialized, "utf8") <= SINGLE_ENTRY_SOFT_BYTES) {
    return entry;
  }
  if (entry.kind === "message") {
    return {
      ...entry,
      content: truncateOversizedString(entry.content, 400_000),
    };
  }
  return {
    ...entry,
    input: typeof entry.input === "string"
      ? truncateOversizedString(entry.input, 100_000)
      : entry.input !== undefined
        ? truncateOversizedString(JSON.stringify(entry.input), 100_000)
        : undefined,
    output: typeof entry.output === "string"
      ? truncateOversizedString(entry.output, 250_000)
      : entry.output !== undefined
        ? truncateOversizedString(JSON.stringify(entry.output), 250_000)
        : undefined,
  };
}

export function paginateTranscriptEntries(
  entries: readonly CliSessionTranscriptEntry[],
  options: {
    cursor?: string;
    limit?: number;
    maxPageBytes?: number;
  },
): {
  entries: CliSessionTranscriptEntry[];
  nextCursor: string | null;
  totalEntries: number;
} {
  const offset = parseOffsetCursor(options.cursor);
  const limit = Math.min(
    Math.max(options.limit ?? CLI_SESSION_READ_DEFAULT_LIMIT, 1),
    CLI_SESSION_READ_MAX_LIMIT,
  );
  const maxPageBytes = options.maxPageBytes ?? CLI_SESSION_READ_MAX_PAGE_BYTES;

  const page: CliSessionTranscriptEntry[] = [];
  let bytes = 0;

  for (let index = offset; index < entries.length && page.length < limit; index += 1) {
    const candidate = fitSingleEntry(entries[index]!);
    const entryBytes = Buffer.byteLength(JSON.stringify(candidate), "utf8") + 2;
    if (page.length > 0 && bytes + entryBytes > maxPageBytes) {
      break;
    }
    page.push(candidate);
    bytes += entryBytes;
  }

  const nextOffset = offset + page.length;
  return {
    entries: page,
    nextCursor: nextOffset < entries.length ? String(nextOffset) : null,
    totalEntries: entries.length,
  };
}

export function mapCliSessionProviderError(
  provider: AgentProvider,
  error: unknown,
): DomainError {
  if (error instanceof DomainError) {
    return error;
  }
  if (error instanceof HarnessError) {
    switch (error.code) {
      case "harness_runtime_unavailable":
        return new DomainError(
          "cli_session_provider_unavailable",
          error.message,
          { cause: error, details: { provider } },
        );
      case "harness_authentication_required":
        return new DomainError(
          "cli_session_provider_auth_required",
          error.message,
          { cause: error, details: { provider } },
        );
      case "harness_session_not_found":
        return new DomainError(
          "cli_session_not_found",
          error.message,
          { cause: error, details: { provider } },
        );
      case "harness_connection_aborted":
        return new DomainError(
          "mesh_execution_aborted",
          error.message,
          { cause: error, details: { provider } },
        );
      default:
        return new DomainError(
          "cli_session_read_failed",
          error.message,
          { cause: error, details: { provider, harnessCode: error.code } },
        );
    }
  }
  return new DomainError(
    "cli_session_read_failed",
    error instanceof Error ? error.message : `Failed to read ${provider} CLI sessions.`,
    { cause: error, details: { provider } },
  );
}

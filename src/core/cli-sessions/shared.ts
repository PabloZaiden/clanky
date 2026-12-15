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
  type ReadCliSessionResult,
  type WorkerCliSessionOperation,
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
const SNAPSHOT_CURSOR_PREFIX = "snap:";
const NATIVE_LIST_CURSOR_PREFIX = "native:";
const SNAPSHOT_CACHE_MAX_ENTRIES = 8;
const SNAPSHOT_CACHE_TTL_MS = 120_000;
const SNAPSHOT_CACHE_MAX_TRANSCRIPT_ENTRIES = 25_000;
const DEFAULT_MAX_NATIVE_LIST_PAGES_PER_REQUEST = 50;

interface CachedTranscriptSnapshot {
  provider: AgentProvider;
  sessionId: string;
  session: CliSessionSummary;
  entries: CliSessionTranscriptEntry[];
  expiresAt: number;
}

const transcriptSnapshotCache = new Map<string, CachedTranscriptSnapshot>();

function pruneExpiredTranscriptSnapshots(now = Date.now()): void {
  for (const [id, entry] of transcriptSnapshotCache) {
    if (entry.expiresAt <= now) {
      transcriptSnapshotCache.delete(id);
    }
  }
}

function formatSnapshotCursor(snapshotId: string, offset: number): string {
  return `${SNAPSHOT_CURSOR_PREFIX}${snapshotId}:${String(offset)}`;
}

export function parseTranscriptReadCursor(cursor?: string): {
  snapshotId?: string;
  offset: number;
} {
  if (cursor === undefined) {
    return { offset: 0 };
  }
  if (cursor.startsWith(SNAPSHOT_CURSOR_PREFIX)) {
    const rest = cursor.slice(SNAPSHOT_CURSOR_PREFIX.length);
    const sep = rest.lastIndexOf(":");
    if (sep <= 0) {
      throw new DomainError(
        "cli_session_cursor_invalid",
        "The CLI session pagination cursor is invalid.",
      );
    }
    const snapshotId = rest.slice(0, sep);
    const offsetRaw = rest.slice(sep + 1);
    return {
      snapshotId,
      offset: parseOffsetCursor(offsetRaw),
    };
  }
  return { offset: parseOffsetCursor(cursor) };
}

export function encodeNativeListCursor(nativeCursor: string | null, skip: number): string {
  const payload = JSON.stringify({ c: nativeCursor, s: skip });
  return `${NATIVE_LIST_CURSOR_PREFIX}${Buffer.from(payload, "utf8").toString("base64url")}`;
}

export function decodeNativeListCursor(cursor?: string): {
  nativeCursor: string | null;
  skip: number;
} {
  if (cursor === undefined) {
    return { nativeCursor: null, skip: 0 };
  }
  if (!cursor.startsWith(NATIVE_LIST_CURSOR_PREFIX)) {
    throw new DomainError(
      "cli_session_cursor_invalid",
      "The CLI session pagination cursor is invalid.",
    );
  }
  try {
    const raw = Buffer.from(
      cursor.slice(NATIVE_LIST_CURSOR_PREFIX.length),
      "base64url",
    ).toString("utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("Invalid payload");
    }
    const record = parsed as Record<string, unknown>;
    const nativeCursor = record["c"];
    const skip = record["s"];
    if (
      (nativeCursor !== null && typeof nativeCursor !== "string")
      || typeof skip !== "number"
      || !Number.isSafeInteger(skip)
      || skip < 0
    ) {
      throw new Error("Invalid cursor fields");
    }
    return { nativeCursor, skip };
  } catch (error) {
    throw new DomainError(
      "cli_session_cursor_invalid",
      "The CLI session pagination cursor is invalid.",
      { cause: error },
    );
  }
}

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

export function matchesCliSessionFilters(
  session: CliSessionSummary,
  options: {
    search?: string;
    directory?: string;
  },
): boolean {
  const directoryFilter = options.directory?.trim()
    ? normalizePathForMatch(options.directory)
    : undefined;
  if (directoryFilter) {
    if (!session.directory) return false;
    if (normalizePathForMatch(session.directory) !== directoryFilter) return false;
  }
  const searchFilter = options.search?.trim().toLowerCase() || undefined;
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
}

export async function collectNativePaginatedSessions(options: {
  cursor?: string;
  limit?: number;
  search?: string;
  directory?: string;
  signal?: AbortSignal;
  maxNativePagesPerRequest?: number;
  fetchPage: (nativeCursor: string | null) => Promise<{
    sessions: CliSessionSummary[];
    nextCursor: string | null;
  }>;
}): Promise<ListCliSessionsResult> {
  const limit = Math.min(
    Math.max(options.limit ?? CLI_SESSION_LIST_DEFAULT_LIMIT, 1),
    CLI_SESSION_LIST_MAX_LIMIT,
  );
  const maxPages = options.maxNativePagesPerRequest ?? DEFAULT_MAX_NATIVE_LIST_PAGES_PER_REQUEST;
  const decoded = decodeNativeListCursor(options.cursor);
  let nativeCursor: string | null = decoded.nativeCursor;
  let pendingSkip = decoded.skip;

  const collected: CliSessionSummary[] = [];
  const seenIds = new Set<string>();
  const seenNativeCursors = new Set<string>();
  if (nativeCursor !== null) {
    seenNativeCursors.add(nativeCursor);
  }

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    if (options.signal?.aborted) {
      throw new DomainError("mesh_execution_aborted", "CLI session listing was aborted.");
    }
    const pageStartCursor = nativeCursor;
    const response = await options.fetchPage(pageStartCursor);

    const matchedOnPage: CliSessionSummary[] = [];
    for (const session of response.sessions) {
      if (seenIds.has(session.sessionId)) continue;
      seenIds.add(session.sessionId);
      if (!matchesCliSessionFilters(session, {
        search: options.search,
        directory: options.directory,
      })) {
        continue;
      }
      matchedOnPage.push(session);
    }

    const skipOnThisPage = pendingSkip;
    pendingSkip = 0;
    const remainingOnPage = skipOnThisPage > 0
      ? matchedOnPage.slice(skipOnThisPage)
      : matchedOnPage;
    const needed = limit - collected.length;
    const taken = remainingOnPage.slice(0, needed);
    collected.push(...taken);

    if (remainingOnPage.length > taken.length) {
      return {
        sessions: collected,
        nextCursor: encodeNativeListCursor(pageStartCursor, skipOnThisPage + taken.length),
      };
    }

    const nextNative = response.nextCursor;
    if (!nextNative || seenNativeCursors.has(nextNative)) {
      return {
        sessions: collected,
        nextCursor: null,
      };
    }
    seenNativeCursors.add(nextNative);
    nativeCursor = nextNative;

    if (collected.length >= limit) {
      return {
        sessions: collected,
        nextCursor: encodeNativeListCursor(nativeCursor, 0),
      };
    }
  }

  return {
    sessions: collected,
    nextCursor: nativeCursor !== null ? encodeNativeListCursor(nativeCursor, 0) : null,
  };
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

  const filtered = sessions.filter((session) =>
    matchesCliSessionFilters(session, {
      search: options.search,
      directory: options.directory,
    }),
  );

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

function sliceTranscriptPageAtOffset(
  entries: readonly CliSessionTranscriptEntry[],
  offset: number,
  options: {
    limit?: number;
    maxPageBytes?: number;
  },
): {
  entries: CliSessionTranscriptEntry[];
  nextOffset: number | null;
  totalEntries: number;
} {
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
    nextOffset: nextOffset < entries.length ? nextOffset : null,
    totalEntries: entries.length,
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
  const { offset } = parseTranscriptReadCursor(options.cursor);
  const sliced = sliceTranscriptPageAtOffset(entries, offset, options);
  return {
    entries: sliced.entries,
    nextCursor: sliced.nextOffset !== null ? String(sliced.nextOffset) : null,
    totalEntries: sliced.totalEntries,
  };
}

export function readCachedTranscriptPage(
  operation: Extract<WorkerCliSessionOperation, { operation: "read" }>,
): ReadCliSessionResult | null {
  const now = Date.now();
  pruneExpiredTranscriptSnapshots(now);
  const { snapshotId, offset } = parseTranscriptReadCursor(operation.cursor);
  if (!snapshotId) {
    return null;
  }
  const cached = transcriptSnapshotCache.get(snapshotId);
  if (
    !cached
    || cached.provider !== operation.provider
    || cached.sessionId !== operation.sessionId
  ) {
    return null;
  }

  const sliced = sliceTranscriptPageAtOffset(cached.entries, offset, {
    limit: operation.limit,
  });

  if (sliced.nextOffset === null) {
    transcriptSnapshotCache.delete(snapshotId);
  } else {
    transcriptSnapshotCache.delete(snapshotId);
    cached.expiresAt = now + SNAPSHOT_CACHE_TTL_MS;
    transcriptSnapshotCache.set(snapshotId, cached);
  }

  return {
    session: cached.session,
    entries: sliced.entries,
    nextCursor: sliced.nextOffset !== null
      ? formatSnapshotCursor(snapshotId, sliced.nextOffset)
      : null,
    totalEntries: sliced.totalEntries,
  };
}

export function buildReadCliSessionResult(
  provider: AgentProvider,
  session: CliSessionSummary,
  entries: CliSessionTranscriptEntry[],
  operation: Extract<WorkerCliSessionOperation, { operation: "read" }>,
): ReadCliSessionResult {
  const { offset } = parseTranscriptReadCursor(operation.cursor);
  const sliced = sliceTranscriptPageAtOffset(entries, offset, {
    limit: operation.limit,
  });

  if (sliced.nextOffset === null) {
    return {
      session,
      entries: sliced.entries,
      nextCursor: null,
      totalEntries: sliced.totalEntries,
    };
  }

  if (entries.length <= SNAPSHOT_CACHE_MAX_TRANSCRIPT_ENTRIES) {
    const now = Date.now();
    pruneExpiredTranscriptSnapshots(now);
    while (transcriptSnapshotCache.size >= SNAPSHOT_CACHE_MAX_ENTRIES) {
      const oldestKey = transcriptSnapshotCache.keys().next().value;
      if (oldestKey === undefined) break;
      transcriptSnapshotCache.delete(oldestKey);
    }
    const snapshotId = crypto.randomUUID();
    transcriptSnapshotCache.set(snapshotId, {
      provider,
      sessionId: session.sessionId,
      session,
      entries,
      expiresAt: now + SNAPSHOT_CACHE_TTL_MS,
    });
    return {
      session,
      entries: sliced.entries,
      nextCursor: formatSnapshotCursor(snapshotId, sliced.nextOffset),
      totalEntries: sliced.totalEntries,
    };
  }

  return {
    session,
    entries: sliced.entries,
    nextCursor: String(sliced.nextOffset),
    totalEntries: sliced.totalEntries,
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

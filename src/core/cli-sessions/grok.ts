/**
 * Official-ACP CLI session reader for Grok Build (`@xai-official/grok`).
 * Uses ACP `session/list`, `_x.ai/session/state`, and `_x.ai/session/updates`
 * while excluding Clanky-bound sessions.
 */

import type {
  CliSessionSummary,
  CliSessionTranscriptEntry,
  ListCliSessionsResult,
  ReadCliSessionResult,
  WorkerCliSessionOperation,
} from "@/shared/cli-session-import";
import { isReadRecord as isRecord } from "@/shared/record";
import { GrokRuntime } from "../../backends/grok/runtime";
import {
  isGrokSessionOwnedByClanky,
  type GrokSessionListEntry,
  type GrokSessionListResponse,
  type GrokSessionStateResponse,
  type GrokSessionUpdatesResponse,
} from "../../backends/grok/protocol";
import { GrokEventTranslator } from "../../backends/grok/event-translator";
import { unwrapGrokSessionUpdate } from "../../backends/grok/session-history";
import { redactProviderImagePayloads } from "../../backends/provider-image-output";
import { DomainError } from "../../domain/domain-error";
import {
  buildReadCliSessionResult,
  deriveSessionTitle,
  ensureMonotonicTimestamps,
  mapCliSessionProviderError,
  normalizePreview,
  normalizeTimestamp,
  optionalIsoTimestamp,
  paginateSessions,
} from "./shared";

function toGrokSummary(entry: GrokSessionListEntry): CliSessionSummary {
  const title = deriveSessionTitle([entry.title], "Untitled Grok session");
  return {
    sessionId: entry.sessionId,
    provider: "grok",
    title,
    preview: normalizePreview(entry.title),
    directory: entry.cwd || undefined,
    createdAt: optionalIsoTimestamp(entry.createdAt),
    updatedAt: optionalIsoTimestamp(entry.updatedAt ?? entry.createdAt),
  };
}

function translateGrokUpdatesToTranscript(
  sessionId: string,
  updates: readonly Record<string, unknown>[],
  fallbackIso: string,
): CliSessionTranscriptEntry[] {
  const translator = new GrokEventTranslator(sessionId);
  const events = [];

  for (const raw of updates) {
    if (!isRecord(raw)) continue;
    const { update: nested, timestamp } = unwrapGrokSessionUpdate(raw);
    events.push(
      ...translator.translateUpdate(sessionId, nested, {
        timestamp,
        emitDeltas: false,
      }),
    );
  }
  events.push(...translator.flushAll());

  const entries: CliSessionTranscriptEntry[] = [];
  const startedTools = new Map<string, { name: string; input: unknown; timestamp: string }>();
  let fallbackMs = Date.parse(fallbackIso);
  if (!Number.isFinite(fallbackMs)) fallbackMs = Date.now();

  for (const event of events) {
    if (event.scope.kind !== "principal") continue;
    const timestamp = normalizeTimestamp(event.timestamp, new Date(fallbackMs).toISOString());
    fallbackMs = Math.max(fallbackMs + 1, Date.parse(timestamp) + 1);

    if (event.type === "user.message") {
      entries.push({
        kind: "message",
        id: event.messageId ?? `grok-user-${entries.length + 1}`,
        role: "user",
        content: event.content,
        timestamp,
      });
    } else if (event.type === "message.complete") {
      entries.push({
        kind: "message",
        id: event.messageId ?? `grok-assistant-${entries.length + 1}`,
        role: "assistant",
        content: event.content,
        timestamp,
      });
    } else if (event.type === "tool.start" && event.toolCallId) {
      startedTools.set(event.toolCallId, {
        name: event.toolName,
        input: redactProviderImagePayloads(event.input),
        timestamp,
      });
    } else if (event.type === "tool.complete") {
      const id = event.toolCallId ?? `grok-tool-${entries.length + 1}`;
      const started = event.toolCallId ? startedTools.get(event.toolCallId) : undefined;
      if (event.toolCallId) startedTools.delete(event.toolCallId);
      entries.push({
        kind: "tool_call",
        id,
        name: started?.name ?? event.toolName,
        input: started?.input ?? redactProviderImagePayloads(event.input),
        output: redactProviderImagePayloads(event.output),
        status: "completed",
        timestamp,
      });
    }
  }

  return ensureMonotonicTimestamps(entries);
}

export async function listGrokCliSessions(
  operation: Extract<WorkerCliSessionOperation, { operation: "list" }>,
  directory: string,
  signal?: AbortSignal,
): Promise<ListCliSessionsResult> {
  const runtime = await GrokRuntime.spawn({ directory, signal, timeoutMs: 15_000 }).catch((error) => {
    throw mapCliSessionProviderError("grok", error);
  });

  try {
    const collected: GrokSessionListEntry[] = [];
    let cursor: string | undefined;
    const seenCursors = new Set<string>();

    for (;;) {
      signal?.throwIfAborted();
      const page = await runtime.rpc.request<GrokSessionListResponse>(
        "session/list",
        {
          ...(operation.directory ? { cwd: operation.directory } : {}),
          ...(cursor ? { cursor } : {}),
        },
        { signal, timeoutMs: 15_000 },
      );
      if (Array.isArray(page?.sessions)) {
        collected.push(...page.sessions);
      }
      const next = typeof page?.nextCursor === "string" && page.nextCursor.length > 0
        ? page.nextCursor
        : undefined;
      if (!next || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
    }

    const filtered: CliSessionSummary[] = [];
    for (const entry of collected) {
      if (!entry?.sessionId || entry.parentSessionId || entry.subagentType) continue;
      if (await isGrokSessionOwnedByClanky(entry.sessionId)) continue;
      filtered.push(toGrokSummary(entry));
    }

    return paginateSessions(filtered, operation);
  } catch (error) {
    throw mapCliSessionProviderError("grok", error);
  } finally {
    await runtime.close();
  }
}

export async function readGrokCliSession(
  operation: Extract<WorkerCliSessionOperation, { operation: "read" }>,
  directory: string,
  signal?: AbortSignal,
): Promise<ReadCliSessionResult> {
  if (await isGrokSessionOwnedByClanky(operation.sessionId)) {
    throw new DomainError(
      "cli_session_not_found",
      "This Grok session is already managed by Clanky.",
    );
  }

  const runtime = await GrokRuntime.spawn({ directory, signal, timeoutMs: 15_000 }).catch((error) => {
    throw mapCliSessionProviderError("grok", error);
  });

  try {
    const cwd = directory;
    const state = await runtime.rpc.request<GrokSessionStateResponse>(
      "_x.ai/session/state",
      { sessionId: operation.sessionId, cwd },
      { signal, timeoutMs: 15_000 },
    ).catch(() => undefined);

    const updates: Record<string, unknown>[] = [];
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    for (;;) {
      signal?.throwIfAborted();
      const page = await runtime.rpc.request<GrokSessionUpdatesResponse>(
        "_x.ai/session/updates",
        { sessionId: operation.sessionId, cwd, ...(cursor ? { cursor } : {}) },
        { signal, timeoutMs: 15_000 },
      );
      if (Array.isArray(page?.updates)) {
        updates.push(...page.updates);
      }
      const next = typeof page?.nextCursor === "string" && page.nextCursor.length > 0
        ? page.nextCursor
        : undefined;
      if (!next || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
    }

    const stateCreatedAt = state?.createdAt ?? state?.summary?.created_at;
    const stateUpdatedAt = state?.updatedAt ?? state?.summary?.updated_at ?? stateCreatedAt;
    const stateTitle = state?.title ?? state?.summary?.session_summary;
    const stateCwd = state?.cwd ?? state?.summary?.info?.cwd;
    const fallbackIso = optionalIsoTimestamp(stateCreatedAt) ?? new Date().toISOString();
    const entries = translateGrokUpdatesToTranscript(operation.sessionId, updates, fallbackIso);

    const session: CliSessionSummary = {
      sessionId: operation.sessionId,
      provider: "grok",
      title: deriveSessionTitle([stateTitle], "Untitled Grok session"),
      preview: normalizePreview(stateTitle),
      directory: stateCwd || undefined,
      createdAt: optionalIsoTimestamp(stateCreatedAt),
      updatedAt: optionalIsoTimestamp(stateUpdatedAt),
    };

    return buildReadCliSessionResult(session, entries, operation);
  } catch (error) {
    throw mapCliSessionProviderError("grok", error);
  } finally {
    await runtime.close();
  }
}

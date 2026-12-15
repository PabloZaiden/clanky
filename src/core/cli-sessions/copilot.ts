/**
 * Official-SDK CLI session reader for GitHub Copilot CLI.
 * Uses CopilotClient.listSessions(), rpc.sessions.getClientMetadata(),
 * and read-only rpc.sessions.readPersistedEvents() without resuming or activating sessions.
 */

import type { SessionEvent, SessionMetadata } from "@microsoft/copilot-sdk";
import type {
  CliSessionSummary,
  CliSessionTranscriptEntry,
  ListCliSessionsResult,
  ReadCliSessionResult,
  WorkerCliSessionOperation,
} from "@/shared/cli-session-import";
import { CopilotRuntime } from "../../backends/copilot/runtime";
import { redactProviderImagePayloads } from "../../backends/provider-image-output";
import { DomainError } from "../../domain/domain-error";
import {
  deriveSessionTitle,
  ensureMonotonicTimestamps,
  mapCliSessionProviderError,
  normalizePreview,
  normalizeTimestamp,
  optionalIsoTimestamp,
  paginateSessions,
  paginateTranscriptEntries,
} from "./shared";

const CLIENT_METADATA_BATCH_SIZE = 1000;
const CLANKY_BINDING_KEY = "clanky/binding";

function toCopilotSummary(metadata: SessionMetadata): CliSessionSummary {
  const title = deriveSessionTitle([metadata.summary], "Untitled Copilot session");
  return {
    sessionId: metadata.sessionId,
    provider: "copilot",
    title,
    preview: normalizePreview(metadata.summary),
    directory: metadata.context?.workingDirectory || undefined,
    createdAt: optionalIsoTimestamp(metadata.startTime),
    updatedAt: optionalIsoTimestamp(metadata.modifiedTime),
    sourceClient: metadata.lastClientName || metadata.clientName || undefined,
  };
}

async function getClankyBoundCopilotSessionIds(
  runtime: CopilotRuntime,
  sessionIds: readonly string[],
): Promise<Set<string>> {
  const bound = new Set<string>();
  for (let index = 0; index < sessionIds.length; index += CLIENT_METADATA_BATCH_SIZE) {
    const batch = sessionIds.slice(index, index + CLIENT_METADATA_BATCH_SIZE);
    if (batch.length === 0) continue;
    const entries = await runtime.client.rpc.sessions.getClientMetadata({
      sessionIds: batch,
      keys: [CLANKY_BINDING_KEY],
    });
    for (const entry of entries) {
      if (entry.status === "ok" && typeof entry.metadata[CLANKY_BINDING_KEY] === "string") {
        bound.add(entry.sessionId);
      }
    }
  }
  return bound;
}

export function translateCopilotPersistedEvents(
  events: readonly SessionEvent[],
  fallbackIso: string,
): CliSessionTranscriptEntry[] {
  const entries: CliSessionTranscriptEntry[] = [];
  const pendingTools = new Map<string, { name: string; input: unknown; timestamp: string }>();
  const seenEventIds = new Set<string>();

  for (const event of events) {
    if (seenEventIds.has(event.id)) continue;
    seenEventIds.add(event.id);
    // Only import principal-agent conversation turns; skip subagent streams.
    if (event.agentId) continue;

    const timestamp = normalizeTimestamp(event.timestamp, fallbackIso);

    if (event.type === "user.message") {
      const content = event.data.content.trim();
      if (!content) continue;
      entries.push({
        kind: "message",
        id: event.data.messageId || event.id,
        role: "user",
        content,
        timestamp,
      });
      continue;
    }

    if (event.type === "assistant.message") {
      const content = event.data.content.trim();
      if (!content) continue;
      entries.push({
        kind: "message",
        id: event.data.messageId || event.id,
        role: "assistant",
        content,
        timestamp,
      });
      continue;
    }

    if (event.type === "tool.execution_start") {
      pendingTools.set(event.data.toolCallId, {
        name: event.data.toolName,
        input: event.data.arguments,
        timestamp,
      });
      continue;
    }

    if (event.type === "tool.execution_complete") {
      const started = pendingTools.get(event.data.toolCallId);
      pendingTools.delete(event.data.toolCallId);
      const failed = event.data.error !== undefined && event.data.error !== null;
      const rawOutput = failed ? event.data.error : event.data.result;
      entries.push({
        kind: "tool_call",
        id: event.data.toolCallId,
        name: started?.name || "tool",
        input: started?.input,
        output: rawOutput !== undefined ? redactProviderImagePayloads(rawOutput) : undefined,
        status: failed ? "failed" : "completed",
        timestamp,
      });
    }
  }

  return ensureMonotonicTimestamps(entries);
}

export async function listCopilotCliSessions(
  operation: Extract<WorkerCliSessionOperation, { operation: "list" }>,
  directory: string,
  signal?: AbortSignal,
): Promise<ListCliSessionsResult> {
  let runtime: CopilotRuntime | undefined;
  try {
    runtime = await CopilotRuntime.open({ directory }, signal);
    const listed = await runtime.client.listSessions();
    const localSessions = listed.filter((session) => !session.isRemote);
    const boundIds = await getClankyBoundCopilotSessionIds(
      runtime,
      localSessions.map((session) => session.sessionId),
    );
    const summaries = localSessions
      .filter((session) => !boundIds.has(session.sessionId))
      .map(toCopilotSummary);
    return paginateSessions(summaries, {
      search: operation.search,
      directory: operation.directory,
      cursor: operation.cursor,
      limit: operation.limit,
    });
  } catch (error) {
    throw mapCliSessionProviderError("copilot", error);
  } finally {
    if (runtime) {
      await runtime.close().catch(() => {});
    }
  }
}

export async function readCopilotCliSession(
  operation: Extract<WorkerCliSessionOperation, { operation: "read" }>,
  directory: string,
  signal?: AbortSignal,
): Promise<ReadCliSessionResult> {
  let runtime: CopilotRuntime | undefined;
  try {
    runtime = await CopilotRuntime.open({ directory }, signal);
    const metadata = await runtime.client.getSessionMetadata(operation.sessionId);
    if (!metadata || metadata.isRemote) {
      throw new DomainError(
        "cli_session_not_found",
        `Copilot CLI session "${operation.sessionId}" was not found on this execution host.`,
      );
    }

    const boundIds = await getClankyBoundCopilotSessionIds(runtime, [operation.sessionId]);
    if (boundIds.has(operation.sessionId)) {
      throw new DomainError(
        "cli_session_owned_by_clanky",
        "Sessions created by Clanky cannot be imported as external CLI sessions.",
      );
    }

    const allEvents: SessionEvent[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (;;) {
      if (signal?.aborted) {
        throw new DomainError("mesh_execution_aborted", "CLI session read was aborted.");
      }
      const page = await runtime.client.rpc.sessions.readPersistedEvents({
        sessionId: operation.sessionId,
        cursor,
        max: 200,
        direction: "forward",
      });
      if (page.cursorStatus !== "ok") {
        throw new DomainError(
          "cli_session_read_failed",
          "The Copilot CLI session snapshot expired while reading.",
        );
      }
      allEvents.push(...page.events);
      if (!page.hasMore) break;
      if (!page.cursor || seenCursors.has(page.cursor)) {
        throw new DomainError(
          "cli_session_read_failed",
          "Copilot CLI session pagination made no progress.",
        );
      }
      seenCursors.add(page.cursor);
      cursor = page.cursor;
    }

    const baseSummary = toCopilotSummary(metadata);
    const fallbackIso = baseSummary.createdAt ?? baseSummary.updatedAt ?? new Date().toISOString();
    const translated = translateCopilotPersistedEvents(allEvents, fallbackIso);
    const firstUserMessage = translated.find(
      (entry): entry is Extract<CliSessionTranscriptEntry, { kind: "message" }> =>
        entry.kind === "message" && entry.role === "user",
    );
    const summary: CliSessionSummary = {
      ...baseSummary,
      title: deriveSessionTitle(
        [metadata.summary, firstUserMessage?.content],
        "Untitled Copilot session",
      ),
    };
    const page = paginateTranscriptEntries(translated, {
      cursor: operation.cursor,
      limit: operation.limit,
    });

    return {
      session: summary,
      entries: page.entries,
      nextCursor: page.nextCursor,
      totalEntries: page.totalEntries,
    };
  } catch (error) {
    throw mapCliSessionProviderError("copilot", error);
  } finally {
    if (runtime) {
      await runtime.close().catch(() => {});
    }
  }
}

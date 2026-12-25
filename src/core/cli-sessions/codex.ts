/**
 * Official-RPC CLI session reader for Codex CLI.
 * Uses CodexRuntime (codex app-server) thread/list, thread/read,
 * thread/turns/list, and thread/items/list.
 */

import type {
  CliSessionSummary,
  CliSessionTranscriptEntry,
  ListCliSessionsResult,
  ReadCliSessionResult,
  WorkerCliSessionOperation,
} from "@/shared/cli-session-import";
import type { HarnessEventScope } from "@/shared/harness-events";
import { CodexRuntime } from "../../backends/codex/runtime";
import { CodexRpcError } from "../../backends/codex/rpc-session";
import { CodexEventTranslator } from "../../backends/codex/event-translator";
import type { Thread } from "../../backends/codex/generated/v2/Thread";
import type { ThreadItem } from "../../backends/codex/generated/v2/ThreadItem";
import type { ThreadListResponse } from "../../backends/codex/generated/v2/ThreadListResponse";
import { DomainError } from "../../domain/domain-error";
import {
  buildReadCliSessionResult,
  collectNativePaginatedSessions,
  DEFAULT_MAX_NATIVE_LIST_PAGES_PER_REQUEST,
  deriveSessionTitle,
  ensureMonotonicTimestamps,
  mapCliSessionProviderError,
  normalizePreview,
  normalizeTimestamp,
  optionalIsoTimestamp,
} from "./shared";

function isClankyOwnedCodexThread(thread: Thread): boolean {
  return thread.originator?.toLowerCase() === "clanky";
}

function toCodexSummary(thread: Thread): CliSessionSummary {
  const title = deriveSessionTitle([thread.name, thread.preview], "Untitled Codex session");
  return {
    sessionId: thread.id,
    provider: "codex",
    title,
    preview: normalizePreview(thread.preview),
    directory: thread.cwd || undefined,
    createdAt: optionalIsoTimestamp(thread.createdAt),
    updatedAt: optionalIsoTimestamp(thread.updatedAt),
    model: thread.model || undefined,
    sourceClient: thread.originator || (typeof thread.source === "string" ? thread.source : undefined),
  };
}

export function translateCodexHistoryItems(
  threadId: string,
  items: ReadonlyArray<{ item: ThreadItem; timestamp: string }>,
): CliSessionTranscriptEntry[] {
  const translator = new CodexEventTranslator();
  const entries: CliSessionTranscriptEntry[] = [];
  const pendingTools = new Map<string, { name: string; input: unknown; failed: boolean }>();

  for (const { item, timestamp } of items) {
    if (item.type === "contextCompaction") continue;
    if ("status" in item && item.status === "inProgress") continue;

    const status = "status" in item ? item.status : undefined;
    const itemFailed = typeof status === "string"
      && ["failed", "declined", "cancelled", "canceled", "error"].includes(status);

    const scope: HarnessEventScope = {
      kind: "principal",
      native: { adapter: "codex", conversationId: threadId },
    };

    for (const event of translator.translateHistoryItem(item, scope)) {
      if (event.type === "user.message") {
        const content = event.content.trim();
        if (!content) continue;
        entries.push({
          kind: "message",
          id: event.messageId || item.id,
          role: "user",
          content,
          timestamp,
        });
      } else if (event.type === "message.complete") {
        const content = event.content.trim();
        if (!content) continue;
        entries.push({
          kind: "message",
          id: event.messageId || item.id,
          role: "assistant",
          content,
          timestamp,
        });
      } else if (event.type === "tool.start") {
        const toolCallId = event.toolCallId || item.id;
        pendingTools.set(toolCallId, {
          name: event.toolName,
          input: event.input,
          failed: itemFailed,
        });
      } else if (event.type === "tool.complete") {
        const toolCallId = event.toolCallId || item.id;
        const started = pendingTools.get(toolCallId);
        pendingTools.delete(toolCallId);
        entries.push({
          kind: "tool_call",
          id: toolCallId,
          name: event.toolName || started?.name || "tool",
          input: started?.input,
          output: event.output,
          status: (started?.failed ?? itemFailed) ? "failed" : "completed",
          timestamp,
        });
      }
    }
  }

  return ensureMonotonicTimestamps(entries);
}

export async function listCodexCliSessions(
  operation: Extract<WorkerCliSessionOperation, { operation: "list" }>,
  directory: string,
  signal?: AbortSignal,
): Promise<ListCliSessionsResult> {
  let runtime: CodexRuntime | undefined;
  try {
    runtime = await CodexRuntime.open({ directory }, signal);
    const activeRuntime = runtime;
    return await collectNativePaginatedSessions({
      cursor: operation.cursor,
      limit: operation.limit,
      search: operation.search,
      directory: operation.directory,
      signal,
      fetchPage: async (nativeCursor) => {
        const response = await activeRuntime.rpc.request("thread/list", {
          cursor: nativeCursor,
          limit: 100,
          sortKey: "updated_at",
          sortDirection: "desc",
          archived: false,
          cwd: operation.directory ?? null,
          // Avoid Codex's title-only searchTerm prefilter so search matches
          // directory, preview, model, sourceClient, and sessionId too.
          searchTerm: null,
        });
        const sessions: CliSessionSummary[] = [];
        for (const thread of response.data) {
          if (thread.ephemeral) continue;
          if (thread.parentThreadId !== null) continue;
          if (isClankyOwnedCodexThread(thread)) continue;
          sessions.push(toCodexSummary(thread));
        }
        return {
          sessions,
          nextCursor: response.nextCursor ?? null,
        };
      },
    });
  } catch (error) {
    throw mapCliSessionProviderError("codex", error);
  } finally {
    if (runtime) {
      await runtime.close().catch(() => {});
    }
  }
}

// Codex reports a missing thread as a generic invalid request. Only a complete
// inventory can distinguish deletion from a failed read of an existing thread.
async function confirmThreadMissing(runtime: CodexRuntime, id: string, signal?: AbortSignal): Promise<boolean> {
  let remaining = DEFAULT_MAX_NATIVE_LIST_PAGES_PER_REQUEST;
  for (const archived of [false, true]) {
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      if (signal?.aborted) throw new DomainError("mesh_execution_aborted", "CLI session read was aborted.");
      if (remaining-- <= 0) return false;
      const page: ThreadListResponse = await runtime.rpc.request("thread/list", {
        archived, cursor, limit: 100, modelProviders: [],
        sourceKinds: ["cli", "vscode", "exec", "appServer", "subAgent", "subAgentReview",
          "subAgentCompact", "subAgentThreadSpawn", "subAgentOther", "unknown"],
      });
      if (page.data.some((thread) => thread.id === id)) return false;
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) return false;
      if (cursor) seen.add(cursor);
    } while (cursor);
  }
  return true;
}

export async function readCodexCliSession(
  operation: Extract<WorkerCliSessionOperation, { operation: "read" }>,
  directory: string,
  signal?: AbortSignal,
): Promise<ReadCliSessionResult> {
  let runtime: CodexRuntime | undefined;
  try {
    runtime = await CodexRuntime.open({ directory }, signal);
    let thread: Thread;
    try {
      ({ thread } = await runtime.rpc.request("thread/read", {
        threadId: operation.sessionId,
        includeTurns: false,
      }));
    } catch (error) {
      if (!(error instanceof CodexRpcError) || error.rpcCode !== -32600
        || !await confirmThreadMissing(runtime, operation.sessionId, signal)) throw error;
      throw new DomainError("cli_session_not_found", "Codex CLI session was not found on this execution host.", { cause: error });
    }

    if (thread.parentThreadId !== null) {
      throw new DomainError(
        "cli_session_not_found",
        "Subagent Codex threads cannot be imported directly.",
      );
    }
    if (isClankyOwnedCodexThread(thread)) {
      throw new DomainError(
        "cli_session_owned_by_clanky",
        "Sessions created by Clanky cannot be imported as external CLI sessions.",
      );
    }

    const summary = toCodexSummary(thread);
    const fallbackIso = summary.createdAt ?? summary.updatedAt ?? new Date().toISOString();
    const collectedItems: Array<{ item: ThreadItem; timestamp: string }> = [];

    const seenTurns = new Set<string>();
    const seenTurnCursors = new Set<string>();
    let turnCursor: string | undefined;

    for (;;) {
      if (signal?.aborted) {
        throw new DomainError("mesh_execution_aborted", "CLI session read was aborted.");
      }
      const turnsResult = await runtime.rpc.request("thread/turns/list", {
        threadId: thread.id,
        cursor: turnCursor,
        limit: 50,
        sortDirection: "asc",
        itemsView: "notLoaded",
      });

      for (const turn of turnsResult.data) {
        if (seenTurns.has(turn.id)) continue;
        seenTurns.add(turn.id);
        const turnFallback = normalizeTimestamp(turn.completedAt ?? turn.startedAt, fallbackIso);

        const seenItems = new Set<string>();
        const seenItemCursors = new Set<string>();
        let itemCursor: string | undefined;

        for (;;) {
          if (signal?.aborted) {
            throw new DomainError("mesh_execution_aborted", "CLI session read was aborted.");
          }
          const itemsResult = await runtime.rpc.request("thread/items/list", {
            threadId: thread.id,
            turnId: turn.id,
            cursor: itemCursor,
            limit: 100,
            sortDirection: "asc",
          });

          for (const entry of itemsResult.data) {
            if (entry.turnId !== turn.id) continue;
            if (seenItems.has(entry.item.id)) continue;
            seenItems.add(entry.item.id);
            const itemTimestamp = normalizeTimestamp(
              entry.completedAtMs ?? entry.startedAtMs,
              turnFallback,
            );
            collectedItems.push({ item: entry.item, timestamp: itemTimestamp });
          }

          if (!itemsResult.nextCursor || seenItemCursors.has(itemsResult.nextCursor)) {
            break;
          }
          seenItemCursors.add(itemsResult.nextCursor);
          itemCursor = itemsResult.nextCursor;
        }
      }

      if (!turnsResult.nextCursor || seenTurnCursors.has(turnsResult.nextCursor)) {
        break;
      }
      seenTurnCursors.add(turnsResult.nextCursor);
      turnCursor = turnsResult.nextCursor;
    }

    const translated = translateCodexHistoryItems(thread.id, collectedItems);
    return buildReadCliSessionResult("codex", summary, translated, operation);
  } catch (error) {
    throw mapCliSessionProviderError("codex", error);
  } finally {
    if (runtime) {
      await runtime.close().catch(() => {});
    }
  }
}

/**
 * Reads persisted root and child subagent histories from Grok Build via `_x.ai/session/updates`
 * and `_x.ai/session/state`.
 */

import type { HarnessEvent } from "@/shared/harness-events";
import type { HarnessHistoryEvent } from "@/shared/harness-history";
import { isReadRecord as isRecord } from "@/shared/record";
import type { HistoryRead } from "../native-history-reader";
import { NativeSessionHistory } from "../native-session-history";
import { NativeSubagentHistory, type NativeHistoryCollector } from "../native-subagent-history";
import { GrokEventTranslator } from "./event-translator";
import type { GrokRpcSession } from "./rpc-session";
import type {
  GrokSessionStateResponse,
  GrokSessionUpdatesResponse,
} from "./protocol";

function unwrapUpdateEntry(raw: Record<string, unknown>): {
  update: Record<string, unknown>;
  timestamp?: string;
  eventId?: string;
  sequence?: number;
} {
  const nested = isRecord(raw["update"]) ? raw["update"] : raw;
  const timestamp = typeof raw["timestamp"] === "string"
    ? raw["timestamp"]
    : typeof nested["timestamp"] === "string"
      ? nested["timestamp"]
      : undefined;
  const eventId = typeof raw["id"] === "string"
    ? raw["id"]
    : typeof raw["eventId"] === "string"
      ? raw["eventId"]
      : undefined;
  const sequence = typeof raw["seq"] === "number"
    ? raw["seq"]
    : typeof raw["sequence"] === "number"
      ? raw["sequence"]
      : undefined;
  return { update: nested, timestamp, eventId, sequence };
}

async function* replayUpdates<TEvent extends HarnessEvent>(
  rpc: GrokRpcSession,
  rootSessionId: string,
  targetSessionId: string,
  cwd: string,
  collector: NativeHistoryCollector<TEvent>,
  read: HistoryRead,
  onMessageCount?: (count: number) => void,
): AsyncGenerator<TEvent[], string | void> {
  const translator = new GrokEventTranslator(rootSessionId);
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  let totalUpdates = 0;

  for (;;) {
    read.signal.throwIfAborted();
    const response = await read.request(() =>
      rpc.request<GrokSessionUpdatesResponse>(
        "_x.ai/session/updates",
        { sessionId: targetSessionId, cwd, ...(cursor ? { cursor } : {}) },
        { signal: read.signal },
      ),
    );
    const updates = Array.isArray(response?.updates) ? response.updates : [];
    for (const raw of updates) {
      if (!isRecord(raw)) continue;
      totalUpdates += 1;
      const { update, timestamp, eventId, sequence } = unwrapUpdateEntry(raw);
      const events = translator.translateUpdate(targetSessionId, update, {
        timestamp,
        sourceEventId: eventId,
        sourceSequence: sequence,
        emitDeltas: false,
      });
      for (const event of events) collector.append(event);
    }
    const batch = collector.takeEvents();
    if (batch.length > 0) yield batch;

    const next = typeof response?.nextCursor === "string" && response.nextCursor.length > 0
      ? response.nextCursor
      : undefined;
    if (!next || seenCursors.has(next)) break;
    seenCursors.add(next);
    cursor = next;
  }

  for (const flushed of translator.flushAll()) {
    collector.append(flushed);
  }
  const remaining = collector.flush();
  if (remaining.length > 0) yield remaining;

  onMessageCount?.(translator.getMessageCount(targetSessionId));

  return totalUpdates > 0 ? `updates:${totalUpdates}` : undefined;
}

export async function* readGrokSessionHistory(
  rpc: GrokRpcSession,
  sessionId: string,
  cwd: string,
  read: HistoryRead,
  onMessageCount?: (count: number) => void,
): AsyncGenerator<HarnessHistoryEvent[], string | void> {
  return yield* replayUpdates(
    rpc,
    sessionId,
    sessionId,
    cwd,
    new NativeSessionHistory(),
    read,
    onMessageCount,
  );
}

export async function* readGrokSubagentHistory(
  rpc: GrokRpcSession,
  rootSessionId: string,
  activityId: string,
  cwd: string,
  read: HistoryRead,
  onMessageCount?: (count: number) => void,
): AsyncGenerator<HarnessEvent[], string | void> {
  return yield* replayUpdates(
    rpc,
    rootSessionId,
    activityId,
    cwd,
    new NativeSubagentHistory(activityId),
    read,
    onMessageCount,
  );
}

export async function countGrokPersistedMessages(
  rpc: GrokRpcSession,
  rootSessionId: string,
  targetSessionId: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<number> {
  const translator = new GrokEventTranslator(rootSessionId);
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  for (;;) {
    signal?.throwIfAborted();
    const response = await rpc.request<GrokSessionUpdatesResponse>(
      "_x.ai/session/updates",
      { sessionId: targetSessionId, cwd, ...(cursor ? { cursor } : {}) },
      { signal, timeoutMs: 10_000 },
    );
    const updates = Array.isArray(response?.updates) ? response.updates : [];
    for (const raw of updates) {
      if (!isRecord(raw)) continue;
      const { update, timestamp, eventId, sequence } = unwrapUpdateEntry(raw);
      translator.translateUpdate(targetSessionId, update, {
        timestamp,
        sourceEventId: eventId,
        sourceSequence: sequence,
        emitDeltas: false,
      });
    }
    const next = typeof response?.nextCursor === "string" && response.nextCursor.length > 0
      ? response.nextCursor
      : undefined;
    if (!next || seenCursors.has(next)) break;
    seenCursors.add(next);
    cursor = next;
  }
  translator.flushAll();
  return translator.getMessageCount(targetSessionId);
}

export async function queryGrokSessionProcessing(
  rpc: GrokRpcSession,
  sessionId: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<{ processing: boolean; statusKnown: boolean }> {
  const state = await rpc.request<GrokSessionStateResponse>(
    "_x.ai/session/state",
    { sessionId, cwd },
    { signal, timeoutMs: 10_000 },
  );
  const status = typeof state?.status === "string" ? state.status.trim().toLowerCase() : "";
  if (!status) {
    return { processing: false, statusKnown: false };
  }
  return {
    processing: status === "running" || status === "busy" || status === "active" || status === "in_progress",
    statusKnown: true,
  };
}

export async function isGrokSessionProcessing(
  rpc: GrokRpcSession,
  sessionId: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<boolean> {
  return (await queryGrokSessionProcessing(rpc, sessionId, cwd, signal)).processing;
}

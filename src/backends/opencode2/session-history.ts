/**
 * Replays only persisted content into an isolated translator through log.synced,
 * falling back to paginated message.list when the native server does not persist
 * durable log events (OpenCode 2.6.7+).
 */
import type { OpenCodeClient, SessionMessageInfo } from "@opencode/client";
import type { HarnessHistoryEvent } from "@/shared/harness-history";
import type { HarnessEvent, HarnessEventPayload, HarnessEventScope } from "@/shared/harness-events";
import { NativeSessionHistory } from "../native-session-history";
import type { HistoryRead } from "../native-history-reader";
import { HarnessError } from "../harness-errors";
import { OpenCodeEventTranslator, translateOpenCodeFailure } from "./event-translator";
import { NativeSubagentHistory, type NativeHistoryCollector } from "../native-subagent-history";
import {
  projectToolOutputImages,
  redactProviderImagePayloads,
} from "../provider-image-output";

export class PrematureLogEnd extends HarnessError {
  constructor() {
    super("harness_event_gap", "The native history stream ended before synchronization.");
  }
}

export async function* readOpenCodeSessionHistory(client: OpenCodeClient, sessionId: string, read: HistoryRead): AsyncGenerator<HarnessHistoryEvent[]> {
  yield* readOpenCodeHistory(client, sessionId, new NativeSessionHistory(), read);
}

export async function* readOpenCodeSubagentHistory(client: OpenCodeClient, sessionId: string, read: HistoryRead) {
  return yield* readOpenCodeHistory(client, sessionId, new NativeSubagentHistory(sessionId), read, sessionId);
}

async function* readOpenCodeHistory<TEvent extends HarnessEvent>(
  client: OpenCodeClient, sessionId: string, history: NativeHistoryCollector<TEvent>, read: HistoryRead, activityId?: string,
): AsyncGenerator<TEvent[], string | undefined> {
  const translator = new OpenCodeEventTranslator();
  const native = { adapter: "opencode2" as const, conversationId: sessionId };
  const scope: HarnessEventScope = activityId ? { kind: "child", activityId, native } : { kind: "principal", native };
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, read.signal]);
  const timer = setTimeout(() => controller.abort(), 30_000);
  const openLog = () => client.session.log({
    sessionID: sessionId, after: translator.sequence, follow: false,
  }, { signal })[Symbol.asyncIterator]();
  let log: ReturnType<typeof openLog> | undefined;
  let started = false;
  try {
    for (;;) {
      const event = await read.request(async () => {
        signal.throwIfAborted();
        log ??= openLog();
        try {
          const next = await log.next();
          if (next.done) throw new PrematureLogEnd();
          return next.value;
        } catch (error) {
          // Reopen a spent iterator after the last validated event.
          log = undefined;
          signal.throwIfAborted();
          throw error;
        }
      });
      if (event.type === "log.synced") {
        if (event.aggregateID !== sessionId) {
          throw new HarnessError("harness_event_gap", "The native history synchronization boundary is incomplete.");
        }
        if (!started && translator.sequence === undefined) {
          yield* readOpenCodeMessageHistory(client, sessionId, history, scope, signal, read);
          return event.seq !== undefined && event.seq > 0 ? String(event.seq) : undefined;
        }
        if (event.seq !== translator.sequence) {
          throw new HarnessError("harness_event_gap", "The native history synchronization boundary is incomplete.");
        }
        const remaining = history.flush();
        if (remaining.length) yield remaining;
        return String(event.seq);
      }
      if (event.durable.aggregateID !== sessionId || event.data.sessionID !== sessionId) {
        throw new HarnessError("harness_session_not_owned", "Native history belongs to a different conversation.");
      }
      if (!started) {
        if (event.type !== "session.created") throw new HarnessError("harness_event_gap", "The beginning of native history is unavailable.");
        started = true;
      }
      if (event.type === "session.revert.committed" || event.type === "session.message.content.updated" || event.type === "session.forked") {
        throw new HarnessError("harness_event_gap", "Rewritten native history cannot be recovered completely.");
      }
      for (const translated of translator.translate(event, scope)) history.append(translated);
      const events = history.takeEvents();
      if (events.length) yield events;
    }
  } catch (error) {
    read.signal.throwIfAborted();
    if (error instanceof HarnessError) throw error;
    throw new HarnessError("harness_event_gap", "Native history could not be recovered.", { cause: error });
  } finally {
    controller.abort();
    clearTimeout(timer);
    await log?.return?.();
  }
}

async function* readOpenCodeMessageHistory<TEvent extends HarnessEvent>(
  client: OpenCodeClient,
  sessionId: string,
  history: NativeHistoryCollector<TEvent>,
  scope: HarnessEventScope,
  signal: AbortSignal,
  read: HistoryRead,
): AsyncGenerator<TEvent[]> {
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  for (let page = 0; page < 1000; page += 1) {
    const response = await read.request(() => {
      signal.throwIfAborted();
      return client.message.list(
        cursor
          ? { sessionID: sessionId, limit: 100, cursor }
          : { sessionID: sessionId, order: "asc", limit: 100 },
        { signal },
      );
    });
    for (const message of response.data) {
      for (const translated of translatePersistedMessage(message, scope)) {
        history.append(translated);
      }
    }
    const events = history.takeEvents();
    if (events.length) yield events;
    const nextCursor = response.cursor.next;
    if (!nextCursor) break;
    if (seenCursors.has(nextCursor) || page === 999) {
      throw new HarnessError("harness_event_gap", "Native message history pagination exceeded its limit.");
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  const remaining = history.flush();
  if (remaining.length) yield remaining;
}

function translatePersistedMessage(message: SessionMessageInfo, scope: HarnessEventScope): HarnessEvent[] {
  const timestamp = new Date(message.time.created).toISOString();
  const wrap = (payload: HarnessEventPayload, sourceEventId = message.id): HarnessEvent => ({
    ...payload,
    scope,
    sourceEventId,
    timestamp,
  });

  switch (message.type) {
    case "user":
      return scope.kind === "child"
        ? [wrap({ type: "user.message", content: message.text, messageId: message.id })]
        : [];
    case "assistant": {
      const events: HarnessEvent[] = [];
      const textParts: string[] = [];
      for (let ordinal = 0; ordinal < message.content.length; ordinal += 1) {
        const part = message.content[ordinal]!;
        if (part.type === "text") {
          textParts.push(part.text);
        } else if (part.type === "reasoning") {
          if (scope.kind === "child") {
            events.push(wrap({
              type: "reasoning.delta",
              content: part.text,
              reasoningId: `${message.id}:${ordinal}`,
              complete: true,
            }, `${message.id}:reasoning:${ordinal}`));
          }
        } else if (part.type === "tool") {
          const { state } = part;
          if (state.status !== "completed" && state.status !== "error") continue;
          const output = state.status === "completed" ? state.content : state.error;
          const projection = state.status === "completed"
            ? projectToolOutputImages(part.name, output, `opencode-tool:${part.id}`, state.input)
            : undefined;
          events.push(
            wrap({
              type: "tool.start",
              toolCallId: part.id,
              toolName: part.name,
              input: state.input,
            }, `${message.id}:tool-start:${part.id}`),
            wrap({
              type: "tool.complete",
              toolCallId: part.id,
              toolName: part.name,
              output: projection?.output ?? redactProviderImagePayloads(output),
              ...(projection?.extras?.length ? { extras: projection.extras } : {}),
            }, `${message.id}:tool-complete:${part.id}`),
            ...(projection?.events ?? []).map((payload, index) => wrap(payload, `${message.id}:tool-image:${part.id}:${index}`)),
          );
        }
      }
      if (message.time.completed !== undefined && textParts.length > 0) {
        events.push(wrap({
          type: "message.complete",
          content: textParts.join("\n"),
          messageId: message.id,
        }));
      }
      return events;
    }
    case "idle":
      if (scope.kind === "child" && message.outcome === "failed" && message.error) {
        return [wrap({
          type: "error",
          ...translateOpenCodeFailure(message.error),
          message: message.error.message,
        })];
      }
      return [];
    default:
      return [];
  }
}

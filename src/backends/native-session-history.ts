/**
 * A fresh collector per read keeps history projection separate from live state.
 */
import type { HarnessEvent } from "@/shared/harness-events";
import type { HarnessHistoryEvent } from "@/shared/harness-history";
import { HarnessError } from "./harness-errors";
import {
  OrderedHistoryBuffer,
  pickEarlierHistoryTimestamp,
  type NativeHistoryCollector,
} from "./native-subagent-history";

export class NativeSessionHistory implements NativeHistoryCollector<HarnessHistoryEvent> {
  private readonly buffer = new OrderedHistoryBuffer<HarnessHistoryEvent>();
  private readonly tools = new Map<string, Extract<HarnessEvent, { type: "tool.start" }>>();

  append(event: HarnessEvent): void {
    if (event.scope.kind !== "principal") return;
    if (event.type === "error" || event.type === "request.error") {
      if (event.code === "harness_event_gap" || event.code === "provider_image_omitted") {
        throw new HarnessError("harness_event_gap", "Native history content could not be recovered completely.");
      }
      return;
    }
    if (event.type === "tool.start") {
      if (!event.toolCallId || this.tools.size >= 100_000) {
        throw new HarnessError("harness_event_gap", "Native history tool identity is unavailable.");
      }
      const previous = this.tools.get(event.toolCallId);
      const startTimestamp = pickEarlierHistoryTimestamp(previous?.timestamp, event.timestamp);
      const stored = startTimestamp !== undefined ? { ...event, timestamp: startTimestamp } : event;
      this.tools.set(event.toolCallId, stored);
      this.buffer.reserveTool(event.toolCallId, stored.timestamp);
      return;
    }
    if (event.type !== "message.complete" && event.type !== "tool.complete") return;
    let completed: HarnessHistoryEvent = event;
    let startTimestamp: string | undefined;
    if (event.type === "message.complete" && !event.messageId) {
      throw new HarnessError("harness_event_gap", "Native history message identity is unavailable.");
    }
    if (event.type === "tool.complete") {
      if (!event.toolCallId) throw new HarnessError("harness_event_gap", "Native history tool identity is unavailable.");
      const start = this.tools.get(event.toolCallId);
      startTimestamp = start?.timestamp;
      completed = { ...event, ...(start ? { input: start.input } : {}) };
      this.tools.delete(event.toolCallId);
    }
    const envelope = {
      scope: completed.scope,
      timestamp: completed.timestamp,
      sourceEventId: completed.sourceEventId,
      sourceSequence: completed.sourceSequence,
    };
    if (completed.type === "message.complete") {
      const start: HarnessHistoryEvent = { ...envelope, type: "message.start", messageId: completed.messageId! };
      this.buffer.pushReady([start, completed], completed.timestamp);
      return;
    }
    const effectiveStartTimestamp = startTimestamp ?? completed.timestamp;
    const start: HarnessHistoryEvent = {
      ...envelope,
      timestamp: effectiveStartTimestamp,
      type: "tool.start",
      toolCallId: completed.toolCallId,
      toolName: completed.toolName,
      input: completed.input,
    };
    this.buffer.completeTool(completed.toolCallId!, [start, completed], effectiveStartTimestamp);
  }

  takeEvents(): HarnessHistoryEvent[] {
    return this.buffer.takeEvents();
  }

  flush(): HarnessHistoryEvent[] {
    this.tools.clear();
    return this.buffer.flush();
  }
}

export async function recoverNativeSessionHistory<T>(
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof HarnessError) throw error;
    throw new HarnessError("harness_event_gap", "Native history could not be recovered.", { cause: error });
  }
}

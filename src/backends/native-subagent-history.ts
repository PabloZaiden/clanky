import type { HarnessEvent } from "@/shared/harness-events";
import { HarnessError } from "./harness-errors";

export interface NativeHistoryCollector<TEvent extends HarnessEvent> {
  append(event: HarnessEvent): void;
  takeEvents(): TEvent[];
  flush(): TEvent[];
}

interface HistorySlot<TEvent> {
  timestamp: string | undefined;
  events?: TEvent[];
}

export function pickEarlierHistoryTimestamp(
  existing: string | undefined,
  incoming: string | undefined,
): string | undefined {
  if (!existing) return incoming;
  if (!incoming) return existing;
  return existing.localeCompare(incoming) <= 0 ? existing : incoming;
}

/**
 * Buffers completed items behind earlier unfinished tools sharing the same
 * timestamp (or an unknown timestamp) so native history recovery emits
 * simultaneous starts in their original start order rather than completion order.
 */
export class OrderedHistoryBuffer<TEvent> {
  private readonly slots: HistorySlot<TEvent>[] = [];
  private readonly pendingTools = new Map<string, HistorySlot<TEvent>>();

  reserveTool(toolCallId: string, timestamp: string | undefined): void {
    const existing = this.pendingTools.get(toolCallId);
    if (existing) {
      existing.timestamp = pickEarlierHistoryTimestamp(existing.timestamp, timestamp);
      return;
    }
    const slot: HistorySlot<TEvent> = { timestamp };
    this.slots.push(slot);
    this.pendingTools.set(toolCallId, slot);
  }

  completeTool(toolCallId: string, events: TEvent[], timestamp: string | undefined): void {
    const slot = this.pendingTools.get(toolCallId);
    if (slot) {
      slot.timestamp = timestamp;
      slot.events = events;
      this.pendingTools.delete(toolCallId);
      return;
    }
    this.slots.push({ timestamp, events });
  }

  pushReady(events: TEvent[], timestamp: string | undefined): void {
    this.slots.push({ timestamp, events });
  }

  takeEvents(): TEvent[] {
    if (this.slots.length === 0) return [];
    const emitted: TEvent[] = [];
    const remaining: HistorySlot<TEvent>[] = [];
    let blockedAll = false;
    const blockedTimestamps = new Set<string>();

    for (const slot of this.slots) {
      if (!slot.events) {
        if (slot.timestamp === undefined) {
          blockedAll = true;
        } else {
          blockedTimestamps.add(slot.timestamp);
        }
        remaining.push(slot);
        continue;
      }

      const isBlocked = blockedAll
        || (slot.timestamp === undefined
          ? blockedTimestamps.size > 0
          : blockedTimestamps.has(slot.timestamp));
      if (isBlocked) {
        remaining.push(slot);
      } else {
        emitted.push(...slot.events);
      }
    }

    this.slots.length = 0;
    this.slots.push(...remaining);
    return emitted;
  }

  flush(): TEvent[] {
    const emitted: TEvent[] = [];
    for (const slot of this.slots) {
      if (slot.events) {
        emitted.push(...slot.events);
      }
    }
    this.slots.length = 0;
    this.pendingTools.clear();
    return emitted;
  }
}

export class NativeSubagentHistory implements NativeHistoryCollector<HarnessEvent> {
  private readonly buffer = new OrderedHistoryBuffer<HarnessEvent>();
  private readonly tools = new Map<string, Extract<HarnessEvent, { type: "tool.start" }>>();

  constructor(private readonly activityId: string) {}

  append(event: HarnessEvent): void {
    if (event.scope.kind !== "child" || event.scope.activityId !== this.activityId) return;
    if (event.type === "error" && event.code === "harness_event_gap") {
      throw new HarnessError("harness_event_gap", "The native child history is incomplete.");
    }
    if (event.type === "tool.start") {
      if (!event.toolCallId) throw new HarnessError("harness_event_gap", "The native child tool has no identity.");
      if (this.tools.size >= 1000) throw new HarnessError("harness_event_gap", "Too many unfinished native child tools.");
      const previous = this.tools.get(event.toolCallId);
      const startTimestamp = pickEarlierHistoryTimestamp(previous?.timestamp, event.timestamp);
      const stored = startTimestamp !== undefined ? { ...event, timestamp: startTimestamp } : event;
      this.tools.set(event.toolCallId, stored);
      this.buffer.reserveTool(event.toolCallId, stored.timestamp);
    } else if (event.type === "tool.complete") {
      const start = event.toolCallId ? this.tools.get(event.toolCallId) : undefined;
      if (!start) throw new HarnessError("harness_event_gap", "The native child tool has no persisted start.");
      this.buffer.completeTool(
        start.toolCallId!,
        [start, { ...event, input: event.input ?? start.input }],
        start.timestamp ?? event.timestamp,
      );
      this.tools.delete(start.toolCallId!);
    } else if (event.type === "message.complete") {
      if (!event.messageId) throw new HarnessError("harness_event_gap", "The native child response has no identity.");
      this.buffer.pushReady(
        [{ ...event, type: "message.start", messageId: event.messageId }, event],
        event.timestamp,
      );
    } else if (event.type === "user.message" || event.type === "reasoning.delta" || event.type === "error" || event.type === "request.error"
      || event.type === "question.asked" || event.type === "question.resolved" || event.type === "permission.asked") {
      this.buffer.pushReady([event], event.timestamp);
    }
  }

  takeEvents(): HarnessEvent[] { return this.buffer.takeEvents(); }

  flush(): HarnessEvent[] {
    this.tools.clear();
    return this.buffer.flush();
  }
}

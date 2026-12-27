import type { HarnessEvent } from "@/shared/harness-events";
import { HarnessError } from "./harness-errors";

export interface NativeHistoryCollector<TEvent extends HarnessEvent> {
  append(event: HarnessEvent): void;
  takeEvents(): TEvent[];
}

export class NativeSubagentHistory implements NativeHistoryCollector<HarnessEvent> {
  private readonly events: HarnessEvent[] = [];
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
      this.tools.set(
        event.toolCallId,
        previous?.timestamp ? { ...event, timestamp: previous.timestamp } : event,
      );
    } else if (event.type === "tool.complete") {
      const start = event.toolCallId ? this.tools.get(event.toolCallId) : undefined;
      if (!start) throw new HarnessError("harness_event_gap", "The native child tool has no persisted start.");
      this.events.push(start, { ...event, input: event.input ?? start.input });
      this.tools.delete(start.toolCallId!);
    } else if (event.type === "message.complete") {
      if (!event.messageId) throw new HarnessError("harness_event_gap", "The native child response has no identity.");
      this.events.push({ ...event, type: "message.start", messageId: event.messageId }, event);
    } else if (event.type === "user.message" || event.type === "reasoning.delta" || event.type === "error" || event.type === "request.error"
      || event.type === "question.asked" || event.type === "question.resolved" || event.type === "permission.asked") {
      this.events.push(event);
    }
  }

  takeEvents(): HarnessEvent[] { return this.events.splice(0); }
}

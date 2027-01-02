import type { AutomationRun } from "@/shared/automation";
import type { ConversationLogEntry } from "@/shared/conversation";
import type { StreamDeltaPosition } from "@/shared/stream-position";
import { createTimestamp } from "@/shared/events";
import { automationEventEmitter } from "./event-emitter";

export type DeterministicOutputStream = "stdout" | "stderr";

export interface DeterministicAutomationOutputDetails {
  stream: DeterministicOutputStream;
  stepKey?: string;
}

export interface DeterministicAutomationOutputOptions {
  emit?: boolean;
  userId?: string;
  eventAutomationRunId?: string;
  onAppend?: (entry: ConversationLogEntry) => StreamDeltaPosition | void;
}

export class DeterministicAutomationOutput {
  private currentRun: AutomationRun;
  private readonly emit: boolean;
  private readonly userId?: string;
  private readonly eventAutomationRunId?: string;
  private readonly onAppend?: (entry: ConversationLogEntry) => StreamDeltaPosition | void;

  constructor(run: AutomationRun, options: DeterministicAutomationOutputOptions = {}) {
    this.currentRun = run;
    this.emit = options.emit ?? true;
    this.userId = options.userId;
    this.eventAutomationRunId = options.eventAutomationRunId;
    this.onAppend = options.onAppend;
  }

  get run(): AutomationRun {
    return this.currentRun;
  }

  append(stream: DeterministicOutputStream, text: string, stepKey?: string): void {
    if (text.length === 0) {
      return;
    }

    const timestamp = createTimestamp();
    const entry: ConversationLogEntry = {
      id: crypto.randomUUID(),
      level: stream === "stderr" ? "error" : "info",
      message: text,
      details: {
        stream,
        ...(stepKey !== undefined ? { stepKey } : {}),
      } satisfies DeterministicAutomationOutputDetails,
      timestamp,
    };
    const logs = [...this.currentRun.logs, entry];
    this.currentRun = {
      ...this.currentRun,
      logs,
      updatedAt: timestamp,
    };
    const streamPosition = this.onAppend?.(entry);
    if (this.emit) {
      automationEventEmitter.emit(
        {
          type: "automation.run.log",
          automationId: this.currentRun.automationId,
          automationRunId: this.eventAutomationRunId ?? this.currentRun.id,
          log: entry,
          timestamp,
          ...(streamPosition ? { streamPosition } : {}),
        },
        this.userId ? { userId: this.userId } : undefined,
      );
    }
  }
}

/**
 * Tracks bounded native step content and tool identity, not conversation history.
 */

import type { OpenCodeEvent, SessionEventDurable } from "@opencode/client";
import type { HarnessEvent, HarnessEventPayload, HarnessEventScope } from "@/shared/harness-events";
import { HarnessError } from "../harness-errors";
import { providerFailure, providerRetryAt } from "../provider-limit";
import { isReadRecord } from "@/shared/record";
import { createLogger } from "@pablozaiden/webapp/server";
import {
  projectToolOutputImages,
  redactProviderImagePayloads,
} from "../provider-image-output";

export class OpenCodeEventTranslator {
  private readonly messages = new Map<string, Map<number, string>>();
  private readonly streamedTextParts = new Map<string, Set<number>>();
  private readonly tools = new Map<string, { name: string; input?: unknown }>();
  private lastSequence?: number;
  private readonly childInputs = new Map<string, string>();

  get sequence(): number | undefined { return this.lastSequence; }

  advanceSequence(sequence: number): void {
    if (this.lastSequence === undefined || sequence > this.lastSequence) {
      this.lastSequence = sequence;
    }
  }

  translate(event: OpenCodeEvent | SessionEventDurable, scope: HarnessEventScope): HarnessEvent[] {
    if ("durable" in event) {
      if (this.lastSequence !== undefined && event.durable.seq <= this.lastSequence) return [];
      if (this.lastSequence !== undefined && event.durable.seq !== this.lastSequence + 1) {
        throw new HarnessError("harness_event_gap", "The native session event sequence has a gap.", {
          details: { previous: this.lastSequence, next: event.durable.seq, aggregateId: event.durable.aggregateID, eventType: event.type },
        });
      }
      this.lastSequence = event.durable.seq;
    }
    const wrap = (payload: HarnessEventPayload): HarnessEvent => ({
      ...payload, scope, sourceEventId: event.id,
      ...("created" in event ? { timestamp: new Date(event.created).toISOString() } : {}),
      sourceSequence: "durable" in event ? event.durable.seq : undefined,
    });
    switch (event.type) {
      case "session.inbox.enqueued":
        if (scope.kind === "child" && event.data.item.type === "user") {
          if (this.childInputs.size >= 1000) throw new HarnessError("harness_event_gap", "Too many pending native child inputs.");
          this.childInputs.set(event.data.inboxID, event.data.item.payload.text);
        }
        return [];
      case "session.inbox.delivered": {
        const content = this.childInputs.get(event.data.inboxID);
        this.childInputs.delete(event.data.inboxID);
        return scope.kind === "child" && content !== undefined
          ? [wrap({ type: "user.message", content, messageId: event.data.inboxID })] : [];
      }
      case "session.inbox.cancelled":
        this.childInputs.delete(event.data.inboxID);
        return [];
      case "session.execution.started":
        return [wrap({ type: "session.status", sessionId: event.data.sessionID, status: "busy" })];
      case "session.execution.succeeded":
        return [wrap({ type: "prompt.complete", outcome: "completed" }), wrap({ type: "activity.changed" })];
      case "session.execution.interrupted":
        return [wrap({ type: "prompt.complete", outcome: "interrupted" }), wrap({ type: "activity.changed" })];
      case "session.execution.failed":
        return [wrap({ type: "error", ...translateOpenCodeFailure(event.data.error), message: event.data.error.message }), wrap({ type: "activity.changed" })];
      case "session.step.started":
        return this.startMessage(event.data.assistantMessageID).map(wrap);
      case "session.text.delta": {
        const events = this.startMessage(event.data.assistantMessageID).map(wrap);
        if (event.data.delta.length > 0) {
          let streamed = this.streamedTextParts.get(event.data.assistantMessageID);
          if (!streamed) {
            streamed = new Set();
            this.streamedTextParts.set(event.data.assistantMessageID, streamed);
          }
          streamed.add(event.data.ordinal);
        }
        events.push(wrap({ type: "message.delta", content: event.data.delta, messageId: event.data.assistantMessageID }));
        return events;
      }
      case "session.text.ended": {
        const events = this.startMessage(event.data.assistantMessageID).map(wrap);
        const parts = this.messages.get(event.data.assistantMessageID)!;
        parts.set(event.data.ordinal, event.data.text);
        const hadDelta = this.streamedTextParts.get(event.data.assistantMessageID)?.delete(event.data.ordinal) ?? false;
        if (hadDelta || event.data.text.length > 0) {
          events.push(wrap({
            type: "message.delta",
            content: hadDelta ? "" : event.data.text,
            messageId: event.data.assistantMessageID,
            complete: true,
          }));
        }
        return events;
      }

      case "session.step.ended": {
        const parts = this.messages.get(event.data.assistantMessageID);
        if (!parts) throw new HarnessError("harness_event_gap", "A native step completed without its observed start.");
        const content = [...parts.entries()].sort(([left], [right]) => left - right).map(([, text]) => text).join("\n");
        this.messages.delete(event.data.assistantMessageID);
        this.streamedTextParts.delete(event.data.assistantMessageID);
        return [wrap({ type: "message.complete", content, messageId: event.data.assistantMessageID })];
      }
      case "session.step.failed":
        this.messages.delete(event.data.assistantMessageID);
        this.streamedTextParts.delete(event.data.assistantMessageID);
        return [];
      case "session.reasoning.delta":
        return [wrap({ type: "reasoning.delta", content: event.data.delta,
          reasoningId: `${event.data.assistantMessageID}:${event.data.ordinal}` })];
      case "session.reasoning.ended":
        return scope.kind === "child" ? [wrap({ type: "reasoning.delta", content: event.data.text,
          reasoningId: `${event.data.assistantMessageID}:${event.data.ordinal}`, complete: true })] : [];
      case "session.tool.input.started":
        if (this.tools.size >= 1000) throw new HarnessError("harness_event_gap", "Native tool observation capacity reached.");
        this.tools.set(event.data.id, { name: event.data.name });
        return [wrap({ type: "tool.start", toolCallId: event.data.id, toolName: event.data.name, input: {} })];
      case "session.tool.called": {
        const tool = this.requireTool(event.data.id);
        tool.input = event.data.input;
        return [wrap({
          type: "tool.start", toolCallId: event.data.id,
          toolName: tool.name, input: event.data.input,
        })];
      }
      case "session.tool.success":
      case "session.tool.failed": {
        const tool = this.requireTool(event.data.id);
        this.tools.delete(event.data.id);
        const output = event.type === "session.tool.success" ? event.data.content : event.data.error;
        const projection = event.type === "session.tool.success"
          ? projectToolOutputImages(
              tool.name,
              output,
              `opencode-tool:${event.data.id}`,
              tool.input,
            )
          : undefined;
        return [wrap({
          type: "tool.complete", toolCallId: event.data.id, toolName: tool.name,
          output: projection?.output ?? redactProviderImagePayloads(output),
          ...(projection?.extras?.length ? { extras: projection.extras } : {}),
        }), ...(projection?.events ?? []).map(wrap)];
      }
      case "session.retry.scheduled":
        return [wrap({
          type: "session.status", sessionId: event.data.sessionID, status: "retry",
          attempt: event.data.attempt, message: event.data.error.message,
        })];
      default:
        return [];
    }
  }

  private startMessage(id: string): HarnessEventPayload[] {
    if (this.messages.has(id)) return [];
    if (this.messages.size >= 128) throw new HarnessError("harness_event_gap", "Native active-message observation capacity reached.");
    this.messages.set(id, new Map());
    return [{ type: "message.start", messageId: id }];
  }
  private requireTool(id: string): { name: string; input?: unknown } {
    const tool = this.tools.get(id);
    if (!tool) throw new HarnessError("harness_event_gap", "A native tool has no observed identity.");
    return tool;
  }
}

export function translateOpenCodeFailure(error: { type: string; status?: number; response?: { body: string }; retryAfterMs?: number }): {
  code: string; details: Record<string, unknown>;
} {
  let code = error.type;
  if (error.response?.body.trimStart().startsWith("{")) {
    try {
      const body: unknown = JSON.parse(error.response.body);
      const detail = isReadRecord(body) ? body["error"] : undefined;
      if (isReadRecord(detail) && typeof detail["code"] === "string") code = detail["code"];
    } catch (cause) {
      if (!(cause instanceof SyntaxError)) throw cause;
      createLogger("backends:opencode2").warn("Provider error response contains invalid JSON.");
    }
  }
  if (
    error.status === 401
    || ["authentication_error", "invalid_api_key", "unauthorized", "auth_error"].includes(code)
  ) {
    return {
      code: "harness_authentication_required",
      details: { provider: "opencode", adapter: "opencode2", nativeCode: code, status: error.status },
    };
  }
  const kind = ["insufficient_quota", "billing_error", "credit_balance_exhausted"].includes(code) ? "billing"
    : ["usage_limit_exceeded", "quota_exceeded"].includes(code) ? "quota"
      : error.status === 429 || ["rate_limit_exceeded", "rate_limit_error"].includes(code) ? "rate_limit" : undefined;
  const failure = providerFailure(kind ? {
    kind,
    retryAt: providerRetryAt(error.retryAfterMs !== undefined && error.retryAfterMs >= 0
      ? Date.now() + error.retryAfterMs : undefined),
  } : undefined);
  return { ...failure, details: { ...failure.details, nativeCode: code, status: error.status } };
}

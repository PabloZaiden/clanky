/**
 * Translates Grok Build ACP `session/update` and `_x.ai/session_notification` frames
 * into provider-neutral Clanky `HarnessEvent`s with strict principal vs. child scoping.
 */

import type { HarnessEvent, HarnessEventScope } from "@/shared/harness-events";
import type { HarnessActivity } from "@/shared/harness-control";
import { isReadRecord as isRecord } from "@/shared/record";

interface ActiveMessageState {
  messageId: string;
  content: string;
  timestamp?: string;
}

interface ActiveToolState {
  toolCallId: string;
  toolName: string;
  input: unknown;
  completed: boolean;
}

export interface TrackedSubagent {
  id: string;
  parentId?: string;
  description: string;
  status: HarnessActivity["status"];
  spawningToolCallId?: string;
  requestedModel?: string;
}

function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => extractTextContent(item))
      .filter((part) => part.length > 0)
      .join("\n");
  }
  if (!isRecord(content)) return "";
  if (typeof content["text"] === "string") return content["text"];
  if (isRecord(content["content"])) return extractTextContent(content["content"]);
  if (Array.isArray(content["content"])) return extractTextContent(content["content"]);
  return "";
}

function extractToolName(update: Record<string, unknown>, fallback?: string): string {
  const meta = isRecord(update["_meta"]) ? update["_meta"] : undefined;
  const xaiTool = meta && isRecord(meta["x.ai/tool"]) ? meta["x.ai/tool"] : undefined;
  if (xaiTool && typeof xaiTool["name"] === "string" && xaiTool["name"].trim()) {
    return xaiTool["name"].trim();
  }
  if (meta && typeof meta["toolName"] === "string" && meta["toolName"].trim()) {
    return meta["toolName"].trim();
  }
  if (typeof update["toolName"] === "string" && update["toolName"].trim()) {
    return update["toolName"].trim();
  }
  if (typeof update["name"] === "string" && update["name"].trim()) {
    return update["name"].trim();
  }
  if (typeof update["title"] === "string" && update["title"].trim()) {
    return update["title"].trim();
  }
  if (typeof update["kind"] === "string" && update["kind"].trim()) {
    return update["kind"].trim();
  }
  return fallback ?? "tool";
}

function extractToolOutput(update: Record<string, unknown>): unknown {
  if ("rawOutput" in update && update["rawOutput"] !== undefined) {
    return update["rawOutput"];
  }
  if ("output" in update && update["output"] !== undefined) {
    return update["output"];
  }
  if ("content" in update && update["content"] !== undefined) {
    const text = extractTextContent(update["content"]);
    if (text.length > 0) return text;
    return update["content"];
  }
  if (typeof update["error"] === "string") return { error: update["error"] };
  if (isRecord(update["error"])) return update["error"];
  return { status: typeof update["status"] === "string" ? update["status"] : "completed" };
}

function extractSubagentId(payload: Record<string, unknown>): string | undefined {
  for (const key of ["childSessionId", "subagentSessionId", "subagentId", "agentSessionId", "agentId", "id"]) {
    const value = payload[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

export class GrokEventTranslator {
  private readonly activeMessages = new Map<string, ActiveMessageState>();
  private readonly activeTools = new Map<string, Map<string, ActiveToolState>>();
  private readonly activeReasoningIds = new Map<string, string>();
  private readonly messageCounters = new Map<string, number>();
  private readonly reasoningCounters = new Map<string, number>();

  constructor(private readonly rootSessionId: string) {}

  getMessageCount(sessionId: string): number {
    return this.messageCounters.get(sessionId) ?? 0;
  }

  seedMessageCounter(sessionId: string, minimumCount: number): void {
    if (minimumCount <= 0) return;
    const current = this.messageCounters.get(sessionId) ?? 0;
    if (minimumCount > current) {
      this.messageCounters.set(sessionId, minimumCount);
    }
  }

  scopeFor(sessionId: string): HarnessEventScope {
    if (sessionId === this.rootSessionId) {
      return {
        kind: "principal",
        native: { adapter: "grok", conversationId: this.rootSessionId },
      };
    }
    return {
      kind: "child",
      activityId: sessionId,
      native: { adapter: "grok", conversationId: sessionId, activityId: sessionId },
    };
  }

  flushActiveMessage(sessionId: string, timestamp?: string): HarnessEvent[] {
    const active = this.activeMessages.get(sessionId);
    if (!active) return [];
    this.activeMessages.delete(sessionId);
    this.activeReasoningIds.delete(sessionId);
    return [
      {
        type: "message.complete",
        content: active.content,
        messageId: active.messageId,
        scope: this.scopeFor(sessionId),
        ...(timestamp ?? active.timestamp ? { timestamp: timestamp ?? active.timestamp } : {}),
      },
    ];
  }

  flushAll(timestamp?: string): HarnessEvent[] {
    const events: HarnessEvent[] = [];
    for (const sessionId of [...this.activeMessages.keys()]) {
      events.push(...this.flushActiveMessage(sessionId, timestamp));
    }
    return events;
  }

  translateUpdate(
    sessionId: string,
    update: Record<string, unknown>,
    options?: {
      timestamp?: string;
      sourceEventId?: string;
      sourceSequence?: number;
      emitDeltas?: boolean;
      onSubagent?: (subagent: TrackedSubagent) => HarnessActivity;
    },
  ): HarnessEvent[] {
    const kind = typeof update["sessionUpdate"] === "string"
      ? update["sessionUpdate"]
      : typeof update["type"] === "string"
        ? update["type"]
        : "";
    const timestamp = options?.timestamp ?? (typeof update["timestamp"] === "string" ? update["timestamp"] : undefined);
    const scope = this.scopeFor(sessionId);
    const emitDeltas = options?.emitDeltas ?? true;
    const envelope = {
      scope,
      ...(timestamp ? { timestamp } : {}),
      ...(options?.sourceEventId ? { sourceEventId: options.sourceEventId } : {}),
      ...(options?.sourceSequence !== undefined ? { sourceSequence: options.sourceSequence } : {}),
    };

    switch (kind) {
      case "agent_message_chunk": {
        const text = extractTextContent(update["content"] ?? update["text"]);
        if (!text) return [];
        const events: HarnessEvent[] = [];
        let active = this.activeMessages.get(sessionId);
        if (!active) {
          const nextCount = (this.messageCounters.get(sessionId) ?? 0) + 1;
          this.messageCounters.set(sessionId, nextCount);
          const explicitId = typeof update["messageId"] === "string" && update["messageId"]
            ? update["messageId"]
            : `grok-msg-${sessionId}-${nextCount}`;
          active = { messageId: explicitId, content: "", timestamp };
          this.activeMessages.set(sessionId, active);
          if (emitDeltas) {
            events.push({ ...envelope, type: "message.start", messageId: active.messageId });
          }
        }
        active.content += text;
        if (emitDeltas) {
          events.push({ ...envelope, type: "message.delta", content: text, messageId: active.messageId });
        }
        return events;
      }

      case "agent_thought_chunk": {
        const text = extractTextContent(update["content"] ?? update["text"]);
        if (!text) return [];
        let reasoningId = this.activeReasoningIds.get(sessionId);
        if (!reasoningId) {
          const nextCount = (this.reasoningCounters.get(sessionId) ?? 0) + 1;
          this.reasoningCounters.set(sessionId, nextCount);
          reasoningId = `grok-thought-${sessionId}-${nextCount}`;
          this.activeReasoningIds.set(sessionId, reasoningId);
        }
        return [{ ...envelope, type: "reasoning.delta", content: text, reasoningId }];
      }

      case "user_message_chunk": {
        const text = extractTextContent(update["content"] ?? update["text"]);
        const flushed = this.flushActiveMessage(sessionId, timestamp);
        if (!text) return flushed;
        const messageId = typeof update["messageId"] === "string" ? update["messageId"] : undefined;
        return [
          ...flushed,
          { ...envelope, type: "user.message", content: text, ...(messageId ? { messageId } : {}) },
        ];
      }

      case "tool_call":
      case "tool_call_update": {
        const events: HarnessEvent[] = [];
        // Flush any open assistant text before a new tool call starts.
        if (kind === "tool_call") {
          events.push(...this.flushActiveMessage(sessionId, timestamp));
        }
        const rawToolCallId = typeof update["toolCallId"] === "string" && update["toolCallId"]
          ? update["toolCallId"]
          : typeof update["id"] === "string" && update["id"]
            ? update["id"]
            : `grok-tool-${crypto.randomUUID()}`;
        let sessionTools = this.activeTools.get(sessionId);
        if (!sessionTools) {
          sessionTools = new Map();
          this.activeTools.set(sessionId, sessionTools);
        }
        let tracked = sessionTools.get(rawToolCallId);
        const toolName = extractToolName(update, tracked?.toolName);
        const hasInput = "rawInput" in update || "input" in update;
        const input = "rawInput" in update ? update["rawInput"] : "input" in update ? update["input"] : tracked?.input ?? {};

        if (!tracked) {
          tracked = { toolCallId: rawToolCallId, toolName, input, completed: false };
          sessionTools.set(rawToolCallId, tracked);
          events.push({
            ...envelope,
            type: "tool.start",
            toolCallId: tracked.toolCallId,
            toolName: tracked.toolName,
            input: tracked.input,
          });
        } else {
          tracked.toolName = toolName;
          if (hasInput && input !== undefined) tracked.input = input;
        }

        const status = typeof update["status"] === "string" ? update["status"].toLowerCase() : "";
        if (!tracked.completed && (status === "completed" || status === "failed" || status === "error" || status === "cancelled")) {
          tracked.completed = true;
          events.push({
            ...envelope,
            type: "tool.complete",
            toolCallId: tracked.toolCallId,
            toolName: tracked.toolName,
            input: tracked.input,
            output: extractToolOutput(update),
          });
          sessionTools.delete(rawToolCallId);
        }
        return events;
      }

      case "subagent_spawned":
      case "subagent_started": {
        const childId = extractSubagentId(update);
        if (!childId || !options?.onSubagent) return [];
        const explicitParentId = typeof update["parentSessionId"] === "string" && update["parentSessionId"].trim().length > 0
          ? update["parentSessionId"].trim()
          : undefined;
        let parentId: string | undefined;
        if (explicitParentId !== undefined) {
          parentId = explicitParentId !== this.rootSessionId && explicitParentId !== childId
            ? explicitParentId
            : undefined;
        } else if (sessionId !== this.rootSessionId && sessionId !== childId) {
          parentId = sessionId;
        }
        const description = typeof update["description"] === "string" && update["description"].trim()
          ? update["description"].trim()
          : typeof update["subagentType"] === "string" && update["subagentType"].trim()
            ? update["subagentType"].trim()
            : "Subagent";
        const activity = options.onSubagent({
          id: childId,
          parentId,
          description,
          status: "running",
          spawningToolCallId: typeof update["toolCallId"] === "string" ? update["toolCallId"]
            : typeof update["spawningToolCallId"] === "string" ? update["spawningToolCallId"] : undefined,
          requestedModel: typeof update["model"] === "string" ? update["model"] : undefined,
        });
        return [{
          type: "activity.changed",
          activity,
          scope: this.scopeFor(childId),
          ...(timestamp ? { timestamp } : {}),
        }];
      }

      case "subagent_finished":
      case "subagent_completed":
      case "subagent_failed": {
        const childId = extractSubagentId(update);
        if (!childId || !options?.onSubagent) return [];
        const flushed = this.flushActiveMessage(childId, timestamp);
        const rawStatus = typeof update["status"] === "string" ? update["status"].toLowerCase() : "";
        const failed = kind === "subagent_failed" || rawStatus === "failed" || rawStatus === "error" || Boolean(update["error"]);
        const activity = options.onSubagent({
          id: childId,
          description: typeof update["description"] === "string" && update["description"].trim()
            ? update["description"].trim()
            : typeof update["subagentType"] === "string" && update["subagentType"].trim()
              ? update["subagentType"].trim()
              : "Subagent",
          status: failed ? "failed" : "idle",
        });
        return [
          ...flushed,
          {
            type: "activity.changed",
            activity,
            scope: this.scopeFor(childId),
            ...(timestamp ? { timestamp } : {}),
          },
        ];
      }

      case "turn_started": {
        if (sessionId !== this.rootSessionId) return [];
        return [{
          ...envelope,
          type: "session.status",
          sessionId: this.rootSessionId,
          status: "busy",
        }];
      }

      case "turn_completed":
      case "turn_finished": {
        if (sessionId !== this.rootSessionId) return [];
        const flushed = this.flushActiveMessage(sessionId, timestamp);
        return [
          ...flushed,
          { ...envelope, type: "prompt.complete", outcome: "completed" },
          {
            ...envelope,
            type: "session.status",
            sessionId: this.rootSessionId,
            status: "idle",
          },
        ];
      }

      default:
        return [];
    }
  }
}

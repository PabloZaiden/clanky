/**
 * Provider-neutral execution events, separate from scheduled Clanky Automation events.
 */
import type { MessageAttachment } from "@/shared/message-attachments";
import type { ToolCallExtra } from "@/shared/tool-call";
import type { HarnessActivity } from "./harness-control";

export const HARNESS_ADAPTER_IDS = ["copilot", "codex", "opencode2", "claude", "grok"] as const;
export type HarnessAdapter = typeof HARNESS_ADAPTER_IDS[number];

export interface HarnessNativeReferences {
  adapter: HarnessAdapter;
  conversationId?: string;
  turnId?: string;
  messageId?: string;
  activityId?: string;
  toolCallId?: string;
  commandId?: string;
}

export type HarnessEventScope<Native = HarnessNativeReferences> =
  | { kind: "principal"; native?: Native }
  | { kind: "child"; activityId: string; native?: Native }
  | { kind: "unknown"; native?: Native };

export interface ProviderImageFileReference {
  path: string;
  attachment: Omit<MessageAttachment, "data">;
}

export interface QuestionOption {
  label: string;
  description: string;
}

export interface QuestionInfo {
  question: string;
  header: string;
  options: QuestionOption[];
  multiple?: boolean;
  custom?: boolean;
  valueType?: "string" | "number" | "integer";
  minimum?: number;
  maximum?: number;
  required?: boolean;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
}

export type HarnessEventPayload =
  | { type: "activity.changed"; activity?: HarnessActivity }
  | { type: "user.message"; content: string; messageId?: string }
  | { type: "message.start"; messageId: string }
  | { type: "message.delta"; content: string; messageId?: string; complete?: boolean }
  | {
      type: "message.complete";
      content: string;
      messageId?: string;
      attachments?: MessageAttachment[];
      providerImageFile?: ProviderImageFileReference;
    }
  | { type: "reasoning.delta"; content: string; reasoningId?: string; complete?: boolean }
  | { type: "tool.start"; toolCallId?: string; toolName: string; input: unknown }
  | { type: "tool.complete"; toolCallId?: string; toolName: string; input?: unknown; output: unknown; extras?: ToolCallExtra[] }
  | { type: "request.error"; message: string; code: string; details?: Readonly<Record<string, unknown>> }
  | { type: "error"; message: string; code?: string; details?: Readonly<Record<string, unknown>> }
  | { type: "permission.asked"; requestId: string; sessionId: string; permission: string; patterns: string[] }
  | { type: "question.asked"; requestId: string; sessionId: string; questions: QuestionInfo[]; blocking?: boolean; responseMode?: "callback" | "message"; secretIdentifier?: string }
  | { type: "question.resolved"; requestId: string; outcome: "answered" | "cancelled" | "expired" }
  | { type: "prompt.complete"; outcome: "completed" | "interrupted" }
  | {
      type: "session.status";
      sessionId: string;
      status: "idle" | "busy" | "retry";
      attempt?: number;
      message?: string;
      stopReason?: string;
    };

/** Message completion and prompt completion do not imply descendant cleanup. */
export type HarnessEvent = HarnessEventPayload & {
  scope: HarnessEventScope;
  timestamp?: string;
  sourceEventId?: string;
  sourceSequence?: number;
  delivery?: { executionId: string; sequence: number; offset?: number };
};

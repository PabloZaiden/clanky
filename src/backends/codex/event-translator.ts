/**
 * Normalizes attributed native items without conflating messages and turns.
 */

import type { HarnessEvent, HarnessEventPayload, HarnessEventScope } from "@/shared/harness-events";
import type { CodexNotification } from "./protocol";
import type { ThreadItem } from "./generated/v2/ThreadItem";
import { HarnessError } from "../harness-errors";
import { providerFailure } from "../provider-limit";
import type { TurnError } from "./generated/v2/TurnError";
import { formatHarnessQuestions } from "@/shared/harness-questions";
import { SECRET_TOOL_NAME } from "@/shared/harness-secrets";
import {
  projectProviderImageOutput,
  projectToolOutputImages,
  redactProviderImagePayloads,
} from "../provider-image-output";

type AgentMessage = Extract<ThreadItem, { type: "agentMessage" }>;

function asyncQuestionContent(item: AgentMessage): string {
  const questions = item.questions?.map(({ title }) => ({ question: title, header: "", options: [] })) ?? [];
  const formatted = formatHarnessQuestions(questions);
  const text = item.text.trim();
  if (text === formatted || text.endsWith(`\n${formatted}`)) return text;
  // Codex can include a structured title verbatim as the last sentence of its message.
  const titles = questions.map(({ question }) => question.trim()).filter(Boolean);
  let context = text;
  for (;;) {
    const title = titles.find((candidate) => {
      if (!context.endsWith(candidate)) return false;
      const before = context.slice(0, -candidate.length);
      return !before || /\n[ \t]*$|[.!?:][ \t]+$/.test(before);
    });
    if (!title) break;
    context = context.slice(0, -title.length).trimEnd();
  }
  return formatHarnessQuestions(questions, context);
}

export class CodexEventTranslator {
  private readonly messages = new Set<string>();
  private failedTurnId?: string;

  constructor(private readonly options: { includeProviderImageFileReference?: boolean } = {}) {}

  translateHistoryItem(item: ThreadItem, scope: HarnessEventScope): HarnessEvent[] {
    return [...this.translateItem(item, false, scope), ...this.translateItem(item, true, scope)]
      .map((payload) => ({ ...payload, scope }));
  }

  translate(event: CodexNotification, scope: HarnessEventScope): HarnessEvent[] {
    const nativeTime = event.method === "item/started" ? event.params.startedAtMs
      : event.method === "item/completed" ? event.params.completedAtMs : undefined;
    const wrap = (payload: HarnessEventPayload): HarnessEvent => ({
      ...payload, scope,
      ...(nativeTime !== undefined ? { timestamp: new Date(nativeTime).toISOString() } : {}),
    });
    switch (event.method) {
      case "turn/started":
        this.failedTurnId = undefined;
        return [wrap({ type: "session.status", sessionId: event.params.threadId, status: "busy" })];
      case "turn/completed":
        if (event.params.turn.status === "failed") {
          if (this.failedTurnId === event.params.turn.id) return [wrap({ type: "activity.changed" })];
          this.failedTurnId = event.params.turn.id;
          return [wrap({
            type: "error", ...codexFailure(event.params.turn.error),
            message: event.params.turn.error?.message ?? "The native Codex turn failed.",
          }), wrap({ type: "activity.changed" })];
        }
        return [wrap({
          type: "prompt.complete",
          outcome: event.params.turn.status === "interrupted" ? "interrupted" : "completed",
        }), wrap({ type: "activity.changed" })];
      case "thread/status/changed":
        return [wrap({ type: "activity.changed" })];
      case "item/agentMessage/delta":
        return [
          ...this.startMessage(event.params.itemId).map(wrap),
          wrap({ type: "message.delta", content: event.params.delta, messageId: event.params.itemId }),
        ];
      case "item/reasoning/textDelta":
      case "item/reasoning/summaryTextDelta":
        return [wrap({ type: "reasoning.delta", content: event.params.delta, reasoningId: event.params.itemId })];
      case "item/started":
        return this.translateItem(event.params.item, false, scope).map(wrap);
      case "item/completed":
        return [
          ...this.translateItem(event.params.item, true, scope),
          ...(event.params.item.type === "agentMessage" && event.params.item.delivery === "async" && event.params.item.questions?.length ? [{
            type: "question.asked" as const,
            requestId: `async:${event.params.threadId}:${event.params.item.id}`,
            sessionId: event.params.threadId, blocking: false, responseMode: "message" as const,
            questions: event.params.item.questions.map((question) => ({
              question: question.title, header: "", custom: true,
              options: (question.options ?? []).map((label) => ({ label, description: "" })),
            })),
          }] : []),
        ].map((payload) => payload.type === "question.asked"
          ? {
              ...payload,
              scope: {
                ...scope,
                native: { adapter: "codex", ...scope.native, messageId: event.params.item.id },
              },
            }
          : wrap(payload));
      case "item/commandExecution/outputDelta":
        return [wrap({ type: "activity.changed" })];
      case "error":
        if (event.params.willRetry || this.failedTurnId === event.params.turnId) return [];
        this.failedTurnId = event.params.turnId;
        return [wrap({
          type: "error", ...codexFailure(event.params.error), message: event.params.error.message,
        })];
      default:
        return [];
    }

    function codexFailure(error: TurnError | null | undefined): { code: string; details: Record<string, unknown> } {
      const info = error?.codexErrorInfo;
      const nativeDetails = info && typeof info === "object" ? Object.values(info)[0] : undefined;
      const status = nativeDetails && "httpStatusCode" in nativeDetails ? nativeDetails.httpStatusCode : undefined;
      const nativeCode = typeof info === "string" ? info : info ? Object.keys(info)[0] : undefined;
      if (info === "unauthorized" || status === 401) {
        return {
          code: "harness_authentication_required",
          details: { provider: "codex", adapter: "codex", nativeCode, status },
        };
      }
      const failure = providerFailure(info === "usageLimitExceeded" || info === "sessionBudgetExceeded" ? { kind: "quota" }
        : info === "rateLimitExceeded" ? { kind: "rate_limit" } : undefined);
      return { ...failure, details: {
        ...failure.details, nativeCode,
        status,
      } };
    }
  }

  private startMessage(id: string): HarnessEventPayload[] {
    if (this.messages.has(id)) return [];
    if (this.messages.size >= 1000) throw new HarnessError("harness_event_gap", "The native active-message limit was exceeded.");
    this.messages.add(id);
    return [{ type: "message.start", messageId: id }];
  }

  private translateItem(item: ThreadItem, completed: boolean, scope: HarnessEventScope): HarnessEventPayload[] {
    if (item.type === "reasoning") return completed && scope.kind === "child" ? [{
      type: "reasoning.delta", content: [...item.summary, ...item.content].join("\n"),
      reasoningId: item.id, complete: true,
    }] : [];
    if (item.type === "imageGeneration") {
      if (completed && item.status === "completed" && item.failure === null) {
        const projection = projectProviderImageOutput(
          item,
          `codex-image:${item.id}`,
        );
        const savedPath = item.savedPath;
        if (
          !this.options.includeProviderImageFileReference
          || typeof savedPath !== "string"
          || savedPath.length === 0
          || savedPath.length > 16_384
        ) {
          return projection.events;
        }
        return projection.events.map((event) => {
          if (event.type !== "message.complete" || event.attachments?.length !== 1) {
            return event;
          }
          const { data: _data, ...attachment } = event.attachments[0]!;
          return {
            ...event,
            providerImageFile: { path: savedPath, attachment },
          };
        });
      }
      return [];
    }
    if (item.type === "agentMessage") {
      const events = this.startMessage(item.id);
      if (completed) {
        events.push({
          type: "message.complete",
          messageId: item.id,
          content: item.delivery === "async" && item.questions?.length
            ? asyncQuestionContent(item)
            : item.text,
        });
        this.messages.delete(item.id);
      }
      return events;
    }
    if (item.type === "userMessage") return completed ? [{
      type: "user.message",
      messageId: item.id,
      content: item.content.filter((part) => part.type === "text").map((part) => part.text).join("\n"),
    }] : [];
    if (item.type === "dynamicToolCall" && item.namespace === null && item.tool === SECRET_TOOL_NAME) return [];
    const toolName = item.type === "commandExecution" ? "bash"
      : item.type === "fileChange" ? "apply_patch"
        : item.type === "mcpToolCall" ? `${item.server}/${item.tool}`
          : item.type === "dynamicToolCall" ? item.tool
            : item.type === "collabAgentToolCall" ? item.tool
              : item.type === "webSearch" ? "web_search"
                : item.type === "imageView" ? "view_image" : undefined;
    if (!toolName) return [];
    if (!completed) {
      return [{ type: "tool.start", toolCallId: item.id, toolName, input: item }];
    }

    const status = "status" in item ? item.status : undefined;
    const failed = typeof status === "string"
      && ["failed", "cancelled", "canceled", "error"].includes(status);
    const projection = failed
      ? undefined
      : projectToolOutputImages(
          toolName,
          item,
          `codex-tool:${item.id}`,
          item,
        );
    return [
      {
        type: "tool.complete",
        toolCallId: item.id,
        toolName,
        output: item.type === "imageView" ? null : (projection?.output ?? redactProviderImagePayloads(item)),
        ...(projection?.extras?.length ? { extras: projection.extras } : {}),
      },
      ...(projection?.events ?? []),
    ];
  }
}

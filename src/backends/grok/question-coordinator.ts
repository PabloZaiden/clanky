/**
 * Coordinates reverse `_x.ai/ask_user_question` requests from Grok Build with Clanky's
 * interactive question flow and unattended suppression policy.
 */

import { z } from "zod";
import type { HarnessEventScope, QuestionInfo } from "@/shared/harness-events";
import type { HarnessEventHub } from "../harness-event-hub";
import { HarnessError } from "../harness-errors";

const GrokAskUserQuestionSchema = z.object({
  sessionId: z.string().min(1),
  questions: z.array(z.object({
    question: z.string(),
    header: z.string().optional(),
    options: z.array(z.object({
      label: z.string(),
      description: z.string().optional(),
    })).optional(),
    multiSelect: z.boolean().optional(),
  })).min(1),
});

interface PendingGrokQuestion {
  rootSessionId: string;
  scope: HarnessEventScope;
  questionTexts: string[];
  deferred: ReturnType<typeof Promise.withResolvers<Record<string, unknown>>>;
}

export class GrokQuestionCoordinator {
  private readonly pending = new Map<string, PendingGrokQuestion>();

  constructor(private readonly events: HarnessEventHub) {}

  async ask(
    rawParams: unknown,
    resolveRoot: (nativeSessionId: string) => {
      rootSessionId: string;
      scope: HarnessEventScope;
      interactive: boolean;
    } | null,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const parsed = GrokAskUserQuestionSchema.safeParse(rawParams);
    if (!parsed.success) {
      return { outcome: "cancelled" };
    }
    const target = resolveRoot(parsed.data.sessionId);
    if (!target || !target.interactive) {
      return { outcome: "cancelled" };
    }

    if (this.pending.size >= 64) {
      throw new HarnessError("harness_input_capacity", "Too many questions are awaiting input.");
    }

    const requestId = crypto.randomUUID();
    const questions: QuestionInfo[] = parsed.data.questions.map((entry, index) => ({
      question: entry.question,
      header: entry.header?.trim() || `Question ${index + 1}`,
      options: (entry.options ?? []).map((opt) => ({
        label: opt.label,
        description: opt.description ?? "",
      })),
      multiple: entry.multiSelect === true,
      custom: true,
    }));

    const deferred = Promise.withResolvers<Record<string, unknown>>();
    const pending: PendingGrokQuestion = {
      rootSessionId: target.rootSessionId,
      scope: target.scope,
      questionTexts: parsed.data.questions.map((q) => q.question),
      deferred,
    };
    this.pending.set(requestId, pending);

    const onAbort = (): void => {
      if (!this.pending.delete(requestId)) return;
      this.events.publish(target.rootSessionId, {
        type: "question.resolved",
        requestId,
        outcome: "cancelled",
        scope: target.scope,
      });
      deferred.resolve({ outcome: "cancelled" });
    };
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      signal.throwIfAborted();
      this.events.publish(target.rootSessionId, {
        type: "question.asked",
        requestId,
        sessionId: target.rootSessionId,
        questions,
        blocking: true,
        responseMode: "callback",
        scope: target.scope,
      });
      return await deferred.promise;
    } finally {
      signal.removeEventListener("abort", onAbort);
      this.pending.delete(requestId);
    }
  }

  reply(requestId: string, answers: string[][]): void {
    const entry = this.pending.get(requestId);
    if (!entry) {
      throw new HarnessError("harness_question_closed", "The question is no longer awaiting an answer.");
    }
    this.pending.delete(requestId);
    const mapped: Record<string, string[]> = {};
    entry.questionTexts.forEach((questionText, index) => {
      const selected = (answers[index] ?? [])
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
      if (selected.length > 0) {
        mapped[questionText] = selected;
      }
    });
    const accepted = Object.keys(mapped).length > 0;
    this.events.publish(entry.rootSessionId, {
      type: "question.resolved",
      requestId,
      outcome: accepted ? "answered" : "cancelled",
      scope: entry.scope,
    });
    entry.deferred.resolve(accepted ? { outcome: "accepted", answers: mapped } : { outcome: "cancelled" });
  }

  cancelForSession(rootSessionId: string): void {
    for (const [requestId, entry] of [...this.pending.entries()]) {
      if (entry.rootSessionId !== rootSessionId) continue;
      this.pending.delete(requestId);
      this.events.publish(rootSessionId, {
        type: "question.resolved",
        requestId,
        outcome: "cancelled",
        scope: entry.scope,
      });
      entry.deferred.resolve({ outcome: "cancelled" });
    }
  }

  cancelAll(): void {
    for (const [requestId, entry] of [...this.pending.entries()]) {
      this.pending.delete(requestId);
      this.events.publish(entry.rootSessionId, {
        type: "question.resolved",
        requestId,
        outcome: "cancelled",
        scope: entry.scope,
      });
      entry.deferred.resolve({ outcome: "cancelled" });
    }
  }
}

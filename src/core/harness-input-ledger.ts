/**
 * Retains unresolved admissions; only settled receipts may be evicted.
 */

import type { ChatState, QueuedChatMessage } from "@/shared/chat";
import type { HarnessInputReceipt } from "@/shared/harness-control";
import { isQuestionOpen, type HarnessQuestionRequest } from "@/shared/harness-questions";
import { HarnessError } from "../backends/harness-errors";
import { DomainError } from "../domain/domain-error";

export function isHarnessInputValidationError(error: unknown): error is DomainError {
  return error instanceof DomainError
    && (error.code === "harness_unsupported_feature" || error.code === "harness_invalid_model_option"
      || error.code === "harness_model_not_available");
}

export function retainHarnessInputReceipt(receipts: readonly HarnessInputReceipt[], receipt: HarnessInputReceipt): HarnessInputReceipt[] {
  const previous = receipts.filter((entry) => entry.admission.inputId !== receipt.admission.inputId);
  const unresolved = previous.filter((entry) => entry.admission.status === "unknown");
  const settled = previous.filter((entry) => entry.admission.status !== "unknown").slice(-199);
  if (unresolved.length >= 800) throw new HarnessError("harness_input_capacity", "Unresolved input admission capacity reached.");
  return [...unresolved, ...settled, receipt];
}

function collectActionableInputIds(
  queuedMessages: readonly QueuedChatMessage[] | undefined,
  questions: readonly HarnessQuestionRequest[] | undefined,
): Set<string> {
  const actionable = new Set<string>();
  for (const message of queuedMessages ?? []) actionable.add(message.id);
  for (const question of questions ?? []) {
    if (isQuestionOpen(question) && question.transcript?.answerMessageId) {
      actionable.add(question.transcript.answerMessageId);
    }
  }
  return actionable;
}

export function clearAdmittedAndOrphanedUnknownReceipts(
  receipts: readonly HarnessInputReceipt[] | undefined,
  options: {
    admittedInputIds: readonly string[];
    queuedMessages?: readonly QueuedChatMessage[];
    questions?: readonly HarnessQuestionRequest[];
  },
): HarnessInputReceipt[] | undefined {
  if (!receipts) return undefined;
  const admitted = new Set(options.admittedInputIds);
  const actionable = collectActionableInputIds(options.queuedMessages, options.questions);
  return receipts.filter((receipt) => {
    const inputId = receipt.admission.inputId;
    if (admitted.has(inputId)) return false;
    if (receipt.admission.status === "unknown" && !actionable.has(inputId)) return false;
    return true;
  });
}

export function pruneSupersededOrphanedInputReceipts(
  state: Pick<ChatState, "messages" | "queuedMessages" | "harness">,
): { inputs: HarnessInputReceipt[] | undefined; removed: boolean } {
  const receipts = state.harness?.inputs;
  if (!receipts?.length) return { inputs: receipts, removed: false };
  let latestProgressMs = Number.NEGATIVE_INFINITY;
  for (const receipt of receipts) {
    if (receipt.admission.status === "delivered") {
      const timestamp = Date.parse(receipt.submittedAt);
      if (Number.isFinite(timestamp) && timestamp > latestProgressMs) latestProgressMs = timestamp;
    }
  }
  for (const message of state.messages) {
    if (message.role === "assistant") {
      const timestamp = Date.parse(message.timestamp);
      if (Number.isFinite(timestamp) && timestamp > latestProgressMs) latestProgressMs = timestamp;
    }
  }
  if (!Number.isFinite(latestProgressMs)) return { inputs: receipts, removed: false };
  const actionable = collectActionableInputIds(state.queuedMessages, state.harness?.questions);
  const filtered = receipts.filter((receipt) => {
    if (receipt.admission.status !== "unknown" || actionable.has(receipt.admission.inputId)) return true;
    const submittedMs = Date.parse(receipt.submittedAt);
    return !Number.isFinite(submittedMs) || submittedMs >= latestProgressMs;
  });
  return filtered.length === receipts.length
    ? { inputs: receipts, removed: false }
    : { inputs: filtered, removed: true };
}

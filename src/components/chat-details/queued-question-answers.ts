import type { Chat, QueuedChatMessage } from "@/shared";
import { isQueuedMessageEligibleForQuestionAnswer } from "@/shared/harness-questions";
import { apiRequest } from "../../lib/api-client";
import { getClankyClientId } from "../../lib/clanky-client-id";
import {
  answerDraftId,
  createConversationComposerDraftPersistence,
} from "../../lib/conversation-composer-drafts";
import type { HarnessInputReconciliationStatus } from "../harness-input-reconciliation";
import type { EligibleQueuedQuestionMessage } from "./types";

export function getVisibleQueuedMessages(
  messages: readonly QueuedChatMessage[],
  harness: Chat["state"]["harness"],
  reconciliationStatuses?: ReadonlyMap<string, HarnessInputReconciliationStatus>,
): QueuedChatMessage[] {
  return messages.filter((message) => {
    const admission = reconciliationStatuses?.get(message.id)?.admission
      ?? harness?.inputs?.find((input) => input.admission.inputId === message.id)?.admission;
    return admission?.status !== "accepted" && admission?.status !== "delivered";
  });
}

export function getEligibleQueuedQuestionMessages({
  messages,
  harness,
  reconciliationStatuses,
  transcriptMessageIds,
  planningKickoffMessageId,
}: {
  messages: readonly QueuedChatMessage[];
  harness: Chat["state"]["harness"];
  reconciliationStatuses: ReadonlyMap<string, HarnessInputReconciliationStatus>;
  transcriptMessageIds?: ReadonlySet<string>;
  planningKickoffMessageId?: string;
}): EligibleQueuedQuestionMessage[] {
  const visible = getVisibleQueuedMessages(messages, harness, reconciliationStatuses);
  const eligible: EligibleQueuedQuestionMessage[] = [];
  for (const [index, message] of visible.entries()) {
    const receipt = harness?.inputs?.find((input) => input.admission.inputId === message.id);
    const effectiveAdmission = reconciliationStatuses.get(message.id)?.admission ?? receipt?.admission;
    const claimed = effectiveAdmission !== undefined && effectiveAdmission.status !== "rejected";
    const isInTranscript = Boolean(
      message.transcriptMessage && transcriptMessageIds?.has(message.transcriptMessage.id),
    );
    const isPlanningKickoff = Boolean(
      planningKickoffMessageId
      && (
        planningKickoffMessageId === message.id
        || planningKickoffMessageId === message.transcriptMessage?.id
      ),
    );
    if (isQueuedMessageEligibleForQuestionAnswer(message, { claimed, isInTranscript, isPlanningKickoff })) {
      eligible.push({ message, queueNumber: index + 1 });
    }
  }
  return eligible;
}

export async function submitQueuedMessageAsQuestionAnswer({
  chatId,
  requestId,
  queuedMessage,
  signal,
}: {
  chatId: string;
  requestId: string;
  queuedMessage: QueuedChatMessage;
  signal?: AbortSignal;
}): Promise<Chat> {
  const answers = [queuedMessage.content.trim() ? [queuedMessage.content] : []];
  const attachments = [queuedMessage.attachments ?? []];
  const { chat } = await apiRequest<{ chat: Chat }>(
    `/api/chats/${encodeURIComponent(chatId)}/questions/${encodeURIComponent(requestId)}`,
    {
      method: "POST",
      body: JSON.stringify({
        answers,
        attachments,
        consumedQueuedMessageIds: [queuedMessage.id],
        clientId: getClankyClientId(),
      }),
      headers: { "content-type": "application/json" },
      signal,
      action: "Answer chat question",
    },
  );
  createConversationComposerDraftPersistence(answerDraftId(chatId, requestId, 0)).clear();
  return chat;
}

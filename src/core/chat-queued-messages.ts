import type { Chat, QueuedChatMessage } from "@/shared/chat";
import {
  getMessageAttachmentByteLength,
  MESSAGE_ATTACHMENT_MAX_TURN_BYTES,
  MESSAGE_ATTACHMENT_MAX_TURN_MIB,
  type MessageAttachment,
} from "@/shared/message-attachments";
import { DomainError } from "../domain/domain-error";

export function chatAttachmentBudgetError(actualBytes: number): DomainError {
  return new DomainError(
    "chat_attachment_budget_exceeded",
    `Attachments in a chat turn cannot exceed ${MESSAGE_ATTACHMENT_MAX_TURN_MIB} MiB.`,
    { details: { actualBytes, maximumBytes: MESSAGE_ATTACHMENT_MAX_TURN_BYTES } },
  );
}

export interface SelectedQueuedMessageBatch {
  blockedIds: ReadonlySet<string>;
  entries: QueuedChatMessage[];
  message: string;
  attachments: MessageAttachment[];
  attachmentBytes: number;
  emptyEntryIds: string[];
}

export function selectQueuedMessageBatch(chat: Chat): SelectedQueuedMessageBatch {
  const blockedIds = new Set(
    (chat.state.harness?.inputs ?? [])
      .filter((receipt) => receipt.admission.status !== "rejected")
      .map((receipt) => receipt.admission.inputId),
  );
  const available = (chat.state.queuedMessages ?? []).filter((entry) => !blockedIds.has(entry.id));
  const first = available[0];
  if (!first) {
    return {
      blockedIds,
      entries: [],
      message: "",
      attachments: [],
      attachmentBytes: 0,
      emptyEntryIds: [],
    };
  }

  let entries: QueuedChatMessage[];
  if (first.transcriptMessage) {
    entries = [first];
  } else {
    entries = [];
    let batchBytes = 0;
    for (const entry of available) {
      if (entries.length > 0 && (entry.transcriptMessage || entry.clientId !== first.clientId)) {
        break;
      }
      const entryBytes = getMessageAttachmentByteLength(entry.attachments ?? []);
      if (entries.length > 0 && batchBytes + entryBytes > MESSAGE_ATTACHMENT_MAX_TURN_BYTES) {
        break;
      }
      entries.push(entry);
      batchBytes += entryBytes;
    }
  }

  const message = entries
    .map((entry) => entry.content.trim())
    .filter((content) => content.length > 0)
    .join("\n");
  const attachments = entries.flatMap((entry) => entry.attachments ?? []);
  const attachmentBytes = getMessageAttachmentByteLength(attachments);
  const emptyEntryIds = !message && attachments.length === 0
    ? entries.map((entry) => entry.id)
    : [];

  return {
    blockedIds,
    entries: emptyEntryIds.length > 0 ? [] : entries,
    message,
    attachments,
    attachmentBytes,
    emptyEntryIds,
  };
}

export function prependQueuedMessages(
  existing: readonly QueuedChatMessage[] | undefined,
  requeue: readonly QueuedChatMessage[] | undefined,
): QueuedChatMessage[] | undefined {
  if (!requeue?.length) {
    return existing ? [...existing] : existing;
  }
  const seen = new Set<string>();
  const uniqueRequeue: QueuedChatMessage[] = [];
  for (const entry of requeue) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    uniqueRequeue.push(entry);
  }
  const remaining = (existing ?? []).filter((entry) => !seen.has(entry.id));
  return [...uniqueRequeue, ...remaining];
}

import type { Chat, QueuedChatMessage } from "@/shared/chat";
import {
  getMessageAttachmentByteLength,
  type MessageAttachment,
} from "@/shared/message-attachments";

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
    for (const entry of available) {
      if (entries.length > 0 && (entry.transcriptMessage || entry.clientId !== first.clientId)) {
        break;
      }
      entries.push(entry);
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

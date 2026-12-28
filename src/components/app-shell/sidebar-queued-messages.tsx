import type { Chat } from "@/shared/chat";
import { getVisibleQueuedMessages } from "../chat-details/queued-question-answers";
import { QueuedMessagesIcon } from "../common/Icons";

export function SidebarQueuedMessagesBadge({ chat }: { chat: Chat }) {
  if (chat.state.status !== "streaming") return null;
  const count = getVisibleQueuedMessages(chat.state.queuedMessages ?? [], chat.state.harness).length;
  if (count === 0) return null;
  const label = count === 1 ? "1 queued message" : `${count} queued messages`;
  return (
    <span
      className="inline-flex shrink-0 items-center gap-0.5 font-semibold text-blue-700 dark:text-blue-300"
      role="img"
      aria-label={label}
      title={label}
    >
      <QueuedMessagesIcon size="h-3 w-3" />
      <span aria-hidden="true" className="text-xs leading-4 tabular-nums">{count}</span>
    </span>
  );
}

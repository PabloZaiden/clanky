import { isDraftQueuedMessage, type Chat } from "@/shared/chat";
import { getVisibleQueuedMessages } from "../chat-details/queued-question-answers";
import { StateText } from "../common";
import { QueuedMessagesIcon } from "../common/Icons";

export function getSidebarQueuedMessageCount(chat: Chat): number {
  if (chat.state.status !== "streaming") return 0;
  return getVisibleQueuedMessages(chat.state.queuedMessages ?? [], chat.state.harness)
    .filter((message) => !isDraftQueuedMessage(message))
    .length;
}

export function SidebarQueuedMessagesBadge({ chat }: { chat: Chat }) {
  const count = getSidebarQueuedMessageCount(chat);
  if (count === 0) return null;
  const label = count === 1 ? "1 queued message" : `${count} queued messages`;
  return (
    <span
      className="clanky-badge-enter inline-flex shrink-0 items-center gap-0.5 font-semibold text-blue-800 dark:text-blue-300"
      role="img"
      aria-label={label}
      title={label}
    >
      <QueuedMessagesIcon size="h-3 w-3" />
      <StateText aria-hidden="true" className="text-[0.6875rem] leading-[1.35] tabular-nums">{String(count)}</StateText>
    </span>
  );
}

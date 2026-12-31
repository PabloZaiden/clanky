import type { Chat } from "@/shared";
import { formatSidebarRelativeTime } from "../../utils";
import {
  Button,
  ChatIcon,
  StatusBadge,
  TrashIcon,
  getChatStatusBadgeVariant,
  getChatStatusLabel,
} from "../common";
import { ActionIcon } from "../common/Icons";

export function SideChatDirectory({
  sideChats,
  loading,
  activeSideChatId,
  canCreate,
  readOnly = false,
  deletingSideChatId,
  onSelectSideChat,
  onStartNewSideChat,
  onRequestDeleteSideChat,
}: {
  sideChats: readonly Chat[];
  loading: boolean;
  activeSideChatId: string | null;
  canCreate: boolean;
  readOnly?: boolean;
  deletingSideChatId: string | null;
  onSelectSideChat: (sideChatId: string) => void;
  onStartNewSideChat: () => void;
  onRequestDeleteSideChat: (sideChat: Chat) => void;
}) {
  return (
    <div className="dark-scrollbar flex h-full min-h-0 flex-col gap-3 overflow-y-auto" data-clanky-side-chat-directory>
      <div className="flex shrink-0 items-center justify-between gap-2">
        <span className="text-xs font-medium uppercase tracking-wide text-[var(--wapp-muted)]">
          {sideChats.length === 0 ? "Side chats" : `${sideChats.length} side ${sideChats.length === 1 ? "chat" : "chats"}`}
        </span>
        {!readOnly && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-clanky-new-side-chat
            disabled={!canCreate}
            aria-label="New side chat"
            title={canCreate ? "New side chat" : "Send a message in this chat first"}
            onClick={onStartNewSideChat}
          >
            +
          </Button>
        )}
      </div>

      {loading && sideChats.length === 0 ? (
        <div className="py-6 text-center text-sm text-[var(--wapp-muted)]">
          Loading…
        </div>
      ) : sideChats.length === 0 ? (
        <div className="rounded-lg border border-dashed border-[var(--wapp-border)] px-4 py-8 text-center text-sm text-[var(--wapp-muted)]">
          No side chats yet
        </div>
      ) : (
        <ul className="flex flex-col divide-y divide-[var(--wapp-border-soft)] rounded-lg border border-[var(--wapp-border-soft)]">
          {sideChats.map((sideChat) => {
            const id = sideChat.config.id;
            const isSelected = activeSideChatId === id;
            const isDeleting = deletingSideChatId === id;
            const status = sideChat.state.status;
            const timestamp = sideChat.config.updatedAt;
            return (
              <li
                key={id}
                className={`flex items-center gap-1.5 px-2.5 py-2 ${isSelected ? "bg-[var(--wapp-surface-pill)]" : ""}`}
                data-clanky-side-chat-item={id}
              >
                <button
                  type="button"
                  onClick={() => onSelectSideChat(id)}
                  className="flex min-w-0 flex-1 items-center gap-2.5 rounded-md px-1 py-1 text-left hover:bg-[var(--wapp-surface-pill)]"
                >
                  <ChatIcon size="size-4" className="shrink-0 text-[var(--wapp-primary)]" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-[var(--wapp-text)]">
                      {sideChat.config.name}
                    </span>
                    <span className="mt-0.5 block truncate text-xs text-[var(--wapp-muted)]">
                      <time dateTime={timestamp} title={new Date(timestamp).toLocaleString()}>
                        {formatSidebarRelativeTime(timestamp)}
                      </time>
                    </span>
                  </span>
                  <StatusBadge size="sm" variant={getChatStatusBadgeVariant(status)}>
                    {getChatStatusLabel(sideChat.state)}
                  </StatusBadge>
                  <ActionIcon name="next" size="size-4" className="shrink-0 text-[var(--wapp-muted)]" />
                </button>
                {!readOnly && (
                  <button
                    type="button"
                    aria-label={`Delete ${sideChat.config.name}`}
                    title="Delete side chat"
                    data-clanky-delete-side-chat={id}
                    disabled={isDeleting}
                    onClick={() => onRequestDeleteSideChat(sideChat)}
                    className="shrink-0 rounded-lg p-1.5 text-[var(--wapp-muted)] hover:bg-[var(--wapp-surface-pill)] hover:text-red-600 disabled:opacity-50 dark:hover:text-red-400"
                  >
                    <TrashIcon size="h-4 w-4" />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

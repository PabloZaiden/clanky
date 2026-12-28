import { useSyncExternalStore, type ReactNode } from "react";
import {
  Badge,
  formatStatusLabel,
  SidebarItemContent,
  type SidebarNode,
} from "@pablozaiden/webapp/web";
import type { Chat, Workspace } from "@/shared";
import { decodeCollaborationResourceReference } from "@/shared/collaboration-reference";
import { formatSidebarRelativeTime } from "../../utils";
import { ProviderIcon, WorkspaceIdentity } from "../common";
import { SidebarPullRequestBadge } from "./sidebar-pull-requests";
import { getSidebarQueuedMessageCount, SidebarQueuedMessagesBadge } from "./sidebar-queued-messages";

export type ActiveWorkSidebarItemType = "Chat" | "Live Voice" | "Terminal";

export function getChatSidebarItemType(chat: Chat): ActiveWorkSidebarItemType {
  return chat.config.liveVoiceGlobal ? "Live Voice" : "Chat";
}

const ACTIVE_WORK_CLOCK_INTERVAL_MS = 60_000;
const activeWorkClockSubscribers = new Set<() => void>();
let activeWorkClockTimer: ReturnType<typeof setTimeout> | null = null;
let activeWorkClockSnapshot = Date.now();

function getActiveWorkClockSnapshot(): number {
  return activeWorkClockSnapshot;
}

function scheduleActiveWorkClockTick(): void {
  if (activeWorkClockTimer !== null || activeWorkClockSubscribers.size === 0) {
    return;
  }

  const delayMs = ACTIVE_WORK_CLOCK_INTERVAL_MS
    - (Date.now() % ACTIVE_WORK_CLOCK_INTERVAL_MS);
  activeWorkClockTimer = setTimeout(() => {
    activeWorkClockTimer = null;
    activeWorkClockSnapshot = Date.now();
    [...activeWorkClockSubscribers].forEach((listener) => listener());
    scheduleActiveWorkClockTick();
  }, delayMs);
}

// Keep one timer for all visible Active work rows.
function subscribeToActiveWorkClock(listener: () => void): () => void {
  activeWorkClockSubscribers.add(listener);
  if (activeWorkClockSubscribers.size === 1) {
    activeWorkClockSnapshot = Date.now();
  }
  scheduleActiveWorkClockTick();

  return () => {
    activeWorkClockSubscribers.delete(listener);
    if (activeWorkClockSubscribers.size === 0 && activeWorkClockTimer !== null) {
      clearTimeout(activeWorkClockTimer);
      activeWorkClockTimer = null;
    }
  };
}

export function useActiveWorkClock(): number {
  return useSyncExternalStore(
    subscribeToActiveWorkClock,
    getActiveWorkClockSnapshot,
    getActiveWorkClockSnapshot,
  );
}

function ActiveWorkMetadata({
  itemType,
  chatId,
  lastInteractionAt,
  workspace,
  prBadge,
}: {
  itemType: ActiveWorkSidebarItemType;
  chatId?: string;
  lastInteractionAt: string;
  workspace?: Workspace;
  prBadge?: ReactNode;
}) {
  const nowMs = useActiveWorkClock();
  const relativeTime = formatSidebarRelativeTime(lastInteractionAt, nowMs);
  return (
    <>
      {relativeTime ? (
        <small className="min-w-0 truncate"><time dateTime={lastInteractionAt}>{relativeTime}</time></small>
      ) : null}
      <span data-clanky-chat-selection={chatId} className="ml-auto inline-flex shrink-0 items-center gap-1">
        {prBadge}
        <small>{itemType}</small>
        {workspace ? (
          <ProviderIcon
            provider={workspace.serverSettings.agent.provider}
            size="h-3 w-4"
            className="opacity-80"
          />
        ) : null}
      </span>
    </>
  );
}

export function ActiveWorkSidebarItem({
  node,
  pinned,
  itemType,
  lastInteractionAt,
  workspace,
  visibleChat,
}: {
  node: SidebarNode;
  pinned?: boolean;
  itemType: ActiveWorkSidebarItemType;
  lastInteractionAt: string;
  workspace?: Workspace;
  visibleChat?: Chat;
}) {
  const requests = visibleChat && !decodeCollaborationResourceReference(visibleChat.config.id)
    ? visibleChat.pullRequests
    : undefined;
  const queuedCount = visibleChat ? getSidebarQueuedMessageCount(visibleChat) : 0;
  const showHeaderQueuedBadge = queuedCount > 0 && Boolean(node.badge) && node.badgeAppearance === "text";
  const badgeLabel = node.badge ? formatStatusLabel(node.badge) : "";
  return (
    <>
      <SidebarItemContent
        node={showHeaderQueuedBadge ? { ...node, badge: undefined } : node}
        titleIcon={pinned && !node.onActivate ? node.pinIcon : undefined}
        subtitle={workspace && !pinned ? <WorkspaceIdentity workspace={workspace} iconSize="h-3.5 w-3.5"
          className="mt-0.5 text-xs text-gray-500 dark:text-gray-400" showProviderIcon={false} /> : node.subtitle}
        metadata={(
          <ActiveWorkMetadata
            itemType={itemType}
            chatId={visibleChat?.config.id}
            lastInteractionAt={lastInteractionAt}
            workspace={workspace}
            prBadge={requests?.length ? <SidebarPullRequestBadge requests={requests} /> : undefined}
          />
        )}
      />
      {showHeaderQueuedBadge && visibleChat ? (
        <span className="col-start-2 row-start-1 inline-flex max-w-full min-w-0 items-center gap-1.5 justify-self-end">
          <SidebarQueuedMessagesBadge chat={visibleChat} />
          <Badge
            variant={node.badgeVariant}
            appearance="text"
            className="wapp-sidebar-badge wapp-sidebar-badge-text min-w-0 shrink!"
            title={badgeLabel}
            aria-label={badgeLabel}
          >
            {badgeLabel}
          </Badge>
        </span>
      ) : null}
    </>
  );
}

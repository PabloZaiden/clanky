import { useEffect, useState } from "react";
import {
  SidebarItemButton,
  SwipeActions,
  type ActionMenuItem,
  type SidebarNode,
  type WebAppRoute,
} from "@pablozaiden/webapp/web";
import type { Chat } from "@/shared/chat";
import { usePrivateItemReveal } from "../../hooks/usePrivateItemReveal";
import { PRIVATE_SIDEBAR_BADGE } from "../../lib/private-items";
import { ActiveWorkSidebarItem, getChatSidebarItemType, useActiveWorkClock } from "./active-work-sidebar-item";
import type { OverviewAttention } from "./overview-activity";
import { getChatSwipeActions } from "./shell-sidebar-chat";
import { getActiveWorkItemTimestamp, type SidebarActiveWorkItem } from "./shell-types";
import { ACTIVE_WORK_ITEM_PRESENTATION, getPrivateHidden } from "./shell-sidebar-utils";
import { decodeCollaborationResourceReference } from "@/shared/collaboration-reference";
import { formatSidebarRelativeTime } from "../../utils";
import { ChatIcon, StateText, StatusBadge, TerminalIcon } from "../common";
import { SidebarPullRequestBadge } from "./sidebar-pull-requests";
import { SidebarQueuedMessagesBadge } from "./sidebar-queued-messages";
import { DestinationIcon } from "./destination-section";
import { useSmoothListCommit } from "./smooth-list";

function CompactWorkItemContent({ node, visibleChat, timestamp }: {
  node: SidebarNode;
  visibleChat?: Chat;
  timestamp: string;
}) {
  const relativeTime = formatSidebarRelativeTime(timestamp, useActiveWorkClock());
  const requests = visibleChat && !decodeCollaborationResourceReference(visibleChat.config.id)
    ? visibleChat.pullRequests : undefined;
  const Icon = node.route?.view === "chat" ? ChatIcon : TerminalIcon;
  return (
    <span className="!flex min-w-0 flex-1 !flex-row items-center gap-3.5 text-(--wapp-text)">
      <Icon size="size-[18px]" className="shrink-0 text-(--wapp-primary)" />
      <span className="min-w-0 flex-1 text-left">
        <span className="flex items-center gap-2">
          <span className="truncate text-base font-medium"><StateText>{node.title}</StateText></span>
          {requests?.length ? <SidebarPullRequestBadge requests={requests} /> : null}
        </span>
        <span className="mt-0.5 block truncate text-sm text-(--wapp-muted)">
          {node.subtitle ? <>{node.subtitle} · </> : null}
          <time dateTime={timestamp} title={new Date(timestamp).toLocaleString()}>{relativeTime}</time>
        </span>
      </span>
      <span className="flex max-w-[35%] shrink-0 items-center justify-end gap-1.5 text-sm text-(--wapp-muted)">
        {visibleChat ? <SidebarQueuedMessagesBadge chat={visibleChat} /> : null}
        <StatusBadge variant={node.badgeVariant}>{node.badge ? <StateText>{node.badge}</StateText> : null}</StatusBadge>
      </span>
      <DestinationIcon name="next" />
    </span>
  );
}

interface OverviewWorkActions {
  onNavigate: (route: WebAppRoute) => void;
  getChatActions: (chat: Chat) => ActionMenuItem[];
  showPrivateItems: boolean;
}

interface WorkItemPresentation {
  attention?: OverviewAttention;
  activity?: boolean;
}

export function useOverviewWorkItemRenderer(actions: OverviewWorkActions, scopeKey?: string) {
  const [openSwipeId, setOpenSwipeId] = useState<string | null>(null);
  useEffect(() => {
    setOpenSwipeId(null);
  }, [scopeKey]);

  return (item: SidebarActiveWorkItem, presentation?: WorkItemPresentation) => (
    <OverviewWorkItem
      key={item.key}
      item={item}
      {...actions}
      {...presentation}
      swipeOpen={openSwipeId === item.key}
      onSwipeOpenChange={(open) => setOpenSwipeId((current) => (open ? item.key : current === item.key ? null : current))}
    />
  );
}

function OverviewWorkItem({
  item,
  onNavigate,
  getChatActions,
  swipeOpen,
  onSwipeOpenChange,
  showPrivateItems,
  attention,
  activity = false,
}: OverviewWorkActions & WorkItemPresentation & {
  item: SidebarActiveWorkItem;
  swipeOpen: boolean;
  onSwipeOpenChange: (open: boolean) => void;
}) {
  useSmoothListCommit();
  const isChat = item.kind === "chat" || item.kind === "execution-host-chat";
  const workspace = "workspace" in item ? item.workspace : undefined;
  const parent = "workspace" in item ? item.workspace : item.host;
  const row = isChat ? item.chatNode : item.sessionNode;
  const config = isChat ? item.chatNode.chat.config : item.sessionNode.session.config;
  const privateHidden = getPrivateHidden(config, [parent], showPrivateItems);
  const visibleChat = isChat && !privateHidden ? item.chatNode.chat : undefined;
  const itemType = isChat ? getChatSidebarItemType(item.chatNode.chat) : "Terminal";
  const reveal = usePrivateItemReveal(privateHidden);
  const route: WebAppRoute = isChat
    ? { view: "chat", chatId: config.id }
    : { view: "terminal", terminalSessionId: config.id };
  const timestamp = getActiveWorkItemTimestamp(item);
  const node: SidebarNode = {
    type: "item",
    id: item.key,
    route,
    title: row.title,
    subtitle: activity || attention ? parent.name : undefined,
    badge: privateHidden ? PRIVATE_SIDEBAR_BADGE : attention?.label ?? row.badge,
    badgeVariant: privateHidden ? "disabled" : attention?.variant ?? row.badgeVariant,
    ...(activity ? ACTIVE_WORK_ITEM_PRESENTATION : {}),
  };
  const swipeActions = isChat
    ? getChatSwipeActions({
      chat: item.chatNode.chat,
      getChatActions,
      privateHidden,
      workspace,
    })
    : [];
  const button = (
    <SidebarItemButton
      disabled={!reveal.canActivate}
      onClick={() => onNavigate(route)}
      itemLayout={node.itemLayout}
      className={activity ? "[&_strong]:line-clamp-2!" : "!min-h-[57px]"}
      title={privateHidden ? undefined : `${parent.name} · ${itemType} · ${row.badge}`}
    >
      {activity ? (
        <ActiveWorkSidebarItem
          node={node}
          itemType={itemType}
          lastInteractionAt={timestamp}
          workspace={privateHidden ? undefined : workspace}
          visibleChat={visibleChat}
        />
      ) : (
        <CompactWorkItemContent node={node} visibleChat={visibleChat} timestamp={timestamp} />
      )}
    </SidebarItemButton>
  );
  if (privateHidden) {
    return (
      <div
        className={`clanky-private-item-event-surface ${reveal.className}`}
        onPointerEnter={reveal.onPointerEnter}
        onPointerLeave={reveal.onPointerLeave}
      >
        {button}
      </div>
    );
  }
  return (
    <SwipeActions
      title={row.title}
      actions={swipeActions}
      open={swipeOpen}
      onOpenChange={onSwipeOpenChange}
    >
      {button}
    </SwipeActions>
  );
}

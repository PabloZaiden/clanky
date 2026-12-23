import {
  SidebarItemButton,
  SwipeActions,
  type ActionMenuItem,
  type WebAppRoute,
} from "@pablozaiden/webapp/web";
import type { Chat } from "@/shared/chat";
import { usePrivateItemReveal } from "../../hooks/usePrivateItemReveal";
import { PRIVATE_SIDEBAR_BADGE } from "../../lib/private-items";
import { getChatSidebarItemType, useActiveWorkClock } from "./active-work-sidebar-item";
import { getOverviewActivityTimestamp, type OverviewAttention } from "./overview-activity";
import { getChatSwipeActions } from "./shell-sidebar-chat";
import type { SidebarActiveWorkItem } from "./shell-types";
import { getPrivateHidden } from "./shell-sidebar-utils";
import { decodeCollaborationResourceReference } from "@/shared/collaboration-reference";
import { formatSidebarRelativeTime } from "../../utils";
import { ChatIcon, StatusBadge, TerminalIcon, WorkspaceIconMark } from "../common";
import { SidebarPullRequestBadge } from "./sidebar-pull-requests";
import { DestinationIcon } from "./destination-section";
import { ResultPreview } from "./result-preview";

export function OverviewWorkItem({
  item,
  onNavigate,
  getChatActions,
  swipeOpen,
  onSwipeOpenChange,
  showPrivateItems,
  attention,
  recent = false,
}: {
  item: SidebarActiveWorkItem;
  onNavigate: (route: WebAppRoute) => void;
  getChatActions: (chat: Chat) => ActionMenuItem[];
  swipeOpen: boolean;
  onSwipeOpenChange: (open: boolean) => void;
  showPrivateItems: boolean;
  attention?: OverviewAttention;
  recent?: boolean;
}) {
  const isChat = item.kind === "chat" || item.kind === "execution-host-chat";
  const workspace = "workspace" in item ? item.workspace : undefined;
  const parent = "workspace" in item ? item.workspace : item.host;
  const row = isChat ? item.chatNode : item.sessionNode;
  const config = isChat ? item.chatNode.chat.config : item.sessionNode.session.config;
  const privateHidden = getPrivateHidden(config, [parent], showPrivateItems);
  const reveal = usePrivateItemReveal(privateHidden);
  const route: WebAppRoute = isChat
    ? { view: "chat", chatId: config.id }
    : { view: "terminal", terminalSessionId: config.id };
  const timestamp = getOverviewActivityTimestamp(item);
  const relativeTime = formatSidebarRelativeTime(timestamp, useActiveWorkClock());
  const time = <time dateTime={timestamp} title={new Date(timestamp).toLocaleString()}>{relativeTime}</time>;
  const requests = isChat && !privateHidden && !decodeCollaborationResourceReference(config.id)
    ? item.chatNode.chat.pullRequests : undefined;
  const showStatus = !recent || privateHidden || (isChat
    ? item.chatNode.chat.state.status !== "idle" : item.sessionNode.session.state.status !== "ready");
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
      className={recent ? "!min-h-[76px] !pl-0" : "!min-h-[57px]"}
      title={privateHidden ? undefined : `${parent.name} · ${isChat ? getChatSidebarItemType(item.chatNode.chat) : "Terminal"} · ${row.badge}`}
    >
      <span className="!flex min-w-0 flex-1 !flex-row items-center gap-3.5 text-(--wapp-text)">
        {recent && workspace && isChat
          ? <WorkspaceIconMark workspace={workspace} size="size-[23px]" className="mt-1 self-start" />
          : isChat ? <ChatIcon size="size-[18px]" className="shrink-0 text-(--wapp-primary)" />
            : <TerminalIcon size="size-[18px]" className="shrink-0 text-(--wapp-primary)" />}
        <span className="min-w-0 flex-1 text-left">
          <span className="flex items-center gap-2">
            <span className="truncate text-base font-medium">{row.title}</span>
            {requests?.length ? <SidebarPullRequestBadge requests={requests} /> : null}
          </span>
          <span className="mt-0.5 block truncate text-sm text-(--wapp-muted)">
            {recent && isChat && !privateHidden ? (
              <ResultPreview resource="chats" id={config.id} updatedAt={timestamp} fallback={parent.name} />
            ) : recent ? parent.name : attention ? <>{parent.name} · {time}</> : time}
          </span>
        </span>
        <span className={`flex max-w-[35%] shrink-0 flex-col items-end text-sm text-(--wapp-muted) ${recent ? "mt-1 self-start" : ""}`}>
          {showStatus ? (
            <StatusBadge variant={privateHidden ? "disabled" : attention?.variant ?? row.badgeVariant}>
              {privateHidden ? PRIVATE_SIDEBAR_BADGE : attention?.label ?? row.badge}
            </StatusBadge>
          ) : null}
          {recent ? time : null}
        </span>
        {!recent ? <DestinationIcon name="next" /> : null}
      </span>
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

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
import { ActiveWorkSidebarItem, getChatSidebarItemType } from "./active-work-sidebar-item";
import { getOverviewActivityTimestamp, type OverviewAttention } from "./overview-activity";
import { getChatSwipeActions } from "./shell-sidebar-chat";
import type { SidebarActiveWorkItem } from "./shell-types";
import { ACTIVE_WORK_ITEM_PRESENTATION, getPrivateHidden } from "./shell-sidebar-utils";

export function OverviewWorkItem({
  item,
  onNavigate,
  getChatActions,
  swipeOpen,
  onSwipeOpenChange,
  showPrivateItems,
  attention,
}: {
  item: SidebarActiveWorkItem;
  onNavigate: (route: WebAppRoute) => void;
  getChatActions: (chat: Chat) => ActionMenuItem[];
  swipeOpen: boolean;
  onSwipeOpenChange: (open: boolean) => void;
  showPrivateItems: boolean;
  attention?: OverviewAttention;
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
  const node: SidebarNode = {
    type: "item",
    id: item.key,
    title: row.title,
    subtitle: parent.name,
    ...ACTIVE_WORK_ITEM_PRESENTATION,
    badge: privateHidden ? PRIVATE_SIDEBAR_BADGE : attention?.label ?? row.badge,
    badgeVariant: privateHidden ? "disabled" : attention?.variant ?? row.badgeVariant,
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
      itemLayout={node.itemLayout}
      disabled={!reveal.canActivate}
      onClick={() => onNavigate(route)}
    >
      <ActiveWorkSidebarItem
        node={node}
        itemType={isChat ? getChatSidebarItemType(item.chatNode.chat) : "Terminal"}
        lastInteractionAt={getOverviewActivityTimestamp(item)}
        workspace={workspace}
        visibleChat={isChat && !privateHidden ? item.chatNode.chat : undefined}
      />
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

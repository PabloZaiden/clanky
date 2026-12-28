import type {
  ActionMenuItem,
  SidebarNode,
} from "@pablozaiden/webapp/web";
import type { ReactNode } from "react";
import type { Workspace } from "@/shared";
import type { Chat } from "@/shared/chat";
import { decodeCollaborationResourceReference } from "@/shared/collaboration-reference";
import { isWorkspaceReadOnly } from "@/shared/workspace";
import type { PrivateEntity } from "../../lib/private-items";
import { isReadOnlyWorkspaceAction } from "../../lib/workspace-access";
import {
  getPrivateHidden,
  privateActions,
  privateSidebarPresentation,
  withPrivateToggleAction,
} from "./shell-sidebar-utils";
import type { SidebarChatNode } from "./shell-types";

export interface ChatSidebarContext {
  getChatActions: (chat: Chat) => ActionMenuItem[];
  toggleChatPrivate: (chat: Chat) => void | Promise<void>;
  showPrivateItems: boolean;
}

export interface ChatSidebarNodeOptions {
  chatNode: SidebarChatNode;
  ancestors: PrivateEntity[];
  id?: string;
  subtitle?: string;
  badgeAppearance?: SidebarNode["badgeAppearance"];
  itemLayout?: SidebarNode["itemLayout"];
  render?: (context: Parameters<NonNullable<SidebarNode["render"]>>[0], visibleChat?: Chat) => ReactNode;
}

export function isChatSwipeAction(action: ActionMenuItem): boolean {
  return action.id === "mark-done" || action.id === "trash-chat";
}

export function getChatSwipeActions({
  chat,
  getChatActions,
  privateHidden,
  workspace,
}: {
  chat: Chat;
  getChatActions: (chat: Chat) => ActionMenuItem[];
  privateHidden: boolean;
  workspace?: Workspace;
}): ActionMenuItem[] {
  if (privateHidden) {
    return [];
  }
  const readOnly = workspace
    ? isWorkspaceReadOnly(workspace)
    : Boolean(
      decodeCollaborationResourceReference(chat.config.id)
      || (chat.config.workspaceId && decodeCollaborationResourceReference(chat.config.workspaceId)),
    );
  const actions = getChatActions(chat).filter(isChatSwipeAction);
  return readOnly ? actions.filter(isReadOnlyWorkspaceAction) : actions;
}

function getChatSidebarActions(
  chat: Chat,
  context: ChatSidebarContext,
): ActionMenuItem[] {
  return withPrivateToggleAction(
    context.getChatActions(chat),
    chat.config,
    () => void context.toggleChatPrivate(chat),
  );
}

export function createChatSidebarNode(
  {
    chatNode,
    ancestors,
    id,
    subtitle,
    badgeAppearance,
    itemLayout,
    render,
  }: ChatSidebarNodeOptions,
  context: ChatSidebarContext,
): SidebarNode {
  const { chat } = chatNode;
  const pinId = `chat:${chat.config.id}`;
  const privateHidden = getPrivateHidden(chat.config, ancestors, context.showPrivateItems);
  const actions = privateActions(
    getChatSidebarActions(chatNode.chat, context),
    privateHidden,
    chatNode.chat.config.isPrivate === true,
  );
  return privateSidebarPresentation({
    type: "item",
    id: id ?? pinId,
    title: chatNode.title,
    subtitle,
    badge: chatNode.badge,
    badgeVariant: chatNode.badgeVariant,
    badgeAppearance,
    itemLayout,
    render: render && ((row) => render(row, privateHidden ? undefined : chat)),
    route: { view: "chat", chatId: chatNode.chat.config.id },
    actions,
    swipeActions: privateHidden ? undefined : actions.filter(isChatSwipeAction),
    pinnable: true,
    hidePin: chat.state.status === "done",
    pinId,
  }, privateHidden);
}

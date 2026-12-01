import type {
  ActionMenuItem,
  SidebarNode,
  WebAppRoute,
} from "@pablozaiden/webapp/web";
import { createElement, type ReactNode } from "react";
import { isStandaloneChat, type Chat } from "@/shared/chat";
import { decodeCollaborationResourceReference } from "@/shared/collaboration-reference";
import type { PrivateEntity } from "../../lib/private-items";
import {
  getPrivateHidden,
  privateActions,
  privateSidebarPresentation,
  withPrivateToggleAction,
} from "./shell-sidebar-utils";
import type { SidebarChatNode } from "./shell-types";
import { harnessActivityActions } from "./harness-actions";
import { SidebarPullRequestBadge } from "./sidebar-pull-requests";

export interface ChatSidebarContext {
  openHarnessActivity: (route: WebAppRoute) => void;
  getChatActions: (chat: Chat) => ActionMenuItem[];
  toggleChatPrivate: (chat: Chat) => void | Promise<void>;
  showPrivateItems: boolean;
}

export interface ChatSidebarNodeOptions {
  chatNode: SidebarChatNode;
  ancestors: PrivateEntity[];
  idPrefix: string;
  id?: string;
  pinId?: string;
  subtitle?: string;
  badgeAppearance?: SidebarNode["badgeAppearance"];
  itemLayout?: SidebarNode["itemLayout"];
  render?: (context: Parameters<NonNullable<SidebarNode["render"]>>[0], prBadge?: ReactNode) => ReactNode;
}

function getChatSidebarActions(
  chat: Chat,
  context: ChatSidebarContext,
): ActionMenuItem[] {
  return withPrivateToggleAction(
    [...harnessActivityActions({
      route: { view: "chat", chatId: chat.config.id },
      capabilities: chat.state.harness?.capabilities,
      onOpenActivity: context.openHarnessActivity,
    }), ...context.getChatActions(chat)],
    chat.config,
    () => void context.toggleChatPrivate(chat),
  );
}

export function createChatSidebarNode(
  {
    chatNode,
    ancestors,
    idPrefix,
    id,
    pinId,
    subtitle,
    badgeAppearance,
    itemLayout,
    render,
  }: ChatSidebarNodeOptions,
  context: ChatSidebarContext,
): SidebarNode {
  const { chat } = chatNode;
  const privateHidden = getPrivateHidden(chat.config, ancestors, context.showPrivateItems);
  const showPullRequest = !privateHidden && isStandaloneChat(chat)
    && !decodeCollaborationResourceReference(chat.config.id)
    && (!chat.config.useWorktree || Boolean(chat.state.worktree?.worktreePath));
  const actions = privateActions(
    getChatSidebarActions(chatNode.chat, context),
    privateHidden,
    chatNode.chat.config.isPrivate === true,
  );
  return privateSidebarPresentation({
    type: "item",
    id: id ?? `${idPrefix}:${chatNode.chat.config.id}`,
    title: chatNode.title,
    subtitle,
    badge: chatNode.badge,
    badgeVariant: chatNode.badgeVariant,
    badgeAppearance,
    itemLayout,
    render: render && ((row) => render(row, showPullRequest ? createElement(SidebarPullRequestBadge, { chat }) : undefined)),
    route: { view: "chat", chatId: chatNode.chat.config.id },
    actions,
    swipeActions: privateHidden ? undefined : actions.filter(({ id }) => id === "mark-done" || id === "trash-chat"),
    pinnable: true,
    pinId: pinId ?? `${idPrefix}:${chatNode.chat.config.id}`,
  }, privateHidden);
}

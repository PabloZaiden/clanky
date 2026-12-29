import type { SidebarNode } from "@pablozaiden/webapp/web";
import { getServerTransportLabel } from "./server-sidebar-item";
import {
  createChatSidebarNode,
  type ChatSidebarContext,
} from "./shell-sidebar-chat";
import {
  createTerminalSessionSidebarNode,
  type TerminalSessionSidebarContext,
} from "./shell-sidebar-terminal-session";
import {
  ACTIVE_WORK_ITEM_PRESENTATION,
  getPrivateHidden,
  privateSidebarPresentation,
  renderActiveWorkSidebarItem,
  renderServerSidebarItem,
  sortSidebarNodesByActivity,
} from "./shell-sidebar-utils";
import {
  getTerminalLastInteractionAt,
  getWorkItemLastInteractionAt,
  type SidebarExecutionHostNode,
} from "./shell-types";
import {
  executionHostId,
  getExecutionHostSidebarActions,
  type ExecutionHostSidebarContext,
} from "./shell-sidebar-execution-host";

export interface ServerSidebarContext {
  execution: ExecutionHostSidebarContext;
  chat: ChatSidebarContext;
  terminal: TerminalSessionSidebarContext;
  showPrivateItems: boolean;
}

export interface BuildServerSidebarNodesOptions {
  executionHostNodes: SidebarExecutionHostNode[];
  context: ServerSidebarContext;
}

export function buildServerSidebarNodes({
  executionHostNodes,
  context,
}: BuildServerSidebarNodesOptions): SidebarNode[] {
  return executionHostNodes
    .map(({ host, terminalSessions, chats, historyChats }): SidebarNode => {
      const hostId = executionHostId(host);
      const hostPrivateHidden = getPrivateHidden(
        host,
        [],
        context.showPrivateItems,
      );
      const relayName = host.meshRelayName?.trim();
      const subtitle = host.ref.kind === "mesh" && host.meshRouteKind === "relay"
        ? (relayName ? `Connected via ${relayName}` : "Connected via relay")
        : host.endpoint ?? (
            host.ref.kind === "local" ? "This server" : "Endpoint unavailable"
          );
      const actions = getExecutionHostSidebarActions(host, context.execution);
      return privateSidebarPresentation({
        type: "item",
        id: `execution-host:${host.ref.kind}:${hostId}`,
        title: host.name,
        subtitle,
        badge: getServerTransportLabel(host.ref.kind),
        badgeVariant: "default",
        render: renderServerSidebarItem(host.ref.kind),
        route: {
          view: "execution-host",
          hostKind: host.ref.kind,
          hostId,
        },
        actions,
        pinnable: true,
        pinId: `execution-host:${host.ref.kind}:${hostId}`,
        children: sortSidebarNodesByActivity([
          ...[...terminalSessions].sort((left, right) => (
            getTerminalLastInteractionAt(right.session).localeCompare(getTerminalLastInteractionAt(left.session))
              || `terminal-session:${left.session.config.id}`.localeCompare(`terminal-session:${right.session.config.id}`)
          )).map(({ session, title, badge, badgeVariant }, index) => ({
            lastActivityAt: getTerminalLastInteractionAt(session),
            node: createTerminalSessionSidebarNode({
              session,
              id: `terminal-session:${session.config.id}`,
              title,
              subtitle: host.name,
              badge,
              badgeVariant,
              ...ACTIVE_WORK_ITEM_PRESENTATION,
              render: renderActiveWorkSidebarItem(
                "Terminal",
                getTerminalLastInteractionAt(session),
                undefined,
                index,
              ),
              ancestors: [host],
            }, context.terminal),
          })),
          ...[...chats].sort((left, right) => (
            getWorkItemLastInteractionAt(right.chat).localeCompare(getWorkItemLastInteractionAt(left.chat))
              || `chat:${left.chat.config.id}`.localeCompare(`chat:${right.chat.config.id}`)
          )).map((chatNode, index) => ({
            lastActivityAt: getWorkItemLastInteractionAt(chatNode.chat),
            node: createChatSidebarNode({
              chatNode,
              subtitle: host.name,
              ...ACTIVE_WORK_ITEM_PRESENTATION,
              render: renderActiveWorkSidebarItem(
                "Chat",
                getWorkItemLastInteractionAt(chatNode.chat),
                undefined,
                index,
              ),
              ancestors: [host],
            }, context.chat),
          })),
          ...[...historyChats].sort((left, right) => (
            getWorkItemLastInteractionAt(right.chat).localeCompare(getWorkItemLastInteractionAt(left.chat))
              || `chat:${left.chat.config.id}`.localeCompare(`chat:${right.chat.config.id}`)
          )).map((chatNode, index) => ({
            lastActivityAt: getWorkItemLastInteractionAt(chatNode.chat),
            node: createChatSidebarNode({
              chatNode,
              subtitle: host.name,
              ...ACTIVE_WORK_ITEM_PRESENTATION,
              render: renderActiveWorkSidebarItem(
                "Chat",
                getWorkItemLastInteractionAt(chatNode.chat),
                undefined,
                index,
              ),
              ancestors: [host],
            }, context.chat),
          })),
        ]),
      }, hostPrivateHidden, actions);
    })
    .sort((left, right) => left.title.localeCompare(right.title));
}

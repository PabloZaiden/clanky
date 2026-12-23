import type { SidebarNode } from "@pablozaiden/webapp/web";
import type {
  Chat,
  ExecutionHostDescriptor,
  TerminalSession,
} from "@/shared";
import { getChatDisplayStatus, getExecutionHostSourceId, isStandaloneChat } from "@/shared";
import {
  getChatStatusBadgeVariant,
  getChatStatusLabel,
  getTerminalSessionStatusBadgeVariant,
  getTerminalSessionStatusLabel,
} from "../common";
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
  getPrivateHidden,
  privateSidebarPresentation,
  renderActiveWorkSidebarItem,
  renderServerSidebarItem,
  sortSidebarNodesByActivity,
} from "./shell-sidebar-utils";
import {
  getTerminalLastInteractionAt,
  getWorkItemLastInteractionAt,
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
  executionHosts: ExecutionHostDescriptor[];
  remoteOnly: boolean;
  chats: Chat[];
  terminalSessions: TerminalSession[];
  context: ServerSidebarContext;
}

export function buildServerSidebarNodes({
  executionHosts,
  remoteOnly,
  chats,
  terminalSessions,
  context,
}: BuildServerSidebarNodesOptions): SidebarNode[] {
  return executionHosts
    .filter((host) => !remoteOnly || host.ref.kind !== "local")
    .map((host): SidebarNode => {
      const hostId = executionHostId(host);
      const belongsToHost = (ref: import("@/shared").ExecutionHostRef | undefined) => {
        if (!ref || ref.kind !== host.ref.kind) {
          return false;
        }
        return getExecutionHostSourceId(ref) === hostId;
      };
      const hostChats = chats.filter((chat) => {
        const source = chat.config.source;
        return isStandaloneChat(chat) && source?.kind === "execution_host"
          && belongsToHost(source.executionHost.host);
      });
      const hostTerminals = terminalSessions.filter((session) => (
        !session.config.workspaceId && belongsToHost(session.config.executionHostBinding.host)
      ));
      const hostPrivateHidden = getPrivateHidden(
        host,
        [],
        context.showPrivateItems,
      );
      const subtitle = host.ref.kind === "mesh" && host.meshRouteKind === "relay"
        ? "Connected via relay"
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
          ...hostTerminals.map((session) => ({
            lastActivityAt: getTerminalLastInteractionAt(session),
            node: createTerminalSessionSidebarNode({
              session,
              target: {
                id: session.config.id,
                name: session.config.name,
              },
              id: `terminal-session:${session.config.id}`,
              title: session.config.name,
              subtitle: host.name,
              badge: getTerminalSessionStatusLabel(session.state.status),
              badgeVariant: getTerminalSessionStatusBadgeVariant(session.state.status),
              badgeAppearance: "text",
              itemLayout: "subtitle-above-title",
              render: renderActiveWorkSidebarItem(
                "Terminal",
                getTerminalLastInteractionAt(session),
              ),
              ancestors: [host],
              pinId: `terminal-session:${session.config.id}`,
            }, context.terminal),
          })),
          ...hostChats.map((chat) => ({
            lastActivityAt: getWorkItemLastInteractionAt(chat),
            node: createChatSidebarNode({
              chatNode: {
                chat,
                title: chat.config.name,
                badge: getChatStatusLabel(chat.state),
                badgeVariant: getChatStatusBadgeVariant(getChatDisplayStatus(chat.state)),
              },
              subtitle: host.name,
              badgeAppearance: "text",
              itemLayout: "subtitle-above-title",
              render: renderActiveWorkSidebarItem(
                "Chat",
                getWorkItemLastInteractionAt(chat),
              ),
              ancestors: [host],
              idPrefix: "chat",
            }, context.chat),
          })),
        ]),
      }, hostPrivateHidden, actions);
    })
    .sort((left, right) => left.title.localeCompare(right.title));
}

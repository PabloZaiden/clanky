import type { SidebarNode } from "@pablozaiden/webapp/web";
import { createElement } from "react";
import { ChatIcon, FolderTreeIcon, ServerIcon, TerminalIcon } from "../common";
import { AutomationIcon, InboxClearIcon } from "../common/Icons";
import type { Workspace } from "@/shared";
import {
  buildActiveWorkSidebarItems,
  buildChatHistorySidebarItems,
  getActiveWorkItemTimestamp,
  sortActiveWorkItems,
  type SidebarActiveWorkItem,
  type SidebarExecutionHostNode,
  type SidebarWorkspaceGroupNode,
} from "./shell-types";
import { getChatSidebarItemType } from "./active-work-sidebar-item";
import {
  ACTIVE_WORK_ITEM_PRESENTATION,
  renderActiveWorkSidebarItem,
} from "./shell-sidebar-utils";
import {
  createWorkspaceSidebarNode,
  type WorkspaceSidebarBuilderContext,
} from "./shell-sidebar-workspace";
import {
  createChatSidebarNode,
  type ChatSidebarContext,
} from "./shell-sidebar-chat";
import {
  createTerminalSessionSidebarNode,
  type TerminalSessionSidebarContext,
} from "./shell-sidebar-terminal-session";
import {
  buildServerSidebarNodes,
  type ServerSidebarContext,
} from "./shell-sidebar-server";
import {
  buildAutomationSidebarNodes,
  type AutomationSidebarContext,
} from "./shell-sidebar-automation";
import type { WorkspaceSidebarContext } from "./shell-sidebar-workspace";
import { getClankyClientCapabilities } from "../../client-sdk/capabilities";

export interface SidebarDomainBuilderContexts {
  chat: ChatSidebarContext;
  terminal: TerminalSessionSidebarContext;
  automation: AutomationSidebarContext;
  workspace: WorkspaceSidebarContext;
  server: ServerSidebarContext;
}

export interface BuildSidebarDomainNodesOptions {
  sidebarWorkspaceGroups: SidebarWorkspaceGroupNode[];
  executionHostNodes: SidebarExecutionHostNode[];
  remoteOnly: boolean;
  workspaces: Workspace[];
  automations: import("@/shared").Automation[];
  contexts: SidebarDomainBuilderContexts;
}

export function buildSidebarDomainNodes({
  sidebarWorkspaceGroups,
  executionHostNodes,
  remoteOnly,
  workspaces,
  automations,
  contexts,
}: BuildSidebarDomainNodesOptions): SidebarNode[] {
  const capabilities = getClankyClientCapabilities();
  const visibleHosts = capabilities.executionHosts
    ? executionHostNodes.filter(({ host }) => !remoteOnly || host.ref.kind !== "local")
    : [];
  const sources = { executionHostNodes: visibleHosts };
  const active = buildActiveWorkSidebarItems(sidebarWorkspaceGroups, sources);
  const history = sortActiveWorkItems(buildChatHistorySidebarItems(sidebarWorkspaceGroups, sources));
  function workNode(item: SidebarActiveWorkItem, index: number): SidebarNode {
    if (item.kind === "chat" || item.kind === "execution-host-chat") {
      const workspace = item.kind === "chat" ? item.workspace : undefined;
      return createChatSidebarNode({
        chatNode: item.chatNode,
        id: item.key,
        ancestors: item.kind === "chat" ? [item.workspace] : [item.host],
        subtitle: item.kind === "chat" ? item.workspace.name : item.host.name,
        ...ACTIVE_WORK_ITEM_PRESENTATION,
        render: renderActiveWorkSidebarItem(
          getChatSidebarItemType(item.chatNode.chat),
          getActiveWorkItemTimestamp(item),
          workspace,
          index,
        ),
      }, contexts.chat);
    }
    const ancestor = item.kind === "terminal-session" ? item.workspace : item.host;
    return createTerminalSessionSidebarNode({
      session: item.sessionNode.session,
      id: item.key,
      title: item.sessionNode.title,
      subtitle: ancestor.name,
      ancestors: [ancestor],
      badge: item.sessionNode.badge,
      badgeVariant: item.sessionNode.badgeVariant,
      ...ACTIVE_WORK_ITEM_PRESENTATION,
      render: renderActiveWorkSidebarItem(
        "Terminal",
        getActiveWorkItemTimestamp(item),
        item.kind === "terminal-session" ? item.workspace : undefined,
        index,
      ),
    }, contexts.terminal);
  }
  const activeChats = active.filter((item) => item.kind === "chat" || item.kind === "execution-host-chat");
  const terminals = active.filter((item) => item.kind === "terminal-session" || item.kind === "execution-host-terminal");
  const { byWorkspace: automationsByWorkspace } = buildAutomationSidebarNodes(
    automations,
    workspaces,
    contexts.automation,
  );
  const workspaceContext: WorkspaceSidebarBuilderContext = {
    workspace: contexts.workspace,
    chat: contexts.chat,
    terminal: contexts.terminal,
  };
  const doneIds = new Set<string>([
    ...sidebarWorkspaceGroups.flatMap((group) => group.workspaces.flatMap((workspaceNode) => (
      workspaceNode.historyChats.map((chatNode) => chatNode.chat.config.id)
    ))),
    ...visibleHosts.flatMap((hostNode) => hostNode.historyChats.map((chatNode) => chatNode.chat.config.id)),
  ]);
  function scoped(node: SidebarNode): SidebarNode {
    const workspaceId = node.route?.["workspaceId"];
    const items = node.children ?? [];
    const chats = items.filter((item) => item.route?.view === "chat");
    const done = (item: SidebarNode) => doneIds.has(item.route?.["chatId"] ?? "");
    const open = chats.filter((item) => !done(item));
    const newChat = workspaceId && !node.onActivate ? {
      id: "new-chat", title: "New Chat", label: "New Chat", icon: "+",
      route: { view: "compose", kind: "chat", scopeId: workspaceId },
    } : undefined;
    const sessions = items.filter((item) => item.route?.view === "terminal");
    const secondary = (
      key: string,
      title: string,
      children: SidebarNode[],
      sectionIcon: SidebarNode["sectionIcon"],
      dock?: SidebarNode["dock"],
    ): SidebarNode[] =>
      children.length ? [{
        type: "section", id: `${node.id}:${key}`, title, children, sectionIcon, badge: String(children.length), defaultCollapsed: true, dock,
      }] : [];
    const scheduled = workspaceId ? automationsByWorkspace.get(workspaceId) ?? [] : [];
    return {
      ...node, drillDown: true,
      children: [
        { type: "section", id: `${node.id}:chats`, title: "Chats", sectionStyle: "heading", sectionIcon: createElement(ChatIcon), children: open,
          action: newChat, emptyLabel: "No active chats" },
        ...secondary("automations", "Automations", scheduled, createElement(AutomationIcon)),
        ...secondary("terminals", "Terminals", sessions, createElement(TerminalIcon)),
        ...secondary("done", "Done", chats.filter(done), createElement(InboxClearIcon), "bottom"),
      ],
    };
  }
  const workspaceNodes = sidebarWorkspaceGroups.flatMap((group) => group.workspaces
    .filter((workspaceNode) => workspaceNode.workspace.archived !== true)
    .map((workspaceNode) => createWorkspaceSidebarNode(workspaceNode, workspaceContext)));
  const archivedWorkspaceNodes = sidebarWorkspaceGroups.flatMap((group) => group.workspaces
    .filter((workspaceNode) => workspaceNode.workspace.archived === true)
    .map((workspaceNode) => createWorkspaceSidebarNode(workspaceNode, workspaceContext)));
  const unifiedServerNodes = buildServerSidebarNodes({
    executionHostNodes: visibleHosts,
    context: contexts.server,
  });

  return [
    {
      type: "section", id: "active-work", title: "Chats", sectionStyle: "hidden", sectionIcon: createElement(ChatIcon),
      children: activeChats.map(workNode), emptyLabel: "All caught up", emptyIcon: createElement(InboxClearIcon),
    },
    ...(history.length > 0 ? [{
      type: "section" as const, id: "done", title: "Done", sectionIcon: createElement(InboxClearIcon),
      badge: String(history.length), defaultCollapsed: true, dock: "bottom" as const,
      children: history.map(workNode),
    }] : []),
    {
      type: "section" as const,
      id: "workspaces",
      title: "All workspaces",
      sectionIcon: createElement(FolderTreeIcon),
      destination: "explore",
      children: workspaceNodes.map(scoped),
    },
    ...(archivedWorkspaceNodes.length > 0 ? [{
      type: "section" as const,
      id: "archived-workspaces",
      title: "Archived workspaces",
      sectionIcon: createElement(FolderTreeIcon),
      destination: "explore" as const,
      children: archivedWorkspaceNodes.map(scoped),
    }] : []),
    ...(capabilities.terminalManagement || terminals.length ? [{
      type: "section" as const, id: "terminals", title: "Terminals", destination: "explore" as const,
      sectionIcon: createElement(TerminalIcon),
      children: terminals.map(workNode),
    }] : []),
    ...(capabilities.executionHosts ? [{
      type: "section" as const,
      id: "execution-hosts",
      title: "Workers",
      sectionIcon: createElement(ServerIcon),
      destination: "explore" as const,
      children: unifiedServerNodes.map(scoped),
    }] : []),
  ];
}

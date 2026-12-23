import type { SidebarNode } from "@pablozaiden/webapp/web";
import { createElement } from "react";
import { ActivityIcon, FolderTreeIcon, ServerIcon, TerminalIcon } from "../common";
import { AutomationIcon, HistoryIcon, InboxClearIcon } from "../common/Icons";
import type {
  Chat,
  ExecutionHostDescriptor,
  TerminalSession,
  Workspace,
} from "@/shared";
import {
  buildActiveWorkSidebarItems,
  buildChatHistorySidebarItems,
  getActiveWorkItemTimestamp,
  sortActiveWorkItems,
  type SidebarActiveWorkItem,
  type SidebarExecutionHostNode,
  type SidebarWorkspaceGroupNode,
} from "./shell-types";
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
  executionHosts: ExecutionHostDescriptor[];
  remoteOnly: boolean;
  chats: Chat[];
  terminalSessions: TerminalSession[];
  workspaces: Workspace[];
  automations: import("@/shared").Automation[];
  contexts: SidebarDomainBuilderContexts;
}

export function buildSidebarDomainNodes({
  sidebarWorkspaceGroups,
  executionHostNodes,
  executionHosts,
  remoteOnly,
  chats,
  terminalSessions,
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
  function workNode(item: SidebarActiveWorkItem): SidebarNode {
    if (item.kind === "chat" || item.kind === "execution-host-chat") {
      const workspace = item.kind === "chat" ? item.workspace : undefined;
      return createChatSidebarNode({
        chatNode: item.chatNode,
        idPrefix: "chat",
        id: item.key,
        ancestors: item.kind === "chat" ? [item.workspace] : [item.host],
        subtitle: item.kind === "chat" ? item.workspaceName : item.host.name,
        ...ACTIVE_WORK_ITEM_PRESENTATION,
        render: renderActiveWorkSidebarItem("Chat", getActiveWorkItemTimestamp(item), workspace),
      }, contexts.chat);
    }
    if (item.kind === "terminal-session") {
      const terminalId = item.sessionNode.session.config.id;
      const terminalSession = item.sessionNode.session;
      return createTerminalSessionSidebarNode({
        session: terminalSession,
        target: {
          id: terminalId,
          name: terminalSession.config.name,
        },
        id: item.key,
        pinId: item.key,
        title: item.sessionNode.title,
        subtitle: item.workspaceName,
        ancestors: [item.workspace],
        badge: item.sessionNode.badge,
        badgeVariant: item.sessionNode.badgeVariant,
        ...ACTIVE_WORK_ITEM_PRESENTATION,
        render: renderActiveWorkSidebarItem(
          "Terminal",
          getActiveWorkItemTimestamp(item),
          item.workspace,
        ),
      }, contexts.terminal);
    }
    const sessionId = item.sessionNode.session.config.id;
    return createTerminalSessionSidebarNode({
      session: item.sessionNode.session,
      target: {
        id: sessionId,
        name: item.sessionNode.title,
      },
      id: item.key,
      pinId: item.key,
      title: item.sessionNode.title,
      subtitle: item.host.name,
      ancestors: [item.host],
      badge: item.sessionNode.badge,
      badgeVariant: item.sessionNode.badgeVariant,
      ...ACTIVE_WORK_ITEM_PRESENTATION,
      render: renderActiveWorkSidebarItem("Terminal", getActiveWorkItemTimestamp(item)),
    }, contexts.terminal);
  }
  const activeChats = active.filter((item) => item.kind === "chat" || item.kind === "execution-host-chat");
  const terminals = active.filter((item) => item.kind === "terminal-session" || item.kind === "execution-host-terminal");
  const { nodes: automationNodes, byWorkspace: automationsByWorkspace } = buildAutomationSidebarNodes(
    automations,
    workspaces,
    contexts.automation,
  );
  const workspaceContext: WorkspaceSidebarBuilderContext = {
    workspace: contexts.workspace,
    chat: contexts.chat,
    terminal: contexts.terminal,
  };
  const doneIds = new Set(history.map((item) => item.chatNode.chat.config.id));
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
    const sessionStatus = sessions.length === 1 && !sessions[0]?.onActivate ? sessions[0]?.badge : undefined;
    const secondary = (key: string, title: string, children: SidebarNode[], badge?: string): SidebarNode[] =>
      children.length ? [{
        type: "section", id: `${node.id}:${key}`, title, children, badge, defaultCollapsed: true,
      }] : [];
    const scheduled = workspaceId ? automationsByWorkspace.get(workspaceId) ?? [] : [];
    return {
      ...node, drillDown: true,
      children: [
        { type: "section", id: `${node.id}:chats`, title: "Chats", sectionStyle: "label", children: open,
          action: newChat, emptyLabel: "No active chats" },
        ...secondary("done", "Done", chats.filter(done)),
        ...secondary("automations", "Automations", scheduled, String(scheduled.length)),
        ...secondary("terminals", "Terminals", sessions, sessionStatus ? `1 · ${sessionStatus}` : String(sessions.length)),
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
    executionHosts,
    remoteOnly,
    chats,
    terminalSessions,
    context: contexts.server,
  });

  return [
    {
      type: "section", id: "active-work", title: "Active Work", sectionStyle: "heading",
      sectionIcon: createElement(ActivityIcon), badge: `${activeChats.length} ${activeChats.length === 1 ? "chat" : "chats"}`,
      action: { title: "Done", sectionId: "done", icon: createElement(HistoryIcon) },
      children: activeChats.map(workNode), emptyLabel: "All caught up", emptyIcon: createElement(InboxClearIcon),
    },
    {
      type: "section", id: "done", title: "Done", destination: "shortcut",
      children: history.map(workNode), emptyLabel: "No completed chats",
    },
    {
      type: "section" as const,
      id: "workspaces",
      title: "All workspaces",
      sectionStyle: "label",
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
    {
      type: "section" as const,
      id: "automations",
      title: "Automations",
      sectionIcon: createElement(AutomationIcon),
      destination: "explore",
      children: automationNodes,
    },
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
      sectionStyle: "label" as const,
      destination: "explore" as const,
      children: unifiedServerNodes.map(scoped),
    }] : []),
  ];
}

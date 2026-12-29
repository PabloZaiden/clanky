import { createElement } from "react";
import type {
  ActionMenuItem,
  WebAppRoute,
} from "@pablozaiden/webapp/web";
import {
  isRestartableAutomaticWorkspace,
  isWorkspaceMeshExecutionHostRef,
} from "@/shared";
import { decodeCollaborationResourceReference } from "@/shared/collaboration-reference";
import { ChatIcon, FolderTreeIcon, TerminalIcon, WorkspaceIconMark } from "../common";
import type { UpdateWorkerTarget } from "../UpdateWorkerModal";
import { getChatSidebarItemType } from "./active-work-sidebar-item";
import {
  ACTIVE_WORK_ITEM_PRESENTATION,
  getPrivateHidden,
  privateActions,
  privateSidebarPresentation,
  renderActiveWorkSidebarItem,
  renderWorkspaceSidebarItem,
  sidebarActionItems,
  sortSidebarNodesByActivity,
} from "./shell-sidebar-utils";
import type { SearchableSidebarNode } from "./shell-sidebar-types";
import {
  getTerminalLastInteractionAt,
  getWorkItemLastInteractionAt,
  type SidebarWorkspaceGroupNode,
} from "./shell-types";
import {
  createChatSidebarNode,
  type ChatSidebarContext,
} from "./shell-sidebar-chat";
import {
  createTerminalSessionSidebarNode,
  type TerminalSessionSidebarContext,
} from "./shell-sidebar-terminal-session";
import { getClankyClientCapabilities } from "../../client-sdk/capabilities";

export interface WorkspaceSidebarContext {
  navigateWithinShell: (route: WebAppRoute) => void;
  canUpdateWorkers: boolean;
  openUpdateWorker: (target: UpdateWorkerTarget) => void;
  showPrivateItems: boolean;
}

export interface WorkspaceSidebarBuilderContext {
  workspace: WorkspaceSidebarContext;
  chat: ChatSidebarContext;
  terminal: TerminalSessionSidebarContext;
}

function getWorkspaceSidebarActions(
  workspaceNode: SidebarWorkspaceGroupNode["workspaces"][number],
  context: WorkspaceSidebarContext,
): ActionMenuItem[] {
  const capabilities = getClankyClientCapabilities();
  const workspaceId = workspaceNode.workspace.id;
  const executionHost = workspaceNode.workspace.executionHostBinding.host;
  const workspaceWorkerNodeId = isWorkspaceMeshExecutionHostRef(executionHost)
    ? executionHost.nodeId
    : null;
  const actions = sidebarActionItems([
      {
        id: "new-chat",
        label: "New Chat",
        icon: createElement(ChatIcon),
        systemImage: "plus.bubble",
        group: "create",
        groupLabel: "Create",
        quick: true,
        onClick: () => context.navigateWithinShell({
          view: "compose",
          kind: "chat",
          scopeId: workspaceId,
        }),
      },
      {
        id: "new-terminal-session",
        label: "New Terminal",
        icon: createElement(TerminalIcon),
        systemImage: "terminal",
        group: "create",
        groupLabel: "Create",
        quick: true,
        disabled: !capabilities.terminalManagement,
        onClick: () => context.navigateWithinShell({
          view: "compose",
          kind: "terminal-session",
          workspaceId,
        }),
      },
      {
        id: "open-automations",
        label: "Automations",
        systemImage: "bolt",
        group: "explore",
        groupLabel: "Explore",
        onClick: () => context.navigateWithinShell({ view: "automations", workspaceId }),
      },
      {
        id: "open-code-explorer",
        label: "Code Explorer",
        icon: createElement(FolderTreeIcon),
        systemImage: "folder",
        group: "explore",
        groupLabel: "Explore",
        quick: true,
        onClick: () => context.navigateWithinShell({
          view: "code-explorer",
          contentType: "workspace",
          workspaceId,
        }),
      },
      ...(capabilities.webPreviews ? [{
        id: "workspace-previews",
        label: "Previews",
        systemImage: "eye",
        group: "explore",
        groupLabel: "Explore",
        onClick: () => context.navigateWithinShell({
          view: "workspace-previews",
          workspaceId,
        }),
      }] : []),
      ...(capabilities.provisioning && isRestartableAutomaticWorkspace(workspaceNode.workspace) ? [
        {
          id: "restart-workspace",
          label: "Restart",
          systemImage: "arrow.clockwise",
          group: "manage",
          groupLabel: "Manage",
          onClick: () => context.navigateWithinShell({
            view: "restart-workspace",
            workspaceId,
          }),
        },
        {
          id: "rebuild-workspace",
          label: "Rebuild",
          systemImage: "wrench.and.screwdriver",
          group: "manage",
          groupLabel: "Manage",
          onClick: () => context.navigateWithinShell({
            view: "rebuild-workspace",
            workspaceId,
          }),
        },
        ...(context.canUpdateWorkers && workspaceWorkerNodeId ? [{
          id: "update-workspace",
          label: "Update",
          systemImage: "arrow.down.circle",
          group: "manage",
          groupLabel: "Manage",
          onClick: () => context.openUpdateWorker({
            workerNodeId: workspaceWorkerNodeId,
            name: workspaceNode.workspace.name,
            returnParams: {
              returnView: "workspace",
              returnId: workspaceId,
            },
          }),
        }] : []),
      ] : []),
      {
        id: "workspace-settings",
        label: "Workspace Settings",
        systemImage: "gearshape",
        group: "manage",
        groupLabel: "Manage",
        onClick: () => context.navigateWithinShell({
          view: "workspace-settings",
          workspaceId,
        }),
      },
    ]);
  if (!decodeCollaborationResourceReference(workspaceId)) return actions;
  const excluded = new Set(["restart-workspace", "rebuild-workspace", "update-workspace"]);
  if (workspaceNode.workspace.access !== "admin") excluded.add("workspace-settings");
  return actions.filter((action) => action.id === undefined || !excluded.has(action.id));
}

function sortByLastActivity<T>(
  items: T[],
  getTimestamp: (item: T) => string,
  getId: (item: T) => string,
): T[] {
  return [...items].sort((left, right) => (
    getTimestamp(right).localeCompare(getTimestamp(left))
      || getId(left).localeCompare(getId(right))
  ));
}

export function createWorkspaceSidebarNode(
  workspaceNode: SidebarWorkspaceGroupNode["workspaces"][number],
  context: WorkspaceSidebarBuilderContext,
): SearchableSidebarNode {
  const workspaceId = workspaceNode.workspace.id;
  const workspacePrivateHidden = getPrivateHidden(
    workspaceNode.workspace,
    [],
    context.workspace.showPrivateItems,
  );
  const sortedChats = sortByLastActivity(
    workspaceNode.chats,
    (chatNode) => getWorkItemLastInteractionAt(chatNode.chat),
    (chatNode) => `chat:${chatNode.chat.config.id}`,
  );
  const sortedHistoryChats = sortByLastActivity(
    workspaceNode.historyChats,
    (chatNode) => getWorkItemLastInteractionAt(chatNode.chat),
    (chatNode) => `chat:${chatNode.chat.config.id}`,
  );
  const sortedTerminals = sortByLastActivity(
    workspaceNode.terminalSessions,
    (terminalNode) => getTerminalLastInteractionAt(terminalNode.session),
    (terminalNode) => `terminal-session:${terminalNode.session.config.id}`,
  );
  const mapChatNode = (chatNode: SidebarWorkspaceGroupNode["workspaces"][number]["chats"][number], index: number) => ({
    lastActivityAt: getWorkItemLastInteractionAt(chatNode.chat),
    node: createChatSidebarNode({
      chatNode,
      subtitle: workspaceNode.workspace.name,
      ancestors: [workspaceNode.workspace],
      ...ACTIVE_WORK_ITEM_PRESENTATION,
      render: renderActiveWorkSidebarItem(
        getChatSidebarItemType(chatNode.chat),
        getWorkItemLastInteractionAt(chatNode.chat),
        workspaceNode.workspace,
        index,
      ),
    }, context.chat),
  });
  const children = sortSidebarNodesByActivity([
    ...sortedChats.map(mapChatNode),
    ...sortedHistoryChats.map(mapChatNode),
    ...sortedTerminals.map((terminalNode, index) => ({
      lastActivityAt: getTerminalLastInteractionAt(terminalNode.session),
      node: createTerminalSessionSidebarNode({
        session: terminalNode.session,
        id: `terminal-session:${terminalNode.session.config.id}`,
        title: terminalNode.title,
        subtitle: workspaceNode.workspace.name,
        badge: terminalNode.session.state.status === "ready" ? undefined : terminalNode.badge,
        badgeVariant: terminalNode.badgeVariant,
        ...ACTIVE_WORK_ITEM_PRESENTATION,
        render: renderActiveWorkSidebarItem(
          "Terminal",
          getTerminalLastInteractionAt(terminalNode.session),
          workspaceNode.workspace,
          index,
        ),
        ancestors: [workspaceNode.workspace],
      }, context.terminal),
    })),
  ]);

  const actions = getWorkspaceSidebarActions(workspaceNode, context.workspace);
  return privateSidebarPresentation({
    type: "item",
    id: `workspace:${workspaceId}`,
    title: workspaceNode.workspace.collaboration
      ? `${workspaceNode.workspace.name} (${workspaceNode.workspace.collaboration.controllerName})`
      : workspaceNode.workspace.name,
    render: renderWorkspaceSidebarItem(workspaceNode.workspace),
    searchText: `${workspaceNode.workspace.directory} ${workspaceNode.workspace.workspaceType}`,
    route: { view: "workspace", workspaceId },
    pinIcon: createElement(WorkspaceIconMark, {
      workspace: workspaceNode.workspace, size: "h-5 w-5",
    }),
    pinGroup: "Workspaces",
    pinGroupIcon: createElement(FolderTreeIcon),
    pinPriority: true,
    actions,
    pinnable: true,
    pinId: `workspace:${workspaceId}`,
    children,
  }, workspacePrivateHidden, privateActions(
    actions,
    workspacePrivateHidden,
    workspaceNode.workspace.isPrivate === true,
  ));
}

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

export function newAutomationSidebarAction(navigate: WorkspaceSidebarContext["navigateWithinShell"], workspaceId?: string) {
  return {
    id: "new-automation",
    label: "New Automation",
    systemImage: "bolt",
    group: "create",
    groupLabel: "Create",
    onClick: () => navigate({
      view: "compose",
      kind: "automation",
      ...(workspaceId ? { workspaceId } : {}),
    }),
  };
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
      newAutomationSidebarAction(context.navigateWithinShell, workspaceId),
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
  if (decodeCollaborationResourceReference(workspaceId) && workspaceNode.workspace.access !== "admin") {
    const administrative = new Set(["workspace-settings", "restart-workspace", "rebuild-workspace", "update-workspace"]);
    return actions.filter((action) => action.id === undefined || !administrative.has(action.id));
  }
  if (decodeCollaborationResourceReference(workspaceId)) {
    return actions.filter((action) =>
      action.id !== "restart-workspace" && action.id !== "rebuild-workspace" && action.id !== "update-workspace");
  }
  return actions;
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
  const children = sortSidebarNodesByActivity([
    ...[...workspaceNode.chats, ...workspaceNode.historyChats].map((chatNode) => ({
      lastActivityAt: getWorkItemLastInteractionAt(chatNode.chat),
      node: createChatSidebarNode({
        chatNode,
        subtitle: workspaceNode.workspace.name,
        ancestors: [workspaceNode.workspace],
        idPrefix: "chat",
        badgeAppearance: "text",
        itemLayout: "subtitle-above-title",
        render: renderActiveWorkSidebarItem(
          getChatSidebarItemType(chatNode.chat),
          getWorkItemLastInteractionAt(chatNode.chat),
          workspaceNode.workspace,
        ),
      }, context.chat),
    })),
    ...workspaceNode.terminalSessions.map((terminalNode) => ({
      lastActivityAt: getTerminalLastInteractionAt(terminalNode.session),
      node: createTerminalSessionSidebarNode({
        session: terminalNode.session,
        target: {
          id: terminalNode.session.config.id,
          name: terminalNode.session.config.name,
        },
        id: `terminal-session:${terminalNode.session.config.id}`,
        title: terminalNode.title,
        subtitle: workspaceNode.workspace.name,
        badge: terminalNode.session.state.status === "ready" ? undefined : terminalNode.badge,
        badgeVariant: terminalNode.badgeVariant,
        badgeAppearance: "text",
        itemLayout: "subtitle-above-title",
        render: renderActiveWorkSidebarItem(
          "Terminal",
          getTerminalLastInteractionAt(terminalNode.session),
          workspaceNode.workspace,
        ),
        ancestors: [workspaceNode.workspace],
        pinId: `terminal-session:${terminalNode.session.config.id}`,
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
    drillDown: true,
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

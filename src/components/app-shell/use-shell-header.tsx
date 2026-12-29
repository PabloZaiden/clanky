import { useMemo } from "react";
import {
  type ActionMenuItem,
  type HeaderPrimaryAction,
  type SidebarNode,
  type WebAppRoute,
} from "@pablozaiden/webapp/web";
import type { AutomationHistory } from "../../hooks/useAutomations";
import {
  getChatCodeExplorerRootDirectory,
} from "./code-explorer-targets";
import { getRouteString } from "./route-fields";
import { getWorkspaceDisplayName } from "../../lib/workspace-label";
import { isWorkspaceReadOnly } from "@/shared/workspace";
import {
  getHeaderOwnerRoute,
  getSidebarNodePrimaryAction,
  sidebarActionItems,
  sidebarNodeMatchesRoute,
} from "./shell-sidebar-utils";
import type {
  Automation,
  Chat,
  ExecutionHostDescriptor,
  Workspace,
} from "@/shared";
import type { TrashedChat } from "@/contracts/schemas/chat-trash";
import { Badge, getAutomationStatusBadgeVariant, StateText, StatusBadge, WorkspaceIconMark } from "../common";
import { automationStatusLabel } from "./shell-sidebar-automation";

export interface HeaderModel {
  title?: string;
  scopeSubtitle?: string;
  scopeWorkspace?: Workspace;
  detailSubtitle?: string;
  badge?: string;
  badgeVariant?: SidebarNode["badgeVariant"];
  typeBadge?: string;
  detailSubtitleMobileHidden?: boolean;
}

interface UseShellHeaderOptions {
  route: WebAppRoute;
  headerNodes: SidebarNode[];
  chatId: string | undefined;
  composeKind: string | undefined;
  selectedChat: Chat | null;
  selectedTrashedChat: TrashedChat | null;
  selectedWorkspace: Workspace | null;
  composeWorkspace: Workspace | null;
  composeExecutionHost: ExecutionHostDescriptor | null;
  selectedAutomation: Automation | null;
  chatsLoading: boolean;
  automationsLoading: boolean;
  automationRuns: AutomationHistory["runs"];
  terminalSessions: import("@/shared").TerminalSession[];
  workspaces: Workspace[];
  navigateWithinShell: (route: WebAppRoute) => void;
}

export function RouteHeaderTitle({ model, defaultTitle }: {
  model: HeaderModel;
  defaultTitle: string;
}) {
  const statusBadge = model.badge;

  const title = model.title ?? defaultTitle;
  return (
    <span className="flex min-w-0 max-w-full flex-1 flex-col items-start gap-0.5 overflow-hidden whitespace-normal">
      {model.scopeSubtitle || statusBadge ? (
        <span className="flex max-w-full min-w-0 items-center gap-1.5 text-[13px] font-normal leading-4 text-[var(--wapp-muted)]">
          {model.scopeWorkspace && <WorkspaceIconMark workspace={model.scopeWorkspace} />}
          {model.scopeSubtitle ? (
            <span className="min-w-0 truncate">
              {model.scopeSubtitle}
            </span>
          ) : null}
          {statusBadge ? (
            <StatusBadge variant={model.badgeVariant} size="sm" className="shrink-0">
              <StateText>{statusBadge}</StateText>
            </StatusBadge>
          ) : null}
        </span>
      ) : null}
      <span className="flex min-w-0 max-w-full items-center gap-1.5 overflow-hidden">
        <span className="min-w-0 flex-shrink truncate whitespace-nowrap text-lg leading-tight font-semibold tracking-[-0.015em] text-[var(--wapp-text)] sm:text-xl">
          {title}
        </span>
        {model.typeBadge ? (
          <Badge variant="info" size="sm" className="shrink-0">
            {model.typeBadge}
          </Badge>
        ) : null}
        {model.detailSubtitle ? (
          <span className={`min-w-0 flex-shrink truncate whitespace-nowrap text-xs font-normal text-gray-500 dark:text-gray-400 ${model.detailSubtitleMobileHidden ? "hidden sm:inline" : ""}`}>
            {model.detailSubtitle}
          </span>
        ) : null}
      </span>
    </span>
  );
}

function getWorkspaceScopeSubtitle(workspaceId: string | undefined, workspaces: Workspace[]): string | undefined {
  if (!workspaceId) {
    return undefined;
  }
  const workspace = workspaces.find((item) => item.id === workspaceId);
  if (!workspace) {
    return undefined;
  }
  return getWorkspaceDisplayName(workspace);
}

function getChatScopeWorkspace(
  chat: Chat | null,
  workspaces: Workspace[],
): Workspace | undefined {
  if (!chat) {
    return undefined;
  }
  const source = chat.config.source;
  const sourceWorkspaceId = source && "workspaceId" in source
    ? source.workspaceId
    : undefined;
  return workspaces.find(({ id }) => id === (sourceWorkspaceId ?? chat.config.workspaceId));
}

function getChatScopeSubtitle(chat: Chat | null, workspaces: Workspace[]): string | undefined {
  const workspace = getChatScopeWorkspace(chat, workspaces);
  return workspace && getWorkspaceDisplayName(workspace);
}

function getTerminalSessionScopeSubtitle(
  terminalSessionId: string | undefined,
  terminalSessions: import("@/shared").TerminalSession[],
  workspaces: Workspace[],
): string | undefined {
  if (!terminalSessionId) {
    return undefined;
  }
  const terminalSession = terminalSessions.find((session) => session.config.id === terminalSessionId);
  return terminalSession
    ? getWorkspaceScopeSubtitle(terminalSession.config.workspaceId, workspaces)
    : undefined;
}

interface HeaderScopeOptions {
  route: WebAppRoute;
  composeKind: string | undefined;
  composeWorkspace: Workspace | null;
  composeExecutionHost: ExecutionHostDescriptor | null;
  selectedChat: Chat | null;
  selectedWorkspace: Workspace | null;
  selectedAutomation: Automation | null;
  automationRunWorkspaceId: string | undefined;
  terminalSessions: import("@/shared").TerminalSession[];
  workspaces: Workspace[];
}

function getHeaderScopeSubtitle({
  route,
  composeKind,
  composeWorkspace,
  composeExecutionHost,
  selectedChat,
  selectedWorkspace,
  selectedAutomation,
  automationRunWorkspaceId,
  terminalSessions,
  workspaces,
}: HeaderScopeOptions): string | undefined {
  switch (route.view) {
    case "chat":
    case "chat-transcript":
      return getChatScopeSubtitle(selectedChat, workspaces);
    case "terminal":
      return getTerminalSessionScopeSubtitle(
        getRouteString(route, "terminalSessionId"),
        terminalSessions,
        workspaces,
      );
    case "automation":
      return getWorkspaceScopeSubtitle(selectedAutomation?.config.workspaceId, workspaces);
    case "automation-run":
      return getWorkspaceScopeSubtitle(selectedAutomation?.config.workspaceId ?? automationRunWorkspaceId, workspaces);
    case "automations":
    case "scratchpad":
      return getWorkspaceScopeSubtitle(getRouteString(route, "workspaceId"), workspaces);
    case "code-explorer": {
      const contentType = getRouteString(route, "contentType");
      if (contentType === "chat") {
        return getChatScopeSubtitle(selectedChat, workspaces);
      }
      if (contentType === "workspace") {
        return selectedWorkspace
          ? getWorkspaceScopeSubtitle(selectedWorkspace.id, workspaces)
          : undefined;
      }
      return undefined;
    }
    case "compose":
      if (composeKind === "workspace") {
        return undefined;
      }
      return composeWorkspace
        ? getWorkspaceScopeSubtitle(composeWorkspace.id, workspaces)
        : composeExecutionHost?.name;
    default:
      return undefined;
  }
}

export function useShellHeader({
  route,
  headerNodes,
  chatId,
  composeKind,
  selectedChat,
  selectedTrashedChat,
  selectedWorkspace,
  composeWorkspace,
  composeExecutionHost,
  selectedAutomation,
  chatsLoading,
  automationsLoading,
  automationRuns,
  terminalSessions,
  workspaces,
  navigateWithinShell,
}: UseShellHeaderOptions) {
  const headerOwnerRoute = useMemo(() => {
    return getHeaderOwnerRoute(route);
  }, [route]);
  const headerNode = useMemo(
    () => headerOwnerRoute
      ? headerNodes.find((node) => sidebarNodeMatchesRoute(node, headerOwnerRoute)) ?? null
      : null,
    [headerNodes, headerOwnerRoute],
  );
  const headerModel = useMemo<HeaderModel>(() => {
    const nodeModel: HeaderModel | null = headerNode
      ? {
          title: headerNode.title,
          badge: headerNode.badge,
          badgeVariant: headerNode.badgeVariant,
        }
      : null;
    const runId = route.view === "automation-run" ? getRouteString(route, "runId") : undefined;
    const automationRun = runId ? automationRuns?.find((item) => item.id === runId) : null;
    const scopeSubtitle = getHeaderScopeSubtitle({
      route,
      composeKind,
      composeWorkspace,
      composeExecutionHost,
      selectedChat,
      selectedWorkspace,
      selectedAutomation,
      automationRunWorkspaceId: automationRun?.configSnapshot.workspaceId,
      terminalSessions,
      workspaces,
    });

    switch (route.view) {
      case "home":
        return { title: "Home" };
      case "stats":
        return { title: "Stats" };
      case "control-request":
        return { title: getRouteString(route, "requestId") ? "Control request" : "Approvals" };
      case "control-consent":
        return { title: "Authorize integration" };
      case "chat":
        if (chatId && !selectedChat && !chatsLoading) {
          return { title: "Chat not found" };
        }
        return {
          ...(nodeModel ?? { title: selectedChat?.config.name ?? "Chat" }),
          scopeSubtitle,
          scopeWorkspace: getChatScopeWorkspace(selectedChat, workspaces),
          ...(selectedChat?.config.liveVoiceGlobal ? { typeBadge: "Live Voice" } : {}),
        };
      case "chat-transcript":
        return nodeModel
          ? { title: nodeModel.title, scopeSubtitle, detailSubtitle: "Transcript" }
          : { title: "Chat transcript" };
      case "terminal":
        return nodeModel ? { ...nodeModel, scopeSubtitle } : { title: "Terminal" };
      case "workspace":
        return nodeModel ?? { title: selectedWorkspace?.name ?? "Workspace" };
      case "workspace-files":
        return nodeModel
          ? { title: nodeModel.title, detailSubtitle: "Files" }
          : { title: "Workspace files" };
      case "workspace-previews":
        return nodeModel
          ? { title: nodeModel.title, detailSubtitle: "Live previews" }
          : { title: "Live previews" };
      case "workspace-settings":
        return nodeModel
          ? { title: nodeModel.title, detailSubtitle: "Workspace settings" }
          : { title: "Workspace settings" };
      case "scratchpad":
        return { title: "Scratchpad", scopeSubtitle };
      case "trash": {
        const trashedChatId = getRouteString(route, "chatId");
        if (trashedChatId) {
          const trashedWorkspace = selectedTrashedChat?.workspaceId
            ? workspaces.find((item) => item.id === selectedTrashedChat.workspaceId)
            : undefined;
          return {
            title: selectedTrashedChat?.name ?? nodeModel?.title ?? "Trash",
            scopeSubtitle: selectedTrashedChat?.origin
              ?? (trashedWorkspace ? getWorkspaceDisplayName(trashedWorkspace) : undefined),
            scopeWorkspace: trashedWorkspace,
            badge: "In Trash",
            badgeVariant: "disabled",
          };
        }
        return { title: "Trash" };
      }
      case "execution-host":
        return nodeModel ?? { title: "Execution server" };
      case "execution-host-files":
        return nodeModel
          ? { title: nodeModel.title, detailSubtitle: "Files" }
          : { title: "Server files" };
      case "provisioning-job":
        return { title: "Provisioning" };
      case "worker-update-job":
        return { title: "Worker update" };
      case "automation": {
        const automationId = getRouteString(route, "automationId");
        if (automationId && !selectedAutomation && !automationsLoading) {
          return { title: "Automation not found" };
        }
        const automation = selectedAutomation;
        return automation
            ? {
                title: automation.config.name,
                scopeSubtitle,
                badge: automationStatusLabel(automation),
                badgeVariant: getAutomationStatusBadgeVariant(automation.state.status),
              }
            : nodeModel ?? { title: "Automation" };
      }
      case "automation-run": {
        const automation = selectedAutomation;
        return {
          title: automation?.config.name ?? automationRun?.configSnapshot.name ?? "Automation run",
          scopeSubtitle,
          detailSubtitle: automationRun ? `Run · ${automationRun.status}` : "Automation run",
        };
      }
      case "automations":
        return { title: "Automations", scopeSubtitle };
      case "code-explorer": {
        const contentType = getRouteString(route, "contentType");
        const startDirectory = getRouteString(route, "startDirectory")?.trim();
        const explorerDirectory = startDirectory || (
          contentType === "workspace"
            ? selectedWorkspace?.directory
              : contentType === "chat" && selectedChat
                ? getChatCodeExplorerRootDirectory(selectedChat)
                : undefined
        );
        return {
          title: headerNode ? `${headerNode.title} code explorer` : "Code Explorer",
          scopeSubtitle,
          detailSubtitle: explorerDirectory,
          detailSubtitleMobileHidden: true,
        };
      }
      case "compose": {
        if (
          composeKind === "chat"
          || composeKind === "execution-host-chat"
        ) {
          return {
            title: "New Chat",
            scopeSubtitle,
          };
        }
        if (composeKind === "execution-host-terminal") {
          return {
            title: "New Terminal",
            scopeSubtitle,
          };
        }
        if (composeKind === "workspace") {
          return { title: "Create a workspace" };
        }
        return { title: "Compose" };
      }
      case "rebuild-workspace":
        return selectedWorkspace ? { title: `Rebuild ${selectedWorkspace.name}` } : { title: "Rebuild workspace" };
      case "restart-workspace":
        return selectedWorkspace ? { title: `Restart ${selectedWorkspace.name}` } : { title: "Restart workspace" };
      default:
        return {};
    }
  }, [
    automationsLoading,
    automationRuns,
    chatId,
    chatsLoading,
    composeKind,
    composeExecutionHost,
    composeWorkspace,
    headerNode,
    route,
    selectedAutomation,
    selectedChat,
    selectedTrashedChat,
    selectedWorkspace,
    terminalSessions,
    workspaces,
  ]);
  const headerActions = useMemo<ActionMenuItem[]>(() => {
    const ownerActions = headerNode?.actions ?? [];
    const entityActions = route.view !== "code-explorer" && route.view !== "automation-run"
      && headerNode
      && !sidebarNodeMatchesRoute(headerNode, route)
      ? ownerActions
      : [];
    return entityActions;
  }, [headerNode, route]);
  const directHeaderActions = useMemo<HeaderPrimaryAction[] | undefined>(() => {
    if (route.view === "automation" && (route["branch"] || route["contextChatId"])) return undefined;
    if (route.view !== "automations" && headerNode && sidebarNodeMatchesRoute(headerNode, route)) {
      const primary = getSidebarNodePrimaryAction(headerNode);
      return primary ? [primary] : undefined;
    }

    if (route.view === "automations") {
      const workspaceId = getRouteString(route, "workspaceId");
      if (workspaceId && workspaces.some(workspace => workspace.id === workspaceId && !isWorkspaceReadOnly(workspace))) {
        return sidebarActionItems([{ id: "new-chat", label: "New Chat", systemImage: "plus.bubble",
          onClick: () => navigateWithinShell({ view: "compose", kind: "chat", scopeId: workspaceId }) }]);
      }
    }
    return undefined;
  }, [headerNode, navigateWithinShell, route, workspaces]);

  return {
    headerOwnerRoute,
    headerModel,
    headerActions,
    directHeaderActions,
  };
}

import { useMemo } from "react";
import {
  type ActionMenuItem,
  type HeaderPrimaryAction,
  type SidebarNode,
  type WebAppRoute,
} from "@pablozaiden/webapp/web";
import type { AutomationHistory } from "../../hooks/useAutomations";
import type { ShellDialogComposition } from "./shell-dialog-composition";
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
import { newAutomationSidebarAction } from "./shell-sidebar-workspace";
import type {
  Automation,
  Chat,
  ExecutionHostDescriptor,
  Workspace,
} from "@/shared";
import { Badge, formatStatusLabel, getAutomationStatusBadgeVariant, StateText, StatusBadge, WorkspaceIconMark } from "../common";

export interface HeaderModel {
  title?: string;
  scopeSubtitle?: string;
  scopeWorkspace?: Workspace;
  detailSubtitle?: string;
  badge?: string;
  badgeVariant?: SidebarNode["badgeVariant"];
  badgeIsStatus?: boolean;
  typeBadge?: string;
  detailSubtitleMobileHidden?: boolean;
}

interface UseShellHeaderOptions {
  route: WebAppRoute;
  headerNodes: SidebarNode[];
  chatId: string | undefined;
  composeKind: string | undefined;
  selectedChat: Chat | null;
  selectedWorkspace: Workspace | null;
  composeWorkspace: Workspace | null;
  composeExecutionHost: ExecutionHostDescriptor | null;
  selectedAutomation: Automation | null;
  chatsLoading: boolean;
  automationsLoading: boolean;
  automationRuns: AutomationHistory["runs"];
  terminalSessions: import("@/shared").TerminalSession[];
  workspaces: Workspace[];
  editingAutomationId: ShellDialogComposition["editingAutomationId"];
  navigateWithinShell: (route: WebAppRoute) => void;
}

export function RouteHeaderTitle({ model, defaultTitle, onInfo }: {
  model: HeaderModel;
  defaultTitle: string;
  onInfo?: () => void;
}) {
  const statusBadge = model.badgeIsStatus === false ? undefined : model.badge;
  const metadataBadge = model.badgeIsStatus === false ? model.badge : undefined;

  const title = model.title ?? defaultTitle;
  const content = (
    <span className="flex min-w-0 max-w-full flex-1 flex-col items-start gap-0.5 overflow-hidden whitespace-normal">
      {model.scopeSubtitle || statusBadge || onInfo ? (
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
          {onInfo && <svg aria-hidden="true" className="size-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="m6 9 6 6 6-6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>}
        </span>
      ) : null}
      <span className="flex min-w-0 max-w-full items-center gap-1.5 overflow-hidden">
        <span className="min-w-0 flex-shrink truncate whitespace-nowrap text-lg leading-tight font-semibold tracking-[-0.015em] text-[var(--wapp-text)] sm:text-xl">
          {title}
        </span>
        {metadataBadge ? (
          <Badge variant={model.badgeVariant} size="sm" className="shrink-0">
            {metadataBadge}
          </Badge>
        ) : null}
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
  return onInfo ? (
    <button type="button" onClick={onInfo} aria-label={`${title}, Chat info`} aria-haspopup="dialog"
      className="flex min-h-11 max-w-full cursor-pointer items-center rounded-lg px-1.5 py-1 text-left hover:bg-[var(--wapp-surface-pill)] focus-visible:outline-2 focus-visible:-outline-offset-2">
      {content}
    </button>
  ) : content;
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
      return getWorkspaceScopeSubtitle(getRouteString(route, "workspaceId"), workspaces);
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
  selectedWorkspace,
  composeWorkspace,
  composeExecutionHost,
  selectedAutomation,
  chatsLoading,
  automationsLoading,
  automationRuns,
  terminalSessions,
  workspaces,
  editingAutomationId,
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
        return { title: "Clanky" };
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
        return nodeModel
          ? {
              ...nodeModel,
              scopeSubtitle,
              scopeWorkspace: getChatScopeWorkspace(selectedChat, workspaces),
              ...(selectedChat?.config.liveVoiceGlobal ? { typeBadge: "Live Voice" } : {}),
            }
          : {
              title: selectedChat?.config.name ?? "Chat",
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
      case "trash":
        return { title: "Trash" };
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
        const automationWorkspace = automation
          ? workspaces.find((workspace) => workspace.id === automation.config.workspaceId)
          : undefined;
        return editingAutomationId && editingAutomationId === automationId
          && !isWorkspaceReadOnly(automationWorkspace)
          ? { title: `Edit automation ${automation?.config.name ?? nodeModel?.title ?? ""}`.trim(), scopeSubtitle }
          : automation
            ? {
                title: automation.config.name,
                scopeSubtitle,
                detailSubtitle: automationWorkspace?.directory,
                badge: formatStatusLabel(automation.state.status),
                badgeVariant: getAutomationStatusBadgeVariant(automation.state.status),
                detailSubtitleMobileHidden: true,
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
      case "automations": {
        const workspaceId = getRouteString(route, "workspaceId");
        const workspace = workspaceId ? workspaces.find((item) => item.id === workspaceId) : null;
        return {
          title: workspace ? `Automations in ${getWorkspaceDisplayName(workspace)}` : "Automations",
          scopeSubtitle,
          detailSubtitle: workspace?.directory,
          detailSubtitleMobileHidden: true,
        };
      }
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
        if (composeKind === "automation") {
          return {
            title: "New Automation",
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
    editingAutomationId,
    headerNode,
    route,
    selectedAutomation,
    selectedChat,
    selectedWorkspace,
    terminalSessions,
    workspaces,
  ]);
  const headerActions = useMemo<ActionMenuItem[]>(() => {
    const ownerActions = headerNode?.actions ?? [];
    const entityActions = route.view !== "code-explorer" && route.view !== "automation-run"
      && headerOwnerRoute
      && headerNode
      && !sidebarNodeMatchesRoute(headerNode, route)
      ? ownerActions
      : [];
    return entityActions;
  }, [
    composeKind,
    headerNode,
    headerOwnerRoute,
    route,
  ]);
  const directHeaderActions = useMemo<HeaderPrimaryAction[] | undefined>(() => {
    if (headerNode && sidebarNodeMatchesRoute(headerNode, route)) {
      const primary = getSidebarNodePrimaryAction(headerNode, editingAutomationId);
      return primary ? [primary] : undefined;
    }

    if (route.view === "automations") {
      const workspaceId = getRouteString(route, "workspaceId");
      const canCreate = workspaces.some((workspace) =>
        !isWorkspaceReadOnly(workspace) && (!workspaceId || workspace.id === workspaceId));
      if (canCreate) return sidebarActionItems([newAutomationSidebarAction(navigateWithinShell, workspaceId)]);
    }
    return undefined;
  }, [editingAutomationId, headerNode, navigateWithinShell, route, workspaces]);

  return {
    headerOwnerRoute,
    headerNode,
    headerModel,
    headerActions,
    directHeaderActions,
  };
}

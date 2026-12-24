import type { SidebarAction, SidebarNode, SidebarNodeSnapshot } from "@pablozaiden/webapp/web";
import type { WebAppRootProps } from "@/platform/web/root-types";
import { BellIcon, ChatIcon, ServerIcon, TerminalIcon, TrashIcon } from "../common";
import { AutomationIcon } from "../common/Icons";
import { NameMark } from "../common/WorkspaceIdentity";
import {
  filterSidebarNodes,
  flattenSidebarNodes,
} from "./shell-sidebar-utils";
import {
  buildSidebarDomainNodes,
  type SidebarDomainBuilderContexts,
} from "./shell-sidebar-groups";
import type {
  ShellSidebarComposition,
  ShellSidebarCompositionOptions,
} from "./shell-sidebar-types";
import { getClankyClientCapabilities } from "../../client-sdk/capabilities";
import { isReadOnlyWorkspaceAction, isReadOnlyWorkspaceRoute } from "../../lib/workspace-access";
import { DestinationIcon } from "./destination-section";

export type {
  ShellSidebarActionHandlers,
  ShellSidebarComposition,
  ShellSidebarCompositionOptions,
  TerminalSessionActionTarget,
} from "./shell-sidebar-types";

function pinPresentation(node: SidebarNode) {
  if (!node.pinnable || node.onActivate) return;
  const pinIcon = <NameMark name={node.title} />;
  switch (node.route?.view) {
    case "chat": return { pinIcon, pinGroup: "Chats", pinGroupIcon: <ChatIcon /> };
    case "automation": return { pinIcon, pinGroup: "Automations", pinGroupIcon: <AutomationIcon /> };
    case "terminal": return { pinIcon, pinGroup: "Terminals", pinGroupIcon: <TerminalIcon /> };
    case "execution-host": return { pinIcon, pinGroup: "Workers", pinGroupIcon: <ServerIcon />, badgeAppearance: "text" as const };
  }
}

function buildSidebarNodes(options: ShellSidebarCompositionOptions): SidebarNode[] {
  const { handlers } = options;
  const chatContext = {
    openHarnessActivity: handlers.openHarnessActivity,
    getChatActions: handlers.getChatActions,
    toggleChatPrivate: handlers.toggleChatPrivate,
    showPrivateItems: handlers.showPrivateItems,
  };
  const terminalContext = {
    toggleTerminalSessionPrivate: handlers.toggleTerminalSessionPrivate,
    openRenameTerminalSession: handlers.openRenameTerminalSession,
    openDeleteTerminalSession: handlers.openDeleteTerminalSession,
    showPrivateItems: handlers.showPrivateItems,
  };
  const agentContext = {
    setEditingAutomationId: handlers.setEditingAutomationId,
    setDeleteAutomationTarget: handlers.setDeleteAutomationTarget,
    setPurgeAutomationTarget: handlers.setPurgeAutomationTarget,
    exportAutomation: handlers.exportAutomation,
    automations: handlers.automations,
    onError: handlers.onError,
    toggleAutomationPrivate: handlers.toggleAutomationPrivate,
    showPrivateItems: handlers.showPrivateItems,
  };
  const executionContext = {
    navigateWithinShell: handlers.navigateWithinShell,
    canUpdateWorkers: handlers.canUpdateWorkers,
    openUpdateWorker: handlers.openUpdateWorker,
    canRenameWorkers: handlers.canRenameWorkers,
    openRenameWorker: handlers.openRenameWorker,
  };
  const workspaceContext = {
    navigateWithinShell: handlers.navigateWithinShell,
    canUpdateWorkers: handlers.canUpdateWorkers,
    openUpdateWorker: handlers.openUpdateWorker,
    showPrivateItems: handlers.showPrivateItems,
  };
  const contexts: SidebarDomainBuilderContexts = {
    chat: chatContext,
    terminal: terminalContext,
    automation: agentContext,
    workspace: workspaceContext,
    server: {
      execution: executionContext,
      chat: chatContext,
      terminal: terminalContext,
      showPrivateItems: handlers.showPrivateItems,
    },
  };

  const nodes = buildSidebarDomainNodes({
    sidebarWorkspaceGroups: options.sidebarWorkspaceGroups,
    executionHostNodes: options.executionHostNodes,
    executionHosts: options.executionHosts,
    remoteOnly: options.remoteOnly,
    chats: options.chats,
    terminalSessions: options.terminalSessions,
    workspaces: options.workspaces,
    automations: options.automations,
    contexts,
  });
  if (getClankyClientCapabilities().stats) nodes.push({
    type: "section", id: "stats", title: "Stats", destination: "explore",
    sectionIcon: <DestinationIcon name="stats" />,
    children: [
      { type: "item", id: "usage-stats", title: "Usage stats", route: { view: "stats" } },
      { type: "item", id: "chat-totals", title: "Lifetime chat totals", route: { view: "stats", tab: "totals" } },
    ],
  });
  nodes.push({
    type: "section", id: "trash", title: "Trash", destination: "explore",
    sectionIcon: <TrashIcon />, separated: true,
    action: { id: "open-trash", title: "Open Trash", label: "Open", route: { view: "trash" } },
    children: [
      {
        type: "item", id: "trash-all", title: "All deleted chats", route: { view: "trash" },
        subtitle: options.trash.error ? "Could not load Trash" : options.trash.loading ? "Loading..." : undefined,
        actions: options.trashActions.emptyActions,
      },
      ...options.trash.items.map((chat): SidebarNode => ({
        type: "item", id: `trash-chat:${chat.id}`, title: chat.name,
        subtitle: `${chat.origin} · ${new Date(chat.deletedAt).toLocaleDateString()}`,
        route: { view: "trash", chatId: chat.id },
        actions: options.trashActions.items(chat),
      })),
    ],
  });
  const accessResources = options;
  function applyWorkspacePermissions(node: SidebarNode, inherited = false): SidebarNode {
    const readOnly = inherited || Boolean(node.route && isReadOnlyWorkspaceRoute(node.route, accessResources));
    const actions = readOnly ? node.actions?.filter(isReadOnlyWorkspaceAction) : node.actions;
    return {
      ...node,
      ...pinPresentation(node),
      actions,
      contextActions: readOnly ? node.contextActions?.filter(isReadOnlyWorkspaceAction) : node.contextActions,
      swipeActions: readOnly ? node.swipeActions?.filter(isReadOnlyWorkspaceAction) : node.swipeActions,
      ...(readOnly ? {
        action: undefined,
      } : {}),
      ...(node.children ? { children: node.children.map((child) => applyWorkspacePermissions(child, readOnly)) } : {}),
    };
  }
  return nodes.map((node) => applyWorkspacePermissions(node));
}

export function buildShellSidebarComposition(
  options: ShellSidebarCompositionOptions,
): ShellSidebarComposition {
  const notifications = options.notificationSettings;
  const notificationActions: SidebarAction[] = notifications ? [{
    id: "automatic-notifications",
    title: notifications.error ? "Could not load notification settings. Retry"
      : !notifications.data ? "Loading notification settings"
        : notifications.data.enabled ? "Disable automatic notifications" : "Enable automatic notifications",
    icon: <BellIcon size="size-5" disabled={notifications.data?.enabled === false} />,
    systemImage: notifications.data?.enabled === false ? "bell.slash" : "bell",
    active: notifications.data?.enabled,
    busy: notifications.saving !== null || !notifications.data && notifications.loading,
    onAction: () => {
      if (notifications.error || !notifications.data) {
        void notifications.refresh();
        return;
      }
      void notifications.update("enabled", { enabled: !notifications.data.enabled }).catch(() => {
        options.handlers.onError("Could not save notification preference. Try again.");
      });
    },
  }] : [];
  const nodes = buildSidebarNodes(options);
  const getNodes = ({ search }: { search: string }): SidebarNodeSnapshot => {
    return {
      nodes: search ? filterSidebarNodes(nodes, search) : nodes,
      ready: options.sidebarSnapshotReady,
    };
  };
  const sidebar = {
    search: true,
    homeTitle: "chats",
    footerAction: getClankyClientCapabilities().workspaceCreation ? {
      id: "new-workspace", title: "New workspace", icon: "+", route: { view: "compose", kind: "workspace" },
    } : undefined,
    pinning: { sectionTitle: "Pinned", storageKey: "clanky.frameworkSidebarPins" },
    topActions: [
      ...notificationActions,
      ...options.voiceActions,
      {
        id: "quick-chat",
        title: options.quickChatUnavailableReason ?? "Start Quick Chat",
        label: options.quickChatCreating ? "Creating..." : "Start Quick Chat",
        disabled: Boolean(options.quickChatUnavailableReason),
        icon: "chat" as const,
        systemImage: "bubble.left",
        onAction: options.onQuickChat,
      },
    ],
    bottomContent: options.voiceControls,
    getNodes,
  } satisfies NonNullable<WebAppRootProps["sidebar"]>;

  return {
    sidebar,
    headerNodes: flattenSidebarNodes(nodes),
  };
}

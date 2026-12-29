import { useMemo } from "react";
import type { WebAppConfigState } from "@/platform/web/webapp-config";
import type { WebAppRoute } from "@pablozaiden/webapp/web";
import {
  useAutomations,
  useChats,
  useDashboardData,
  useFileExplorerFullTreePreference,
  useExecutionHosts,
  useGithubUsername,
  useMarkdownPreference,
  useTranslationSettings,
  useMesh,
  usePrivateItemsPreference,
  useProvisioningJob,
  useQuickChatSettings,
  useRefreshOnForeground,
  useSchedulerTimezone,
  useTerminalSessions,
  useWorkerUpdateJobs,
  useWorkspaces,
  useVoiceSettings,
} from "../../hooks";
import {
  buildExecutionHostSidebarNodes,
  buildWorkspaceSidebarGroups,
  sortWorkspacesByLastUsed,
} from "./shell-types";
import {
  getShellRouteSelection,
} from "./shell-route-composition";
import { getClankyClientCapabilities } from "../../client-sdk/capabilities";

export function useShellResources(route: WebAppRoute, isOwner: boolean, config: WebAppConfigState["config"]) {
  const capabilities = getClankyClientCapabilities();
  const privateItemsPreference = usePrivateItemsPreference();
  const {
    chats,
    loading: chatsLoading,
    resyncing: chatsResyncing,
    realtimeStatus: chatsRealtimeStatus,
    error: chatsError,
    refresh: refreshChats,
    createChat,
    createChatHere,
    createExecutionHostChat,
    importCliSession,
    updateChat,
    markChatDone,
    deleteChat,
  } = useChats(capabilities.controllerAdministration && privateItemsPreference.showPrivateItems);
  const automations = useAutomations(route);
  const {
    sessions: terminalSessions,
    loading: terminalSessionsLoading,
    resyncing: terminalSessionsResyncing,
    error: terminalSessionsError,
    refresh: refreshTerminalSessions,
    createSession: createTerminalSession,
    updateSession: updateTerminalSession,
    deleteSession: deleteTerminalSession,
  } = useTerminalSessions();
  const executionHosts = useExecutionHosts({ enabled: capabilities.executionHosts });
  const {
    workspaces: rawWorkspaces,
    loading: workspacesLoading,
    resyncing: workspacesResyncing,
    saving: workspacesSaving,
    error: workspaceError,
    initialLoadError: workspacesInitialLoadError,
    refresh: refreshWorkspaces,
    createWorkspace,
    deleteWorkspace,
    pullLatestChanges,
  } = useWorkspaces();
  const workspaces = useMemo(
    () => sortWorkspacesByLastUsed({
      workspaces: rawWorkspaces,
      chats,
      terminalSessions,
    }),
    [chats, rawWorkspaces, terminalSessions],
  );
  const quickChatSettings = useQuickChatSettings();
  const schedulerTimezone = useSchedulerTimezone({ enabled: capabilities.controllerAdministration });
  const githubUsername = useGithubUsername({ enabled: capabilities.controllerAdministration });
  const markdownPreference = useMarkdownPreference();
  const translationSettings = useTranslationSettings();
  const mesh = useMesh({ enabled: capabilities.controllerAdministration });
  const fullTreePreference = useFileExplorerFullTreePreference();
  const voiceSettings = useVoiceSettings({ enabled: capabilities.voice });
  const dashboardData = useDashboardData(config);
  const provisioning = useProvisioningJob({ enabled: capabilities.provisioning });
  const workerUpdates = useWorkerUpdateJobs({ enabled: isOwner && capabilities.controllerAdministration });
  const workspaceGroups = useMemo(
    () => workspaces.filter((workspace) => workspace.archived !== true).map((workspace) => ({ workspace })),
    [workspaces],
  );

  const sidebarWorkspaceGroups = useMemo(
    () => buildWorkspaceSidebarGroups({
      workspaces,
      chats,
      terminalSessions,
    }),
    [chats, terminalSessions, workspaces],
  );
  const executionHostNodes = useMemo(
    () => buildExecutionHostSidebarNodes({
      executionHosts: executionHosts.hosts,
      terminalSessions,
      chats,
    }),
    [chats, executionHosts.hosts, terminalSessions],
  );
  const quickChatWorkspace = useMemo(
    () => workspaces.find((workspace) => workspace.id === quickChatSettings.settings.workspaceId) ?? null,
    [quickChatSettings.settings.workspaceId, workspaces],
  );
  const quickChatUnavailableReason = useMemo(() => {
    if (!quickChatSettings.settings.workspaceId) {
      return "Choose a quick chat workspace in Settings first";
    }
    if (!quickChatWorkspace) {
      return "The selected quick chat workspace no longer exists";
    }
    if (quickChatWorkspace.access === "read") {
      return "The selected quick chat workspace is read-only";
    }
    if (!quickChatSettings.settings.model) {
      return "Choose a quick chat model in Settings first";
    }
    return null;
  }, [
    quickChatSettings.settings.model,
    quickChatSettings.settings.workspaceId,
    quickChatWorkspace,
  ]);

  const shellLoading = chatsLoading
    || terminalSessionsLoading
    || executionHosts.loading
    || workspacesLoading
    || automations.loading;
  const shellResyncing = !shellLoading && (
    chatsRealtimeStatus === "connecting"
    || chatsResyncing
    || workspacesResyncing
    || terminalSessionsResyncing
    || executionHosts.resyncing
    || automations.resyncing
  );

  useRefreshOnForeground(() => {
    if (shellLoading) return;
    const tasks: Array<Promise<unknown>> = [
      refreshChats(),
      refreshWorkspaces(),
      refreshTerminalSessions(),
      automations.refresh(),
    ];
    if (automations.scoped) {
      tasks.push(automations.refreshContext());
    }
    if (capabilities.executionHosts) {
      tasks.push(executionHosts.refresh());
    }
    return Promise.allSettled(tasks).then(() => undefined);
  });
  const shellErrors = [
    chatsError,
    terminalSessionsError,
    workspaceError,
    automations.error,
    provisioning.jobsError,
    workerUpdates.jobsError,
    executionHosts.error,
  ].filter((error): error is string => Boolean(error));
  const routeSelection = getShellRouteSelection(route, {
    chats,
    workspaces,
    executionHosts: executionHosts.hosts,
    automations: automations.routeItems,
  });
  const shellRouteResources = useMemo(() => ({
    chats: { items: chats, loading: chatsLoading, error: chatsError },
    workspaces: { items: workspaces, loading: workspacesLoading, error: workspaceError },
    executionHosts: {
      items: executionHosts.hosts,
      loading: executionHosts.loading,
      error: executionHosts.error,
    },
    automations: { items: automations.routeItems, loading: automations.loading, error: automations.error },
    terminalSessions: {
      items: terminalSessions,
      loading: terminalSessionsLoading,
      error: terminalSessionsError,
    },
  }), [
    automations.routeItems,
    automations.error,
    automations.loading,
    chats,
    chatsError,
    chatsLoading,
    executionHosts.error,
    executionHosts.hosts,
    executionHosts.loading,
    terminalSessions,
    terminalSessionsError,
    terminalSessionsLoading,
    workspaceError,
    workspaces,
    workspacesLoading,
  ]);

  return {
    chats,
    chatsLoading,
    chatsError,
    refreshChats,
    createChat,
    createChatHere,
    createExecutionHostChat,
    importCliSession,
    updateChat,
    markChatDone,
    deleteChat,
    automations,
    terminalSessions,
    executionHosts: executionHosts.hosts,
    executionHostsLoading: executionHosts.loading,
    executionHostsError: executionHosts.error,
    refreshExecutionHosts: executionHosts.refresh,
    terminalSessionsLoading,
    terminalSessionsError,
    refreshTerminalSessions,
    createTerminalSession,
    updateTerminalSession,
    deleteTerminalSession,
    workspaces,
    workspacesLoading,
    workspacesSaving,
    workspaceError,
    workspacesInitialLoadError,
    refreshWorkspaces,
    createWorkspace,
    deleteWorkspace,
    pullLatestChanges,
    quickChatSettings,
    schedulerTimezone,
    githubUsername,
    markdownPreference,
    translationSettings,
    mesh,
    fullTreePreference,
    privateItemsPreference,
    voiceSettings,
    dashboardData,
    provisioning,
    workerUpdates,
    workspaceGroups,
    sidebarWorkspaceGroups,
    executionHostNodes,
    quickChatWorkspace,
    quickChatUnavailableReason,
    shellLoading,
    shellResyncing,
    shellErrors,
    shellRouteResources,
    ...routeSelection,
  };
}

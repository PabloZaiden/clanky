import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import logoPath from "../../web-app-manifest-192x192.png" with { type: "file" };
import { useToast, routeToHash, type WebAppRoute } from "@pablozaiden/webapp/web";
import { ClankyRoot as WebAppRoot } from "@/platform/web/root";
import { type WebAppConfigState } from "@/platform/web/webapp-config";
import { notePerformanceChatOpenFailure } from "@/platform/web/performance-stats";
import {
  acknowledgeNativeHomeLiveVoice,
  peekNativeHomeLiveVoice,
  subscribeNativeHomeLiveVoice,
} from "@/platform/web/native-launch-actions";
import {
  buildShellRoutes,
  isMissingShellRouteTarget,
  ShellRuntimeObserver,
  type ShellRouteCompositionContext,
} from "./shell-route-composition";
import { buildShellSidebarComposition } from "./shell-sidebar-composition";
import type { ShellSidebarActionHandlers } from "./shell-sidebar-types";
import { buildShellSettingsSections } from "./shell-settings-composition";
import { useShellActions } from "./use-shell-actions";
import { HOME_ROUTE, useShellNavigation } from "./use-shell-navigation";
import {
  RouteHeaderTitle,
  useShellHeader,
} from "./use-shell-header";
import { useShellResources } from "./use-shell-resources";
import { useControlUiActions } from "./use-control-ui-actions";
import { useLiveVoice } from "../../hooks/useLiveVoice";
import { buildVoiceLauncherActions, LiveCameraPreview, LiveVoiceControls } from "./live-voice-controls";
import { useVoiceClientActions } from "./use-voice-client-actions";
import { useChatTrash } from "../../hooks/useChatTrash";
import type { TrashedChat } from "@/contracts/schemas/chat-trash";
import { getRouteString } from "./route-fields";
import { useForegroundPresentation } from "../../hooks/useForegroundPresentation";
import { useAutomationHistory } from "../../hooks/useAutomations";
import { useNotificationSettings } from "../../hooks/useNotificationSettings";
import { useChatTrashActions } from "./use-chat-trash-actions";
import { getClankyClientCapabilities } from "../../client-sdk/capabilities";
import { useBrowserDownloadSettings } from "../app-settings/browser-download-settings";
import { WorkspaceReadOnlyContext } from "../../context/workspace-access-context";
import {
  EMPTY_TRANSLATION_LANGUAGES,
  TranslationLanguagesContext,
} from "../../context/translation-languages-context";
import { isReadOnlyWorkspaceAction, isReadOnlyWorkspaceRoute } from "../../lib/workspace-access";
import type { ChatInspection } from "../chat-details/chat-inspection-actions";

export function AppShell() {
  const capabilities = getClankyClientCapabilities();
  const toast = useToast();
  const notificationSettings = useNotificationSettings(capabilities.controllerAdministration);
  const browserDownloadSettings = useBrowserDownloadSettings();
  const [isOwner, setIsOwner] = useState(false);
  const [frameworkConfig, setFrameworkConfig] = useState<WebAppConfigState["config"]>(undefined);
  const [route, setRoute] = useState<WebAppRoute>(HOME_ROUTE);
  const [chatInspection, setChatInspection] = useState<ChatInspection | null>(null);
  const [liveVoiceExpanded, setLiveVoiceExpanded] = useState(true);
  const [pendingHomeLiveVoiceId, setPendingHomeLiveVoiceId] = useState<string | null>(null);
  const endingChatLiveVoiceForRequestRef = useRef<string | null>(null);
  const resources = useShellResources(route, isOwner, frameworkConfig);
  const {
    chats,
    chatsLoading,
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
    executionHosts,
    executionHostsLoading,
    executionHostsError,
    refreshExecutionHosts,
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
    shellErrors,
    shellRouteResources,
    chatId,
    composeKind,
    selectedChat,
    selectedWorkspace,
    composeWorkspace,
    composeExecutionHost,
    selectedAutomation,
  } = resources;

  const {
    webAppRootRef,
    handleWebRouteChange,
    navigateWithinShell,
  } = useShellNavigation({
    setRoute,
  });
  const [replacingLiveVoiceChatId, setReplacingLiveVoiceChatId] = useState<string | null>(null);
  const replacingLiveVoiceChatIdRef = useRef<string | null>(null);
  const conversationReplacedRef = useRef(false);
  const setReplacingLiveVoiceChat = useCallback((nextId: string | null) => {
    replacingLiveVoiceChatIdRef.current = nextId;
    setReplacingLiveVoiceChatId(nextId);
  }, []);

  useEffect(() => {
    if (replacingLiveVoiceChatId && (route.view !== "chat" || chatId !== replacingLiveVoiceChatId)) {
      setReplacingLiveVoiceChat(null);
    }
  }, [chatId, replacingLiveVoiceChatId, route.view, setReplacingLiveVoiceChat]);

  const readOnly = isReadOnlyWorkspaceRoute(route, { workspaces, chats, automations: automations.routeItems, terminalSessions });
  const canUseChatLive = route.view === "chat"
    && !readOnly
    && !selectedWorkspace?.collaboration
    && selectedChat?.config.scope === "workspace";
  const liveVoiceQuickChatUnavailableReason = quickChatUnavailableReason
    ?? (quickChatWorkspace?.collaboration
      ? "Choose a local Quick Chat workspace for Live voice."
      : null);
  const canUseGlobalLive = voiceSettings.settings.live.configured && !liveVoiceQuickChatUnavailableReason;
  const liveVoiceUnavailableLabel = voiceSettings.settings.live.configured && !canUseChatLive && liveVoiceQuickChatUnavailableReason
    ? quickChatWorkspace?.collaboration
      ? "Choose a local Quick Chat workspace for Live voice"
      : "Configure Quick Chat for Live voice"
    : "Configure Live voice";
  const liveVoiceCall = useLiveVoice({
    enabled: canUseChatLive
      ? voiceSettings.settings.live.configured
      : canUseGlobalLive,
    route,
    onConversationReplaced: (previousChatId, nextChatId) => {
      conversationReplacedRef.current = true;
      if (!previousChatId || replacingLiveVoiceChatIdRef.current !== previousChatId || !nextChatId) {
        return;
      }
      void refreshChats().then(() => {
        if (replacingLiveVoiceChatIdRef.current !== previousChatId) return;
        setReplacingLiveVoiceChat(null);
        navigateWithinShell({ view: "chat", chatId: nextChatId });
      });
    },
  });
  const trash = useChatTrash(privateItemsPreference.showPrivateItems);
  const [loadedTrashedChat, setLoadedTrashedChat] = useState<TrashedChat | null>(null);
  const trashedChatId = route.view === "trash" ? getRouteString(route, "chatId") : undefined;
  const selectedTrashedChat = useMemo(() => {
    if (!trashedChatId) return null;
    return trash.items.find((item) => item.id === trashedChatId)
      ?? (loadedTrashedChat?.id === trashedChatId ? loadedTrashedChat : null);
  }, [loadedTrashedChat, trash.items, trashedChatId]);
  const trashActions = useChatTrashActions(navigateWithinShell, refreshChats, workspaces);
  const startLiveVoice = useCallback(async (): Promise<void> => {
    setLiveVoiceExpanded(true);
    webAppRootRef.current?.sidebar.close();
    await liveVoiceCall.start();
  }, [liveVoiceCall.start]);
  const startNewLiveVoiceConversation = useCallback(async (): Promise<void> => {
    const currentChatId = route.view === "chat" && chatId && chatId === liveVoiceCall.chatId ? chatId : null;
    conversationReplacedRef.current = false;
    if (currentChatId) setReplacingLiveVoiceChat(currentChatId);
    try {
      await liveVoiceCall.startNewConversation();
    } finally {
      if (currentChatId && !conversationReplacedRef.current && replacingLiveVoiceChatIdRef.current === currentChatId) {
        setReplacingLiveVoiceChat(null);
      }
    }
  }, [chatId, liveVoiceCall.chatId, liveVoiceCall.startNewConversation, route.view, setReplacingLiveVoiceChat]);
  const liveVoice = useMemo(
    () => ({ ...liveVoiceCall, start: startLiveVoice, startNewConversation: startNewLiveVoiceConversation }),
    [liveVoiceCall, startLiveVoice, startNewLiveVoiceConversation],
  );
  const expandLiveVoice = useCallback((): void => {
    setLiveVoiceExpanded(true);
    webAppRootRef.current?.sidebar.close();
  }, []);

  useEffect(() => {
    let cancelled = false;
    const unsubscribe = subscribeNativeHomeLiveVoice((id) => {
      if (!cancelled) setPendingHomeLiveVoiceId(id);
    });
    void peekNativeHomeLiveVoice().then((id) => {
      if (!cancelled && id) {
        setPendingHomeLiveVoiceId((current) => current ?? id);
      }
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  const {
    busy: liveVoiceBusy,
    end: endLiveVoice,
    mode: liveVoiceMode,
    status: liveVoiceStatus,
  } = liveVoiceCall;
  const voiceClient = useVoiceClientActions({ voice: liveVoice, rootRef: webAppRootRef });
  const voiceActions = useMemo(() => capabilities.voice ? buildVoiceLauncherActions(
    liveVoice,
    () => navigateWithinShell({ view: "settings" }),
    liveVoiceUnavailableLabel,
  ) : [], [capabilities.voice, liveVoice, liveVoiceUnavailableLabel, navigateWithinShell]);
  const {
    pendingFileOpen: pendingControlFileOpen,
    reportFileOpenResult: onControlFileOpenResult,
  } = useControlUiActions({
    route,
    navigateWithinShell,
    resources,
    handleClientAction: voiceClient.handleAction,
  });
  const openChatInspection = useCallback((inspection: ChatInspection): void => {
    setChatInspection(inspection);
    navigateWithinShell({ view: "chat", chatId: inspection.chatId });
  }, [navigateWithinShell]);
  const closeChatInspection = useCallback(() => setChatInspection(null), []);
  const handleRouteChange = useCallback((nextRoute: WebAppRoute): void => {
    setChatInspection((current) => nextRoute.view === "chat" && current?.chatId === nextRoute["chatId"] ? current : null);
    handleWebRouteChange(nextRoute);
  }, [handleWebRouteChange]);

  const {
    workspaceCreate,
    workspaceSettings,
    dialogs,
    pullingLatestWorkspaceIds,
    pullLatestWorkspaceChanges,
    getChatActions,
    deletingChat,
    deletingChatId,
    toggleChatPrivate,
    toggleAutomationPrivate,
    toggleTerminalSessionPrivate,
  } = useShellActions({
    route,
    navigateWithinShell,
    openChatInspection,
    provisioning,
    workerUpdates,
    mesh,
    refreshExecutionHosts,
    createWorkspace,
    refreshWorkspaces,
    pullLatestChanges,
    dashboardData,
    toast,
    markChatDone,
    deleteChat,
    refreshChats,
    updateChat,
    automations,
    updateTerminalSession,
    deleteTerminalSession,
    createChat,
    createChatHere,
    createExecutionHostChat,
    quickChatSettings,
    githubUsername,
    quickChatWorkspace,
  });

  const missingRouteTarget = isMissingShellRouteTarget(route, shellRouteResources, { deletingChatId });
  const activeSelectedChat = selectedChat ?? (
    deletingChat
    && chatId === deletingChat.config.id
    && (route.view === "chat"
      || route.view === "chat-transcript"
      || (route.view === "code-explorer" && route["contentType"] === "chat"))
      ? deletingChat
      : null
  );

  useEffect(() => {
    const isReplacingCurrentChat = route.view === "chat" && Boolean(chatId) && chatId === replacingLiveVoiceChatId;
    if (route.view === "chat" && chatId) {
      if (missingRouteTarget && !isReplacingCurrentChat) notePerformanceChatOpenFailure(chatId, "error");
      else if (chatInspection?.chatId === chatId) {
        notePerformanceChatOpenFailure(chatId, "aborted");
      }
    }
    if (missingRouteTarget && !isReplacingCurrentChat) navigateWithinShell(HOME_ROUTE);
  }, [chatId, chatInspection, missingRouteTarget, navigateWithinShell, replacingLiveVoiceChatId, route.view]);

  const automationHistory = useAutomationHistory(selectedAutomation?.config.id, automations.hasHistoryRecord);
  const { dismissModals: dismissShellModals } = dialogs;
  const { dismissDialogs: dismissTrashDialogs } = trashActions;

  useEffect(() => {
    if (!pendingHomeLiveVoiceId) return;
    const requestId = pendingHomeLiveVoiceId;

    setChatInspection(null);
    dismissShellModals();
    dismissTrashDialogs();
    webAppRootRef.current?.sidebar.close();

    const homeHash = routeToHash(HOME_ROUTE);
    const onHomeHash = !window.location.hash || window.location.hash === "#" || window.location.hash === homeHash;
    if (route.view !== "home") {
      navigateWithinShell(HOME_ROUTE);
      return;
    }
    if (!onHomeHash) {
      navigateWithinShell(HOME_ROUTE);
    }

    const finish = () => {
      endingChatLiveVoiceForRequestRef.current = null;
      setPendingHomeLiveVoiceId((current) => (current === requestId ? null : current));
      void acknowledgeNativeHomeLiveVoice(requestId);
    };

    if (!capabilities.voice) {
      finish();
      toast.error("Live voice is only available when connected to a Clanky server.");
      return;
    }

    if (voiceSettings.loading || quickChatSettings.loading || workspacesLoading) return;

    if (!voiceSettings.settings.live.configured) {
      finish();
      toast.error(voiceSettings.error ?? "Configure Live voice in Settings before starting Live voice.");
      return;
    }

    if (liveVoiceQuickChatUnavailableReason) {
      finish();
      toast.error(`${liveVoiceQuickChatUnavailableReason} Configure Quick Chat in Settings before starting Live voice.`);
      return;
    }

    if (liveVoiceStatus === "closing" || liveVoiceStatus === "connecting") return;

    if (liveVoiceBusy) {
      if (liveVoiceMode === "chat") {
        if (endingChatLiveVoiceForRequestRef.current !== requestId) {
          endingChatLiveVoiceForRequestRef.current = requestId;
          void endLiveVoice();
        }
        return;
      }
      setLiveVoiceExpanded(true);
      finish();
      return;
    }

    finish();
    void startLiveVoice();
  }, [
    capabilities.voice,
    dismissShellModals,
    dismissTrashDialogs,
    endLiveVoice,
    liveVoiceBusy,
    liveVoiceMode,
    liveVoiceQuickChatUnavailableReason,
    liveVoiceStatus,
    navigateWithinShell,
    pendingHomeLiveVoiceId,
    quickChatSettings.loading,
    route.view,
    startLiveVoice,
    toast,
    voiceSettings.error,
    voiceSettings.loading,
    voiceSettings.settings.live.configured,
    webAppRootRef,
    workspacesLoading,
  ]);

  const routes = useMemo(() => buildShellRoutes({
    trashActions,
    trashedChats: trash.items,
    selectedTrashedChat,
    onTrashedChatLoaded: setLoadedTrashedChat,
    chatInspection,
    openChatInspection,
    closeChatInspection,
    shellLoading,
    shellErrors,
    shellRouteResources,
    navigateWithinShell,
    chats,
    chatsLoading,
    workspaces,
    pendingControlFileOpen,
    onControlFileOpenResult,
    terminalSessions,
    executionHosts,
    executionHostsLoading,
    executionHostsError,
    executionHostNodes,
    workspaceGroups,
    sidebarWorkspaceGroups,
    workspacesLoading,
    workspacesSaving,
    workspaceError,
    workspacesInitialLoadError,
    refreshExecutionHosts,
    refreshWorkspaces,
    createTerminalSession,
    deleteWorkspace,
    dashboardData,
    automations,
    automationHistory,
    quickChatSettings: quickChatSettings.settings,
    createChat,
    createExecutionHostChat,
    importCliSession,
    pullLatestWorkspaceChanges,
    pullingLatestWorkspaceIds,
    workspaceCreate,
    workspaceSettings,
    provisioning,
    workerUpdates,
    toast,
    getChatActions,
    deletingChat,
    deletingChatId,
    showPrivateItems: privateItemsPreference.showPrivateItems,
  } satisfies ShellRouteCompositionContext), [
    trashActions,
    trash.items,
    selectedTrashedChat,
    chatInspection,
    openChatInspection,
    closeChatInspection,
    automations,
    automationHistory,
    chats,
    chatsLoading,
    createChat,
    createExecutionHostChat,
    importCliSession,
    pullLatestWorkspaceChanges,
    pullingLatestWorkspaceIds,
    createTerminalSession,
    dashboardData,
    deleteWorkspace,
    getChatActions,
    deletingChat,
    deletingChatId,
    navigateWithinShell,
    privateItemsPreference.showPrivateItems,
    pendingControlFileOpen,
    onControlFileOpenResult,
    provisioning,
    quickChatSettings.settings,
    workerUpdates,
    refreshExecutionHosts,
    refreshWorkspaces,
    executionHostNodes,
    shellErrors,
    shellLoading,
    shellRouteResources,
    sidebarWorkspaceGroups,
    terminalSessions,
    executionHosts,
    executionHostsLoading,
    executionHostsError,
    toast,
    workspaceCreate,
    workspaceError,
    workspacesInitialLoadError,
    workspaceGroups,
    workspaceSettings,
    workspaces,
    workspacesLoading,
    workspacesSaving,
  ]);

  const settingsSections = useMemo(() => [...buildShellSettingsSections({
    onNavigate: navigateWithinShell,
    quickChatSettings,
    schedulerTimezone,
    githubUsername,
    markdownPreference,
    translationSettings,
    fullTreePreference,
    privateItemsPreference,
    workspaces,
    workspacesLoading,
    mesh,
    workerUpdates,
    voiceSettings,
    notificationSettings,
  }), ...(browserDownloadSettings ? [browserDownloadSettings] : [])], [
    browserDownloadSettings,
    navigateWithinShell,
    fullTreePreference,
    githubUsername,
    markdownPreference,
    translationSettings,
    mesh,
    privateItemsPreference,
    quickChatSettings,
    schedulerTimezone,
    workerUpdates,
    workspaces,
    workspacesLoading,
    voiceSettings,
    notificationSettings,
  ]);

  const sidebarSnapshotReady = !shellLoading && shellErrors.length === 0;
  const presentedSidebar = useForegroundPresentation(useMemo(() => ({
    trashItems: trash.items,
    sidebarWorkspaceGroups,
    executionHostNodes,
    chats,
    terminalSessions,
    workspaces,
    automations: automations.automations,
  }), [
    trash.items,
    sidebarWorkspaceGroups,
    executionHostNodes,
    chats,
    terminalSessions,
    workspaces,
    automations.automations,
  ]));
  const presentedTrash = useMemo(() => ({
    ...trash,
    items: presentedSidebar.trashItems,
  }), [trash, presentedSidebar.trashItems]);
  const sidebarComposition = useMemo(() => buildShellSidebarComposition({
    trash: presentedTrash,
    trashActions,
    sidebarWorkspaceGroups: presentedSidebar.sidebarWorkspaceGroups,
    executionHostNodes: presentedSidebar.executionHostNodes,
    remoteOnly: dashboardData.remoteOnly,
    chats: presentedSidebar.chats,
    terminalSessions: presentedSidebar.terminalSessions,
    workspaces: presentedSidebar.workspaces,
    automations: presentedSidebar.automations,
    handlers: {
      navigateWithinShell,
      onError: (message) => toast.error(message),
      canUpdateWorkers: workerUpdates.enabled,
      openUpdateWorker: dialogs.openUpdateWorker,
      canRenameWorkers: workerUpdates.enabled,
      openRenameWorker: dialogs.openRenameWorker,
      toggleChatPrivate,
      getChatActions,
      toggleAutomationPrivate,
      toggleTerminalSessionPrivate,
      openRenameTerminalSession: dialogs.openRenameTerminalSession,
      openDeleteTerminalSession: dialogs.openDeleteTerminalSession,
      setPurgeAutomationTarget: dialogs.setPurgeAutomationTarget,
      automations,
      showPrivateItems: privateItemsPreference.showPrivateItems,
    } satisfies ShellSidebarActionHandlers,
    sidebarSnapshotReady,
    quickChatUnavailableReason,
    quickChatCreating: dialogs.quickChatCreating,
    onQuickChat: () => void dialogs.handleQuickChat(),
    notificationSettings: capabilities.controllerAdministration ? notificationSettings : null,
    voiceActions,
    voiceControls: liveVoice.busy && !liveVoiceExpanded
      ? <LiveVoiceControls voice={liveVoice} expanded={false} onToggleExpanded={expandLiveVoice} /> : null,
  }), [
    presentedTrash,
    presentedSidebar,
    trashActions,
    automations,
    dialogs.handleQuickChat,
    navigateWithinShell,
    dialogs.openDeleteTerminalSession,
    dialogs.openRenameTerminalSession,
    dialogs.openRenameWorker,
    dialogs.openUpdateWorker,
    workerUpdates.enabled,
    privateItemsPreference.showPrivateItems,
    dialogs.quickChatCreating,
    quickChatUnavailableReason,
    dashboardData.remoteOnly,
    sidebarSnapshotReady,
    dialogs.setPurgeAutomationTarget,
    toast,
    toggleAutomationPrivate,
    toggleChatPrivate,
    getChatActions,
    toggleTerminalSessionPrivate,
    voiceActions,
    capabilities.controllerAdministration,
    notificationSettings,
    liveVoice,
    liveVoiceExpanded,
    expandLiveVoice,
  ]);
  const header = useShellHeader({
    route,
    headerNodes: sidebarComposition.headerNodes,
    chatId,
    composeKind,
    selectedChat: activeSelectedChat,
    selectedTrashedChat,
    selectedWorkspace,
    composeWorkspace,
    composeExecutionHost,
    selectedAutomation,
    chatsLoading,
    automationsLoading: automations.loading,
    automationRuns: automationHistory.runs,
    terminalSessions,
    workspaces,
    navigateWithinShell,
  });
  const translationLanguages = useMemo(
    () => (translationSettings.data?.enabled && translationSettings.data.languages.length > 0
      ? translationSettings.data.languages
      : EMPTY_TRANSLATION_LANGUAGES),
    [translationSettings.data],
  );
  return (
    <TranslationLanguagesContext.Provider value={translationLanguages}>
      <WorkspaceReadOnlyContext.Provider value={readOnly}>
        <WebAppRoot
          ref={webAppRootRef}
          appName="Clanky"
          appIcon={logoPath}
          homeRoute={HOME_ROUTE}
          sidebar={sidebarComposition.sidebar}
          mainOverlay={<>
            <ShellRuntimeObserver onOwnerChange={setIsOwner} onConfigChange={setFrameworkConfig} />
            <LiveCameraPreview voice={liveVoice} barExpanded={liveVoiceExpanded} />
          </>}
          mainFooter={liveVoice.busy && liveVoiceExpanded
            ? <LiveVoiceControls voice={liveVoice} expanded onToggleExpanded={() => setLiveVoiceExpanded(false)} />
            : null}
          routes={routes}
          onRouteChange={handleRouteChange}
          header={{
            renderTitle: ({ defaultTitle }) => <RouteHeaderTitle
              key={routeToHash(header.headerOwnerRoute ?? route)}
              model={header.headerModel}
              defaultTitle={defaultTitle}
            />,
            getHeaderActions: () => ({
              primary: readOnly ? [] : header.directHeaderActions,
              overflow: readOnly ? header.headerActions?.filter(isReadOnlyWorkspaceAction) : header.headerActions,
            }),
          }}
          settings={{ sections: settingsSections }}
          version={dashboardData.version ?? undefined}
        />
        {dialogs.modals}
        {trashActions.dialogs}
      </WorkspaceReadOnlyContext.Provider>
    </TranslationLanguagesContext.Provider>
  );
}

export default AppShell;

import { useCallback, useRef, useState } from "react";
import type { ToastService, WebAppRoute } from "@pablozaiden/webapp/web";
import type {
  Automation,
  Chat,
  Workspace,
  TerminalSession,
} from "@/shared";
import type { CreateExecutionHostChatRequest } from "@/contracts";
import { isWorkspaceChat } from "@/shared/chat";
import {
  type UseAutomationsResult,
  type UseChatsResult,
  type UseDashboardDataResult,
  type UseGithubUsernameResult,
  type UseMeshResult,
  type UseProvisioningJobResult,
  type UseQuickChatSettingsResult,
  type UseTerminalSessionsResult,
  type UseWorkerUpdateJobsResult,
  type UseWorkspacesResult,
} from "../../hooks";
import { useWorkspaceCreate } from "./use-workspace-create";
import { useWorkspaceSettingsShell } from "./use-workspace-settings-shell";
import { useChatActions } from "./chat-actions";
import type { ChatInspection } from "../chat-details/chat-inspection-actions";
import { useShellDialogComposition } from "./shell-dialog-composition";

interface UseShellActionsOptions {
  route: WebAppRoute;
  navigateWithinShell: (route: WebAppRoute) => void;
  openChatInspection: (inspection: ChatInspection) => void;
  provisioning: UseProvisioningJobResult;
  workerUpdates: UseWorkerUpdateJobsResult;
  mesh: UseMeshResult;
  refreshExecutionHosts: () => Promise<void>;
  createWorkspace: UseWorkspacesResult["createWorkspace"];
  refreshWorkspaces: UseWorkspacesResult["refresh"];
  pullLatestChanges: UseWorkspacesResult["pullLatestChanges"];
  dashboardData: UseDashboardDataResult;
  toast: ToastService;
  markChatDone: UseChatsResult["markChatDone"];
  deleteChat: UseChatsResult["deleteChat"];
  refreshChats: UseChatsResult["refresh"];
  updateChat: UseChatsResult["updateChat"];
  automations: UseAutomationsResult;
  updateTerminalSession: UseTerminalSessionsResult["updateSession"];
  deleteTerminalSession: UseTerminalSessionsResult["deleteSession"];
  createChat: UseChatsResult["createChat"];
  createChatHere: UseChatsResult["createChatHere"];
  createExecutionHostChat: UseChatsResult["createExecutionHostChat"];
  quickChatSettings: UseQuickChatSettingsResult;
  githubUsername: UseGithubUsernameResult;
  quickChatWorkspace: Workspace | null;
}

export function useShellActions({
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
}: UseShellActionsOptions) {
  const routeRef = useRef(route);
  routeRef.current = route;
  const pullingLatestWorkspaceIdsRef = useRef<Set<string>>(new Set());
  const [pullingLatestWorkspaceIds, setPullingLatestWorkspaceIds] = useState<ReadonlySet<string>>(() => new Set());
  const { refreshBranchDataIfCurrent } = dashboardData;

  const workspaceCreate = useWorkspaceCreate({
    route,
    provisioning,
    createWorkspace,
    refreshWorkspaces,
    toast,
    navigateWithinShell,
    githubUsername,
    relayStatus: mesh.relayStatus,
    relayStatusLoading: mesh.relayStatusLoading,
    refreshRelayStatus: mesh.refreshRelayStatus,
  });

  const workspaceSettings = useWorkspaceSettingsShell({
    route,
  });

  const pullLatestWorkspaceChanges = useCallback(async (workspaceId: string, repository?: string) => {
    if (pullingLatestWorkspaceIdsRef.current.has(workspaceId)) {
      return;
    }

    pullingLatestWorkspaceIdsRef.current.add(workspaceId);
    setPullingLatestWorkspaceIds(new Set(pullingLatestWorkspaceIdsRef.current));

    try {
      const result = await pullLatestChanges(workspaceId, repository);
      if (!result.success) {
        toast.error(result.error ?? "Failed to pull latest changes");
        return;
      }

      if (!repository) await refreshBranchDataIfCurrent(workspaceId);

      const branchLabel = result.defaultBranch ?? result.currentBranch ?? "the default branch";
      toast.success(`Pulled latest changes for "${repository ? `${repository}: ` : ""}${branchLabel}".`);
    } catch (error) {
      toast.error(String(error));
    } finally {
      pullingLatestWorkspaceIdsRef.current.delete(workspaceId);
      setPullingLatestWorkspaceIds(new Set(pullingLatestWorkspaceIdsRef.current));
    }
  }, [pullLatestChanges, refreshBranchDataIfCurrent, toast]);

  const handleMarkChatDone = useCallback(async (chat: Chat): Promise<Chat | null> => {
    const updated = await markChatDone(chat.config.id);
    if (updated) {
      toast.success("Chat marked as done.");
    }
    return updated;
  }, [markChatDone, toast]);
  const createChatInCurrentDirectory = useCallback(async (
    sourceChat: Chat,
    directory: string,
  ): Promise<void> => {
    let createdChat: Chat;
    if (isWorkspaceChat(sourceChat)) {
      createdChat = await createChatHere(sourceChat.config.id);
    } else {
      const source = sourceChat.config.source;
      if (source?.kind !== "execution_host") {
        throw new Error("The current chat's execution host is unavailable.");
      }

      const executionHost = source.executionHost.host;
      if (!source.adapter) {
        throw new Error("The current chat's native adapter is unavailable.");
      }

      const request: CreateExecutionHostChatRequest = {
        directory,
        adapter: source.adapter,
        model: sourceChat.config.model,
      };
      createdChat = await createExecutionHostChat(executionHost, request);
    }

    navigateWithinShell({ view: "chat", chatId: createdChat.config.id });
  }, [
    createChatHere,
    createExecutionHostChat,
    navigateWithinShell,
  ]);
  const chatActions = useChatActions({
    navigate: navigateWithinShell,
    onOpenInspection: openChatInspection,
    onCreateChatInCurrentDirectory: createChatInCurrentDirectory,
    onChatRenamed: refreshChats,
    onChatDone: handleMarkChatDone,
    onDeleteChat: deleteChat,
    onChatDeleted: (target) => {
      if (routeRef.current["chatId"] === target.config.id) navigateWithinShell({ view: "home" });
    },
    onActionError: toast.error,
  });
  const dialogs = useShellDialogComposition({
    route,
    navigateWithinShell,
    onError: toast.error,
    onInfo: toast.info,
    updateTerminalSession,
    deleteTerminalSession,
    automations,
    createChat,
    quickChatSettings,
    quickChatWorkspace,
    startWorkerUpdate: workerUpdates.startWorkerUpdate,
    renameWorker: mesh.renameWorker,
    refreshExecutionHosts,
    chatActionModals: chatActions.modals,
    dismissChatActionModals: chatActions.dismissModals,
  });

  const toggleChatPrivate = useCallback(async (chat: Chat): Promise<void> => {
    const updated = await updateChat(chat.config.id, { isPrivate: !chat.config.isPrivate });
    if (!updated) {
      toast.error(chat.config.isPrivate ? "Failed to unmark chat as private" : "Failed to mark chat as private");
    }
  }, [toast, updateChat]);

  const toggleAutomationPrivate = useCallback(async (automation: Automation): Promise<void> => {
    const updated = await automations.updateAutomation(automation.config.id, { isPrivate: !automation.config.isPrivate });
    if (!updated) {
      toast.error(automation.config.isPrivate ? "Failed to unmark automation as private" : "Failed to mark automation as private");
    }
  }, [automations, toast]);

  const toggleTerminalSessionPrivate = useCallback(async (session: TerminalSession): Promise<void> => {
    try {
      await updateTerminalSession(session.config.id, { isPrivate: !session.config.isPrivate });
    } catch (error) {
      toast.error(String(error));
    }
  }, [toast, updateTerminalSession]);

  return {
    workspaceCreate,
    workspaceSettings,
    dialogs,
    pullingLatestWorkspaceIds,
    pullLatestWorkspaceChanges,
    getChatActions: chatActions.getItems,
    deletingChat: chatActions.deletingChat,
    deletingChatId: chatActions.deletingChatId,
    toggleChatPrivate,
    toggleAutomationPrivate,
    toggleTerminalSessionPrivate,
  };
}

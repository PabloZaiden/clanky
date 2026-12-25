import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  ConfirmModal,
  Modal,
  type ToastService,
  type WebAppRoute,
} from "@pablozaiden/webapp/web";
import type { CreateChatRequest } from "@/contracts";
import type { Automation, Workspace } from "@/shared";
import type { WorkerUpdateMode } from "@/shared/worker-update";
import type {
  UseAutomationsResult,
  UseChatsResult,
  UseMeshResult,
  UseQuickChatSettingsResult,
  UseTerminalSessionsResult,
  UseWorkerUpdateJobsResult,
} from "../../hooks";
import { RenameModal } from "../RenameModal";
import { RenameWorkerModal, type RenameWorkerTarget } from "../RenameWorkerModal";
import { UpdateWorkerModal, type UpdateWorkerTarget } from "../UpdateWorkerModal";
import { getRouteString } from "./route-fields";
import type { TerminalSessionActionTarget } from "./shell-sidebar-types";

interface ShellDialogCompositionOptions {
  route: WebAppRoute;
  navigateWithinShell: (route: WebAppRoute) => void;
  onError: ToastService["error"];
  onInfo: ToastService["info"];
  updateTerminalSession: UseTerminalSessionsResult["updateSession"];
  deleteTerminalSession: UseTerminalSessionsResult["deleteSession"];
  automations: UseAutomationsResult;
  createChat: UseChatsResult["createChat"];
  quickChatSettings: UseQuickChatSettingsResult;
  quickChatWorkspace: Workspace | null;
  startWorkerUpdate: UseWorkerUpdateJobsResult["startWorkerUpdate"];
  renameWorker: UseMeshResult["renameWorker"];
  refreshExecutionHosts: () => Promise<void>;
  chatActionModals: ReactNode;
  dismissChatActionModals: () => void;
}

export interface ShellDialogComposition {
  editingAutomationId: string | null;
  setEditingAutomationId: (automationId: string) => void;
  handleAutomationSaved: (automation: Automation) => void;
  openRenameTerminalSession: (target: TerminalSessionActionTarget) => void;
  openDeleteTerminalSession: (target: TerminalSessionActionTarget) => void;
  openUpdateWorker: (target: UpdateWorkerTarget) => void;
  openRenameWorker: (target: RenameWorkerTarget) => void;
  setDeleteAutomationTarget: (automation: Automation) => void;
  setPurgeAutomationTarget: (automation: Automation) => void;
  dismissModals: () => void;
  quickChatCreating: boolean;
  handleQuickChat: () => Promise<void>;
  modals: ReactNode;
}

export function useShellDialogComposition({
  route,
  navigateWithinShell,
  onError,
  onInfo,
  updateTerminalSession,
  deleteTerminalSession,
  automations,
  createChat,
  quickChatSettings,
  quickChatWorkspace,
  startWorkerUpdate,
  renameWorker,
  refreshExecutionHosts,
  chatActionModals,
  dismissChatActionModals,
}: ShellDialogCompositionOptions): ShellDialogComposition {
  const [renameTerminalSessionTarget, setRenameTerminalSessionTarget] = useState<TerminalSessionActionTarget | null>(null);
  const [deleteTerminalSessionTarget, setDeleteTerminalSessionTarget] = useState<TerminalSessionActionTarget | null>(null);
  const [deleteTerminalSessionPending, setDeleteTerminalSessionPending] = useState(false);
  const deleteTerminalSessionPendingRef = useRef(false);
  const [updateWorkerTarget, setUpdateWorkerTarget] = useState<UpdateWorkerTarget | null>(null);
  const [renameWorkerTarget, setRenameWorkerTarget] = useState<RenameWorkerTarget | null>(null);
  const [editingAutomationId, setEditingAutomationId] = useState<string | null>(null);
  const [deleteAutomationTarget, setDeleteAutomationTarget] = useState<Automation | null>(null);
  const [deleteAutomationPending, setDeleteAutomationPending] = useState(false);
  const [purgeAutomationTarget, setPurgeAutomationTarget] = useState<Automation | null>(null);
  const [purgeAutomationPending, setPurgeAutomationPending] = useState(false);
  const [purgeError, setPurgeError] = useState<string | null>(null);
  const [quickChatCreating, setQuickChatCreating] = useState(false);

  const openPurgeAutomation = useCallback((automation: Automation) => {
    setPurgeError(null);
    setPurgeAutomationTarget(automation);
  }, []);

  const openRenameTerminalSession = useCallback((target: TerminalSessionActionTarget) => {
    setRenameTerminalSessionTarget(target);
  }, []);

  const openDeleteTerminalSession = useCallback((target: TerminalSessionActionTarget) => {
    setDeleteTerminalSessionTarget(target);
  }, []);

  const openUpdateWorker = useCallback((target: UpdateWorkerTarget) => {
    setUpdateWorkerTarget(target);
  }, []);

  const openRenameWorker = useCallback((target: RenameWorkerTarget) => {
    setRenameWorkerTarget(target);
  }, []);

  const saveWorkerDisplayName = useCallback(async (
    workerNodeId: string,
    displayName: string | null,
  ): Promise<void> => {
    await renameWorker(workerNodeId, displayName);
    await refreshExecutionHosts();
  }, [refreshExecutionHosts, renameWorker]);

  const confirmUpdateWorker = useCallback(async (
    target: UpdateWorkerTarget,
    channel: WorkerUpdateMode,
  ): Promise<void> => {
    const response = await startWorkerUpdate(target.workerNodeId, channel);
    const admission = response.results[0];
    if (!admission) {
      throw new Error("No worker update result was returned.");
    }
    if (admission.status === "failed") {
      throw new Error(admission.error);
    }
    setUpdateWorkerTarget(null);
    if (admission.status === "started") {
      navigateWithinShell({
        view: "worker-update-job",
        workerUpdateJobId: admission.jobId,
        ...(target.returnParams ?? {}),
      });
      return;
    }
    onInfo(admission.message);
  }, [navigateWithinShell, onInfo, startWorkerUpdate]);

  const closeDeleteTerminalSession = useCallback(() => {
    if (deleteTerminalSessionPendingRef.current) {
      return;
    }
    setDeleteTerminalSessionTarget(null);
  }, []);

  const renameTerminalSession = useCallback(async (newName: string): Promise<void> => {
    if (!renameTerminalSessionTarget) {
      return;
    }
    await updateTerminalSession(renameTerminalSessionTarget.id, { name: newName });
    setRenameTerminalSessionTarget(null);
  }, [renameTerminalSessionTarget, updateTerminalSession]);

  const deleteTerminalSessionAction = useCallback(async (): Promise<void> => {
    const target = deleteTerminalSessionTarget;
    if (!target || deleteTerminalSessionPendingRef.current) {
      return;
    }
    deleteTerminalSessionPendingRef.current = true;
    setDeleteTerminalSessionPending(true);
    try {
      const success = await deleteTerminalSession(target.id);
      if (!success) {
        onError("Failed to delete terminal session.");
        return;
      }
      const deletedActiveSession = route.view === "terminal"
        && getRouteString(route, "terminalSessionId") === target.id;
      setDeleteTerminalSessionTarget((currentTarget) => (
        currentTarget?.id === target.id ? null : currentTarget
      ));
      if (deletedActiveSession) {
        navigateWithinShell({ view: "home" });
      }
    } catch (error) {
      onError(String(error));
    } finally {
      deleteTerminalSessionPendingRef.current = false;
      setDeleteTerminalSessionPending(false);
    }
  }, [deleteTerminalSession, deleteTerminalSessionTarget, navigateWithinShell, onError, route]);

  const activeAutomationId = route.view === "automation" ? getRouteString(route, "automationId") : undefined;
  useEffect(() => {
    setEditingAutomationId((current) => current === activeAutomationId ? current : null);
  }, [activeAutomationId]);

  const handleAutomationSaved = useCallback((savedAutomation: Automation) => {
    setEditingAutomationId(null);
    navigateWithinShell({ view: "automation", automationId: savedAutomation.config.id });
  }, [navigateWithinShell]);

  const deleteAutomation = useCallback(async (): Promise<void> => {
    if (!deleteAutomationTarget) {
      return;
    }
    setDeleteAutomationPending(true);
    try {
      const deleted = await automations.deleteAutomation(deleteAutomationTarget.config.id);
      if (!deleted) {
        onError("Failed to delete automation");
        return;
      }
      const deletedActiveAutomation = route.view === "automation"
        && getRouteString(route, "automationId") === deleteAutomationTarget.config.id;
      setDeleteAutomationTarget(null);
      if (deletedActiveAutomation) {
        navigateWithinShell({ view: "automations", workspaceId: deleteAutomationTarget.config.workspaceId });
      }
    } catch (error) {
      onError(String(error));
    } finally {
      setDeleteAutomationPending(false);
    }
  }, [automations, deleteAutomationTarget, navigateWithinShell, onError, route]);

  const purgeAutomationRuns = useCallback(async (): Promise<void> => {
    if (!purgeAutomationTarget) {
      return;
    }
    setPurgeAutomationPending(true);
    setPurgeError(null);
    try {
      await automations.purgeRuns(purgeAutomationTarget.config.id);
      setPurgeAutomationTarget(null);
    } catch (error) {
      setPurgeError(error instanceof Error ? error.message : String(error));
    } finally {
      setPurgeAutomationPending(false);
    }
  }, [automations, purgeAutomationTarget]);

  const handleQuickChat = useCallback(async (): Promise<void> => {
    if (quickChatSettings.loading || quickChatCreating) {
      return;
    }

    const settings = quickChatSettings.settings;
    if (!settings.workspaceId) {
      onError("Choose a quick chat workspace in Settings first");
      return;
    }
    if (!quickChatWorkspace) {
      onError("The selected quick chat workspace no longer exists");
      return;
    }
    if (!settings.model) {
      onError("Choose a quick chat model in Settings first");
      return;
    }

    setQuickChatCreating(true);
    try {
      const chat = await createChat({
        workspaceId: quickChatWorkspace.id,
        model: settings.model,
        useWorktree: quickChatWorkspace.workspaceType === "multi-git" || (quickChatWorkspace.workspaceType === "git"
          && quickChatWorkspace.allowWorktrees !== false
          ? settings.useWorktree
          : false),
        quick: true,
      } satisfies CreateChatRequest);
      navigateWithinShell({ view: "chat", chatId: chat.config.id });
    } catch (error) {
      onError(String(error));
    } finally {
      setQuickChatCreating(false);
    }
  }, [
    createChat,
    navigateWithinShell,
    onError,
    quickChatCreating,
    quickChatSettings,
    quickChatWorkspace,
  ]);

  const modals = (
    <>
      <RenameModal
        target="Terminal"
        isOpen={Boolean(renameTerminalSessionTarget)}
        onClose={() => setRenameTerminalSessionTarget(null)}
        currentName={renameTerminalSessionTarget?.name ?? ""}
        onRename={renameTerminalSession}
      />
      <UpdateWorkerModal
        target={updateWorkerTarget}
        onClose={() => setUpdateWorkerTarget(null)}
        onConfirm={confirmUpdateWorker}
      />
      <RenameWorkerModal
        target={renameWorkerTarget}
        onClose={() => setRenameWorkerTarget(null)}
        onSave={saveWorkerDisplayName}
      />
      <ConfirmModal
        isOpen={Boolean(deleteTerminalSessionTarget)}
        onClose={closeDeleteTerminalSession}
        onConfirm={() => void deleteTerminalSessionAction()}
        title="Delete terminal session?"
        message={deleteTerminalSessionTarget
          ? `This removes "${deleteTerminalSessionTarget.name}" from Clanky and attempts to stop any persistent session.`
          : ""}
        confirmLabel="Delete"
        variant="danger"
        loading={deleteTerminalSessionPending}
      />
      <ConfirmModal
        isOpen={Boolean(deleteAutomationTarget)}
        onClose={() => setDeleteAutomationTarget(null)}
        onConfirm={() => void deleteAutomation()}
        title="Delete automation"
        message={deleteAutomationTarget ? `Delete "${deleteAutomationTarget.config.name}" and its runs?` : ""}
        confirmLabel="Delete automation"
        variant="danger"
        loading={deleteAutomationPending}
      />
      <ConfirmModal
        isOpen={Boolean(purgeAutomationTarget)}
        onClose={() => {
          if (!purgeAutomationPending) setPurgeAutomationTarget(null);
        }}
        onConfirm={() => void purgeAutomationRuns()}
        title="Purge automation runs"
        message={purgeAutomationTarget ? `Purge all completed, failed, skipped, interrupted, and cancelled runs for "${purgeAutomationTarget.config.name}"? This cannot be undone.` : ""}
        confirmLabel="Purge runs"
        variant="danger"
        loading={purgeAutomationPending}
      >
        {purgeError && <p role="alert" className="mt-2 text-sm text-red-600 dark:text-red-400">{purgeError}</p>}
      </ConfirmModal>
      <Modal
        isOpen={quickChatCreating}
        onClose={() => {}}
        title="Creating quick chat"
        size="sm"
        showCloseButton={false}
        closeOnOverlayClick={false}
      >
        <div className="flex items-center gap-3 text-sm text-gray-600 dark:text-gray-300">
          <span
            className="inline-block h-5 w-5 shrink-0 animate-spin rounded-full border-2 border-gray-400 border-t-transparent dark:border-gray-500"
            aria-hidden="true"
          />
          <span>Creating a new quick chat...</span>
        </div>
      </Modal>
      {chatActionModals}
    </>
  );

  const dismissModals = useCallback(() => {
    setRenameTerminalSessionTarget(null);
    if (!deleteTerminalSessionPendingRef.current) {
      setDeleteTerminalSessionTarget(null);
    }
    setUpdateWorkerTarget(null);
    setRenameWorkerTarget(null);
    if (!deleteAutomationPending) {
      setDeleteAutomationTarget(null);
    }
    if (!purgeAutomationPending) {
      setPurgeAutomationTarget(null);
    }
    dismissChatActionModals();
  }, [deleteAutomationPending, dismissChatActionModals, purgeAutomationPending]);

  return {
    editingAutomationId,
    setEditingAutomationId,
    handleAutomationSaved,
    openRenameTerminalSession,
    openDeleteTerminalSession,
    openUpdateWorker,
    openRenameWorker,
    setDeleteAutomationTarget,
    setPurgeAutomationTarget: openPurgeAutomation,
    dismissModals,
    quickChatCreating,
    handleQuickChat,
    modals,
  };
}

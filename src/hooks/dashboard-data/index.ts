import { useCallback } from "react";
import { createLogger, type ToastService } from "@pablozaiden/webapp/web";
import { type WebAppConfigState } from "@/platform/web/webapp-config";
import type { HarnessAdapter, WorkspaceType } from "@/shared";
import { useAppConfig } from "./use-app-config";
import { useWorkspaceModels } from "./use-workspace-models";
import { useWorkspaceBranches } from "./use-workspace-branches";

const log = createLogger("useDashboardData");

export interface UseDashboardDataResult {
  // Config
  remoteOnly: boolean;
  version: string | null;

  // Models
  models: import("@/contracts").ModelInfo[];
  modelsLoading: boolean;
  recentWorkspaceModel: import("@/shared").RecentWorkspaceChatModel | null;
  lastModel: import("@/shared").ModelConfig | null;
  setLastModel: (model: import("@/shared").ModelConfig | null) => void;
  modelsWorkspaceId: string | null;
  modelsAdapter: HarnessAdapter | null;
  fetchModels: (
    workspaceId: string | null,
    onError?: ToastService["error"],
    adapter?: HarnessAdapter,
  ) => Promise<void>;

  // Branches
  branches: import("@/contracts").BranchInfo[];
  branchesLoading: boolean;
  branchesWorkspaceId: string | null;
  currentBranch: string;
  defaultBranch: string;
  refreshBranchDataIfCurrent: (workspaceId: string | null) => Promise<void>;

  // Workspace change handler
  handleWorkspaceChange: (
    workspaceId: string | null,
    workspaceType?: WorkspaceType,
    onError?: ToastService["error"],
    adapter?: HarnessAdapter,
  ) => void;
  handleWorkspaceBranchesChange: (
    workspaceId: string | null,
    workspaceType?: WorkspaceType,
    onError?: ToastService["error"],
  ) => void;

  // Reset state when modal closes
  resetCreateModalState: () => void;
}

export function useDashboardData(config: WebAppConfigState["config"]): UseDashboardDataResult {
  const appConfig = useAppConfig(config);
  const workspaceModels = useWorkspaceModels();
  const workspaceBranches = useWorkspaceBranches();

  const refreshBranchData = useCallback(async (
    workspaceId: string | null,
    onError?: ToastService["error"],
  ): Promise<void> => {
    await Promise.all([
      workspaceBranches.fetchBranches(workspaceId, onError),
      workspaceBranches.fetchDefaultBranch(workspaceId, onError),
    ]);
  }, [workspaceBranches.fetchBranches, workspaceBranches.fetchDefaultBranch]);

  const refreshBranchDataIfCurrent = useCallback(async (
    workspaceId: string | null,
  ): Promise<void> => {
    if (!workspaceBranches.isCurrentWorkspace(workspaceId)) {
      return;
    }
    await refreshBranchData(workspaceId);
  }, [refreshBranchData, workspaceBranches.isCurrentWorkspace]);

  const handleWorkspaceBranchesChange = useCallback((
    workspaceId: string | null,
    workspaceType: WorkspaceType = "git",
    onError?: ToastService["error"],
  ) => {
    if (workspaceType === "git") {
      void refreshBranchData(workspaceId, onError);
    } else {
      workspaceBranches.resetBranches();
    }
  }, [refreshBranchData, workspaceBranches.resetBranches]);

  const handleWorkspaceChange = useCallback((
    workspaceId: string | null,
    workspaceType: WorkspaceType = "git",
    onError?: ToastService["error"],
    adapter?: HarnessAdapter,
  ) => {
    log.debug("Fetching workspace data", { workspaceId, adapter });
    workspaceModels.fetchModels(workspaceId, onError, adapter);
    handleWorkspaceBranchesChange(workspaceId, workspaceType, onError);
  }, [
    handleWorkspaceBranchesChange,
    workspaceModels.fetchModels,
  ]);

  const resetCreateModalState = useCallback(() => {
    workspaceModels.resetModels();
    workspaceBranches.resetBranches();
  }, [workspaceModels.resetModels, workspaceBranches.resetBranches]);

  return {
    remoteOnly: appConfig.remoteOnly,
    version: appConfig.version,
    models: workspaceModels.models,
    modelsLoading: workspaceModels.modelsLoading,
    recentWorkspaceModel: workspaceModels.recentWorkspaceModel,
    lastModel: workspaceModels.lastModel,
    setLastModel: workspaceModels.setLastModel,
    modelsWorkspaceId: workspaceModels.modelsWorkspaceId,
    modelsAdapter: workspaceModels.modelsAdapter,
    fetchModels: workspaceModels.fetchModels,
    branches: workspaceBranches.branches,
    branchesLoading: workspaceBranches.branchesLoading,
    branchesWorkspaceId: workspaceBranches.branchesWorkspaceId,
    currentBranch: workspaceBranches.currentBranch,
    defaultBranch: workspaceBranches.defaultBranch,
    refreshBranchDataIfCurrent,
    handleWorkspaceChange,
    handleWorkspaceBranchesChange,
    resetCreateModalState,
  };
}

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getChatWorkspaceId, isWorkspaceChat, type Chat, type ExecutionHostDescriptor, type Workspace } from "@/shared";
import { getWorkspaceDisplayName } from "../../lib/workspace-label";
import {
  executionHostRefsEqual,
  MANAGED_WORKTREES_SELECTED_BRANCH_VERSION,
  supportsExecutionHostCapability,
} from "@/shared/execution-host";
import type { CreateChatRequest, ImportCliSessionRequest } from "@/contracts";
import type { UseDashboardDataResult } from "../../hooks/useDashboardData";
import { useWorkspaceExecutionTargets } from "../../hooks/workspace-server-settings";
import { resolveWorkspaceBranchSelection } from "../../lib/workspace-branch-selection";
import {
  getAvailableModelKey,
  ModelSelector,
  parseModelKey,
} from "../ModelSelector";
import { getMostRecentChat, getWorkItemLastInteractionAt } from "./shell-types";
import { BranchSelector } from "../common/branch-selector";
import { RepositoryBaseFields } from "../common/repository-base-fields";
import { ProviderAuthBanner } from "../provider-auth";
import { ImportCliSessionModal } from "./import-cli-session-modal";
import type { ChatRepositoryBaseSelection } from "@/shared/repository-group";
import {
  ErrorState,
  SelectField,
  TextField,
  useHeaderActions,
  useToast,
  type ActionMenuItem,
  type WebAppRoute,
} from "@pablozaiden/webapp/web";

export function ComposeChatView({
  composeWorkspace,
  chats,
  workspaces,
  workspacesLoading,
  workspaceError,
  executionHosts,
  executionHostsLoading,
  dashboardData,
  navigateWithinShell,
  createChat,
  importCliSession,
}: {
  composeWorkspace: Workspace | null;
  chats: readonly Chat[];
  workspaces: Workspace[];
  workspacesLoading: boolean;
  workspaceError: string | null;
  executionHosts: readonly ExecutionHostDescriptor[];
  executionHostsLoading: boolean;
  dashboardData: UseDashboardDataResult;
  navigateWithinShell: (route: WebAppRoute) => void;
  createChat: (request: CreateChatRequest) => Promise<Chat>;
  importCliSession: (request: ImportCliSessionRequest) => Promise<Chat>;
}) {
  const { error: showError } = useToast();
  const {
    branches,
    branchesLoading,
    branchesWorkspaceId,
    currentBranch,
    defaultBranch,
    handleWorkspaceChange,
    models,
    modelsLoading,
    modelsWorkspaceId,
    recentWorkspaceModel,
    resetCreateModalState,
    setLastModel,
  } = dashboardData;
  const [name, setName] = useState("");
  const [startWithPlan, setStartWithPlan] = useState(false);
  const [workspaceSelectionId, setWorkspaceSelectionId] = useState(composeWorkspace?.id ?? "");
  const [selectedModel, setSelectedModel] = useState("");
  const [useWorktree, setUseWorktree] = useState(true);
  const [useChatNameAsBranch, setUseChatNameAsBranch] = useState(false);
  const [useSelectedBranchForWorktree, setUseSelectedBranchForWorktree] = useState(false);
  const [baseBranchSelection, setBaseBranchSelection] = useState({
    workspaceId: composeWorkspace?.id ?? "",
    branch: "",
  });
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [groupBases, setGroupBases] = useState<{ workspaceId: string; value: ChatRepositoryBaseSelection[] }>();
  const [customizeBases, setCustomizeBases] = useState(false);
  const loadedWorkspaceRef = useRef<string | null>(null);
  const selectedWorkspaceId = composeWorkspace?.id ?? workspaceSelectionId;

  const selectedWorkspace = useMemo(
    () => workspaces.find((workspace) => workspace.id === selectedWorkspaceId) ?? null,
    [selectedWorkspaceId, workspaces],
  );
  const recentModel = useMemo(() => {
    if (!selectedWorkspaceId) return undefined;
    const liveRecent = getMostRecentChat(chats, (chat) =>
      isWorkspaceChat(chat) && getChatWorkspaceId(chat) === selectedWorkspaceId);
    const serverRecent = modelsWorkspaceId === selectedWorkspaceId ? recentWorkspaceModel : null;
    if (
      liveRecent
      && (
        !serverRecent
        || liveRecent.config.id === serverRecent.chatId
        || getWorkItemLastInteractionAt(liveRecent) > serverRecent.lastInteractionAt
      )
    ) {
      return liveRecent.config.model;
    }
    return serverRecent?.model;
  }, [chats, modelsWorkspaceId, recentWorkspaceModel, selectedWorkspaceId]);
  const multiGit = selectedWorkspace?.workspaceType === "multi-git";
  const repositoryBases = groupBases && groupBases.workspaceId === selectedWorkspace?.id ? groupBases.value : [];
  const directRepositoryBranchCount = repositoryBases.filter((base) => base.useSelectedBranch === true).length;
  const usesDirectRepositoryBranch = multiGit && directRepositoryBranchCount > 0;
  const {
    targets: executionTargets,
    loading: executionTargetsLoading,
    refresh: refreshExecutionTargets,
  } = useWorkspaceExecutionTargets({ workspaceId: selectedWorkspace?.id });
  const selectedHost = executionTargets.find((target) => selectedWorkspace
    && executionHostRefsEqual(target.ref, selectedWorkspace.executionHostBinding.host));
  const selectedBranchSupported = Boolean(selectedHost
    && supportsExecutionHostCapability(
      selectedHost.capabilities,
      "managedWorktrees",
      MANAGED_WORKTREES_SELECTED_BRANCH_VERSION,
    ));
  const baseBranch = baseBranchSelection.workspaceId === selectedWorkspace?.id
    ? baseBranchSelection.branch
    : "";
  const setBaseBranch = useCallback((branch: string): void => {
    const workspaceId = selectedWorkspace?.id ?? "";
    setBaseBranchSelection((current) => {
      if (current.workspaceId === workspaceId && current.branch === branch) {
        return current;
      }
      return {
        workspaceId,
        branch,
      };
    });
  }, [selectedWorkspace?.id]);
  const branchDataReady = Boolean(
    selectedWorkspace
      && (selectedWorkspace.workspaceType !== "git" || (
        branchesWorkspaceId === selectedWorkspace.id
        && !branchesLoading
      )),
  );
  const selectedWorkspaceBranches = branchDataReady && selectedWorkspace?.workspaceType === "git"
    ? branches
    : [];
  const selectedWorkspaceCurrentBranch = branchDataReady ? currentBranch : "";
  const selectedWorkspaceDefaultBranch = branchDataReady ? defaultBranch : "";
  const selectedWorkspaceBaseBranch = selectedWorkspace?.workspaceType === "git" && branchDataReady
    ? resolveWorkspaceBranchSelection(
        baseBranch,
        selectedWorkspaceBranches,
        selectedWorkspaceCurrentBranch,
        selectedWorkspaceDefaultBranch,
      )
    : "";

  useEffect(() => {
    loadedWorkspaceRef.current = null;
    setWorkspaceSelectionId(composeWorkspace?.id ?? "");
    setSelectedModel("");
  }, [composeWorkspace?.id]);

  useEffect(() => {
    if (!selectedWorkspace) {
      loadedWorkspaceRef.current = null;
      resetCreateModalState();
      setSelectedModel("");
      setBaseBranch("");
      return;
    }
    const workspaceKey = `${selectedWorkspace.id}:${selectedWorkspace.directory}`;
    if (loadedWorkspaceRef.current === workspaceKey) {
      return;
    }
    loadedWorkspaceRef.current = workspaceKey;
    setSelectedModel("");
    setUseChatNameAsBranch(false);
    setUseSelectedBranchForWorktree(false);
    setBaseBranch("");
    handleWorkspaceChange(
      selectedWorkspace.id,
      selectedWorkspace.directory,
      selectedWorkspace.workspaceType,
      showError,
    );
  }, [handleWorkspaceChange, resetCreateModalState, selectedWorkspace?.directory, selectedWorkspace?.id, showError]);

  useEffect(() => {
    if (!selectedWorkspace) {
      setUseWorktree(false);
      return;
    }
    if (selectedWorkspace.workspaceType !== "git" || selectedWorkspace.allowWorktrees === false) {
      setUseWorktree(false);
      return;
    }
    setUseWorktree(true);
  }, [selectedWorkspace?.id]);

  const worktreesAllowed = selectedWorkspace?.workspaceType === "git"
    && selectedWorkspace.allowWorktrees !== false;
  const worktreeControlDisabled = !worktreesAllowed;

  useEffect(() => {
    if (!worktreesAllowed || !useWorktree) {
      setUseChatNameAsBranch(false);
      setUseSelectedBranchForWorktree(false);
    }
  }, [useWorktree, worktreesAllowed]);

  useEffect(() => {
    if (!executionTargetsLoading && selectedHost && !selectedBranchSupported) {
      setUseSelectedBranchForWorktree(false);
      setGroupBases((current) => {
        if (!selectedWorkspaceId || current?.workspaceId !== selectedWorkspaceId
          || !current.value.some((base) => base.useSelectedBranch)) {
          return current;
        }
        return {
          ...current,
          value: current.value.map(({ useSelectedBranch: _, ...rest }) => rest),
        };
      });
    }
  }, [executionTargetsLoading, selectedBranchSupported, selectedHost, selectedWorkspaceId]);

  useEffect(() => {
    if (!worktreesAllowed) {
      setUseWorktree(false);
    }
  }, [selectedWorkspace?.id, worktreesAllowed]);

  useEffect(() => {
    if (!selectedWorkspace || selectedWorkspace.workspaceType !== "git") {
      setBaseBranch("");
      return;
    }
    if (!branchDataReady) {
      return;
    }
    const nextBranch = resolveWorkspaceBranchSelection(
      baseBranch,
      selectedWorkspaceBranches,
      selectedWorkspaceCurrentBranch,
      selectedWorkspaceDefaultBranch,
    );
    if (baseBranch !== nextBranch) {
      setBaseBranch(nextBranch);
    }
  }, [
    baseBranch,
    branchDataReady,
    selectedWorkspace?.id,
    selectedWorkspace?.workspaceType,
    selectedWorkspaceBranches,
    selectedWorkspaceCurrentBranch,
    selectedWorkspaceDefaultBranch,
    setBaseBranch,
  ]);

  async function handleSubmit(): Promise<void> {
    if (!selectedWorkspace) {
      showError("Select a workspace first");
      return;
    }
    if (selectedWorkspace.workspaceType === "git" && !branchDataReady) {
      showError("Wait for branches to load for the selected workspace");
      return;
    }
    if (useSelectedBranchForWorktree && !selectedWorkspaceBaseBranch) {
      showError("Select a branch first");
      return;
    }
    if ((useSelectedBranchForWorktree || usesDirectRepositoryBranch) && !selectedBranchSupported) {
      showError("Using the selected branch directly requires managed worktrees v3 on the execution host");
      return;
    }
    const parsedModel = parseModelKey(effectiveSelectedModel);
    if (!parsedModel) {
      showError("Select a model first");
      return;
    }

    setIsSubmitting(true);
    try {
      const chat = await createChat({
        name: name.trim(),
        workspaceId: selectedWorkspace.id,
        model: {
          providerID: parsedModel.providerID,
          modelID: parsedModel.modelID,
          variant: parsedModel.variant ?? "",
        },
        useWorktree: multiGit || (worktreesAllowed && useWorktree),
        ...(multiGit && repositoryBases.length ? { repositoryBases } : {}),
        ...(!multiGit && worktreesAllowed && useWorktree && useSelectedBranchForWorktree
          ? { useSelectedBranchForWorktree: true }
          : {}),
        ...(!multiGit && worktreesAllowed && useWorktree && !useSelectedBranchForWorktree && useChatNameAsBranch
          ? { useChatNameAsBranch: true }
          : {}),
        ...(selectedWorkspace.workspaceType === "git"
          ? { baseBranch: selectedWorkspaceBaseBranch }
          : {}),
        quick: false,
        ...(startWithPlan ? { startWithPlan: true } : {}),
      });
      setLastModel({
        providerID: parsedModel.providerID,
        modelID: parsedModel.modelID,
        variant: parsedModel.variant,
      });
      navigateWithinShell({ view: "chat", chatId: chat.config.id });
    } catch (error) {
      showError(error instanceof Error ? error.message : "Failed to create chat");
    } finally {
      setIsSubmitting(false);
    }
  }

  const modelOptions = modelsWorkspaceId === selectedWorkspaceId ? models : [];
  const modelOptionsLoading = Boolean(selectedWorkspace) && (
    modelsLoading || modelsWorkspaceId !== selectedWorkspaceId
  );
  const effectiveSelectedModel = modelOptions.length > 0
    ? selectedModel || (recentModel && getAvailableModelKey(modelOptions, recentModel))
      || getAvailableModelKey(modelOptions)
    : "";
  const canSubmit = !isSubmitting
    && (!multiGit || selectedWorkspace?.allowWorktrees !== false)
    && (selectedWorkspace?.workspaceType !== "git" || branchDataReady)
    && (!useSelectedBranchForWorktree || Boolean(selectedWorkspaceBaseBranch))
    && (!(useSelectedBranchForWorktree || usesDirectRepositoryBranch) || selectedBranchSupported)
    && !modelOptionsLoading
    && Boolean(selectedWorkspace)
    && Boolean(effectiveSelectedModel);
  const headerActions = useMemo(() => [{
    id: "create-chat",
    label: "Create",
    systemImage: "plus.bubble",
    onAction: () => void handleSubmit(),
    disabled: !canSubmit,
    loading: isSubmitting,
  }], [canSubmit, handleSubmit, isSubmitting]);
  const headerOverflowActions = useMemo<ActionMenuItem[]>(() => [{
    id: "import-cli-session",
    label: "Import CLI Session",
    systemImage: "square.and.arrow.down",
    onAction: () => setImportModalOpen(true),
    disabled: isSubmitting,
  }], [isSubmitting]);
  useHeaderActions({ primary: headerActions, overflow: headerOverflowActions });

  return (
    <>
      <div className="space-y-5">
          <TextField
            id="chat-name"
            label="Name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Repository pairing session"
          />

        <div>
          <SelectField
            id="chat-workspace"
            label="Workspace"
            value={selectedWorkspaceId}
            onChange={(event) => setWorkspaceSelectionId(event.target.value)}
            disabled={Boolean(composeWorkspace) || workspacesLoading}
          >
            <option value="">
              {workspacesLoading ? "Loading workspaces..." : "Select a workspace"}
            </option>
            {workspaces.map((workspace) => (
              <option key={workspace.id} value={workspace.id}>
                  {getWorkspaceDisplayName(workspace)}
                </option>
            ))}
          </SelectField>
          {workspaceError && (
            <ErrorState title="Unable to load workspaces" description={workspaceError} />
          )}
        </div>

        {selectedWorkspace ? (
          <ProviderAuthBanner
            host={selectedWorkspace.executionHostBinding.host}
            hostName={selectedHost?.name}
            providerID={selectedWorkspace.serverSettings.agent.provider}
            onAuthenticated={() => {
              handleWorkspaceChange(
                selectedWorkspace.id,
                selectedWorkspace.directory,
                selectedWorkspace.workspaceType,
                showError,
              );
            }}
          />
        ) : null}

        <div>
          <label htmlFor="chat-model" className="block text-sm font-medium text-gray-700 dark:text-gray-300">
            Model
          </label>
          <ModelSelector
            key={selectedWorkspaceId}
            id="chat-model"
            value={effectiveSelectedModel}
            onChange={setSelectedModel}
            models={modelOptions}
            loading={modelOptionsLoading}
            showDisconnected
            variantDiscovery={selectedWorkspace ? {
              workspaceId: selectedWorkspace.id,
            } : undefined}
            className="mt-1 block w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-gray-900 shadow-sm focus:border-gray-500 focus:outline-none focus:ring-1 focus:ring-gray-300 dark:border-gray-600 dark:bg-neutral-700 dark:text-gray-100 dark:focus:ring-gray-600"
            emptyText="Select a workspace to load models"
          />
        </div>

        <label className="flex items-center gap-3 text-sm font-medium text-gray-700 dark:text-gray-300">
          <input
            type="checkbox"
            checked={startWithPlan}
            onChange={(event) => setStartWithPlan(event.target.checked)}
            className="h-4 w-4 rounded border-gray-300 text-gray-700 focus:ring-gray-500 dark:border-gray-600 dark:bg-neutral-700"
          />
          Start with a plan
        </label>

        {selectedWorkspace?.workspaceType === "git" && (
          <BranchSelector
            selectedBranch={selectedWorkspaceBaseBranch}
            onBranchChange={setBaseBranch}
            branches={selectedWorkspaceBranches}
            branchesLoading={!branchDataReady}
            defaultBranch={selectedWorkspaceDefaultBranch}
            currentBranch={selectedWorkspaceCurrentBranch}
            label={useSelectedBranchForWorktree ? "Worktree Branch" : "Base Branch"}
            helpText={useSelectedBranchForWorktree
              ? "The worktree uses this branch directly. A remote branch is checked out as a local tracking branch."
              : undefined}
          />
        )}

        {selectedWorkspace?.workspaceType === "git" && (
          <div>
          <label className="flex items-start gap-3">
            <input
              type="checkbox"
              checked={worktreesAllowed ? useWorktree : false}
              onChange={(event) => setUseWorktree(event.target.checked)}
              disabled={worktreeControlDisabled}
              className="mt-1 h-4 w-4 rounded border-gray-300 text-gray-700 focus:ring-gray-500 disabled:opacity-60 dark:border-gray-600 dark:bg-neutral-700 dark:text-gray-300"
            />
            <div className={`flex-1 ${worktreeControlDisabled ? "opacity-60" : ""}`}>
              <span className="block text-sm font-medium text-gray-700 dark:text-gray-300">
                Use worktree
              </span>
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                Keep the chat session isolated in its own Clanky worktree when supported.
              </p>
            </div>
          </label>
        </div>
        )}

        {worktreesAllowed && useWorktree && (
          <div>
            <label className="flex items-start gap-3">
              <input
                type="checkbox"
                checked={useSelectedBranchForWorktree}
                disabled={executionTargetsLoading || !selectedBranchSupported}
                onChange={(event) => {
                  const selected = event.target.checked;
                  setUseSelectedBranchForWorktree(selected);
                  if (selected) {
                    setUseChatNameAsBranch(false);
                  }
                }}
                className="mt-1 h-4 w-4 rounded border-gray-300 text-gray-700 focus:ring-gray-500 disabled:opacity-60 dark:border-gray-600 dark:bg-neutral-700 dark:text-gray-300"
              />
              <div className="flex-1">
                <span className="block text-sm font-medium text-gray-700 dark:text-gray-300">
                  Use selected branch directly
                </span>
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                  Worktrees on the same branch share one Git reference; commits in either worktree advance it for both.
                </p>
              </div>
            </label>
            {!selectedBranchSupported && (
              <p className="mt-1 pl-8 text-xs text-gray-500 dark:text-gray-400">
                {executionTargetsLoading
                  ? "Checking execution host support..."
                  : selectedHost
                    ? "Update the execution host worker to support managed worktrees v3."
                    : "Unable to verify execution host support."}
                {!executionTargetsLoading && (
                  <button
                    type="button"
                    onClick={() => void refreshExecutionTargets()}
                    className="ml-2 underline"
                  >
                    Recheck
                  </button>
                )}
              </p>
            )}
          </div>
        )}

        {worktreesAllowed && useWorktree && !useSelectedBranchForWorktree && (
        <label className="flex items-start gap-3">
          <input
            type="checkbox"
            checked={useChatNameAsBranch}
            onChange={(event) => setUseChatNameAsBranch(event.target.checked)}
            className="mt-1 h-4 w-4 rounded border-gray-300 text-gray-700 focus:ring-gray-500 dark:border-gray-600 dark:bg-neutral-700 dark:text-gray-300"
          />
          <div className="flex-1">
            <span className="block text-sm font-medium text-gray-700 dark:text-gray-300">
              Use chat name as branch name
            </span>
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
              Uses a Git-safe version of this name without the usual prefix or ID suffix.
            </p>
          </div>
        </label>
        )}

        {multiGit && selectedWorkspace ? (
          <div className="space-y-3">
            <button type="button" className="text-sm font-medium underline" aria-expanded={customizeBases}
              onClick={() => setCustomizeBases(!customizeBases)}>
              Base branches: {repositoryBases.length
                ? `${repositoryBases.length} customized${directRepositoryBranchCount ? `, ${directRepositoryBranchCount} direct` : ""}`
                : "workspace defaults"}
            </button>
            {customizeBases ? (
              <RepositoryBaseFields
                key={selectedWorkspace.id}
                workspace={selectedWorkspace}
                value={repositoryBases}
                onChange={(value) => setGroupBases({ workspaceId: selectedWorkspace.id, value })}
                directBranch={{
                  supported: selectedBranchSupported,
                  checking: executionTargetsLoading,
                  hostKnown: Boolean(selectedHost),
                  onRecheck: () => void refreshExecutionTargets(),
                }}
              />
            ) : null}
            {selectedWorkspace.allowWorktrees === false ? <p role="status">Worktrees are disabled for this workspace.</p> : null}
          </div>
        ) : null}

        {selectedWorkspace?.workspaceType === "directory" && (
        <p className="text-sm text-gray-500 dark:text-gray-400">
          This chat runs directly at the selected path without branches or worktrees.
        </p>
        )}

      </div>

      <ImportCliSessionModal
        isOpen={importModalOpen}
        onClose={() => setImportModalOpen(false)}
        executionHosts={executionHosts}
        executionHostsLoading={executionHostsLoading}
        workspaces={workspaces}
        initialWorkspaceId={selectedWorkspaceId || undefined}
        chats={chats}
        onImportCliSession={importCliSession}
        onImported={(chat) => {
          navigateWithinShell({ view: "chat", chatId: chat.config.id });
        }}
      />
    </>
  );
}

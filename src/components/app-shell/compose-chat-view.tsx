import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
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
import { BranchOption, ChatOption } from "./chat-option";
import { DestinationIcon } from "./destination-section";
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
  const formId = useId();
  const headerActions = useMemo(() => [{
    id: "cancel-create-chat",
    label: "Cancel",
    systemImage: "xmark",
    onAction: () => navigateWithinShell(composeWorkspace ? { view: "workspace", workspaceId: composeWorkspace.id } : { view: "home" }),
    disabled: isSubmitting,
  }, {
    id: "create-chat",
    label: "Create",
    icon: <DestinationIcon name="plus" />,
    systemImage: "plus.bubble",
    form: formId,
    disabled: !canSubmit,
    loading: isSubmitting,
  }], [canSubmit, composeWorkspace, formId, isSubmitting, navigateWithinShell]);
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
      <form
        id={formId}
        onSubmit={(event) => {
          if (event.target !== event.currentTarget) return;
          event.preventDefault();
          if (canSubmit) void handleSubmit();
        }}
        className="mx-auto flex max-w-[690px] flex-col gap-6 pt-2 sm:pt-5"
      >
        <TextField
          id="chat-name"
          label="Name"
          fieldWidth="full"
          value={name}
          onChange={(event) => setName(event.target.value)}
        />

        {!composeWorkspace && (
          <SelectField
            id="chat-workspace"
            label="Workspace"
            fieldWidth="full"
            value={selectedWorkspaceId}
            onChange={(event) => setWorkspaceSelectionId(event.target.value)}
            disabled={workspacesLoading}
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
        )}
        {workspaceError && (
          <ErrorState title="Unable to load workspaces" description={workspaceError} />
        )}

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
          <label htmlFor="chat-model" className="mb-2 block text-[15px] font-medium">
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
            className="wapp-input wapp-input-full"
            emptyText="Select a workspace to load models"
          />
        </div>

        <div>
          {selectedWorkspace?.workspaceType === "git" ? (
            <>
              <BranchOption
                selectedBranch={selectedWorkspaceBaseBranch}
                onBranchChange={setBaseBranch}
                branches={selectedWorkspaceBranches}
                branchesLoading={!branchDataReady}
                defaultBranch={selectedWorkspaceDefaultBranch}
                currentBranch={selectedWorkspaceCurrentBranch}
                label={useSelectedBranchForWorktree ? "Worktree branch" : "Base branch"}
              />
              <ChatOption icon={<DestinationIcon name="folder" />} label="Use worktree"
                checked={worktreesAllowed && useWorktree} disabled={worktreeControlDisabled} onChange={setUseWorktree} />
            </>
          ) : null}
          <ChatOption icon={<DestinationIcon name="document" />} label="Start with a plan"
            checked={startWithPlan} onChange={setStartWithPlan} />
        </div>

        {worktreesAllowed && useWorktree && (
          <details className="group">
            <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2.5 text-[17px] font-semibold [&::-webkit-details-marker]:hidden">
              <DestinationIcon name="next" className="group-open:rotate-90" />Branch options
            </summary>
            <div className="rounded-xl bg-(--wapp-surface) p-2 sm:px-5 sm:py-4">
              <ChatOption
                label="Use selected branch directly"
                checked={useSelectedBranchForWorktree}
                disabled={executionTargetsLoading || !selectedBranchSupported}
                onChange={(selected) => {
                  setUseSelectedBranchForWorktree(selected);
                  if (selected) {
                    setUseChatNameAsBranch(false);
                  }
                }}
              />
              {useSelectedBranchForWorktree ? (
                <p className="px-2.5 text-sm text-(--wapp-muted)">
                  Worktrees on the same branch share one Git reference; commits in either worktree advance it for both.
                </p>
              ) : (
                <ChatOption label="Use chat name as branch name" checked={useChatNameAsBranch} onChange={setUseChatNameAsBranch} />
              )}
              {!selectedBranchSupported && (
                <p className="mt-1 px-2.5 text-sm text-(--wapp-muted)">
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
          </details>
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
          <p className="text-sm text-(--wapp-muted)">
            This chat runs directly at the selected path without branches or worktrees.
          </p>
        )}

      </form>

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

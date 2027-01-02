import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  type AutomationRun,
  type Chat,
  type ExecutionHostDescriptor,
  type Workspace,
} from "@/shared";
import { createAgentSettings, getHarnessAdapterForProvider } from "@/shared/settings";
import type { ChatAgentConfigInput, DiscoveredAgentConfig } from "@/shared/agent-profile";
import { apiRequest } from "../../lib/api-client";
import { getWorkspaceDisplayName } from "../../lib/workspace-label";
import { listWorkspaceAgents } from "../../lib/workspace-agents-api";
import { automationRunPath } from "../../hooks/useAutomations";
import {
  executionHostRefsEqual,
  MANAGED_WORKTREES_SELECTED_BRANCH_VERSION,
  supportsExecutionHostCapability,
} from "@/shared/execution-host";
import type { CreateChatRequest, ImportCliSessionRequest } from "@/contracts";
import type { UseDashboardDataResult } from "../../hooks/useDashboardData";
import { useMultiProviderWorkspaceModels } from "../../hooks/useMultiProviderWorkspaceModels";
import { useWorkspaceExecutionTargets } from "../../hooks/workspace-server-settings";
import { resolveWorkspaceBranchSelection } from "../../lib/workspace-branch-selection";
import {
  getAvailableScopedModelKey,
  ModelSelector,
  parseScopedModelKey,
} from "../ModelSelector";
import { BranchOption, ChatOption, ChatSelectOption } from "./chat-option";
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
  automationLink,
  initialAgentRun,
  composeWorkspace,
  returnToHome = false,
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
  automationLink?: { context: NonNullable<CreateChatRequest["automationContext"]>; back: WebAppRoute };
  initialAgentRun?: { runId: string; step?: string; back?: WebAppRoute };
  composeWorkspace: Workspace | null;
  returnToHome?: boolean;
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
    handleWorkspaceBranchesChange,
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
  const [advancedOpen, setAdvancedOpen] = useState(Boolean(initialAgentRun));
  const [agentSelection, setAgentSelection] = useState(initialAgentRun ? "__run__" : "");
  const [customAgentPath, setCustomAgentPath] = useState("");
  const [discoveredAgents, setDiscoveredAgents] = useState<DiscoveredAgentConfig[]>([]);
  const [agentsLoading, setAgentsLoading] = useState(false);
  const [agentsError, setAgentsError] = useState<string | null>(null);
  const [groupBases, setGroupBases] = useState<{ workspaceId: string; value: ChatRepositoryBaseSelection[] }>();
  const [customizeBases, setCustomizeBases] = useState(false);
  const loadedWorkspaceRef = useRef<string | null>(null);
  const userEditedBranchRef = useRef(false);
  const userEditedBasesRef = useRef(false);
  const selectedWorkspaceId = composeWorkspace?.id ?? workspaceSelectionId;
  const linkedRunId = initialAgentRun?.runId
    ?? (automationLink && "runId" in automationLink.context ? automationLink.context.runId : undefined);

  const selectedWorkspace = useMemo(
    () => workspaces.find((workspace) => workspace.id === selectedWorkspaceId) ?? null,
    [selectedWorkspaceId, workspaces],
  );
  const workspaceModels = useMultiProviderWorkspaceModels({
    workspace: selectedWorkspace,
    chats,
    includeRecent: true,
  });
  const manualSelection = useMemo(
    () => (selectedModel ? parseScopedModelKey(selectedModel) : null),
    [selectedModel],
  );
  const resolvedManualModel = manualSelection
    ? getAvailableScopedModelKey(workspaceModels.providerGroups, manualSelection)
    : "";
  const effectiveSelectedModel = resolvedManualModel || workspaceModels.resolveDefaultScopedModelKey();
  const parsedSelection = useMemo(
    () => parseScopedModelKey(effectiveSelectedModel),
    [effectiveSelectedModel],
  );
  const effectiveAdapter = parsedSelection?.adapter ?? selectedWorkspace?.serverSettings.agent.adapter;
  const configuredProviders = useMemo(
    () => workspaceModels.providerGroups.map((group) => createAgentSettings(group.adapter).provider),
    [workspaceModels.providerGroups],
  );
  const modelOptionsLoading = Boolean(selectedWorkspace) && workspaceModels.loading;
  const modelSelectionReady = Boolean(resolvedManualModel) || workspaceModels.allSettled;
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
    userEditedBranchRef.current = false;
    userEditedBasesRef.current = false;
    setSelectedModel("");
    setUseChatNameAsBranch(false);
    setUseSelectedBranchForWorktree(false);
    const backRoute = automationLink?.back ?? initialAgentRun?.back;
    const branch = backRoute?.["branch"];
    const repository = backRoute?.["repository"];
    if (branch && repository && multiGit) {
      setGroupBases({ workspaceId: selectedWorkspace.id, value: [{ repository, ref: branch }] });
    }
    setBaseBranch(branch?.replace(/^refs\/(?:heads|remotes)\//, "") ?? "");
    handleWorkspaceBranchesChange(
      selectedWorkspace.id,
      selectedWorkspace.workspaceType,
      showError,
    );
  }, [
    handleWorkspaceBranchesChange,
    resetCreateModalState,
    selectedWorkspace?.directory,
    selectedWorkspace?.id,
    showError,
  ]);

  const selectedWorkspaceType = selectedWorkspace?.workspaceType;
  useEffect(() => {
    if (!linkedRunId || !selectedWorkspaceId) {
      return;
    }
    if (selectedWorkspaceType !== "git" && selectedWorkspaceType !== "multi-git") {
      return;
    }
    const workspaceId = selectedWorkspaceId;
    const workspaceType = selectedWorkspaceType;
    const controller = new AbortController();
    void apiRequest<AutomationRun>(automationRunPath(linkedRunId), {
      signal: controller.signal,
      action: "Load automation run",
    })
      .then((run) => {
        if (controller.signal.aborted) return;
        const source = run.configSnapshot?.source;
        if (!source) return;
        if (workspaceType === "multi-git" && !userEditedBasesRef.current) {
          const bases: ChatRepositoryBaseSelection[] = [];
          const seen = new Set<string>();
          const pushBase = (repository?: string, ref?: string) => {
            if (!repository || !ref || seen.has(repository)) return;
            if (!/^refs\/(?:heads|remotes)\/[^\s]+$/.test(ref)) return;
            seen.add(repository);
            bases.push({ repository, ref });
          };
          pushBase(source.repository, source.ref);
          for (const dep of source.dependencies ?? []) {
            pushBase(dep.repository, dep.ref);
          }
          if (bases.length > 0) {
            setGroupBases({ workspaceId, value: bases });
          }
        } else if (workspaceType === "git" && source.ref && !userEditedBranchRef.current) {
          setBaseBranch(source.ref.replace(/^refs\/(?:heads|remotes)\//, ""));
        }
      })
      .catch(() => {
        // Fall back to workspace defaults or return-route branch if the run summary cannot be fetched.
      });
    return () => controller.abort();
  }, [linkedRunId, selectedWorkspaceId, selectedWorkspaceType, setBaseBranch]);

  const worktreesAllowed = selectedWorkspace?.workspaceType === "git"
    && selectedWorkspace.allowWorktrees !== false;
  const worktreeControlDisabled = !worktreesAllowed;

  // Only initialize on workspace changes; lifting a restriction must not opt the user in.
  useEffect(() => {
    setUseWorktree(worktreesAllowed);
  }, [selectedWorkspace?.id]);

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
    if (selectedWorkspace?.workspaceType !== "git") {
      setBaseBranch("");
      return;
    }
    if (!branchDataReady) {
      return;
    }
    if (baseBranch !== selectedWorkspaceBaseBranch) {
      setBaseBranch(selectedWorkspaceBaseBranch);
    }
  }, [
    baseBranch,
    branchDataReady,
    selectedWorkspace?.id,
    selectedWorkspace?.workspaceType,
    selectedWorkspaceBaseBranch,
    setBaseBranch,
  ]);

  useEffect(() => {
    if (!advancedOpen || !selectedWorkspace) {
      return;
    }
    const controller = new AbortController();
    setAgentsLoading(true);
    setAgentsError(null);
    void listWorkspaceAgents(selectedWorkspace.id, controller.signal)
      .then((response) => {
        if (!controller.signal.aborted) {
          setDiscoveredAgents(response.agents);
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setAgentsError(error instanceof Error ? error.message : String(error));
          setDiscoveredAgents([]);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setAgentsLoading(false);
        }
      });
    return () => controller.abort();
  }, [advancedOpen, selectedWorkspace?.id]);

  useEffect(() => {
    if (!initialAgentRun) {
      setAgentSelection("");
      setCustomAgentPath("");
    }
    setDiscoveredAgents([]);
    setAgentsError(null);
  }, [selectedWorkspace?.id]);

  async function handleSubmit(workspace: Workspace): Promise<void> {
    const selection = parseScopedModelKey(effectiveSelectedModel);
    if (!selection) {
      showError("Select a model first");
      return;
    }

    let agentConfig: ChatAgentConfigInput | undefined;
    if (agentSelection === "__run__" && initialAgentRun) {
      agentConfig = {
        automationRunId: initialAgentRun.runId,
        ...(initialAgentRun.step ? { automationStep: initialAgentRun.step } : {}),
      };
    } else if (agentSelection === "__custom__") {
      const trimmedPath = customAgentPath.trim();
      if (!trimmedPath) {
        showError("Enter an agent configuration path");
        return;
      }
      agentConfig = { path: trimmedPath };
    } else if (agentSelection) {
      agentConfig = { path: agentSelection };
    }

    setIsSubmitting(true);
    try {
      const chat = await createChat({
        name: name.trim(),
        automationContext: automationLink?.context,
        ...(agentConfig ? { agentConfig } : {}),
        workspaceId: workspace.id,
        adapter: selection.adapter,
        model: selection.model,
        useWorktree: multiGit || (worktreesAllowed && useWorktree),
        ...(multiGit && repositoryBases.length ? { repositoryBases } : {}),
        ...(!multiGit && worktreesAllowed && useWorktree && useSelectedBranchForWorktree
          ? { useSelectedBranchForWorktree: true }
          : {}),
        ...(!multiGit && worktreesAllowed && useWorktree && !useSelectedBranchForWorktree && useChatNameAsBranch
          ? { useChatNameAsBranch: true }
          : {}),
        ...(workspace.workspaceType === "git" && selectedWorkspaceBaseBranch
          ? { baseBranch: selectedWorkspaceBaseBranch }
          : {}),
        quick: false,
        ...(startWithPlan ? { startWithPlan: true } : {}),
      });
      setLastModel(selection.model);
      navigateWithinShell({ ...(automationLink?.back ?? initialAgentRun?.back), view: "chat", chatId: chat.config.id });
    } catch (error) {
      showError(error instanceof Error ? error.message : "Failed to create chat");
    } finally {
      setIsSubmitting(false);
    }
  }

  const canSubmit = !isSubmitting
    && selectedWorkspace !== null
    && (!multiGit || selectedWorkspace.allowWorktrees !== false)
    && (selectedWorkspace.workspaceType !== "git" || branchDataReady)
    && (!useSelectedBranchForWorktree || Boolean(selectedWorkspaceBaseBranch))
    && (!(useSelectedBranchForWorktree || usesDirectRepositoryBranch) || selectedBranchSupported)
    && (agentSelection !== "__custom__" || Boolean(customAgentPath.trim()))
    && !modelOptionsLoading
    && modelSelectionReady
    && Boolean(parsedSelection);
  const formId = useId();
  const headerActions = useMemo(() => [{
    id: "cancel-create-chat",
    label: "Cancel",
    systemImage: "xmark",
    onAction: () => navigateWithinShell(automationLink?.back ?? initialAgentRun?.back ?? (
      !returnToHome && composeWorkspace
        ? { view: "workspace", workspaceId: composeWorkspace.id }
        : { view: "home" }),
    ),
    disabled: isSubmitting,
  }, {
    id: "create-chat",
    label: "Create",
    icon: <DestinationIcon name="plus" />,
    systemImage: "plus.bubble",
    form: formId,
    disabled: !canSubmit,
    loading: isSubmitting,
  }], [automationLink, canSubmit, composeWorkspace, formId, initialAgentRun, isSubmitting, navigateWithinShell, returnToHome]);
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
          if (canSubmit) void handleSubmit(selectedWorkspace);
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

        {selectedWorkspace && configuredProviders.length > 0 ? (
          <ProviderAuthBanner
            host={selectedWorkspace.executionHostBinding.host}
            hostName={selectedHost?.name}
            providerIDs={configuredProviders}
            onAuthenticated={(providerID) => {
              workspaceModels.retryAdapter(getHarnessAdapterForProvider(providerID));
            }}
          />
        ) : null}

        <div>
          <label htmlFor="chat-model" className="mb-2 block text-[15px] font-medium">
            Model
          </label>
          <ModelSelector
            key={selectedWorkspaceId || "none"}
            id="chat-model"
            value={effectiveSelectedModel}
            onChange={setSelectedModel}
            providerGroups={workspaceModels.providerGroups}
            loading={modelOptionsLoading}
            disabled={isSubmitting || !selectedWorkspace}
            showDisconnected
            error={workspaceModels.error}
            onRetry={workspaceModels.refreshAll}
            className="wapp-input wapp-input-full"
            emptyText="Select a workspace to load models"
          />
        </div>

        <div>
          {selectedWorkspace?.workspaceType === "git" ? (
            <>
              <BranchOption
                selectedBranch={selectedWorkspaceBaseBranch}
                onBranchChange={(branch) => {
                  userEditedBranchRef.current = true;
                  setBaseBranch(branch);
                }}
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
                onChange={(value) => {
                  userEditedBasesRef.current = true;
                  setGroupBases({ workspaceId: selectedWorkspace.id, value });
                }}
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

        {selectedWorkspace && (
          <details
            className="group"
            open={advancedOpen}
            onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
          >
            <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2.5 text-[17px] font-semibold [&::-webkit-details-marker]:hidden">
              <DestinationIcon name="next" className="group-open:rotate-90" />Advanced
            </summary>
            <div className="rounded-xl bg-(--wapp-surface) p-2 sm:px-5 sm:py-4">
              <ChatSelectOption
                id="chat-agent-config"
                label="Agent configuration"
                value={agentSelection}
                valueLabel={(() => {
                  if (agentsLoading && !initialAgentRun) return "Loading…";
                  if (!agentSelection) return "None";
                  if (agentSelection === "__run__") {
                    return initialAgentRun?.step ? `Automation run (${initialAgentRun.step})` : "Automation run";
                  }
                  if (agentSelection === "__custom__") return "Custom path…";
                  const matched = discoveredAgents.find((agent) => agent.path === agentSelection);
                  if (!matched) return agentSelection;
                  const baseLabel = matched.kind === "automation" ? `${matched.name} (Automation)` : matched.name;
                  return matched.issue ? `${baseLabel} — Invalid` : baseLabel;
                })()}
                onChange={(next) => {
                  setAgentSelection(next);
                  const matched = discoveredAgents.find((agent) => agent.path === next);
                  if (matched?.model) {
                    const preferredAdapters = effectiveAdapter
                      ? [
                          effectiveAdapter,
                          ...workspaceModels.orderedAdapters.filter((adapter) => adapter !== effectiveAdapter),
                        ]
                      : workspaceModels.orderedAdapters;
                    for (const adapter of preferredAdapters) {
                      const preferredKey = getAvailableScopedModelKey(workspaceModels.providerGroups, {
                        adapter,
                        model: matched.model,
                      });
                      if (preferredKey) {
                        setSelectedModel(preferredKey);
                        break;
                      }
                    }
                  }
                }}
                disabled={agentsLoading && !initialAgentRun}
              >
                <option value="">None</option>
                {initialAgentRun && (
                  <option value="__run__">
                    {initialAgentRun.step ? `Automation run (${initialAgentRun.step})` : "Automation run"}
                  </option>
                )}
                {discoveredAgents.map((agent) => (
                  <option key={agent.path} value={agent.path} disabled={Boolean(agent.issue)}>
                    {agent.kind === "automation" ? `${agent.name} (Automation)` : agent.name}
                    {agent.issue ? " — Invalid" : ""}
                  </option>
                ))}
                <option value="__custom__">Custom path…</option>
              </ChatSelectOption>
              {agentsError && (
                <div className="mt-2 px-2.5 pb-2">
                  <ErrorState title="Unable to load agent configurations" description={agentsError} />
                </div>
              )}
              {agentSelection === "__custom__" && (
                <div className="mt-2 px-2.5 pb-2">
                  <TextField
                    id="chat-agent-config-path"
                    label="Config path"
                    fieldWidth="full"
                    value={customAgentPath}
                    onChange={(event) => setCustomAgentPath(event.target.value)}
                    placeholder=".clanky/agents/my-agent/agent.json"
                    className="font-mono"
                  />
                </div>
              )}
            </div>
          </details>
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

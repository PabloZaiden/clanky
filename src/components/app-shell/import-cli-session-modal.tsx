import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AGENT_PROVIDER_IDS,
  CLI_SESSION_IMPORT_BASE_VERSION,
  MANAGED_WORKTREES_SELECTED_BRANCH_VERSION,
  executionHostRefsEqual,
  getChatWorkspaceId,
  getExecutionHostAgentProvider,
  getExecutionHostSourceId,
  isWorkspaceChat,
  supportsExecutionHostCapability,
  type AgentProvider,
  type Chat,
  type CliSessionSummary,
  type ExecutionHostDescriptor,
  type ModelConfig,
  type RecentExecutionHostChatModel,
  type Workspace,
} from "@/shared";
import {
  createAgentSettings,
  getHarnessAdapterForProvider,
  isAgentProvider,
  type HarnessAdapter,
} from "@/shared/settings";
import type { ChatRepositoryBaseSelection } from "@/shared/repository-group";
import type {
  ExecutionHostWorkingDirectory,
  ImportCliSessionRequest,
} from "@/contracts";
import {
  EmptyState,
  ErrorState,
  FormActions,
  LoadingState,
  Modal,
  SelectField,
  TextField,
  useToast,
} from "@pablozaiden/webapp/web";
import { getAgentProviderLabel } from "../../constants/agent-providers";
import { useWorkspaceBranches } from "../../hooks/dashboard-data/use-workspace-branches";
import { useWorkspaceModels } from "../../hooks/dashboard-data/use-workspace-models";
import { useWorkspaceExecutionTargets } from "../../hooks/workspace-server-settings";
import { apiRequest } from "../../lib/api-client";
import { listExecutionHostCliSessions } from "../../lib/cli-session-import-api";
import { isAbortError } from "../../lib/request-lifecycle";
import { resolveWorkspaceBranchSelection } from "../../lib/workspace-branch-selection";
import { getWorkspaceDisplayName } from "../../lib/workspace-label";
import { formatRelativeTime } from "../../utils/format";
import { getAvailableModelKey, ModelSelector, parseModelKey } from "../ModelSelector";
import { BranchSelector } from "../common/branch-selector";
import { Button } from "../common";
import { RepositoryBaseFields } from "../common/repository-base-fields";
import { ProviderAuthBanner } from "../provider-auth";
import { getMostRecentChat, getWorkItemLastInteractionAt } from "./shell-types";
import { useExecutionHostModelDiscovery } from "./use-execution-host-model-discovery";

type ImportDestinationKind = "workspace" | "execution_host";

interface ExecutionHostDestinationState {
  directory: string;
  adapter: HarnessAdapter;
  model: ModelConfig | null;
  ready: boolean;
}

export interface ImportCliSessionModalProps {
  isOpen: boolean;
  onClose: () => void;
  executionHosts: readonly ExecutionHostDescriptor[];
  executionHostsLoading: boolean;
  workspaces: readonly Workspace[];
  initialWorkspaceId?: string;
  initialExecutionHost?: ExecutionHostDescriptor;
  chats: readonly Chat[];
  onImportCliSession: (request: ImportCliSessionRequest) => Promise<Chat>;
  onImported: (chat: Chat) => void;
}

function executionHostApiPath(host: ExecutionHostDescriptor): string {
  const id = getExecutionHostSourceId(host.ref);
  return `/api/execution-hosts/${host.ref.kind}/${encodeURIComponent(id)}`;
}

function defaultHostKey(
  executionHosts: readonly ExecutionHostDescriptor[],
  initialWorkspace: Workspace | null,
  initialExecutionHost?: ExecutionHostDescriptor,
): string {
  if (initialExecutionHost) {
    const matched = executionHosts.find((host) =>
      executionHostRefsEqual(host.ref, initialExecutionHost.ref),
    );
    if (matched) {
      return matched.targetKey;
    }
    return initialExecutionHost.targetKey;
  }
  if (initialWorkspace) {
    const matched = executionHosts.find((host) =>
      executionHostRefsEqual(host.ref, initialWorkspace.executionHostBinding.host),
    );
    if (matched) {
      return matched.targetKey;
    }
  }
  const supportedAvailable = executionHosts.find((host) =>
    host.acceptRemoteExecution
      && supportsExecutionHostCapability(
        host.capabilities,
        "cliSessionImport",
        CLI_SESSION_IMPORT_BASE_VERSION,
      ),
  );
  return supportedAvailable?.targetKey ?? executionHosts[0]?.targetKey ?? "";
}

function summarizeDirectory(directory: string | undefined): string | null {
  if (!directory) return null;
  const trimmed = directory.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return null;
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) return trimmed;
  return `…/${parts.slice(-2).join("/")}`;
}

function ExecutionHostTargetFields({
  host,
  chats,
  suggestedDirectory,
  disabled,
  onStateChange,
}: {
  host: ExecutionHostDescriptor;
  chats: readonly Chat[];
  suggestedDirectory?: string;
  disabled: boolean;
  onStateChange: (state: ExecutionHostDestinationState) => void;
}) {
  const apiPath = useMemo(() => executionHostApiPath(host), [host.ref]);
  const recentChat = useMemo(() => getMostRecentChat(chats, (chat) =>
    chat.config.source?.kind === "execution_host"
    && chat.config.source.executionHost.targetKey === host.targetKey), [chats, host.targetKey]);
  const recentSource = recentChat?.config.source;
  const recentAdapter = recentSource?.kind === "execution_host" ? recentSource.adapter : null;
  const recentChatId = recentChat?.config.id ?? "";
  const recentLastInteractionAt = recentChat ? getWorkItemLastInteractionAt(recentChat) : "";
  const { providerID, modelID, variant = "" } = recentChat?.config.model ?? {};
  const liveRecentModel = useMemo(
    () => (providerID && modelID ? { providerID, modelID, variant } : undefined),
    [modelID, providerID, variant],
  );
  const liveRecentSelection = useMemo<RecentExecutionHostChatModel | undefined>(() => {
    if (!recentChatId || !recentLastInteractionAt || !liveRecentModel) return undefined;
    const provider = recentAdapter ? createAgentSettings(recentAdapter).provider : liveRecentModel.providerID;
    return isAgentProvider(provider)
      ? {
          chatId: recentChatId,
          provider,
          model: liveRecentModel,
          lastInteractionAt: recentLastInteractionAt,
        }
      : undefined;
  }, [liveRecentModel, recentAdapter, recentChatId, recentLastInteractionAt]);

  const [defaultDirectory, setDefaultDirectory] = useState(host.repositoriesBasePath ?? "");
  const [directoryLoading, setDirectoryLoading] = useState(host.repositoriesBasePath === null);
  const [directoryError, setDirectoryError] = useState<string | null>(null);
  const [manualDirectory, setManualDirectory] = useState<string | null>(null);
  const [blurredManualDirectory, setBlurredManualDirectory] = useState<string | null>(null);
  const [manualModel, setManualModel] = useState<{
    key: string;
    recent: RecentExecutionHostChatModel | undefined;
  }>();

  const normalizedSuggestedDirectory = suggestedDirectory?.trim() || undefined;
  const effectiveDirectory = manualDirectory ?? normalizedSuggestedDirectory ?? defaultDirectory;
  const discoveryDirectory = manualDirectory !== null
    ? (blurredManualDirectory ?? normalizedSuggestedDirectory ?? defaultDirectory)
    : (normalizedSuggestedDirectory ?? defaultDirectory);

  const recentOverride = useMemo(
    () => (manualModel ? { recent: manualModel.recent } : undefined),
    [manualModel],
  );
  const discovery = useExecutionHostModelDiscovery(
    host,
    discoveryDirectory,
    {
      useRecentChatHistory: true,
      liveRecent: liveRecentSelection,
      recentOverride,
    },
  );
  const recent = manualModel ? manualModel.recent : discovery.recent;
  const preferred = host.preferredModel;
  const configuredModel = preferred?.providerID === discovery.provider
    ? discovery.models.find((model) => model.connected && model.modelID === preferred.modelID)
    : undefined;
  const manualSelection = manualModel ? parseModelKey(manualModel.key) : null;
  const selectedModelKey = manualModel?.key === "" ? "" :
    (manualSelection && getAvailableModelKey(discovery.models, manualSelection))
      || (recent?.provider === discovery.provider && getAvailableModelKey(discovery.models, recent.model))
      || (preferred && configuredModel && getAvailableModelKey(discovery.models, {
        ...preferred, providerID: configuredModel.providerID,
      }))
      || getAvailableModelKey(discovery.models);

  useEffect(() => {
    const controller = new AbortController();
    setDefaultDirectory(host.repositoriesBasePath ?? "");
    setDirectoryLoading(host.repositoriesBasePath === null);
    setDirectoryError(null);
    setManualDirectory(null);
    setBlurredManualDirectory(null);
    setManualModel(undefined);
    if (!host.acceptRemoteExecution) {
      setDirectoryLoading(false);
      return;
    }
    void (async () => {
      try {
        const resolved = await apiRequest<ExecutionHostWorkingDirectory>(
          `${apiPath}/working-directory`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({}),
            signal: controller.signal,
            action: "Resolve execution-host working directory",
            fallbackMessage: "Failed to resolve the server working directory",
          },
        );
        if (!controller.signal.aborted) {
          setDefaultDirectory(resolved.directory);
        }
      } catch (error) {
        if (!isAbortError(error) && !controller.signal.aborted) {
          setDirectoryError(error instanceof Error ? error.message : String(error));
        }
      } finally {
        if (!controller.signal.aborted) {
          setDirectoryLoading(false);
        }
      }
    })();
    return () => controller.abort();
  }, [apiPath, host.acceptRemoteExecution, host.repositoriesBasePath]);

  useEffect(() => {
    const parsedModel = parseModelKey(selectedModelKey);
    const connectedModel = parsedModel && discovery.models.some((entry) =>
      entry.connected
      && entry.providerID === parsedModel.providerID
      && entry.modelID === parsedModel.modelID)
      ? {
          providerID: parsedModel.providerID,
          modelID: parsedModel.modelID,
          variant: parsedModel.variant ?? "",
        }
      : null;
    const trimmedDirectory = effectiveDirectory.trim();
    const awaitingDirectory = directoryLoading && !trimmedDirectory;
    const ready = host.acceptRemoteExecution
      && !awaitingDirectory
      && !discovery.providersLoading
      && !discovery.modelsLoading
      && Boolean(trimmedDirectory)
      && Boolean(connectedModel);

    onStateChange({
      directory: trimmedDirectory,
      adapter: getHarnessAdapterForProvider(discovery.provider),
      model: connectedModel,
      ready,
    });
  }, [
    directoryLoading,
    discovery.models,
    discovery.modelsLoading,
    discovery.provider,
    discovery.providersLoading,
    effectiveDirectory,
    host.acceptRemoteExecution,
    onStateChange,
    selectedModelKey,
  ]);

  if (!host.acceptRemoteExecution) {
    return (
      <ErrorState
        title="Host unavailable"
        description={`${host.name} is offline.`}
      />
    );
  }

  return (
    <>
      {directoryError || discovery.error ? (
        <ErrorState description={directoryError ?? discovery.error ?? ""} />
      ) : null}

      <TextField
        id="import-cli-target-directory"
        label="Directory"
        value={effectiveDirectory}
        disabled={disabled || (directoryLoading && !effectiveDirectory.trim())}
        onChange={(event) => setManualDirectory(event.target.value)}
        onBlur={() => {
          if (manualDirectory !== null && manualDirectory.trim()) {
            setBlurredManualDirectory(manualDirectory.trim());
          }
        }}
        className="font-mono"
      />

      <SelectField
        id="import-cli-target-provider"
        label="Provider"
        value={discovery.provider}
        disabled={disabled || discovery.providersLoading || discovery.providerOptions.length === 0}
        onChange={(event) => {
          const nextProvider = event.target.value;
          if (isAgentProvider(nextProvider)) {
            setManualModel(undefined);
            discovery.setProvider(nextProvider);
          }
        }}
      >
        {discovery.providerOptions.length === 0 ? (
          <option value="">
            {discovery.providersLoading ? "Loading providers..." : "No providers available"}
          </option>
        ) : discovery.providerOptions.map((option) => (
          <option key={option.id} value={option.id}>
            {option.label}
          </option>
        ))}
      </SelectField>

      {!discovery.providersLoading && discovery.providerOptions.length > 0 ? (
        <ProviderAuthBanner
          host={host.ref}
          hostName={host.name}
          providerID={discovery.provider}
          onAuthenticated={() => discovery.refreshModels()}
        />
      ) : null}

      <div>
        <label
          htmlFor="import-cli-target-host-model"
          className="block text-sm font-medium text-gray-700 dark:text-gray-300"
        >
          Model
        </label>
        <ModelSelector
          id="import-cli-target-host-model"
          value={selectedModelKey}
          onChange={(key) => setManualModel({ key, recent })}
          models={discovery.models}
          loading={discovery.modelsLoading}
          showDisconnected
          className="mt-1 block w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-gray-900 shadow-sm focus:border-gray-500 focus:outline-none focus:ring-1 focus:ring-gray-300 dark:border-gray-600 dark:bg-neutral-700 dark:text-gray-100 dark:focus:ring-gray-600"
          emptyText="Choose an available provider and directory"
        />
      </div>
    </>
  );
}

export function ImportCliSessionModal({
  isOpen,
  onClose,
  executionHosts,
  executionHostsLoading,
  workspaces,
  initialWorkspaceId,
  initialExecutionHost,
  chats,
  onImportCliSession,
  onImported,
}: ImportCliSessionModalProps) {
  const { error: showError } = useToast();
  const initialWorkspace = useMemo(
    () => workspaces.find((workspace) => workspace.id === initialWorkspaceId) ?? workspaces[0] ?? null,
    [initialWorkspaceId, workspaces],
  );
  const initialDestinationKind: ImportDestinationKind = initialExecutionHost
    ? "execution_host"
    : workspaces.length > 0
      ? "workspace"
      : "execution_host";

  const [sourceHostKey, setSourceHostKey] = useState("");
  const [provider, setProvider] = useState<AgentProvider>("copilot");
  const [searchInput, setSearchInput] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [refreshToken, setRefreshToken] = useState(0);

  const [sessions, setSessions] = useState<CliSessionSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string>("");

  const [destinationKind, setDestinationKind] = useState<ImportDestinationKind>(initialDestinationKind);
  const [targetWorkspaceId, setTargetWorkspaceId] = useState("");
  const [targetExecutionHostKey, setTargetExecutionHostKey] = useState("");
  const [executionHostDestination, setExecutionHostDestination] = useState<ExecutionHostDestinationState | null>(null);
  const [chatName, setChatName] = useState("");
  const [selectedModel, setSelectedModel] = useState("");
  const [useWorktree, setUseWorktree] = useState(true);
  const [useChatNameAsBranch, setUseChatNameAsBranch] = useState(false);
  const [useSelectedBranchForWorktree, setUseSelectedBranchForWorktree] = useState(false);
  const [baseBranch, setBaseBranch] = useState("");
  const [groupBases, setGroupBases] = useState<{
    workspaceId: string;
    value: ChatRepositoryBaseSelection[];
  }>();
  const [customizeBases, setCustomizeBases] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [workspaceScopedHosts, setWorkspaceScopedHosts] = useState<ExecutionHostDescriptor[]>([]);
  const [workspaceScopedHostsLoading, setWorkspaceScopedHostsLoading] = useState(false);

  const listRequestIdRef = useRef(0);
  const listAbortRef = useRef<AbortController | null>(null);
  const wasOpenRef = useRef(false);
  const hasUserSelectedHostRef = useRef(false);

  const {
    models,
    modelsLoading,
    modelsWorkspaceId,
    recentWorkspaceModel,
    fetchModels,
    resetModels,
  } = useWorkspaceModels();
  const {
    branches,
    branchesLoading,
    branchesWorkspaceId,
    currentBranch,
    defaultBranch,
    fetchBranches,
    fetchDefaultBranch,
    resetBranches,
  } = useWorkspaceBranches();

  const targetWorkspace = useMemo(
    () => destinationKind === "workspace"
      ? (workspaces.find((workspace) => workspace.id === targetWorkspaceId) ?? null)
      : null,
    [destinationKind, targetWorkspaceId, workspaces],
  );
  const targetExecutionHost = useMemo(
    () => destinationKind === "execution_host"
      ? (executionHosts.find((host) => host.targetKey === targetExecutionHostKey)
        ?? (initialExecutionHost && initialExecutionHost.targetKey === targetExecutionHostKey
          ? initialExecutionHost
          : null))
      : null,
    [destinationKind, executionHosts, initialExecutionHost, targetExecutionHostKey],
  );
  const availableTargetHosts = useMemo(() => {
    if (
      initialExecutionHost
      && !executionHosts.some((host) => host.targetKey === initialExecutionHost.targetKey)
    ) {
      return [initialExecutionHost, ...executionHosts];
    }
    return executionHosts;
  }, [executionHosts, initialExecutionHost]);
  const multiGit = targetWorkspace?.workspaceType === "multi-git";
  const worktreesAllowed = targetWorkspace?.workspaceType === "git"
    && targetWorkspace.allowWorktrees !== false;
  const repositoryBases = groupBases && groupBases.workspaceId === targetWorkspace?.id
    ? groupBases.value
    : [];
  const directRepositoryBranchCount = repositoryBases.filter((base) => base.useSelectedBranch === true).length;
  const usesDirectRepositoryBranch = multiGit && directRepositoryBranchCount > 0;

  const {
    targets: targetExecutionHosts,
    loading: targetExecutionHostsLoading,
    refresh: refreshTargetExecutionHosts,
  } = useWorkspaceExecutionTargets({ workspaceId: isOpen ? targetWorkspace?.id : undefined });

  const workspaceIdsWithScopedHostsKey = useMemo(() => {
    if (!isOpen) return "";
    return workspaces
      .filter(
        (workspace) =>
          !executionHosts.some((host) =>
            executionHostRefsEqual(host.ref, workspace.executionHostBinding.host),
          ),
      )
      .map((workspace) => workspace.id)
      .join(",");
  }, [executionHosts, isOpen, workspaces]);

  // Fetch authorized descriptors for workspaces bound to private workspace-scoped Mesh workers.
  useEffect(() => {
    if (!isOpen || !workspaceIdsWithScopedHostsKey) {
      setWorkspaceScopedHosts([]);
      setWorkspaceScopedHostsLoading(false);
      return;
    }
    const workspaceIds = workspaceIdsWithScopedHostsKey.split(",").filter(Boolean);
    const controller = new AbortController();
    setWorkspaceScopedHostsLoading(true);

    void Promise.allSettled(
      workspaceIds.map((workspaceId) =>
        apiRequest<ExecutionHostDescriptor[]>(
          `/api/workspaces/execution-targets?workspaceId=${encodeURIComponent(workspaceId)}`,
          {
            action: "Load workspace execution targets",
            fallbackMessage: "Failed to load workspace execution targets",
            signal: controller.signal,
          },
        ),
      ),
    )
      .then((results) => {
        if (controller.signal.aborted) return;
        const collected: ExecutionHostDescriptor[] = [];
        for (const result of results) {
          if (result.status === "fulfilled") {
            collected.push(...result.value);
          } else if (!isAbortError(result.reason)) {
            // Ignore per-workspace failures so other hosts remain selectable.
          }
        }
        setWorkspaceScopedHosts(collected);
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setWorkspaceScopedHostsLoading(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [isOpen, workspaceIdsWithScopedHostsKey]);

  const availableSourceHosts = useMemo(() => {
    const byKey = new Map<string, ExecutionHostDescriptor>();
    if (initialExecutionHost) {
      byKey.set(initialExecutionHost.targetKey, initialExecutionHost);
    }
    for (const host of executionHosts) {
      byKey.set(host.targetKey, host);
    }
    for (const host of targetExecutionHosts) {
      if (!byKey.has(host.targetKey)) {
        byKey.set(host.targetKey, host);
      }
    }
    for (const host of workspaceScopedHosts) {
      if (!byKey.has(host.targetKey)) {
        byKey.set(host.targetKey, host);
      }
    }
    return [...byKey.values()];
  }, [executionHosts, initialExecutionHost, targetExecutionHosts, workspaceScopedHosts]);

  const sourceHostsLoading =
    executionHostsLoading || (availableSourceHosts.length === 0 && workspaceScopedHostsLoading);

  const selectedSourceHost = useMemo(
    () => availableSourceHosts.find((host) => host.targetKey === sourceHostKey) ?? null,
    [availableSourceHosts, sourceHostKey],
  );
  const sourceHostSupportsImport = Boolean(
    selectedSourceHost
      && supportsExecutionHostCapability(
        selectedSourceHost.capabilities,
        "cliSessionImport",
        CLI_SESSION_IMPORT_BASE_VERSION,
      ),
  );
  const selectedSession = useMemo(
    () => sessions.find((session) => session.sessionId === selectedSessionId) ?? null,
    [selectedSessionId, sessions],
  );
  const targetHost = targetExecutionHosts.find((target) =>
    targetWorkspace
      && executionHostRefsEqual(target.ref, targetWorkspace.executionHostBinding.host),
  );
  const selectedBranchSupported = Boolean(
    targetHost
      && supportsExecutionHostCapability(
        targetHost.capabilities,
        "managedWorktrees",
        MANAGED_WORKTREES_SELECTED_BRANCH_VERSION,
      ),
  );

  // Initialize modal state cleanly each time it opens.
  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      wasOpenRef.current = true;
      hasUserSelectedHostRef.current = false;
      setSourceHostKey(defaultHostKey(availableSourceHosts, initialWorkspace, initialExecutionHost));
      setProvider(
        initialExecutionHost
          ? getExecutionHostAgentProvider(initialExecutionHost)
          : (initialWorkspace?.serverSettings.agent.provider ?? "copilot"),
      );
      setSearchInput("");
      setDebouncedSearch("");
      setSessions([]);
      setNextCursor(null);
      setListError(null);
      setSelectedSessionId("");
      setDestinationKind(initialDestinationKind);
      setTargetWorkspaceId(initialWorkspace?.id ?? "");
      setTargetExecutionHostKey(
        defaultHostKey(availableTargetHosts, initialWorkspace, initialExecutionHost),
      );
      setExecutionHostDestination(null);
      setChatName("");
      setSelectedModel("");
      setBaseBranch("");
      setUseChatNameAsBranch(false);
      setUseSelectedBranchForWorktree(false);
      setCustomizeBases(false);
      setImportError(null);
    } else if (!isOpen && wasOpenRef.current) {
      wasOpenRef.current = false;
      hasUserSelectedHostRef.current = false;
      listAbortRef.current?.abort();
      resetModels();
      resetBranches();
    }
  }, [
    availableSourceHosts,
    availableTargetHosts,
    initialDestinationKind,
    initialExecutionHost,
    initialWorkspace,
    isOpen,
    resetBranches,
    resetModels,
  ]);

  // Pick or refine the default host once global or workspace-scoped hosts finish loading.
  useEffect(() => {
    if (!isOpen || hasUserSelectedHostRef.current || availableSourceHosts.length === 0) {
      return;
    }
    if (initialExecutionHost) {
      const matched = availableSourceHosts.find((host) =>
        executionHostRefsEqual(host.ref, initialExecutionHost.ref),
      );
      if (matched) {
        if (sourceHostKey !== matched.targetKey) {
          setSourceHostKey(matched.targetKey);
        }
        return;
      }
    }
    if (initialWorkspace) {
      const matched = availableSourceHosts.find((host) =>
        executionHostRefsEqual(host.ref, initialWorkspace.executionHostBinding.host),
      );
      if (matched) {
        if (sourceHostKey !== matched.targetKey) {
          setSourceHostKey(matched.targetKey);
        }
        return;
      }
    }
    if (!sourceHostKey) {
      setSourceHostKey(defaultHostKey(availableSourceHosts, initialWorkspace, initialExecutionHost));
    }
  }, [availableSourceHosts, initialExecutionHost, initialWorkspace, isOpen, sourceHostKey]);

  useEffect(() => {
    if (!isOpen || targetExecutionHostKey || availableTargetHosts.length === 0) {
      return;
    }
    setTargetExecutionHostKey(
      defaultHostKey(availableTargetHosts, initialWorkspace, initialExecutionHost),
    );
  }, [availableTargetHosts, initialExecutionHost, initialWorkspace, isOpen, targetExecutionHostKey]);

  // Debounce search filter.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  // Fetch CLI sessions whenever source host, provider, search, or refresh changes.
  useEffect(() => {
    listAbortRef.current?.abort();
    if (!isOpen || !selectedSourceHost) {
      return;
    }
    if (!selectedSourceHost.acceptRemoteExecution || !sourceHostSupportsImport) {
      setSessions([]);
      setNextCursor(null);
      setSessionsLoading(false);
      setLoadingMore(false);
      setListError(null);
      setSelectedSessionId("");
      return;
    }

    const requestId = ++listRequestIdRef.current;
    const controller = new AbortController();
    listAbortRef.current = controller;

    setSessionsLoading(true);
    setLoadingMore(false);
    setListError(null);
    setNextCursor(null);

    void (async () => {
      try {
        const result = await listExecutionHostCliSessions(
          selectedSourceHost.ref,
          {
            provider,
            ...(debouncedSearch ? { search: debouncedSearch } : {}),
            limit: 30,
          },
          controller.signal,
        );
        if (controller.signal.aborted || requestId !== listRequestIdRef.current) {
          return;
        }
        setSessions(result.sessions);
        setNextCursor(result.nextCursor);
        setSelectedSessionId((current) =>
          result.sessions.some((session) => session.sessionId === current) ? current : "",
        );
      } catch (error) {
        if (controller.signal.aborted || requestId !== listRequestIdRef.current) {
          return;
        }
        setSessions([]);
        setNextCursor(null);
        setSelectedSessionId("");
        setListError(error instanceof Error ? error.message : String(error));
      } finally {
        if (!controller.signal.aborted && requestId === listRequestIdRef.current) {
          setSessionsLoading(false);
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }, [
    debouncedSearch,
    isOpen,
    provider,
    refreshToken,
    selectedSourceHost,
    sourceHostSupportsImport,
  ]);

  const handleLoadMore = useCallback(async () => {
    if (!selectedSourceHost || !nextCursor || loadingMore || sessionsLoading) {
      return;
    }
    const requestId = listRequestIdRef.current;
    const controller = new AbortController();
    listAbortRef.current = controller;
    setLoadingMore(true);
    setListError(null);
    try {
      const result = await listExecutionHostCliSessions(
        selectedSourceHost.ref,
        {
          provider,
          ...(debouncedSearch ? { search: debouncedSearch } : {}),
          cursor: nextCursor,
          limit: 30,
        },
        controller.signal,
      );
      if (controller.signal.aborted || requestId !== listRequestIdRef.current) {
        return;
      }
      setSessions((current) => {
        const seen = new Set(current.map((item) => item.sessionId));
        const merged = [...current];
        for (const item of result.sessions) {
          if (!seen.has(item.sessionId)) {
            seen.add(item.sessionId);
            merged.push(item);
          }
        }
        return merged;
      });
      setNextCursor(result.nextCursor);
    } catch (error) {
      if (controller.signal.aborted || requestId !== listRequestIdRef.current) {
        return;
      }
      setListError(error instanceof Error ? error.message : String(error));
    } finally {
      if (!controller.signal.aborted && requestId === listRequestIdRef.current) {
        setLoadingMore(false);
      }
    }
  }, [debouncedSearch, loadingMore, nextCursor, provider, selectedSourceHost, sessionsLoading]);

  // Fetch models and branches whenever the target workspace changes.
  useEffect(() => {
    if (!isOpen) return;
    if (!targetWorkspace) {
      resetModels();
      resetBranches();
      setSelectedModel("");
      setBaseBranch("");
      return;
    }
    setSelectedModel("");
    setBaseBranch("");
    setUseChatNameAsBranch(false);
    setUseSelectedBranchForWorktree(false);
    setUseWorktree(
      targetWorkspace.workspaceType === "git" && targetWorkspace.allowWorktrees !== false,
    );
    void fetchModels(targetWorkspace.id, showError);
    if (targetWorkspace.workspaceType === "git") {
      void fetchBranches(targetWorkspace.id, showError);
      void fetchDefaultBranch(targetWorkspace.id, showError);
    } else {
      resetBranches();
    }
  }, [
    fetchBranches,
    fetchDefaultBranch,
    fetchModels,
    isOpen,
    resetBranches,
    resetModels,
    showError,
    targetWorkspace?.id,
    targetWorkspace?.workspaceType,
    targetWorkspace?.allowWorktrees,
  ]);

  useEffect(() => {
    if (!worktreesAllowed || !useWorktree) {
      setUseChatNameAsBranch(false);
      setUseSelectedBranchForWorktree(false);
    }
  }, [useWorktree, worktreesAllowed]);

  useEffect(() => {
    if (!targetExecutionHostsLoading && targetHost && !selectedBranchSupported) {
      setUseSelectedBranchForWorktree(false);
    }
  }, [selectedBranchSupported, targetExecutionHostsLoading, targetHost]);

  const branchDataReady = Boolean(
    targetWorkspace
      && (targetWorkspace.workspaceType !== "git" || (
        branchesWorkspaceId === targetWorkspace.id && !branchesLoading
      )),
  );
  const targetBranches = branchDataReady && targetWorkspace?.workspaceType === "git"
    ? branches
    : [];
  const resolvedBaseBranch = targetWorkspace?.workspaceType === "git" && branchDataReady
    ? resolveWorkspaceBranchSelection(
        baseBranch,
        targetBranches,
        currentBranch,
        defaultBranch,
      )
    : "";

  useEffect(() => {
    if (!targetWorkspace || targetWorkspace.workspaceType !== "git" || !branchDataReady) {
      return;
    }
    if (baseBranch !== resolvedBaseBranch) {
      setBaseBranch(resolvedBaseBranch);
    }
  }, [baseBranch, branchDataReady, resolvedBaseBranch, targetWorkspace]);

  const recentModel = useMemo(() => {
    if (!targetWorkspaceId) return undefined;
    const liveRecent = getMostRecentChat(chats, (chat) =>
      isWorkspaceChat(chat) && getChatWorkspaceId(chat) === targetWorkspaceId,
    );
    const serverRecent = modelsWorkspaceId === targetWorkspaceId ? recentWorkspaceModel : null;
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
  }, [chats, modelsWorkspaceId, recentWorkspaceModel, targetWorkspaceId]);

  const modelOptions = modelsWorkspaceId === targetWorkspaceId ? models : [];
  const modelOptionsLoading = Boolean(targetWorkspace)
    && (modelsLoading || modelsWorkspaceId !== targetWorkspaceId);
  const effectiveSelectedModel = modelOptions.length > 0
    ? selectedModel
      || (recentModel && getAvailableModelKey(modelOptions, recentModel))
      || getAvailableModelKey(modelOptions)
    : "";

  const suggestedExecutionHostDirectory = useMemo(() => {
    if (
      !selectedSourceHost
      || !targetExecutionHost
      || !selectedSession?.directory
      || !executionHostRefsEqual(selectedSourceHost.ref, targetExecutionHost.ref)
    ) {
      return undefined;
    }
    return selectedSession.directory;
  }, [selectedSession?.directory, selectedSourceHost, targetExecutionHost]);

  const canImportWorkspace = Boolean(targetWorkspace)
    && (!multiGit || targetWorkspace?.allowWorktrees !== false)
    && (targetWorkspace?.workspaceType !== "git" || branchDataReady)
    && (!useSelectedBranchForWorktree || Boolean(resolvedBaseBranch))
    && (!(useSelectedBranchForWorktree || usesDirectRepositoryBranch) || selectedBranchSupported)
    && !modelOptionsLoading
    && Boolean(effectiveSelectedModel);

  const canImportExecutionHost = Boolean(targetExecutionHost)
    && Boolean(executionHostDestination?.ready)
    && Boolean(executionHostDestination?.model)
    && Boolean(executionHostDestination?.directory);

  const canImport = !importing
    && Boolean(selectedSourceHost)
    && Boolean(selectedSession)
    && (destinationKind === "workspace" ? canImportWorkspace : canImportExecutionHost);

  async function handleImport(): Promise<void> {
    if (!selectedSourceHost || !selectedSession) {
      return;
    }

    const trimmedName = chatName.trim();
    const source = {
      hostKind: selectedSourceHost.ref.kind,
      hostId: getExecutionHostSourceId(selectedSourceHost.ref),
      provider,
      sessionId: selectedSession.sessionId,
      ...(selectedSession.directory ? { directory: selectedSession.directory } : {}),
    };

    let request: ImportCliSessionRequest;
    if (destinationKind === "execution_host") {
      if (!targetExecutionHost || !executionHostDestination?.ready || !executionHostDestination.model) {
        showError("Select a host, directory, and model first");
        return;
      }
      request = {
        source,
        executionHost: targetExecutionHost.ref,
        adapter: executionHostDestination.adapter,
        directory: executionHostDestination.directory,
        ...(trimmedName ? { name: trimmedName } : {}),
        model: executionHostDestination.model,
      };
    } else {
      if (!targetWorkspace) {
        return;
      }
      const parsedModel = parseModelKey(effectiveSelectedModel);
      if (!parsedModel) {
        showError("Select a model first");
        return;
      }
      request = {
        source,
        workspaceId: targetWorkspace.id,
        ...(trimmedName ? { name: trimmedName } : {}),
        model: {
          providerID: parsedModel.providerID,
          modelID: parsedModel.modelID,
          variant: parsedModel.variant ?? "",
        },
        useWorktree: multiGit || (worktreesAllowed && useWorktree),
        ...(multiGit && repositoryBases.length > 0 ? { repositoryBases } : {}),
        ...(!multiGit && worktreesAllowed && useWorktree && useSelectedBranchForWorktree
          ? { useSelectedBranchForWorktree: true }
          : {}),
        ...(!multiGit && worktreesAllowed && useWorktree && !useSelectedBranchForWorktree && useChatNameAsBranch
          ? { useChatNameAsBranch: true }
          : {}),
        ...(targetWorkspace.workspaceType === "git" && resolvedBaseBranch
          ? { baseBranch: resolvedBaseBranch }
          : {}),
      };
    }

    setImporting(true);
    setImportError(null);
    try {
      const chat = await onImportCliSession(request);
      onClose();
      onImported(chat);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to import CLI session";
      setImportError(message);
      showError(message);
    } finally {
      setImporting(false);
    }
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={() => {
        if (!importing) {
          onClose();
        }
      }}
      title="Import CLI Session"
    >
      <div className="space-y-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <SelectField
            id="import-cli-source-host"
            label="Source Host"
            value={sourceHostKey}
            disabled={sourceHostsLoading || importing}
            onChange={(event) => {
              hasUserSelectedHostRef.current = true;
              setSourceHostKey(event.target.value);
              setSelectedSessionId("");
              setImportError(null);
            }}
          >
            <option value="">
              {sourceHostsLoading ? "Loading hosts..." : "Select a host"}
            </option>
            {availableSourceHosts.map((host) => (
              <option key={host.targetKey} value={host.targetKey}>
                {host.name}
              </option>
            ))}
          </SelectField>

          <SelectField
            id="import-cli-source-provider"
            label="Provider"
            value={provider}
            disabled={importing}
            onChange={(event) => {
              setProvider(event.target.value as AgentProvider);
              setSelectedSessionId("");
              setImportError(null);
            }}
          >
            {AGENT_PROVIDER_IDS.map((providerId) => (
              <option key={providerId} value={providerId}>
                {getAgentProviderLabel(providerId)}
              </option>
            ))}
          </SelectField>
        </div>

        {selectedSourceHost && !selectedSourceHost.acceptRemoteExecution ? (
          <ErrorState
            title="Host unavailable"
            description={`${selectedSourceHost.name} is offline.`}
          />
        ) : selectedSourceHost && !sourceHostSupportsImport ? (
          <ErrorState
            title="Worker update required"
            description={`Update ${selectedSourceHost.name} to list and import CLI sessions.`}
          />
        ) : (
          <>
            <div className="flex items-end gap-2">
              <div className="min-w-0 flex-1">
                <TextField
                  id="import-cli-search"
                  label="Search"
                  value={searchInput}
                  disabled={importing || !selectedSourceHost}
                  onChange={(event) => setSearchInput(event.target.value)}
                  placeholder="Title or directory"
                />
              </div>
              <Button
                type="button"
                variant="ghost"
                disabled={sessionsLoading || importing || !selectedSourceHost}
                onClick={() => setRefreshToken((value) => value + 1)}
              >
                Refresh
              </Button>
            </div>

            {sessionsLoading ? (
              <LoadingState title="Loading sessions" />
            ) : listError ? (
              <ErrorState
                title="Unable to load sessions"
                description={listError}
                action={(
                  <Button
                    type="button"
                    onClick={() => setRefreshToken((value) => value + 1)}
                  >
                    Retry
                  </Button>
                )}
              />
            ) : sessions.length === 0 ? (
              <EmptyState title="No CLI sessions found" />
            ) : (
              <div className="space-y-2">
                <div
                  role="listbox"
                  aria-label="CLI sessions"
                  className="max-h-60 space-y-2 overflow-y-auto pr-1"
                >
                  {sessions.map((session) => {
                    const selected = session.sessionId === selectedSessionId;
                    const timestamp = session.updatedAt ?? session.createdAt;
                    const directoryLabel = summarizeDirectory(session.directory);
                    return (
                      <button
                        key={session.sessionId}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        disabled={importing}
                        onClick={() => {
                          setSelectedSessionId(session.sessionId);
                          setImportError(null);
                        }}
                        className={[
                          "w-full rounded-lg border px-3 py-2.5 text-left transition",
                          selected
                            ? "border-gray-900 bg-gray-100 ring-1 ring-gray-900 dark:border-gray-100 dark:bg-neutral-800 dark:ring-gray-100"
                            : "border-gray-200 bg-white hover:border-gray-300 hover:bg-gray-50 dark:border-neutral-700 dark:bg-neutral-900 dark:hover:border-neutral-600 dark:hover:bg-neutral-800/70",
                        ].join(" ")}
                      >
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="min-w-0 truncate text-sm font-medium text-gray-900 dark:text-gray-100">
                            {session.title}
                          </span>
                          {timestamp ? (
                            <span className="shrink-0 text-xs text-gray-500 dark:text-gray-400">
                              {formatRelativeTime(timestamp)}
                            </span>
                          ) : null}
                        </div>
                        {(session.model || directoryLabel) ? (
                          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-gray-500 dark:text-gray-400">
                            {session.model ? <span>{session.model}</span> : null}
                            {directoryLabel ? (
                              <span className="truncate font-mono">{directoryLabel}</span>
                            ) : null}
                          </div>
                        ) : null}
                        {session.preview && session.preview.trim() !== session.title.trim() ? (
                          <p className="mt-1 line-clamp-2 text-xs text-gray-600 dark:text-gray-300">
                            {session.preview}
                          </p>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
                {nextCursor ? (
                  <div className="flex justify-center">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      loading={loadingMore}
                      disabled={importing}
                      onClick={() => void handleLoadMore()}
                    >
                      Load more
                    </Button>
                  </div>
                ) : null}
              </div>
            )}
          </>
        )}

        <div className="space-y-3 border-t border-gray-200 pt-4 dark:border-neutral-700">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <SelectField
              id="import-cli-destination-kind"
              label="Destination"
              value={destinationKind}
              disabled={importing}
              onChange={(event) => {
                const next = event.target.value as ImportDestinationKind;
                setDestinationKind(next);
                setImportError(null);
              }}
            >
              <option value="workspace">Workspace</option>
              <option value="execution_host">Worker</option>
            </SelectField>

            {destinationKind === "workspace" ? (
              <SelectField
                id="import-cli-target-workspace"
                label="Workspace"
                value={targetWorkspaceId}
                disabled={importing}
                onChange={(event) => {
                  setTargetWorkspaceId(event.target.value);
                  setImportError(null);
                }}
              >
                <option value="">Select a workspace</option>
                {workspaces.map((workspace) => (
                  <option key={workspace.id} value={workspace.id}>
                    {getWorkspaceDisplayName(workspace)}
                  </option>
                ))}
              </SelectField>
            ) : (
              <SelectField
                id="import-cli-target-host"
                label="Target Host"
                value={targetExecutionHostKey}
                disabled={executionHostsLoading || importing}
                onChange={(event) => {
                  setTargetExecutionHostKey(event.target.value);
                  setExecutionHostDestination(null);
                  setImportError(null);
                }}
              >
                <option value="">
                  {executionHostsLoading ? "Loading hosts..." : "Select a host"}
                </option>
                {availableTargetHosts.map((host) => (
                  <option key={host.targetKey} value={host.targetKey}>
                    {host.name}
                  </option>
                ))}
              </SelectField>
            )}
          </div>

          <TextField
            id="import-cli-chat-name"
            label="Chat Name"
            value={chatName}
            disabled={importing}
            onChange={(event) => setChatName(event.target.value)}
            placeholder={selectedSession?.title ?? "Imported session"}
          />

          {destinationKind === "workspace" ? (
            <>
              {targetWorkspace ? (
                <ProviderAuthBanner
                  host={targetWorkspace.executionHostBinding.host}
                  hostName={targetHost?.name}
                  providerID={targetWorkspace.serverSettings.agent.provider}
                  onAuthenticated={() => {
                    void fetchModels(targetWorkspace.id, showError);
                  }}
                />
              ) : null}

              <div>
                <label
                  htmlFor="import-cli-model"
                  className="block text-sm font-medium text-gray-700 dark:text-gray-300"
                >
                  Model
                </label>
                <ModelSelector
                  key={targetWorkspaceId}
                  id="import-cli-model"
                  value={effectiveSelectedModel}
                  onChange={setSelectedModel}
                  models={modelOptions}
                  loading={modelOptionsLoading}
                  showDisconnected
                  variantDiscovery={targetWorkspace ? { workspaceId: targetWorkspace.id } : undefined}
                  className="mt-1 block w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-gray-900 shadow-sm focus:border-gray-500 focus:outline-none focus:ring-1 focus:ring-gray-300 dark:border-gray-600 dark:bg-neutral-700 dark:text-gray-100 dark:focus:ring-gray-600"
                  emptyText="Select a workspace to load models"
                />
              </div>

              {targetWorkspace?.workspaceType === "git" ? (
                <BranchSelector
                  selectedBranch={resolvedBaseBranch}
                  onBranchChange={setBaseBranch}
                  branches={targetBranches}
                  branchesLoading={!branchDataReady}
                  defaultBranch={defaultBranch}
                  currentBranch={currentBranch}
                  label={useSelectedBranchForWorktree ? "Worktree Branch" : "Base Branch"}
                />
              ) : null}

              {targetWorkspace?.workspaceType === "git" ? (
                <label className="flex items-center gap-3">
                  <input
                    type="checkbox"
                    checked={worktreesAllowed ? useWorktree : false}
                    disabled={!worktreesAllowed || importing}
                    onChange={(event) => setUseWorktree(event.target.checked)}
                    className="h-4 w-4 rounded border-gray-300 text-gray-700 focus:ring-gray-500 disabled:opacity-60 dark:border-gray-600 dark:bg-neutral-700"
                  />
                  <span className="text-sm font-medium text-gray-700 dark:text-gray-300">
                    Use worktree
                  </span>
                </label>
              ) : null}

              {worktreesAllowed && useWorktree ? (
                <div>
                  <label className="flex items-center gap-3">
                    <input
                      type="checkbox"
                      checked={useSelectedBranchForWorktree}
                      disabled={targetExecutionHostsLoading || !selectedBranchSupported || importing}
                      onChange={(event) => {
                        const checked = event.target.checked;
                        setUseSelectedBranchForWorktree(checked);
                        if (checked) {
                          setUseChatNameAsBranch(false);
                        }
                      }}
                      className="h-4 w-4 rounded border-gray-300 text-gray-700 focus:ring-gray-500 disabled:opacity-60 dark:border-gray-600 dark:bg-neutral-700"
                    />
                    <span className="text-sm font-medium text-gray-700 dark:text-gray-300">
                      Use selected branch directly
                    </span>
                  </label>
                  {!selectedBranchSupported && !targetExecutionHostsLoading ? (
                    <p className="mt-1 pl-7 text-xs text-gray-500 dark:text-gray-400">
                      {targetHost
                        ? "Update the execution host worker to support managed worktrees v3."
                        : "Unable to verify execution host support."}
                      <button
                        type="button"
                        onClick={() => void refreshTargetExecutionHosts()}
                        className="ml-2 underline"
                      >
                        Recheck
                      </button>
                    </p>
                  ) : null}
                </div>
              ) : null}

              {worktreesAllowed && useWorktree && !useSelectedBranchForWorktree ? (
                <label className="flex items-center gap-3">
                  <input
                    type="checkbox"
                    checked={useChatNameAsBranch}
                    disabled={importing}
                    onChange={(event) => setUseChatNameAsBranch(event.target.checked)}
                    className="h-4 w-4 rounded border-gray-300 text-gray-700 focus:ring-gray-500 dark:border-gray-600 dark:bg-neutral-700"
                  />
                  <span className="text-sm font-medium text-gray-700 dark:text-gray-300">
                    Use chat name as branch name
                  </span>
                </label>
              ) : null}

              {multiGit && targetWorkspace ? (
                <div className="space-y-3">
                  <button
                    type="button"
                    className="text-sm font-medium underline"
                    aria-expanded={customizeBases}
                    onClick={() => setCustomizeBases(!customizeBases)}
                  >
                    Base branches: {repositoryBases.length
                      ? `${repositoryBases.length} customized${directRepositoryBranchCount ? `, ${directRepositoryBranchCount} direct` : ""}`
                      : "workspace defaults"}
                  </button>
                  {customizeBases ? (
                    <RepositoryBaseFields
                      key={targetWorkspace.id}
                      workspace={targetWorkspace}
                      value={repositoryBases}
                      onChange={(value) => setGroupBases({ workspaceId: targetWorkspace.id, value })}
                      directBranch={{
                        supported: selectedBranchSupported,
                        checking: targetExecutionHostsLoading,
                        hostKnown: Boolean(targetHost),
                        onRecheck: () => void refreshTargetExecutionHosts(),
                      }}
                    />
                  ) : null}
                  {targetWorkspace.allowWorktrees === false ? (
                    <p role="status" className="text-xs text-amber-600 dark:text-amber-400">
                      Worktrees are disabled for this workspace.
                    </p>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : isOpen && targetExecutionHost ? (
            <ExecutionHostTargetFields
              key={targetExecutionHost.targetKey}
              host={targetExecutionHost}
              chats={chats}
              suggestedDirectory={suggestedExecutionHostDirectory}
              disabled={importing}
              onStateChange={setExecutionHostDestination}
            />
          ) : null}

          {importError ? (
            <ErrorState title="Import failed" description={importError} />
          ) : null}
        </div>

        <FormActions>
          <Button
            type="button"
            variant="ghost"
            disabled={importing}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="primary"
            loading={importing}
            disabled={!canImport}
            onClick={() => void handleImport()}
          >
            Import
          </Button>
        </FormActions>
      </div>
    </Modal>
  );
}

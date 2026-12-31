import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getWorkspaceAgents,
  supportsStandaloneSubscriptionLimits,
  type AgentProvider,
  type Automation,
  type Chat,
  type ExecutionHostDescriptor,
  type HarnessAdapter,
  type PublicWorkspace,
  type SubscriptionLimitsSnapshot,
  type Workspace,
} from "@/shared";
import type { WorkspaceSubscriptionLimitsResponse } from "@/contracts/schemas/harness-usage";
import type { useChats } from "../../hooks";
import type { UseProvisioningJobResult } from "../../hooks/useProvisioningJob";
import type { UseTerminalSessionsResult } from "../../hooks/useTerminalSessions";
import { ActivityIcon, Badge, Button, EditIcon, ProviderIcon, SlidersIcon } from "../common";
import { getHarnessAdapterLabel } from "../harness-runtime-selector";
import {
  EmptyState,
  ErrorState,
  LoadingState,
  Panel,
  SelectField,
  useLiveQuery,
  type ActionMenuItem,
  type WebAppRoute,
} from "@pablozaiden/webapp/web";
import { useForegroundPresentation } from "../../hooks/useForegroundPresentation";
import { SmoothDataList, SmoothSectionPresence } from "./smooth-list";
import { ConfiguredAutomationsSection } from "../ConfiguredAutomationsSection";
import {
  isEffectivelyPrivate,
  shouldObscurePrivateItem,
} from "../../lib/private-items";
import { useOverviewWorkItemRenderer } from "./overview-work-item";
import { apiRequest } from "../../lib/api-client";
import { DestinationIcon, DestinationSection } from "./destination-section";
import { ScratchpadContent } from "./scratchpad-content";
import { normalizeGitHubRepositoryUrl } from "../../lib/github-repository-url";
import { isWorkspaceReadOnly } from "@/shared/workspace";
import { buildWorkspaceWorkItems } from "./shell-types";
import { WorkspaceEnvironmentPanel } from "../WorkspaceEnvironmentPanel";
import { hasManagedWorkspaceEnvironment } from "../workspace-environment";
import { SshKeyAccess } from "../SshKeyAccess";
import { useWorkspaceRepositories } from "../common/repository-base-fields";
import { SubscriptionLimitsList } from "../token-usage";
import { formatSidebarRelativeTime } from "../../utils";
import { useActiveWorkClock } from "./active-work-sidebar-item";
import {
  selectWorkspaceSubscriptionUsage,
  type WorkspaceSubscriptionUsage,
} from "./workspace-subscription-usage";

async function openWorkspaceGitHubUrl(
  workspace: Workspace,
  onError: (message: string) => void,
  repository?: string,
): Promise<void> {
  const persistedUrl = repository ? null : normalizeGitHubRepositoryUrl(workspace.repoUrl ?? "");
  if (persistedUrl) {
    window.open(persistedUrl, "_blank", "noopener,noreferrer");
    return;
  }

  let fetchedUrl: string | null;
  try {
    const data = await apiRequest<{ githubUrl?: unknown }>(
      `/api/git/github-repository-url?${new URLSearchParams({ workspaceId: workspace.id, ...(repository ? { repository } : {}) })}`,
      {
        action: "Load GitHub repository URL",
        fallbackMessage: "GitHub repository URL is not available for this workspace",
      },
    );
    fetchedUrl = typeof data.githubUrl === "string"
      ? normalizeGitHubRepositoryUrl(data.githubUrl)
      : null;
  } catch (error) {
    onError(String(error));
    return;
  }

  if (!fetchedUrl) {
    onError("GitHub repository URL is not available for this workspace");
    return;
  }

  window.open(fetchedUrl, "_blank", "noopener,noreferrer");
}

type WorkspaceScratchpadPreviewState =
  | { workspaceId: string; status: "loading" }
  | { workspaceId: string; status: "loaded"; content: string }
  | { workspaceId: string; status: "error"; error: string };

function useWorkspaceScratchpadPreview(
  workspaceId: string,
  enabled: boolean,
): WorkspaceScratchpadPreviewState | null {
  const [preview, setPreview] = useState<WorkspaceScratchpadPreviewState | null>(() => (
    enabled ? { workspaceId, status: "loading" } : null
  ));

  useEffect(() => {
    if (!enabled) {
      setPreview(null);
      return;
    }

    const controller = new AbortController();
    setPreview({ workspaceId, status: "loading" });

    async function loadScratchpad(): Promise<void> {
      try {
        const workspace = await apiRequest<PublicWorkspace>(
          `/api/workspaces/${encodeURIComponent(workspaceId)}`,
          {
            signal: controller.signal,
            action: "Load workspace Scratchpad preview",
            fallbackMessage: "Failed to load workspace Scratchpad preview",
          },
        );
        if (!controller.signal.aborted) {
          setPreview({ workspaceId, status: "loaded", content: workspace.scratchpad });
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setPreview({ workspaceId, status: "error", error: String(error) });
        }
      }
    }

    void loadScratchpad();
    return () => controller.abort();
  }, [enabled, workspaceId]);

  if (!enabled) {
    return null;
  }

  return preview?.workspaceId === workspaceId
    ? preview
    : { workspaceId, status: "loading" };
}

interface WorkspaceStandaloneSubscriptionLimitsState {
  key: string;
  limitsByAdapter: Partial<Record<HarnessAdapter, SubscriptionLimitsSnapshot | null>>;
  checkedEmptyByAdapter: Partial<Record<HarnessAdapter, boolean>>;
}

function useWorkspaceStandaloneSubscriptionLimits(
  workspace: Workspace,
  enabled: boolean,
  onError: (message: string) => void,
): {
  limitsByAdapter: Partial<Record<HarnessAdapter, SubscriptionLimitsSnapshot | null>>;
  checkedEmptyByAdapter: Partial<Record<HarnessAdapter, boolean>>;
  isRefreshing: (adapter: HarnessAdapter) => boolean;
  refresh: (adapter: HarnessAdapter) => Promise<void>;
} {
  const enabledAdaptersKey = getWorkspaceAgents(workspace.serverSettings)
    .map((agent) => agent.adapter)
    .join(",");
  const scopeKey = `${workspace.id}:${workspace.executionHostBinding.targetKey}:${enabledAdaptersKey}:${workspace.directory}`;
  const activeScopeKeyRef = useRef(scopeKey);
  activeScopeKeyRef.current = scopeKey;
  const initialLoadSeqRef = useRef(0);
  const requestSeqRef = useRef(0);
  const adapterRequestSeqRef = useRef<Partial<Record<HarnessAdapter, number>>>({});

  const [state, setState] = useState<WorkspaceStandaloneSubscriptionLimitsState>(() => ({
    key: scopeKey,
    limitsByAdapter: {},
    checkedEmptyByAdapter: {},
  }));
  const [refreshingByAdapter, setRefreshingByAdapter] = useState<
    Partial<Record<HarnessAdapter, { key: string; seq: number }>>
  >({});

  useEffect(() => {
    const loadSeq = ++initialLoadSeqRef.current;
    adapterRequestSeqRef.current = {};
    setState({ key: scopeKey, limitsByAdapter: {}, checkedEmptyByAdapter: {} });
    setRefreshingByAdapter({});
    if (!enabled) return;

    const controller = new AbortController();
    async function loadCached(): Promise<void> {
      try {
        const response = await apiRequest<WorkspaceSubscriptionLimitsResponse>(
          `/api/workspaces/${encodeURIComponent(workspace.id)}/subscription-limits`,
          {
            signal: controller.signal,
            action: "Load workspace subscription limits",
            fallbackMessage: "Failed to load workspace subscription limits",
          },
        );
        if (
          !controller.signal.aborted
          && activeScopeKeyRef.current === scopeKey
          && initialLoadSeqRef.current === loadSeq
        ) {
          const cachedByAdapter: Partial<Record<HarnessAdapter, SubscriptionLimitsSnapshot | null>> = {};
          if (response.providers && response.providers.length > 0) {
            for (const entry of response.providers) {
              cachedByAdapter[entry.adapter] = entry.limits;
            }
          } else {
            cachedByAdapter[workspace.serverSettings.agent.adapter] = response.limits;
          }
          setState((current) => {
            const base = current.key === scopeKey
              ? current
              : { key: scopeKey, limitsByAdapter: {}, checkedEmptyByAdapter: {} };
            const mergedLimits = { ...base.limitsByAdapter };
            for (const [adapterKey, limits] of Object.entries(cachedByAdapter) as Array<
              [HarnessAdapter, SubscriptionLimitsSnapshot | null]
            >) {
              if (adapterRequestSeqRef.current[adapterKey] === undefined) {
                mergedLimits[adapterKey] = limits;
              }
            }
            return {
              key: scopeKey,
              limitsByAdapter: mergedLimits,
              checkedEmptyByAdapter: base.checkedEmptyByAdapter,
            };
          });
        }
      } catch {
        // Cached read is opportunistic; explicit refresh surfaces actionable errors.
      }
    }

    void loadCached();
    return () => controller.abort();
  }, [enabled, scopeKey, workspace.id]);

  const refresh = useCallback(async (adapter: HarnessAdapter) => {
    if (!enabled) return;
    const requestKey = scopeKey;
    const requestSeq = ++requestSeqRef.current;
    adapterRequestSeqRef.current[adapter] = requestSeq;
    setRefreshingByAdapter((current) => ({ ...current, [adapter]: { key: requestKey, seq: requestSeq } }));
    try {
      const response = await apiRequest<WorkspaceSubscriptionLimitsResponse>(
        `/api/workspaces/${encodeURIComponent(workspace.id)}/subscription-limits/refresh?adapter=${encodeURIComponent(adapter)}`,
        {
          method: "POST",
          action: "Refresh subscription limits",
          fallbackMessage: "Failed to refresh subscription limits",
        },
      );
      if (
        activeScopeKeyRef.current === requestKey
        && adapterRequestSeqRef.current[adapter] === requestSeq
      ) {
        setState((current) => {
          const base = current.key === requestKey
            ? current
            : { key: requestKey, limitsByAdapter: {}, checkedEmptyByAdapter: {} };
          return {
            key: requestKey,
            limitsByAdapter: { ...base.limitsByAdapter, [adapter]: response.limits },
            checkedEmptyByAdapter: { ...base.checkedEmptyByAdapter, [adapter]: response.limits === null },
          };
        });
      }
    } catch (error) {
      if (
        activeScopeKeyRef.current === requestKey
        && adapterRequestSeqRef.current[adapter] === requestSeq
      ) {
        onError(String(error));
      }
    } finally {
      setRefreshingByAdapter((current) => {
        if (current[adapter]?.seq !== requestSeq) return current;
        const next = { ...current };
        delete next[adapter];
        return next;
      });
    }
  }, [enabled, onError, scopeKey, workspace.id]);

  const active = state.key === scopeKey ? state : null;
  const isRefreshing = useCallback(
    (adapter: HarnessAdapter) => refreshingByAdapter[adapter]?.key === scopeKey,
    [refreshingByAdapter, scopeKey],
  );
  return {
    limitsByAdapter: enabled ? (active?.limitsByAdapter ?? {}) : {},
    checkedEmptyByAdapter: enabled ? (active?.checkedEmptyByAdapter ?? {}) : {},
    isRefreshing,
    refresh,
  };
}

function WorkspaceSubscriptionPanel({
  provider,
  providerLabel,
  usage,
  canRefresh,
  refreshing,
  checkedEmpty,
  onRefresh,
}: {
  provider?: AgentProvider;
  providerLabel?: string;
  usage: WorkspaceSubscriptionUsage | null;
  canRefresh: boolean;
  refreshing: boolean;
  checkedEmpty: boolean;
  onRefresh: () => Promise<void>;
}) {
  const nowMs = useActiveWorkClock();
  const relativeTime = usage ? formatSidebarRelativeTime(usage.limits.observedAt, nowMs) : null;
  const updatedLabel = relativeTime
    ? `Updated ${relativeTime[0]!.toLowerCase()}${relativeTime.slice(1)}`
    : null;
  const observedTitle = usage ? new Date(usage.limits.observedAt).toLocaleString() : undefined;
  return (
    <div data-testid="workspace-subscription-usage-card">
      <div className="flex min-h-[57px] flex-wrap items-center justify-between gap-x-3 px-2.5">
        <span className="inline-flex items-center gap-2 font-medium">
          {provider ? <ProviderIcon provider={provider} size="h-4 w-4" /> : null}
          <span>{providerLabel ? `Subscription · ${providerLabel}` : "Subscription"}</span>
        </span>
        <div className="flex flex-wrap items-center gap-2 text-sm text-(--wapp-muted)">
            {!usage ? <span>{checkedEmpty ? "No subscription limits reported" : "Not checked yet"}</span> : null}
            {usage?.limits.plan ? (
              <Badge variant="default">{usage.limits.plan}</Badge>
            ) : null}
            {usage && updatedLabel ? (
              <time dateTime={usage.limits.observedAt} title={observedTitle}>
                {updatedLabel}
              </time>
            ) : null}
            {canRefresh ? (
              <Button
                size="sm"
                onClick={() => void onRefresh()}
                loading={refreshing}
              >
                Refresh
              </Button>
            ) : null}
        </div>
      </div>
      {usage ? (
        <SubscriptionLimitsList
          limits={usage.limits}
          stale={usage.stale}
          nowMs={nowMs}
          className={usage.limits.items.length > 1 ? "grid gap-x-6 gap-y-3 sm:grid-cols-2" : "space-y-2.5"}
        />
      ) : null}
    </div>
  );
}

export function WorkspaceView({
  workspace,
  executionHosts,
  provisioning,
  relatedChats,
  relatedTerminalSessions,
  relatedAutomations,
  automationsLoading,
  automationsError,
  onNavigate,
  onPullLatestChanges,
  pullingLatestChanges,
  onError,
  getChatActions,
  showPrivateItems = false,
}: {
  workspace: Workspace;
  executionHosts?: readonly ExecutionHostDescriptor[];
  provisioning?: Pick<UseProvisioningJobResult, "jobs" | "starting" | "error" | "startJob">;
  relatedChats: ReturnType<typeof useChats>["chats"];
  relatedTerminalSessions: UseTerminalSessionsResult["sessions"];
  relatedAutomations: Automation[];
  automationsLoading: boolean;
  automationsError: string | null;
  onNavigate: (route: WebAppRoute) => void;
  onPullLatestChanges: (repository?: string) => Promise<void>;
  pullingLatestChanges: boolean;
  onError: (message: string) => void;
  getChatActions: (chat: Chat) => ActionMenuItem[];
  showPrivateItems?: boolean;
}) {
  const renderWorkItem = useOverviewWorkItemRenderer({ onNavigate, getChatActions, showPrivateItems }, workspace.id);
  const scratchpadPrivateHidden = shouldObscurePrivateItem(isEffectivelyPrivate(workspace), showPrivateItems);
  const repositoryQuery = useWorkspaceRepositories(workspace, !scratchpadPrivateHidden);
  const [selectedRepository, setSelectedRepository] = useState("");
  const repository = repositoryQuery.data?.find(({ name }) => name === selectedRepository);
  const scratchpadPreview = useWorkspaceScratchpadPreview(workspace.id, !scratchpadPrivateHidden);
  const presented = useForegroundPresentation(useMemo(() => ({
    relatedChats,
    relatedTerminalSessions,
    relatedAutomations,
  }), [relatedAutomations, relatedChats, relatedTerminalSessions]));
  const { activityItems, historyItems } = useMemo(
    () => buildWorkspaceWorkItems(workspace, presented.relatedChats, presented.relatedTerminalSessions),
    [presented.relatedChats, presented.relatedTerminalSessions, workspace],
  );
  const enabledWorkspaceAgents = useMemo(
    () => getWorkspaceAgents(workspace.serverSettings),
    [workspace.serverSettings],
  );
  const anyStandaloneSubscriptionSupported = !scratchpadPrivateHidden
    && enabledWorkspaceAgents.some((agent) => supportsStandaloneSubscriptionLimits(agent.adapter));
  const standaloneSubscriptionLimits = useWorkspaceStandaloneSubscriptionLimits(
    workspace,
    anyStandaloneSubscriptionSupported,
    onError,
  );
  const workspaceReadOnly = isWorkspaceReadOnly(workspace);
  const subscriptionPanels = useMemo(() => (
    enabledWorkspaceAgents
      .map((agent) => {
        const usage = selectWorkspaceSubscriptionUsage(
          workspace,
          relatedChats,
          showPrivateItems,
          standaloneSubscriptionLimits.limitsByAdapter[agent.adapter] ?? null,
          agent.adapter,
        );
        const canRefresh = !scratchpadPrivateHidden
          && supportsStandaloneSubscriptionLimits(agent.adapter)
          && !workspaceReadOnly;
        return { agent, usage, canRefresh };
      })
      .filter((entry) => entry.usage !== null || entry.canRefresh)
  ), [
    enabledWorkspaceAgents,
    relatedChats,
    scratchpadPrivateHidden,
    showPrivateItems,
    standaloneSubscriptionLimits.limitsByAdapter,
    workspace,
    workspaceReadOnly,
  ]);
  const branch = useLiveQuery({
    enabled: workspace.workspaceType === "git" && !scratchpadPrivateHidden,
    deps: [workspace.id, workspace.directory, workspace.executionHostBinding.targetKey],
    load: async (signal) => {
      const result = await apiRequest<{ currentBranch?: string }>(
        `/api/git/branches?workspaceId=${encodeURIComponent(workspace.id)}`,
        { signal, action: "Load workspace branch" },
      );
      return { workspaceId: workspace.id, name: result.currentBranch };
    },
  });
  const openScratchpad = () => onNavigate({ view: "scratchpad", workspaceId: workspace.id });

  return (
    <div className="@container mx-auto min-w-0 max-w-[960px] space-y-5">
      {workspace.description && !scratchpadPrivateHidden ? (
        <p className="whitespace-pre-wrap break-words text-sm text-(--wapp-muted)">
          {workspace.description}
        </p>
      ) : null}
      {workspace.workspaceType === "git" && !scratchpadPrivateHidden ? (
        <div className="flex min-w-0 flex-nowrap items-center justify-end gap-x-1 @min-[520px]:gap-x-2">
          {branch.data?.workspaceId === workspace.id && branch.data.name ? (
            <span className="mr-auto flex min-w-0 flex-1 items-center gap-2">
              <DestinationIcon name="branch" />
              <code
                title={branch.data.name}
                className="min-w-0 truncate rounded-md bg-(--wapp-surface) px-1.5 py-0.5 text-sm"
              >
                {branch.data.name}
              </code>
            </span>
          ) : null}
          {!isWorkspaceReadOnly(workspace) ? (
            <Button
              className="shrink-0 whitespace-nowrap"
              icon={<DestinationIcon name="down" />}
              onClick={() => void onPullLatestChanges()}
              loading={pullingLatestChanges}
            >
              <span>
                {pullingLatestChanges ? (
                  <>Pulling<span className="hidden @min-[520px]:inline"> Latest Changes</span>...</>
                ) : (
                  <>Pull<span className="hidden @min-[520px]:inline"> Latest Changes</span></>
                )}
              </span>
            </Button>
          ) : null}
          <Button
            className="shrink-0 whitespace-nowrap"
            icon={<DestinationIcon name="open" />}
            onClick={() => void openWorkspaceGitHubUrl(workspace, onError)}
          >
            <span>
              <span className="hidden @min-[520px]:inline">Open in </span>GitHub
            </span>
          </Button>
        </div>
      ) : null}
          {workspace.workspaceType === "multi-git" && !scratchpadPrivateHidden ? (
            <Panel title="Repositories" className="border-0">
              <div className="space-y-3">
                {repositoryQuery.error ? <ErrorState title="Could not discover repositories" description={String(repositoryQuery.error)} /> : null}
                {repositoryQuery.loading && !repositoryQuery.data ? <LoadingState title="Finding repositories" /> : null}
                {repositoryQuery.data?.length === 0 ? <p>No Git repositories found.</p> : null}
                {repositoryQuery.data?.length ? (
                  <SelectField id="workspace-repository" label="Repository" value={repository?.name ?? ""}
                    onChange={(event) => setSelectedRepository(event.currentTarget.value)}>
                    <option value="">Select a repository</option>
                    {repositoryQuery.data.map(({ name }) => <option key={name} value={name}>{name}</option>)}
                  </SelectField>
                ) : null}
                <div className="flex flex-wrap gap-2">
                  <Button onClick={() => void repositoryQuery.refresh()} disabled={repositoryQuery.loading}>Refresh</Button>
                  {repository ? (
                    <>
                      {!isWorkspaceReadOnly(workspace) ? <Button onClick={() => void onPullLatestChanges(repository.name)}
                        loading={pullingLatestChanges}>Pull Latest Changes</Button> : null}
                      <Button onClick={() => void openWorkspaceGitHubUrl(workspace, onError, repository.name)}>Open in GitHub</Button>
                    </>
                  ) : null}
                </div>
              </div>
            </Panel>
          ) : null}
      {hasManagedWorkspaceEnvironment(workspace) ? (
        <WorkspaceEnvironmentPanel
          workspace={workspace}
          executionHosts={executionHosts}
          provisioning={provisioning}
          onNavigate={onNavigate}
        />
      ) : null}
      <div className="grid items-start gap-5 @min-[740px]:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)] @min-[740px]:gap-12">
        <div className="min-w-0 space-y-5">
          <DestinationSection data-testid="workspace-activity-card" title="Activity" icon={<ActivityIcon />}>
            {activityItems.length > 0 ? (
              <SmoothDataList>{activityItems.map((item) => renderWorkItem(item, { activity: true }))}</SmoothDataList>
            ) : <EmptyState title="No active items" />}
          </DestinationSection>
          <SmoothSectionPresence show={historyItems.length > 0}>
            <DestinationSection data-testid="workspace-done-card" title="Done" icon={<DestinationIcon name="check" />}>
              <SmoothDataList>{historyItems.map((item) => renderWorkItem(item, { activity: true }))}</SmoothDataList>
            </DestinationSection>
          </SmoothSectionPresence>
        </div>
        <DestinationSection
          title={scratchpadPrivateHidden ? "Scratchpad" : (
            <button type="button" className="hover:underline" onClick={openScratchpad}>Scratchpad</button>
          )}
          icon={<EditIcon />}
          actions={scratchpadPrivateHidden ? null : (
            <Button icon={<DestinationIcon name="open" />} onClick={openScratchpad}>Open</Button>
          )}
        >
          <div className="max-h-96 min-h-20 min-w-0 overflow-auto rounded-xl bg-(--wapp-surface) px-5 py-4">
            {scratchpadPrivateHidden ? (
              <p className="text-sm text-(--wapp-muted)">
                Scratchpad content is hidden while private items are hidden.
              </p>
            ) : scratchpadPreview === null || scratchpadPreview.status === "loading" ? (
              <LoadingState title="Loading Scratchpad" />
            ) : scratchpadPreview.status === "error" ? (
              <ErrorState
                title="Unable to load Scratchpad preview"
                description={scratchpadPreview.error}
              />
            ) : scratchpadPreview.content.trim().length === 0 ? (
              <p className="text-sm text-(--wapp-muted)">Scratchpad is empty.</p>
            ) : (
              <ScratchpadContent content={scratchpadPreview.content} />
            )}
          </div>
        </DestinationSection>
      </div>

      {subscriptionPanels.length > 0 || !workspace.access || workspace.access === "admin" ? (
        <DestinationSection title="Workspace" icon={<SlidersIcon />}>
          {subscriptionPanels.map(({ agent, usage, canRefresh }) => (
            <WorkspaceSubscriptionPanel
              key={agent.adapter}
              provider={enabledWorkspaceAgents.length > 1 ? agent.provider : undefined}
              providerLabel={enabledWorkspaceAgents.length > 1 ? getHarnessAdapterLabel(agent.adapter) : undefined}
              usage={usage}
              canRefresh={canRefresh}
              refreshing={standaloneSubscriptionLimits.isRefreshing(agent.adapter)}
              checkedEmpty={standaloneSubscriptionLimits.checkedEmptyByAdapter[agent.adapter] ?? false}
              onRefresh={() => standaloneSubscriptionLimits.refresh(agent.adapter)}
            />
          ))}
          {!workspace.access || workspace.access === "admin" ? (
            <SshKeyAccess path={`/api/workspaces/${encodeURIComponent(workspace.id)}/ssh-key-access`} contextLabel="workspace" />
          ) : null}
        </DestinationSection>
      ) : null}

      <ConfiguredAutomationsSection
        workspace={workspace}
        automations={presented.relatedAutomations}
        loading={automationsLoading}
        error={automationsError}
        onNavigate={onNavigate}
        isAutomationPrivateHidden={(automation) => shouldObscurePrivateItem(isEffectivelyPrivate(automation.config, [workspace]), showPrivateItems)}
      />

    </div>
  );
}

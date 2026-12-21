import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  supportsStandaloneSubscriptionLimits,
  type Automation,
  type Chat,
  type PublicWorkspace,
  type SubscriptionLimitsSnapshot,
  type Workspace,
} from "@/shared";
import type { WorkspaceSubscriptionLimitsResponse } from "@/contracts/schemas/harness-usage";
import type { useChats } from "../../hooks";
import type { UseTerminalSessionsResult } from "../../hooks/useTerminalSessions";
import { Badge, Button } from "../common";
import {
  DataList,
  EmptyState,
  ErrorState,
  LoadingState,
  Panel,
  SelectField,
  type ActionMenuItem,
  type WebAppRoute,
} from "@pablozaiden/webapp/web";
import { ConfiguredAutomationsSection } from "../ConfiguredAutomationsSection";
import {
  isEffectivelyPrivate,
  shouldObscurePrivateItem,
} from "../../lib/private-items";
import { OverviewWorkItem } from "./overview-work-item";
import { apiRequest } from "../../lib/api-client";
import { MarkdownRenderer } from "../MarkdownRenderer";
import { normalizeGitHubRepositoryUrl } from "../../lib/github-repository-url";
import { isWorkspaceReadOnly } from "@/shared/workspace";
import { buildWorkspaceWorkItems, type SidebarActiveWorkItem } from "./shell-types";
import { WorkspaceEnvironmentPanel } from "../WorkspaceEnvironmentPanel";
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
  limits: SubscriptionLimitsSnapshot | null;
  checkedEmpty: boolean;
}

function useWorkspaceStandaloneSubscriptionLimits(
  workspace: Workspace,
  enabled: boolean,
  onError: (message: string) => void,
): {
  limits: SubscriptionLimitsSnapshot | null;
  checkedEmpty: boolean;
  refreshing: boolean;
  refresh: () => Promise<void>;
} {
  const scopeKey = `${workspace.id}:${workspace.executionHostBinding.targetKey}:${workspace.serverSettings.agent.adapter}:${workspace.directory}`;
  const activeScopeKeyRef = useRef(scopeKey);
  activeScopeKeyRef.current = scopeKey;
  const requestSeqRef = useRef(0);

  const [state, setState] = useState<WorkspaceStandaloneSubscriptionLimitsState>(() => ({
    key: scopeKey,
    limits: null,
    checkedEmpty: false,
  }));
  const [refreshingRequest, setRefreshingRequest] = useState<{ key: string; seq: number } | null>(null);

  useEffect(() => {
    const requestSeq = ++requestSeqRef.current;
    setState({ key: scopeKey, limits: null, checkedEmpty: false });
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
          && requestSeqRef.current === requestSeq
        ) {
          setState({
            key: scopeKey,
            limits: response.limits,
            checkedEmpty: false,
          });
        }
      } catch {
        // Cached read is opportunistic; explicit refresh surfaces actionable errors.
      }
    }

    void loadCached();
    return () => controller.abort();
  }, [enabled, scopeKey, workspace.id]);

  const refresh = useCallback(async () => {
    if (!enabled) return;
    const requestKey = scopeKey;
    const requestSeq = ++requestSeqRef.current;
    setRefreshingRequest({ key: requestKey, seq: requestSeq });
    try {
      const response = await apiRequest<WorkspaceSubscriptionLimitsResponse>(
        `/api/workspaces/${encodeURIComponent(workspace.id)}/subscription-limits/refresh`,
        {
          method: "POST",
          action: "Refresh subscription limits",
          fallbackMessage: "Failed to refresh subscription limits",
        },
      );
      if (activeScopeKeyRef.current === requestKey && requestSeqRef.current === requestSeq) {
        setState({
          key: requestKey,
          limits: response.limits,
          checkedEmpty: response.limits === null,
        });
      }
    } catch (error) {
      if (activeScopeKeyRef.current === requestKey && requestSeqRef.current === requestSeq) {
        onError(String(error));
      }
    } finally {
      setRefreshingRequest((current) => (current?.seq === requestSeq ? null : current));
    }
  }, [enabled, onError, scopeKey, workspace.id]);

  const active = state.key === scopeKey ? state : null;
  return {
    limits: enabled ? (active?.limits ?? null) : null,
    checkedEmpty: enabled ? (active?.checkedEmpty ?? false) : false,
    refreshing: refreshingRequest?.key === scopeKey,
    refresh,
  };
}

function WorkspaceSubscriptionPanel({
  usage,
  canRefresh,
  refreshing,
  checkedEmpty,
  onRefresh,
}: {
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
  const hasHeaderActions = Boolean(usage?.limits.plan || updatedLabel || canRefresh);

  return (
    <Panel
      data-testid="workspace-subscription-usage-card"
      title="Subscription"
      actions={
        hasHeaderActions ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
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
        ) : undefined
      }
      className="border-0"
    >
      {usage ? (
        <SubscriptionLimitsList
          limits={usage.limits}
          stale={usage.stale}
          nowMs={nowMs}
          className={usage.limits.items.length > 1 ? "grid gap-x-6 gap-y-3 sm:grid-cols-2" : "space-y-2.5"}
        />
      ) : (
        <EmptyState title={checkedEmpty ? "No subscription limits reported" : "Not checked yet"} />
      )}
    </Panel>
  );
}

export function WorkspaceView({
  workspace,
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
  const [openSwipeId, setOpenSwipeId] = useState<string | null>(null);
  const scratchpadPrivateHidden = shouldObscurePrivateItem(isEffectivelyPrivate(workspace), showPrivateItems);
  const repositoryQuery = useWorkspaceRepositories(workspace, !scratchpadPrivateHidden);
  const [selectedRepository, setSelectedRepository] = useState("");
  const repository = repositoryQuery.data?.find(({ name }) => name === selectedRepository);
  const scratchpadPreview = useWorkspaceScratchpadPreview(workspace.id, !scratchpadPrivateHidden);
  const { activityItems, historyItems } = useMemo(
    () => buildWorkspaceWorkItems(workspace, relatedChats, relatedTerminalSessions),
    [relatedChats, relatedTerminalSessions, workspace],
  );
  const standaloneSubscriptionSupported = !scratchpadPrivateHidden
    && supportsStandaloneSubscriptionLimits(workspace.serverSettings.agent.adapter);
  const standaloneSubscriptionLimits = useWorkspaceStandaloneSubscriptionLimits(
    workspace,
    standaloneSubscriptionSupported,
    onError,
  );
  const canRefreshSubscriptionLimits = standaloneSubscriptionSupported && !isWorkspaceReadOnly(workspace);
  const subscriptionUsage = useMemo(
    () => selectWorkspaceSubscriptionUsage(
      workspace,
      relatedChats,
      showPrivateItems,
      standaloneSubscriptionLimits.limits,
    ),
    [workspace, relatedChats, showPrivateItems, standaloneSubscriptionLimits.limits],
  );
  const historyDescription = "Chats marked as done.";

  useEffect(() => {
    setOpenSwipeId(null);
  }, [workspace.id]);

  function renderWorkItem(item: SidebarActiveWorkItem) {
    return (
      <OverviewWorkItem
        key={item.key}
        item={item}
        onNavigate={onNavigate}
        getChatActions={getChatActions}
        swipeOpen={openSwipeId === item.key}
        onSwipeOpenChange={(open) => setOpenSwipeId((current) => (open ? item.key : current === item.key ? null : current))}
        showPrivateItems={showPrivateItems}
      />
    );
  }

  return (
    <div className="min-w-0 space-y-6">
      {workspace.workspaceType === "git" && !scratchpadPrivateHidden ? (
        <div className="flex flex-wrap justify-end gap-2">
          {!isWorkspaceReadOnly(workspace) ? (
            <Button
              onClick={() => void onPullLatestChanges()}
              loading={pullingLatestChanges}
            >
              {pullingLatestChanges ? "Pulling Latest Changes..." : "Pull Latest Changes"}
            </Button>
          ) : null}
          <Button onClick={() => void openWorkspaceGitHubUrl(workspace, onError)}>
            Open in GitHub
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
      <Panel data-testid="workspace-activity-card" title="Activity" className="border-0">
        {activityItems.length > 0 ? (
          <DataList>
            {activityItems.map(renderWorkItem)}
          </DataList>
        ) : (
          <EmptyState title="No active items" description="There are no active chats or sessions in this workspace right now." />
        )}
      </Panel>
      {(subscriptionUsage || canRefreshSubscriptionLimits) ? (
        <WorkspaceSubscriptionPanel
          usage={subscriptionUsage}
          canRefresh={canRefreshSubscriptionLimits}
          refreshing={standaloneSubscriptionLimits.refreshing}
          checkedEmpty={standaloneSubscriptionLimits.checkedEmpty}
          onRefresh={standaloneSubscriptionLimits.refresh}
        />
      ) : null}

      <Panel className="border-0">
        <h2 className="mb-3 text-base font-semibold leading-7">
          {scratchpadPrivateHidden ? (
            "Scratchpad"
          ) : (
            <button
              type="button"
              className="cursor-pointer text-left hover:text-blue-600 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 dark:hover:text-blue-400 dark:focus-visible:outline-blue-400"
              onClick={() => onNavigate({ view: "scratchpad", workspaceId: workspace.id })}
            >
              Scratchpad
            </button>
          )}
        </h2>
        <div className="max-h-96 min-h-20 min-w-0 overflow-auto rounded-lg border border-gray-200 bg-gray-50 p-4 dark:border-gray-800 dark:bg-neutral-950">
          {scratchpadPrivateHidden ? (
            <p className="text-sm text-gray-500 dark:text-gray-400">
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
            <p className="text-sm text-gray-500 dark:text-gray-400">Scratchpad is empty.</p>
          ) : (
            <MarkdownRenderer content={scratchpadPreview.content} />
          )}
        </div>
      </Panel>

      {workspace.sourceDirectory && workspace.provisioningHostBinding && (!workspace.access || workspace.access === "admin") ? (
        <WorkspaceEnvironmentPanel workspaceId={workspace.id} name={workspace.name} />
      ) : null}
      {!workspace.access || workspace.access === "admin" ? (
        <Panel title="Shared SSH keys">
          <SshKeyAccess path={`/api/workspaces/${encodeURIComponent(workspace.id)}/ssh-key-access`} contextLabel="workspace" />
        </Panel>
      ) : null}

      <ConfiguredAutomationsSection
        automations={relatedAutomations}
        loading={automationsLoading}
        error={automationsError}
        title="Configured Automations"
        panelClassName="border-0"
        onSelectAutomation={(automationId) => onNavigate({ view: "automation", automationId })}
        isAutomationPrivateHidden={(automation) => shouldObscurePrivateItem(isEffectivelyPrivate(automation.config, [workspace]), showPrivateItems)}
      />

      {historyItems.length > 0 ? (
        <Panel data-testid="workspace-history-card" title="History" description={historyDescription} className="border-0">
          <DataList>
            {historyItems.map(renderWorkItem)}
          </DataList>
        </Panel>
      ) : null}
    </div>
  );
}

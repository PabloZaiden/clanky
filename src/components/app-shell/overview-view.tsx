import { useMemo, useRef, useState, type RefObject } from "react";
import { usePerformanceContent } from "@/platform/web/use-performance-content";
import {
  isProvisioningJobTerminal,
  type Automation,
  type Chat,
  type PublicProvisioningJob,
  type WorkerUpdateJob,
} from "@/shared";
import { isWorkspaceReadOnly } from "@/shared/workspace";
import {
  ConfirmModal,
  DataList,
  EmptyState,
  ErrorState,
  Input,
  Modal,
  useHeaderActions,
  useToast,
  type ActionMenuItem,
  type WebAppRoute,
} from "@pablozaiden/webapp/web";
import type {
  DismissAllProvisioningJobsResult,
  UseWorkerUpdateJobsResult,
} from "../../hooks";
import { Button, ChatIcon, StatusBadge, WorkspaceIconMark, WorkspaceIdentity } from "../common";
import { getWorkspaceDisplayName } from "../../lib/workspace-label";
import { getProvisioningStatusBadgeVariant, getProvisioningStatusLabel } from "../common/status-variants";
import {
  getTerminalLastInteractionAt,
  getWorkItemLastInteractionAt,
  type SidebarExecutionHostNode,
  type SidebarWorkspaceGroupNode,
} from "./shell-types";
import { isEffectivelyPrivate, shouldObscurePrivateItem } from "../../lib/private-items";
import { ClankyListRow } from "./clanky-list-row";
import { WorkerUpdateJobsSection } from "./worker-update-jobs-section";
import { getClankyClientCapabilities } from "../../client-sdk/capabilities";
import { DestinationIcon, DestinationSection } from "./destination-section";
import { OverviewWork } from "./overview-work";
import { JobListRow } from "../job-list-row";

function getProvisioningJobModeLabel(job: PublicProvisioningJob): string {
  switch (job.config.mode) {
    case "rebuild":
      return "Rebuild";
    case "restart":
      return "Restart";
    case "arise":
      return "Arise";
    case "provision":
    default:
      return "Provision";
  }
}

function readHomePresentation(view: RefObject<HTMLDivElement | null>): string | undefined {
  if (!view.current) return undefined;
  const parts: string[] = [];
  function read(node: Node): void {
    if (node.nodeType === Node.TEXT_NODE && node.nodeValue) {
      parts.push(node.nodeValue);
      return;
    }
    // A relative clock tick is not a new server update.
    if (node instanceof HTMLTimeElement && node.dateTime) {
      parts.push(node.dateTime);
      return;
    }
    for (let child = node.firstChild; child; child = child.nextSibling) read(child);
  }
  read(view.current);
  return JSON.stringify(parts);
}

export function OverviewView({
  measurePerformance,
  executionHostNodes,
  automations,
  workspaceGroups,
  sidebarWorkspaceGroups,
  workspacesLoading,
  workspacesLoadError,
  onRetryWorkspaces,
  onNavigate,
  provisioningJobs,
  onDismissAllProvisioningJobs,
  dismissingAllProvisioningJobs,
  workerUpdateJobs,
  onDismissAllWorkerUpdateJobs,
  dismissingAllWorkerUpdateJobs,
  getChatActions,
  showPrivateItems = false,
}: {
  measurePerformance: boolean;
  executionHostNodes: SidebarExecutionHostNode[];
  automations: Automation[];
  workspaceGroups: { workspace: import("@/shared").Workspace }[];
  sidebarWorkspaceGroups: SidebarWorkspaceGroupNode[];
  workspacesLoading: boolean;
  workspacesLoadError: string | null;
  onRetryWorkspaces: () => Promise<void>;
  onNavigate: (route: WebAppRoute) => void;
  provisioningJobs: PublicProvisioningJob[];
  onDismissAllProvisioningJobs: () => Promise<DismissAllProvisioningJobsResult>;
  dismissingAllProvisioningJobs: boolean;
  workerUpdateJobs: WorkerUpdateJob[];
  onDismissAllWorkerUpdateJobs: UseWorkerUpdateJobsResult["dismissAllJobs"];
  dismissingAllWorkerUpdateJobs: boolean;
  getChatActions: (chat: Chat) => ActionMenuItem[];
  showPrivateItems?: boolean;
}) {
  const view = useRef<HTMLDivElement>(null);
  usePerformanceContent("home", measurePerformance, view, readHomePresentation, { observe: view });
  const toast = useToast();
  const [dismissConfirmOpen, setDismissConfirmOpen] = useState(false);
  const [newChatModalOpen, setNewChatModalOpen] = useState(false);
  const [workspaceFilter, setWorkspaceFilter] = useState("");
  const workspaceActivity = useMemo(
    () => new Map(sidebarWorkspaceGroups.flatMap((group) => group.workspaces.map((node) => {
      const chats = [...node.chats, ...node.historyChats];
      let lastInteractionAt = "";
      for (const { chat } of chats) {
        const timestamp = getWorkItemLastInteractionAt(chat);
        if (timestamp > lastInteractionAt) lastInteractionAt = timestamp;
      }
      for (const { session } of node.terminalSessions) {
        const timestamp = getTerminalLastInteractionAt(session);
        if (timestamp > lastInteractionAt) lastInteractionAt = timestamp;
      }
      return [node.workspace.id, { sessionCount: chats.length, lastInteractionAt }] as const;
    }))),
    [sidebarWorkspaceGroups],
  );
  const visibleWorkspaces = useMemo(() => {
    const lastInteractionAt = (id: string) => workspaceActivity.get(id)?.lastInteractionAt ?? "";
    return workspaceGroups.map((group) => group.workspace).sort((left, right) =>
      lastInteractionAt(right.id).localeCompare(lastInteractionAt(left.id)),
    );
  }, [workspaceActivity, workspaceGroups]);
  const writableWorkspaces = useMemo(
    () => visibleWorkspaces.filter((workspace) => !isWorkspaceReadOnly(workspace)),
    [visibleWorkspaces],
  );
  const filteredWritableWorkspaces = useMemo(() => {
    const query = workspaceFilter.trim().toLowerCase();
    if (!query) return writableWorkspaces;
    return writableWorkspaces.filter((workspace) => {
      if (shouldObscurePrivateItem(isEffectivelyPrivate(workspace), showPrivateItems)) {
        return false;
      }
      return getWorkspaceDisplayName(workspace).toLowerCase().includes(query);
    });
  }, [showPrivateItems, workspaceFilter, writableWorkspaces]);
  const newChatAction = useMemo(() => writableWorkspaces.length > 0 ? [{
    id: "new-chat",
    label: "New Chat",
    icon: <ChatIcon />,
    systemImage: "plus.bubble",
    onAction: () => {
      const singleWorkspace = writableWorkspaces.length === 1 ? writableWorkspaces[0] : null;
      if (
        singleWorkspace
        && !shouldObscurePrivateItem(isEffectivelyPrivate(singleWorkspace), showPrivateItems)
      ) {
        onNavigate({ view: "compose", kind: "chat", scopeId: singleWorkspace.id, returnView: "home" });
        return;
      }
      setWorkspaceFilter("");
      setNewChatModalOpen(true);
    },
  }] : [], [onNavigate, showPrivateItems, writableWorkspaces]);
  useHeaderActions({ primary: newChatAction });
  const visibleWorkspaceIds = useMemo(
    () => new Set(visibleWorkspaces.map((workspace) => workspace.id)),
    [visibleWorkspaces],
  );
  const visibleAutomations = useMemo(
    () => automations.filter((automation) => visibleWorkspaceIds.has(automation.config.workspaceId)),
    [automations, visibleWorkspaceIds],
  );
  const failedJobs = provisioningJobs.filter(({ state }) => state.status === "failed" || state.status === "connection_failed");
  const otherJobs = provisioningJobs.filter((job) => !failedJobs.includes(job));
  const dismissJobs = provisioningJobs.some((job) => isProvisioningJobTerminal(job.state.status)) ? (
    <Button type="button" variant="ghost" size="xs" loading={dismissingAllProvisioningJobs}
      onClick={() => setDismissConfirmOpen(true)} data-testid="dismiss-all-provisioning-jobs">
      Dismiss all
    </Button>
  ) : null;

  async function handleDismissAllProvisioningJobs(): Promise<void> {
    try {
      const result = await onDismissAllProvisioningJobs();
      setDismissConfirmOpen(false);
      if (result.failedJobIds.length > 0) {
        toast.error(
          `Dismissed ${result.dismissedJobIds.length} provisioning job${
            result.dismissedJobIds.length === 1 ? "" : "s"
          }, but ${result.failedJobIds.length} could not be dismissed.`,
        );
        return;
      }
      toast.success(
        `Dismissed ${result.dismissedJobIds.length} provisioning job${
          result.dismissedJobIds.length === 1 ? "" : "s"
        }.`,
      );
    } catch (error) {
      toast.error(String(error));
    }
  }

  return (
    <div ref={view} className="@container mx-auto max-w-[960px] space-y-5">
      <OverviewWork
        sidebarWorkspaceGroups={sidebarWorkspaceGroups}
        executionHostNodes={executionHostNodes}
        automations={visibleAutomations}
        workspaces={visibleWorkspaces}
        onNavigate={onNavigate}
        getChatActions={getChatActions}
        showPrivateItems={showPrivateItems}
        attentionAction={otherJobs.length === 0 ? dismissJobs : null}
        failedJobs={failedJobs.map((job) => {
          const workspace = visibleWorkspaces.find((item) => item.id === job.config.workspaceId);
          const hidden = workspace && shouldObscurePrivateItem(isEffectivelyPrivate(workspace), showPrivateItems);
          return (
            <div key={job.config.id} className="rounded-xl bg-[color-mix(in_srgb,var(--wapp-danger)_6%,transparent)] px-3 py-2">
              <ClankyListRow
                title={<span className="flex items-center gap-3">
                  {workspace ? <WorkspaceIconMark workspace={workspace} size="size-[23px]" /> : null}
                  <span className="truncate">{getProvisioningJobModeLabel(job)} · {job.config.name}</span>
                </span>}
                description={<time dateTime={job.state.updatedAt} title={new Date(job.state.updatedAt).toLocaleString()}
                  className={workspace ? "pl-[35px]" : ""}>Provisioning</time>}
                privateHidden={hidden}
                badge={<span className="flex items-center gap-3">
                  <StatusBadge variant={getProvisioningStatusBadgeVariant(job.state.status)}>
                    {getProvisioningStatusLabel(job.state.status)}
                  </StatusBadge>
                  <DestinationIcon name="next" className="!text-(--wapp-danger)" />
                </span>}
                onClick={() => onNavigate({ view: "provisioning-job", provisioningJobId: job.config.id, returnView: "home" })}
              />
            </div>
          );
        })}
      >
        <DestinationSection title="Workspaces" icon={<DestinationIcon name="folder" />}
          actions={getClankyClientCapabilities().workspaceCreation ? (
            <Button variant="ghost" icon={<DestinationIcon name="plus" />} aria-label="New workspace"
              onClick={() => onNavigate({ view: "compose", kind: "workspace" })}>New</Button>
          ) : null}>
          {visibleWorkspaces.length > 0 ? (
            <DataList>
              {visibleWorkspaces.map((workspace) => {
                const privateHidden = shouldObscurePrivateItem(isEffectivelyPrivate(workspace), showPrivateItems);
                const sessionCount = workspaceActivity.get(workspace.id)?.sessionCount ?? 0;
                return (
                  <ClankyListRow
                    key={workspace.id}
                    title={<WorkspaceIdentity workspace={workspace} iconSize="size-[23px]" className="!gap-3" showProviderIcon={false} />}
                    meta={`${sessionCount} session${sessionCount === 1 ? "" : "s"}`}
                    badge={<DestinationIcon name="next" />}
                    onClick={() => onNavigate({ view: "workspace", workspaceId: workspace.id })}
                    privateHidden={privateHidden}
                  />
                );
              })}
            </DataList>
          ) : workspacesLoadError ? (
            <ErrorState
              title="Could not load workspaces"
              description={workspacesLoadError}
              action={<Button disabled={workspacesLoading} onClick={() => void onRetryWorkspaces()}>Retry</Button>}
            />
          ) : <EmptyState title="No workspaces" />}
        </DestinationSection>
      </OverviewWork>

      {otherJobs.length > 0 ? (
        <DestinationSection title="Provisioning" icon={<DestinationIcon name="history" />} actions={dismissJobs}>
          <DataList>
            {otherJobs.map((job) => (
              <JobListRow
                key={job.config.id}
                title={`${getProvisioningJobModeLabel(job)} · ${job.config.name}`}
                timestamp={job.state.updatedAt}
                status={getProvisioningStatusLabel(job.state.status)}
                statusVariant={getProvisioningStatusBadgeVariant(job.state.status)}
                onClick={() => onNavigate({
                  view: "provisioning-job",
                  provisioningJobId: job.config.id,
                  returnView: "home",
                })}
              />
            ))}
          </DataList>
        </DestinationSection>
      ) : null}

      <WorkerUpdateJobsSection
        jobs={workerUpdateJobs}
        onNavigate={onNavigate}
        onDismissAll={onDismissAllWorkerUpdateJobs}
        dismissingAll={dismissingAllWorkerUpdateJobs}
      />

      <Modal
        isOpen={newChatModalOpen}
        onClose={() => setNewChatModalOpen(false)}
        title="Choose workspace"
        size="sm"
      >
        <div className="space-y-3">
          {writableWorkspaces.length > 1 ? (
            <Input
              type="search"
              fieldWidth="full"
              value={workspaceFilter}
              onChange={(event) => setWorkspaceFilter(event.target.value)}
              placeholder="Filter workspaces..."
              aria-label="Filter workspaces"
            />
          ) : null}
          {filteredWritableWorkspaces.length > 0 ? (
            <DataList>
              {filteredWritableWorkspaces.map((workspace) => {
                const privateHidden = shouldObscurePrivateItem(isEffectivelyPrivate(workspace), showPrivateItems);
                const sessionCount = workspaceActivity.get(workspace.id)?.sessionCount ?? 0;
                return (
                  <ClankyListRow
                    key={workspace.id}
                    title={<WorkspaceIdentity workspace={workspace} iconSize="size-[23px]" className="!gap-3" showProviderIcon={false} />}
                    meta={`${sessionCount} session${sessionCount === 1 ? "" : "s"}`}
                    badge={<DestinationIcon name="next" />}
                    onClick={() => {
                      setNewChatModalOpen(false);
                      onNavigate({ view: "compose", kind: "chat", scopeId: workspace.id, returnView: "home" });
                    }}
                    privateHidden={privateHidden}
                  />
                );
              })}
            </DataList>
          ) : (
            <EmptyState title="No matching workspaces" />
          )}
        </div>
      </Modal>

      <ConfirmModal
        isOpen={dismissConfirmOpen}
        onClose={() => {
          if (!dismissingAllProvisioningJobs) {
            setDismissConfirmOpen(false);
          }
        }}
        onConfirm={() => void handleDismissAllProvisioningJobs()}
        title="Dismiss terminal provisioning jobs?"
        message="This permanently removes the selected jobs, their logs, and their retry configuration."
        confirmLabel="Dismiss all"
        loading={dismissingAllProvisioningJobs}
        variant="danger"
      />
    </div>
  );
}

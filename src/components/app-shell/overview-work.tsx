import { useMemo, useState, type ReactNode } from "react";
import { SidebarItemButton, useLiveQuery, type ActionMenuItem, type WebAppRoute } from "@pablozaiden/webapp/web";
import {
  executionHostRefsEqual,
  type Automation,
  type Chat,
  type ExecutionHostDescriptor,
  type SideChatAttentionItem,
  type Workspace,
} from "@/shared";
import { apiRequest } from "../../lib/api-client";
import { SNAPSHOT_REQUEST_TIMEOUT_MS } from "../../lib/request-lifecycle";
import { formatSidebarRelativeTime } from "../../utils";
import {
  buildActiveWorkSidebarItems,
  buildChatHistorySidebarItems,
  sortActiveWorkItems,
  type SidebarExecutionHostNode,
  type SidebarWorkspaceGroupNode,
} from "./shell-types";
import { getChatOverviewAttention, getOverviewAttention, type OverviewAttention } from "./overview-activity";
import { OverviewAutomationRow } from "./overview-automations";
import { useOverviewWorkItemRenderer } from "./overview-work-item";
import { getPrivateHidden } from "./shell-sidebar-utils";
import { PRIVATE_SIDEBAR_BADGE } from "../../lib/private-items";
import { usePrivateItemReveal } from "../../hooks/usePrivateItemReveal";
import { ControlRequestRow } from "../control/control-requests";
import { usePendingControlRequests } from "../control/use-pending-control-requests";
import { ActivityIcon, ChatIcon, StateText, StatusBadge } from "../common";
import { DestinationIcon, DestinationSection } from "./destination-section";
import { getClankyClientCapabilities } from "../../client-sdk/capabilities";
import { useForegroundPresentation } from "../../hooks/useForegroundPresentation";
import { SmoothDataList, SmoothSectionPresence } from "./smooth-list";

const RECENT_ACTIVITY_LIMIT = 10;

export function OverviewWork({
  sidebarWorkspaceGroups, executionHostNodes, remoteOnly = false, automations, workspaces, onNavigate, getChatActions, showPrivateItems,
  failedJobs, homeDispatchAttentionItems = [], attentionAction, children,
}: {
  failedJobs: ReactNode[];
  homeDispatchAttentionItems?: ReactNode[];
  attentionAction: ReactNode;
  children: ReactNode;
  sidebarWorkspaceGroups: SidebarWorkspaceGroupNode[];
  executionHostNodes: SidebarExecutionHostNode[];
  remoteOnly?: boolean;
  automations: Automation[];
  workspaces: Workspace[];
  onNavigate: (route: WebAppRoute) => void;
  getChatActions: (chat: Chat) => ActionMenuItem[];
  showPrivateItems: boolean;
}) {
  const renderWorkItem = useOverviewWorkItemRenderer({ onNavigate, getChatActions, showPrivateItems });
  const approvals = usePendingControlRequests();
  const sideChatAttentionQuery = useLiveQuery<SideChatAttentionItem[]>({
    load: async (signal) => (await apiRequest<{ items: SideChatAttentionItem[] }>("/api/side-chats/attention", {
      signal: AbortSignal.any([signal, AbortSignal.timeout(SNAPSHOT_REQUEST_TIMEOUT_MS)]),
      action: "Fetch side chats needing attention",
      fallbackMessage: "Failed to load side chat attention",
    })).items,
    deps: [],
    realtime: { resources: ["chats"] },
  });
  const presented = useForegroundPresentation(useMemo(() => ({
    sidebarWorkspaceGroups,
    executionHostNodes,
    automations,
    workspaces,
    approvals: approvals.data,
    sideChatAttention: sideChatAttentionQuery.data ?? [],
  }), [approvals.data, automations, executionHostNodes, sideChatAttentionQuery.data, sidebarWorkspaceGroups, workspaces]));
  const capabilities = getClankyClientCapabilities();
  const visibleHosts = useMemo(
    () => (capabilities.executionHosts
      ? presented.executionHostNodes.filter(({ host }) => !remoteOnly || host.ref.kind !== "local")
      : []),
    [capabilities.executionHosts, presented.executionHostNodes, remoteOnly],
  );
  const activeItems = useMemo(
    () => buildActiveWorkSidebarItems(presented.sidebarWorkspaceGroups, {
      executionHostNodes: presented.executionHostNodes,
    }),
    [presented.executionHostNodes, presented.sidebarWorkspaceGroups],
  );
  const doneItems = useMemo(
    () => sortActiveWorkItems(buildChatHistorySidebarItems(presented.sidebarWorkspaceGroups, {
      executionHostNodes: visibleHosts,
    })),
    [presented.sidebarWorkspaceGroups, visibleHosts],
  );
  const attentionItems = useMemo(() => activeItems.flatMap((item) => {
    const attention = getOverviewAttention(item);
    return attention ? [{ item, attention }] : [];
  }), [activeItems]);
  const attentionSideChats = useMemo(
    () => presented.sideChatAttention.flatMap((entry) => {
      const attention = getChatOverviewAttention(entry.chat);
      return attention ? [{ entry, attention }] : [];
    }),
    [presented.sideChatAttention],
  );
  const attentionAutomations = useMemo(
    () => presented.automations.filter((automation) => automation.state.status === "error"),
    [presented.automations],
  );
  const hasAttentionItems = homeDispatchAttentionItems.length > 0
    || attentionItems.length > 0
    || attentionSideChats.length > 0
    || attentionAutomations.length > 0
    || failedJobs.length > 0
    || Boolean(presented.approvals?.length);
  const recentItems = useMemo(() => activeItems.filter((item) => !getOverviewAttention(item)).slice(0, RECENT_ACTIVITY_LIMIT), [activeItems]);
  const [activityRendered, setActivityRendered] = useState(recentItems.length > 0);
  const [doneRendered, setDoneRendered] = useState(doneItems.length > 0);
  const showWorkColumn = recentItems.length > 0 || doneItems.length > 0 || activityRendered || doneRendered;

  return (
    <>
      <SmoothSectionPresence show={hasAttentionItems}>
        <DestinationSection title="Needs attention" icon={<DestinationIcon name="alert" />} actions={attentionAction}>
          <SmoothDataList>
            {homeDispatchAttentionItems}
            {presented.approvals?.map((request) => (
              <ControlRequestRow key={request.id} request={request} onNavigate={onNavigate} showPrivateItems={showPrivateItems} />
            ))}
            {failedJobs}
            {attentionItems.map(({ item, attention }) => renderWorkItem(item, { attention }))}
            {attentionSideChats.map(({ entry, attention }) => {
              const source = entry.chat.config.source;
              const workspace = entry.chat.config.workspaceId
                ? presented.workspaces.find((item) => item.id === entry.chat.config.workspaceId)
                : undefined;
              const executionHost = source?.kind === "execution_host"
                ? presented.executionHostNodes.find((node) => executionHostRefsEqual(node.host.ref, source.executionHost.host))?.host
                : undefined;
              return (
                <OverviewSideChatAttentionRow
                  key={`side-chat-attention:${entry.chat.config.id}`}
                  entry={entry}
                  attention={attention}
                  workspace={workspace}
                  executionHost={executionHost}
                  showPrivateItems={showPrivateItems}
                  onNavigate={onNavigate}
                />
              );
            })}
            {attentionAutomations.map((automation) => (
              <OverviewAutomationRow
                key={automation.config.id}
                automation={automation}
                workspace={presented.workspaces.find((workspace) => workspace.id === automation.config.workspaceId)}
                showPrivateItems={showPrivateItems}
                onNavigate={onNavigate}
              />
            ))}
          </SmoothDataList>
        </DestinationSection>
      </SmoothSectionPresence>
      <div className={showWorkColumn ? "grid items-start gap-5 @min-[740px]:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)] @min-[740px]:gap-12" : undefined}>
        <div className={showWorkColumn ? "min-w-0 space-y-5" : "hidden"} aria-hidden={!showWorkColumn || undefined}>
          <SmoothSectionPresence show={recentItems.length > 0} onPresenceChange={setActivityRendered}>
            <DestinationSection data-testid="home-activity-card" title="Activity" icon={<ActivityIcon />}>
              <SmoothDataList>
                {recentItems.map((item) => renderWorkItem(item, { activity: true }))}
              </SmoothDataList>
            </DestinationSection>
          </SmoothSectionPresence>
          <SmoothSectionPresence show={doneItems.length > 0} onPresenceChange={setDoneRendered}>
            <DestinationSection data-testid="home-done-card" title="Done" icon={<DestinationIcon name="check" />}>
              <SmoothDataList>
                {doneItems.map((item) => renderWorkItem(item, { activity: true }))}
              </SmoothDataList>
            </DestinationSection>
          </SmoothSectionPresence>
        </div>
        {children}
      </div>
    </>
  );
}

function OverviewSideChatAttentionRow({
  entry,
  attention,
  workspace,
  executionHost,
  showPrivateItems,
  onNavigate,
}: {
  entry: SideChatAttentionItem;
  attention: OverviewAttention;
  workspace?: Workspace;
  executionHost?: ExecutionHostDescriptor;
  showPrivateItems: boolean;
  onNavigate: (route: WebAppRoute) => void;
}) {
  const privateHidden = getPrivateHidden(
    entry.chat.config,
    [{ isPrivate: entry.parentIsPrivate }, workspace, executionHost],
    showPrivateItems,
  );
  const reveal = usePrivateItemReveal(privateHidden);
  const timestamp = entry.chat.config.updatedAt;
  const badgeVariant = privateHidden ? "disabled" : attention.variant;
  const badgeLabel = privateHidden ? PRIVATE_SIDEBAR_BADGE : attention.label;
  const button = (
    <SidebarItemButton
      disabled={!reveal.canActivate}
      onClick={() => onNavigate({
        view: "chat",
        chatId: entry.parentChatId,
        sideChatId: entry.chat.config.id,
      })}
    >
      <span className="!flex min-w-0 flex-1 !flex-row items-center gap-3.5 text-(--wapp-text)">
        <ChatIcon size="size-[18px]" className="shrink-0 text-(--wapp-primary)" />
        <span className="min-w-0 flex-1 text-left">
          <span className="flex items-center gap-2">
            <span className="truncate text-base font-medium">
              <StateText>{entry.chat.config.name}</StateText>
            </span>
          </span>
          <span className="mt-0.5 block truncate text-sm text-(--wapp-muted)">
            Side chat · {entry.parentChatName} ·{" "}
            <time dateTime={timestamp} title={privateHidden ? undefined : new Date(timestamp).toLocaleString()}>
              {formatSidebarRelativeTime(timestamp)}
            </time>
          </span>
        </span>
        <span className="flex max-w-[35%] shrink-0 items-center justify-end gap-1.5 text-sm text-(--wapp-muted)">
          <StatusBadge variant={badgeVariant}>
            <StateText>{badgeLabel}</StateText>
          </StatusBadge>
        </span>
        <DestinationIcon name="next" />
      </span>
    </SidebarItemButton>
  );

  if (privateHidden) {
    return (
      <div
        data-clanky-attention-side-chat={entry.chat.config.id}
        className={`clanky-private-item-event-surface ${reveal.className}`}
        onPointerEnter={reveal.onPointerEnter}
        onPointerLeave={reveal.onPointerLeave}
      >
        {button}
      </div>
    );
  }

  return (
    <div data-clanky-attention-side-chat={entry.chat.config.id}>
      {button}
    </div>
  );
}

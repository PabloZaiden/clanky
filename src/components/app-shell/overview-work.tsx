import { useMemo, useState, type ReactNode } from "react";
import { type ActionMenuItem, type WebAppRoute } from "@pablozaiden/webapp/web";
import type { Automation, Chat, Workspace } from "@/shared";
import {
  buildActiveWorkSidebarItems,
  buildChatHistorySidebarItems,
  sortActiveWorkItems,
  type SidebarExecutionHostNode,
  type SidebarWorkspaceGroupNode,
} from "./shell-types";
import { getOverviewAttention } from "./overview-activity";
import { OverviewAutomationRow } from "./overview-automations";
import { useOverviewWorkItemRenderer } from "./overview-work-item";
import { ControlRequestRow } from "../control/control-requests";
import { usePendingControlRequests } from "../control/use-pending-control-requests";
import { ActivityIcon } from "../common";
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
  const presented = useForegroundPresentation(useMemo(() => ({
    sidebarWorkspaceGroups,
    executionHostNodes,
    automations,
    workspaces,
    approvals: approvals.data,
  }), [approvals.data, automations, executionHostNodes, sidebarWorkspaceGroups, workspaces]));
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
      includeLiveVoiceGlobal: true,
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
  const attentionAutomations = useMemo(
    () => presented.automations.filter((automation) => automation.state.status === "error"),
    [presented.automations],
  );
  const hasAttentionItems = homeDispatchAttentionItems.length > 0
    || attentionItems.length > 0
    || attentionAutomations.length > 0
    || failedJobs.length > 0
    || Boolean(presented.approvals?.length);
  const recentItems = useMemo(() => activeItems.filter((item) => {
    const isChatItem = item.kind === "chat" || item.kind === "execution-host-chat";
    return !getOverviewAttention(item) && !(isChatItem && item.chatNode.chat.config.liveVoiceGlobal === true);
  }).slice(0, RECENT_ACTIVITY_LIMIT), [activeItems]);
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

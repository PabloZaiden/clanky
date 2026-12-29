import { useMemo, type ReactNode } from "react";
import { DataList, type ActionMenuItem, type WebAppRoute } from "@pablozaiden/webapp/web";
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
  const capabilities = getClankyClientCapabilities();
  const visibleHosts = useMemo(
    () => (capabilities.executionHosts
      ? executionHostNodes.filter(({ host }) => !remoteOnly || host.ref.kind !== "local")
      : []),
    [capabilities.executionHosts, executionHostNodes, remoteOnly],
  );
  const activeItems = useMemo(
    () => buildActiveWorkSidebarItems(sidebarWorkspaceGroups, {
      executionHostNodes,
      includeLiveVoiceGlobal: true,
    }),
    [executionHostNodes, sidebarWorkspaceGroups],
  );
  const doneItems = useMemo(
    () => sortActiveWorkItems(buildChatHistorySidebarItems(sidebarWorkspaceGroups, {
      executionHostNodes: visibleHosts,
    })),
    [sidebarWorkspaceGroups, visibleHosts],
  );
  const attentionItems = useMemo(() => activeItems.flatMap((item) => {
    const attention = getOverviewAttention(item);
    return attention ? [{ item, attention }] : [];
  }), [activeItems]);
  const attentionAutomations = useMemo(() => automations.filter((automation) => automation.state.status === "error"), [automations]);
  const hasAttentionItems = homeDispatchAttentionItems.length > 0
    || attentionItems.length > 0
    || attentionAutomations.length > 0
    || failedJobs.length > 0
    || Boolean(approvals.data?.length);
  const recentItems = useMemo(() => activeItems.filter((item) => {
    const isChatItem = item.kind === "chat" || item.kind === "execution-host-chat";
    return !getOverviewAttention(item) && !(isChatItem && item.chatNode.chat.config.liveVoiceGlobal === true);
  }).slice(0, RECENT_ACTIVITY_LIMIT), [activeItems]);

  return (
    <>
      {hasAttentionItems ? (
        <DestinationSection title="Needs attention" icon={<DestinationIcon name="alert" />} actions={attentionAction}>
          <DataList>
            {homeDispatchAttentionItems}
            {approvals.data?.map((request) => (
              <ControlRequestRow key={request.id} request={request} onNavigate={onNavigate} showPrivateItems={showPrivateItems} />
            ))}
            {failedJobs}
            {attentionItems.map(({ item, attention }) => renderWorkItem(item, { attention }))}
            {attentionAutomations.map((automation) => (
              <OverviewAutomationRow
                key={automation.config.id}
                automation={automation}
                workspace={workspaces.find((workspace) => workspace.id === automation.config.workspaceId)}
                showPrivateItems={showPrivateItems}
                onNavigate={onNavigate}
              />
            ))}
          </DataList>
        </DestinationSection>
      ) : null}
      {recentItems.length > 0 || doneItems.length > 0 ? (
        <div className="grid items-start gap-5 @min-[740px]:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)] @min-[740px]:gap-12">
          <div className="min-w-0 space-y-5">
            {recentItems.length > 0 ? (
              <DestinationSection data-testid="home-activity-card" title="Activity" icon={<ActivityIcon />}>
                <DataList>
                  {recentItems.map((item) => renderWorkItem(item, { activity: true }))}
                </DataList>
              </DestinationSection>
            ) : null}
            {doneItems.length > 0 ? (
              <DestinationSection data-testid="home-done-card" title="Done" icon={<DestinationIcon name="check" />}>
                <DataList>
                  {doneItems.map((item) => renderWorkItem(item, { activity: true }))}
                </DataList>
              </DestinationSection>
            ) : null}
          </div>
          {children}
        </div>
      ) : children}
    </>
  );
}

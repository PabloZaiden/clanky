import { useMemo, type ReactNode } from "react";
import { DataList, ErrorState, LoadingState, type ActionMenuItem, type WebAppRoute } from "@pablozaiden/webapp/web";
import type { Automation, Chat, Workspace } from "@/shared";
import { isTransientGatewayError } from "../../lib/api-error";
import {
  buildActiveWorkSidebarItems,
  type SidebarExecutionHostNode,
  type SidebarWorkspaceGroupNode,
} from "./shell-types";
import { getOverviewAttention } from "./overview-activity";
import { OverviewAutomationRow } from "./overview-automations";
import { useOverviewWorkItemRenderer } from "./overview-work-item";
import { ControlRequestRow } from "../control/control-requests";
import { usePendingControlRequests } from "../control/use-pending-control-requests";
import { ActivityIcon, Button } from "../common";
import { DestinationIcon, DestinationSection } from "./destination-section";

const RECENT_ACTIVITY_LIMIT = 10;

export function OverviewWork({
  sidebarWorkspaceGroups, executionHostNodes, automations, workspaces, onNavigate, getChatActions, showPrivateItems,
  failedJobs, attentionAction, children,
}: {
  failedJobs: ReactNode[];
  attentionAction: ReactNode;
  children: ReactNode;
  sidebarWorkspaceGroups: SidebarWorkspaceGroupNode[];
  executionHostNodes: SidebarExecutionHostNode[];
  automations: Automation[];
  workspaces: Workspace[];
  onNavigate: (route: WebAppRoute) => void;
  getChatActions: (chat: Chat) => ActionMenuItem[];
  showPrivateItems: boolean;
}) {
  const renderWorkItem = useOverviewWorkItemRenderer({ onNavigate, getChatActions, showPrivateItems });
  const approvals = usePendingControlRequests();
  const approvalsInitiallyLoading = approvals.loading && approvals.data === undefined;
  const approvalsInitialLoadError = approvals.data === undefined && approvals.error && !isTransientGatewayError(approvals.error)
    ? approvals.error
    : undefined;
  const activeItems = useMemo(
    () => buildActiveWorkSidebarItems(sidebarWorkspaceGroups, {
      executionHostNodes,
      includeLiveVoiceGlobal: true,
    }),
    [executionHostNodes, sidebarWorkspaceGroups],
  );
  const attentionItems = useMemo(() => activeItems.flatMap((item) => {
    const attention = getOverviewAttention(item);
    return attention ? [{ item, attention }] : [];
  }), [activeItems]);
  const attentionAutomations = useMemo(() => automations.filter((automation) => automation.state.status === "error"), [automations]);
  const hasAttentionItems = attentionItems.length > 0 || attentionAutomations.length > 0 || failedJobs.length > 0 || Boolean(approvals.data?.length);
  const recentItems = useMemo(() => activeItems.filter((item) => {
    const isChatItem = item.kind === "chat" || item.kind === "execution-host-chat";
    return !getOverviewAttention(item) && !(isChatItem && item.chatNode.chat.config.liveVoiceGlobal === true);
  }).slice(0, RECENT_ACTIVITY_LIMIT), [activeItems]);

  return (
    <>
      {hasAttentionItems || approvalsInitiallyLoading || approvalsInitialLoadError ? (
        <DestinationSection title="Needs attention" icon={<DestinationIcon name="alert" />} actions={attentionAction}>
          {approvalsInitialLoadError ? <ErrorState title="Could not load approvals" description={String(approvalsInitialLoadError)}
            action={<Button disabled={approvals.loading} onClick={() => void approvals.refresh()}>Retry</Button>} /> : null}
          {approvalsInitiallyLoading ? <LoadingState title="Loading approvals" /> : null}
          {hasAttentionItems ? (
            <DataList>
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
          ) : null}
        </DestinationSection>
      ) : null}
      {recentItems.length > 0 ? (
        <div className="grid items-start gap-5 @min-[740px]:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)] @min-[740px]:gap-12">
          <DestinationSection title="Activity" icon={<ActivityIcon />}>
            <DataList>
              {recentItems.map((item) => renderWorkItem(item, { activity: true }))}
            </DataList>
          </DestinationSection>
          {children}
        </div>
      ) : children}
    </>
  );
}

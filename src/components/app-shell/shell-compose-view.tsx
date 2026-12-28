import type {
  ExecutionHostDescriptor,
  Workspace,
  TerminalSession,
} from "@/shared";
import { ErrorState, LoadingState, type WebAppRoute } from "@pablozaiden/webapp/web";
import { Button } from "../common";
import type { CreateTerminalSessionRequest } from "@/contracts";
import type { UseDashboardDataResult } from "../../hooks/useDashboardData";
import type { UseProvisioningJobResult } from "../../hooks/useProvisioningJob";
import { TerminalSessionComposer } from "./terminal-session-composer";
import type { UseWorkspaceCreateResult } from "./use-workspace-create";
import { ComposeChatView } from "./compose-chat-view";
import { ComposeWorkspaceView } from "./compose-workspace-view";
import { automationBackRoute } from "./route-fields";
import type { UseChatsResult } from "../../hooks/useChats";
import { ExecutionHostChatComposer } from "./execution-host-chat-composer";
import { ExecutionHostTerminalComposer } from "./execution-host-terminal-composer";

type ComposeKind = "chat" | "workspace" | "terminal-session" | "execution-host-chat" | "execution-host-terminal";

export function isComposeKind(value: string): value is ComposeKind {
  return [
    "chat",
    "workspace",
    "terminal-session",
    "execution-host-chat",
    "execution-host-terminal",
  ].includes(value);
}

interface ComposeViewProps {
  kind: ComposeKind;
  returnToHome?: boolean;
  composeWorkspace: Workspace | null;
  composeExecutionHost: ExecutionHostDescriptor | null;
  chats: readonly import("@/shared").Chat[];
  navigateWithinShell: (route: WebAppRoute) => void;
  createChat: (request: import("@/contracts").CreateChatRequest) => Promise<import("@/shared").Chat>;
  createExecutionHostChat: UseChatsResult["createExecutionHostChat"];
  importCliSession: UseChatsResult["importCliSession"];
  executionHosts: ExecutionHostDescriptor[];
  executionHostsLoading: boolean;
  executionHostsError: string | null;
  refreshExecutionHosts: () => Promise<void>;
  route: WebAppRoute;
  dashboardData: UseDashboardDataResult;
  workspaces: Workspace[];
  workspacesLoading: boolean;
  workspaceError: string | null;
  workspaceCreate: UseWorkspaceCreateResult;
  createTerminalSession: (request: CreateTerminalSessionRequest) => Promise<TerminalSession>;
  provisioning: UseProvisioningJobResult;
  workspacesSaving: boolean;
}

export function ComposeView(props: ComposeViewProps) {
  const {
    kind,
    composeWorkspace,
    composeExecutionHost,
    chats,
    navigateWithinShell,
    createChat,
    createExecutionHostChat,
    importCliSession,
    executionHosts,
    executionHostsLoading,
    dashboardData,
    workspaces,
    workspacesLoading,
    workspaceError,
    workspaceCreate,
    createTerminalSession,
    provisioning,
    workspacesSaving,
  } = props;

  if (kind === "workspace") {
    return (
      <ComposeWorkspaceView
        workspaceCreate={workspaceCreate}
        provisioning={provisioning}
        workspacesSaving={workspacesSaving}
        dashboardData={dashboardData}
      />
    );
  }

  if (kind === "chat") {
    const { runId, step, folder, ownerRepository } = props.route;
    const back = automationBackRoute(props.route);
    const isAgentRun = props.route["agentRun"] === "1" && Boolean(runId);
    const context = !isAgentRun
      ? (runId ? { runId, step } : folder ? { folder, repository: ownerRepository } : undefined)
      : undefined;
    if (back && !composeWorkspace) return <ErrorState title="Workspace unavailable" />;
    return (
      <ComposeChatView
        key={`${runId ?? props.route["automationId"] ?? "chat"}:${isAgentRun ? "agent" : "edit"}`}
        automationLink={back && context ? { back, context } : undefined}
        initialAgentRun={isAgentRun && runId ? { runId, step, back } : undefined}
        composeWorkspace={composeWorkspace}
        returnToHome={props.returnToHome}
        chats={chats}
        workspaces={workspaces}
        workspacesLoading={workspacesLoading}
        workspaceError={workspaceError}
        executionHosts={executionHosts}
        executionHostsLoading={executionHostsLoading}
        dashboardData={dashboardData}
        navigateWithinShell={navigateWithinShell}
        createChat={createChat}
        importCliSession={importCliSession}
      />
    );
  }

  if (kind === "execution-host-chat" || kind === "execution-host-terminal") {
    if (!composeExecutionHost) {
      if (executionHostsLoading) return <LoadingState title="Loading server" routePending />;
      return props.executionHostsError ? (
        <ErrorState
          title="Server unavailable"
          description={props.executionHostsError}
          action={<Button onClick={() => void props.refreshExecutionHosts()}>Retry</Button>}
        />
      ) : <ErrorState title="Server not found" />;
    }
    return kind === "execution-host-chat" ? (
      <ExecutionHostChatComposer
        key={composeExecutionHost.targetKey}
        host={composeExecutionHost}
        chats={chats}
        workspaces={workspaces}
        executionHosts={executionHosts}
        executionHostsLoading={executionHostsLoading}
        onCreateChat={createExecutionHostChat}
        importCliSession={importCliSession}
        navigateWithinShell={navigateWithinShell}
      />
    ) : (
      <ExecutionHostTerminalComposer
        host={composeExecutionHost}
        navigateWithinShell={navigateWithinShell}
        onCreateTerminalSession={createTerminalSession}
      />
    );
  }

  return (
    <TerminalSessionComposer
      workspaces={workspaces}
      initialWorkspaceId={composeWorkspace?.id}
      onNavigate={navigateWithinShell}
      onCreateTerminalSession={createTerminalSession}
    />
  );
}

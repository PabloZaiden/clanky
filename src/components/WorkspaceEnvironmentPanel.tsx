import { ErrorState, Panel, type WebAppRoute } from "@pablozaiden/webapp/web";
import type { ExecutionHostDescriptor, Workspace } from "@/shared";
import type { UseProvisioningJobResult } from "../hooks/useProvisioningJob";
import { Button, StatusBadge } from "./common";
import {
  getEnvironmentBadge,
  useWorkspaceEnvironment,
  WorkspaceEnvironmentConfirmModal,
} from "./workspace-environment";

export interface WorkspaceEnvironmentPanelProps {
  workspace: Workspace;
  executionHosts?: readonly ExecutionHostDescriptor[];
  provisioning?: Pick<UseProvisioningJobResult, "jobs" | "starting" | "error" | "startJob">;
  onNavigate?: (route: WebAppRoute) => void;
}

export function WorkspaceEnvironmentPanel({
  workspace,
  executionHosts,
  provisioning,
  onNavigate,
}: WorkspaceEnvironmentPanelProps) {
  const env = useWorkspaceEnvironment({
    workspace,
    executionHosts,
    provisioning,
    onNavigate,
    returnView: "workspace",
  });

  if (!env.managed) return null;

  const { viewState } = env;
  if (viewState.kind === "loading") return null;
  if (viewState.kind === "running" && !env.actionError) return null;

  const badge = getEnvironmentBadge(viewState);
  const remoteUser = "status" in viewState ? viewState.status.remoteUser : null;

  const headerActions = (() => {
    switch (viewState.kind) {
      case "busy":
        return env.canNavigate ? (
          <Button variant="primary" onClick={env.openLogs}>View logs</Button>
        ) : null;
      case "unavailable":
        return (
          <Button variant="primary" disabled={env.busy} onClick={() => void env.refresh()}>
            Retry
          </Button>
        );
      case "update_pending":
        return (
          <>
            {env.canProvision ? (
              <Button variant="primary" disabled={env.busy} onClick={env.requestRestart}>
                Restart
              </Button>
            ) : null}
            <Button disabled={env.busy} onClick={() => void env.refresh()}>Refresh</Button>
          </>
        );
      case "stopped":
        return (
          <>
            {env.canProvision ? (
              <Button
                variant="primary"
                disabled={env.busy}
                loading={env.startingJob}
                onClick={() => void env.startOrRecreate()}
              >
                Start
              </Button>
            ) : null}
            {env.canProvision && env.canNavigate ? (
              <Button disabled={env.busy} onClick={env.openRebuild}>Rebuild</Button>
            ) : null}
            <Button disabled={env.busy} onClick={() => void env.refresh()}>Refresh</Button>
          </>
        );
      case "removed":
        return (
          <>
            {env.canProvision ? (
              <Button
                variant="primary"
                disabled={env.busy}
                loading={env.startingJob}
                onClick={() => void env.startOrRecreate()}
              >
                Recreate
              </Button>
            ) : null}
            {env.canProvision && env.canNavigate ? (
              <Button disabled={env.busy} onClick={env.openRebuild}>Rebuild</Button>
            ) : null}
            <Button disabled={env.busy} onClick={() => void env.refresh()}>Refresh</Button>
          </>
        );
      case "running":
        return <Button disabled={env.busy} onClick={() => void env.refresh()}>Refresh</Button>;
    }
  })();

  return (
    <>
      <Panel title="Environment" actions={headerActions} data-testid="workspace-environment-panel">
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            <StatusBadge variant={badge.variant}>{badge.label}</StatusBadge>
            {viewState.kind === "busy" ? (
              <span className="text-(--wapp-muted)">{viewState.stepLabel}</span>
            ) : (
              <>
                {env.hostName ? <span className="text-(--wapp-muted)">{env.hostName}</span> : null}
                {remoteUser ? <span className="text-(--wapp-muted)">Tooling user: {remoteUser}</span> : null}
              </>
            )}
          </div>
          {viewState.kind === "update_pending" ? (
            <p role="status" className="text-sm text-amber-700 dark:text-amber-300">
              {viewState.warning}
            </p>
          ) : null}
          {viewState.kind === "unavailable" ? (
            <ErrorState title="Environment unavailable" description={viewState.message} />
          ) : null}
          {env.actionError ? (
            <ErrorState
              title="Environment operation failed"
              description={env.actionError}
              action={env.failedJobId && env.canNavigate ? (
                <Button onClick={env.openFailedJobLogs}>View logs</Button>
              ) : undefined}
            />
          ) : null}
        </div>
      </Panel>

      <WorkspaceEnvironmentConfirmModal
        workspaceName={workspace.name}
        action={env.confirm}
        loading={env.busy}
        onCancel={env.cancelConfirm}
        onConfirm={() => void env.confirmPendingAction()}
      />
    </>
  );
}

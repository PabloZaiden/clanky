import {
  Button,
  ErrorState,
  FormSection,
  LoadingState,
  SettingsFieldRow,
  StatusBadge,
  type BadgeVariant,
  type WebAppRoute,
} from "@pablozaiden/webapp/web";
import type { ExecutionHostDescriptor, Workspace } from "@/shared";
import type { UseProvisioningJobResult } from "../../hooks/useProvisioningJob";
import {
  useWorkspaceEnvironment,
  type WorkspaceEnvironmentViewState,
} from "./use-workspace-environment";
import { WorkspaceEnvironmentConfirmModal } from "./workspace-environment-confirm-modal";

export interface WorkspaceEnvironmentSettingsSectionProps {
  workspace: Workspace;
  executionHosts?: readonly ExecutionHostDescriptor[];
  provisioning?: Pick<UseProvisioningJobResult, "jobs" | "starting" | "error" | "startJob">;
  onNavigate?: (route: WebAppRoute) => void;
  disabled?: boolean;
}

export function getEnvironmentBadge(viewState: WorkspaceEnvironmentViewState): {
  variant: BadgeVariant;
  label: string;
} {
  switch (viewState.kind) {
    case "running":
      return { variant: "completed", label: "Running" };
    case "update_pending":
      return { variant: "warning", label: "Update pending" };
    case "stopped":
      return { variant: "stopped", label: "Stopped" };
    case "removed":
      return { variant: "stopped", label: "No container" };
    case "busy":
      return { variant: "running", label: viewState.label };
    case "unavailable":
      return { variant: "error", label: "Unavailable" };
    case "loading":
      return { variant: "default", label: "Checking" };
  }
}

export function WorkspaceEnvironmentSettingsSection({
  workspace,
  executionHosts,
  provisioning,
  onNavigate,
  disabled = false,
}: WorkspaceEnvironmentSettingsSectionProps) {
  const env = useWorkspaceEnvironment({
    workspace,
    executionHosts,
    provisioning,
    onNavigate,
    returnView: "workspace-settings",
  });

  if (!env.managed) return null;

  const controlsDisabled = disabled || env.busy;
  const { viewState } = env;
  const badge = getEnvironmentBadge(viewState);
  const remoteUser = "status" in viewState ? viewState.status.remoteUser : null;
  const canRemoveContainer = viewState.kind === "running"
    || viewState.kind === "update_pending"
    || viewState.kind === "stopped";

  const statusContent = (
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
  );

  const statusActions = (() => {
    switch (viewState.kind) {
      case "busy":
        return env.canNavigate ? (
          <Button type="button" variant="primary" onClick={env.openLogs}>View logs</Button>
        ) : null;
      case "unavailable":
        return (
          <Button type="button" variant="primary" disabled={controlsDisabled} onClick={() => void env.refresh()}>
            Retry
          </Button>
        );
      case "running":
        return (
          <>
            {env.canProvision ? (
              <Button type="button" disabled={controlsDisabled} onClick={env.requestRestart}>Restart</Button>
            ) : null}
            <Button type="button" disabled={controlsDisabled} onClick={env.requestStop}>Stop</Button>
            {env.canProvision && env.canNavigate ? (
              <Button type="button" disabled={controlsDisabled} onClick={env.openRebuild}>Rebuild</Button>
            ) : null}
            <Button type="button" disabled={controlsDisabled} onClick={() => void env.refresh()}>Refresh</Button>
          </>
        );
      case "update_pending":
        return (
          <>
            {env.canProvision ? (
              <Button type="button" variant="primary" disabled={controlsDisabled} onClick={env.requestRestart}>
                Restart
              </Button>
            ) : null}
            <Button type="button" disabled={controlsDisabled} onClick={env.requestStop}>Stop</Button>
            {env.canProvision && env.canNavigate ? (
              <Button type="button" disabled={controlsDisabled} onClick={env.openRebuild}>Rebuild</Button>
            ) : null}
            <Button type="button" disabled={controlsDisabled} onClick={() => void env.refresh()}>Refresh</Button>
          </>
        );
      case "stopped":
        return (
          <>
            {env.canProvision ? (
              <Button
                type="button"
                variant="primary"
                disabled={controlsDisabled}
                loading={env.startingJob}
                onClick={() => void env.startOrRecreate()}
              >
                Start
              </Button>
            ) : null}
            {env.canProvision && env.canNavigate ? (
              <Button type="button" disabled={controlsDisabled} onClick={env.openRebuild}>Rebuild</Button>
            ) : null}
            <Button type="button" disabled={controlsDisabled} onClick={() => void env.refresh()}>Refresh</Button>
          </>
        );
      case "removed":
        return (
          <>
            {env.canProvision ? (
              <Button
                type="button"
                variant="primary"
                disabled={controlsDisabled}
                loading={env.startingJob}
                onClick={() => void env.startOrRecreate()}
              >
                Recreate
              </Button>
            ) : null}
            {env.canProvision && env.canNavigate ? (
              <Button type="button" disabled={controlsDisabled} onClick={env.openRebuild}>Rebuild</Button>
            ) : null}
            <Button type="button" disabled={controlsDisabled} onClick={() => void env.refresh()}>Refresh</Button>
          </>
        );
      case "loading":
        return null;
    }
  })();

  return (
    <>
      <FormSection title="Environment" settingId="ws-environment">
        {viewState.kind === "loading" ? (
          <LoadingState title="Reading environment" />
        ) : (
          <>
            <SettingsFieldRow
              settingId="ws-environment-status"
              title="Container"
              content={statusContent}
              actions={statusActions}
            />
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
                  <Button type="button" onClick={env.openFailedJobLogs}>View logs</Button>
                ) : undefined}
              />
            ) : null}
            {canRemoveContainer ? (
              <SettingsFieldRow
                settingId="ws-environment-remove"
                title="Remove container"
                danger
                actions={
                  <Button
                    type="button"
                    tone="danger"
                    disabled={controlsDisabled}
                    onClick={env.requestRemove}
                  >
                    Remove
                  </Button>
                }
              />
            ) : null}
          </>
        )}
      </FormSection>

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

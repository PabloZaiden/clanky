import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLiveQuery, type WebAppRoute } from "@pablozaiden/webapp/web";
import {
  executionHostRefsEqual,
  isProvisioningJobTerminal,
  isRestartableAutomaticWorkspace,
  isWorkspaceMeshExecutionHostRef,
  type ExecutionHostDescriptor,
  type PublicProvisioningJob,
  type Workspace,
} from "@/shared";
import { decodeCollaborationResourceReference } from "@/shared/collaboration-reference";
import { CLANKY_REALTIME_RESOURCES } from "@/shared/realtime";
import type { WorkspaceEnvironmentStatus } from "@/contracts";
import { getClankyClientCapabilities } from "../../client-sdk/capabilities";
import type { UseProvisioningJobResult } from "../../hooks/useProvisioningJob";
import { apiRequest } from "../../lib/api-client";
import { getProvisioningStepLabel } from "../provisioning/presentation";

export type WorkspaceEnvironmentConfirmAction = "stop" | "restart" | "remove";

export type WorkspaceEnvironmentViewState =
  | { kind: "loading" }
  | { kind: "busy"; job: PublicProvisioningJob; label: string; stepLabel: string }
  | { kind: "unavailable"; message: string }
  | { kind: "running"; status: WorkspaceEnvironmentStatus }
  | { kind: "update_pending"; status: WorkspaceEnvironmentStatus; warning: string }
  | { kind: "stopped"; status: WorkspaceEnvironmentStatus }
  | { kind: "removed"; status: WorkspaceEnvironmentStatus };

export function hasManagedWorkspaceEnvironment(
  workspace: Pick<Workspace, "sourceDirectory" | "provisioningHostBinding" | "access">,
): boolean {
  return Boolean(
    workspace.sourceDirectory
    && workspace.provisioningHostBinding
    && (!workspace.access || workspace.access === "admin"),
  );
}

export function canProvisionWorkspaceEnvironment(
  workspace: Pick<Workspace, "id" | "sourceDirectory" | "provisioningHostBinding" | "access">,
): boolean {
  return hasManagedWorkspaceEnvironment(workspace)
    && getClankyClientCapabilities().provisioning
    && isRestartableAutomaticWorkspace(workspace)
    && !decodeCollaborationResourceReference(workspace.id);
}

export function resolveProvisioningHostName(
  workspace: Pick<Workspace, "provisioningHostBinding">,
  executionHosts: readonly ExecutionHostDescriptor[] | undefined,
): string | null {
  const hostRef = workspace.provisioningHostBinding?.host;
  if (!hostRef || !executionHosts) return null;
  return executionHosts.find((entry) => executionHostRefsEqual(entry.ref, hostRef))?.name ?? null;
}

export function findActiveWorkspaceEnvironmentJob(
  jobs: readonly PublicProvisioningJob[] | undefined,
  workspaceId: string,
): PublicProvisioningJob | null {
  if (!jobs) return null;
  let latest: PublicProvisioningJob | null = null;
  for (const job of jobs) {
    if (isProvisioningJobTerminal(job.state.status)) continue;
    if (job.config.workspaceId !== workspaceId && job.state.workspaceId !== workspaceId) continue;
    if (!latest || job.state.updatedAt > latest.state.updatedAt) {
      latest = job;
    }
  }
  return latest;
}

function getBusyJobLabel(
  job: PublicProvisioningJob,
  lastStatus: WorkspaceEnvironmentStatus | undefined,
): string {
  switch (job.config.mode) {
    case "rebuild":
      return "Rebuilding";
    case "restart":
      return lastStatus && !lastStatus.running ? "Starting" : "Restarting";
    case "arise":
      return "Updating";
    case "provision":
    default:
      return "Starting";
  }
}

export function deriveWorkspaceEnvironmentState(options: {
  activeJob: PublicProvisioningJob | null;
  status: WorkspaceEnvironmentStatus | undefined;
  queryError: unknown;
}): WorkspaceEnvironmentViewState {
  const { activeJob, status, queryError } = options;
  if (activeJob) {
    return {
      kind: "busy",
      job: activeJob,
      label: getBusyJobLabel(activeJob, status),
      stepLabel: getProvisioningStepLabel(activeJob.state.currentStep),
    };
  }
  if (queryError) {
    const message = queryError instanceof Error ? queryError.message : String(queryError);
    return { kind: "unavailable", message };
  }
  if (!status) {
    return { kind: "loading" };
  }
  if (status.running) {
    if (status.updateWarning) {
      return { kind: "update_pending", status, warning: status.updateWarning };
    }
    return { kind: "running", status };
  }
  if (status.containerId === null) {
    return { kind: "removed", status };
  }
  return { kind: "stopped", status };
}

export interface UseWorkspaceEnvironmentOptions {
  workspace: Workspace;
  executionHosts?: readonly ExecutionHostDescriptor[];
  provisioning?: Pick<UseProvisioningJobResult, "jobs" | "starting" | "error" | "startJob">;
  onNavigate?: (route: WebAppRoute) => void;
  returnView: "workspace" | "workspace-settings";
  enabled?: boolean;
}

export function useWorkspaceEnvironment({
  workspace,
  executionHosts,
  provisioning,
  onNavigate,
  returnView,
  enabled = true,
}: UseWorkspaceEnvironmentOptions) {
  const managed = hasManagedWorkspaceEnvironment(workspace);
  const queryEnabled = enabled && managed;
  const path = `/api/workspaces/${encodeURIComponent(workspace.id)}/environment`;
  const query = useLiveQuery<WorkspaceEnvironmentStatus>({
    enabled: queryEnabled,
    load: async (signal) => await apiRequest<WorkspaceEnvironmentStatus>(path, {
      signal,
      action: "Read workspace environment",
      fallbackMessage: "Cannot inspect the environment on its provisioning host.",
    }),
    realtime: {
      resources: [
        CLANKY_REALTIME_RESOURCES.workspaces,
        CLANKY_REALTIME_RESOURCES.provisioningJobs,
        CLANKY_REALTIME_RESOURCES.mesh,
      ],
    },
    deps: [workspace.id],
  });
  const { refresh: refreshQuery } = query;

  const activeJob = useMemo(
    () => findActiveWorkspaceEnvironmentJob(provisioning?.jobs, workspace.id),
    [provisioning?.jobs, workspace.id],
  );
  const hostName = useMemo(
    () => resolveProvisioningHostName(workspace, executionHosts),
    [executionHosts, workspace],
  );
  const canProvision = Boolean(provisioning && canProvisionWorkspaceEnvironment(workspace));

  const [confirm, setConfirm] = useState<WorkspaceEnvironmentConfirmAction | null>(null);
  const [mutating, setMutating] = useState(false);
  const [startingJob, setStartingJob] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [startJobFailed, setStartJobFailed] = useState(false);

  const prevActiveJobIdRef = useRef<string | null>(activeJob?.config.id ?? null);
  useEffect(() => {
    const currentId = activeJob?.config.id ?? null;
    const prevId = prevActiveJobIdRef.current;
    prevActiveJobIdRef.current = currentId;
    if (prevId !== null && currentId === null && queryEnabled) {
      void refreshQuery();
    }
  }, [activeJob?.config.id, refreshQuery, queryEnabled]);

  useEffect(() => {
    setConfirm(null);
    setLocalError(null);
    setStartJobFailed(false);
  }, [workspace.id]);

  const viewState = useMemo(
    () => deriveWorkspaceEnvironmentState({
      activeJob,
      status: query.data,
      queryError: query.error,
    }),
    [activeJob, query.data, query.error],
  );

  const runRestartJob = useCallback(async () => {
    if (!provisioning || !canProvision) return;
    setStartingJob(true);
    setLocalError(null);
    setStartJobFailed(false);
    try {
      const executionHost = (workspace.provisioningHostBinding ?? workspace.executionHostBinding).host;
      const isDedicatedWorkerWorkspace = isWorkspaceMeshExecutionHostRef(workspace.executionHostBinding.host);
      const snapshot = await provisioning.startJob({
        name: workspace.name,
        executionHost,
        repoUrl: workspace.repoUrl ?? "",
        basePath: workspace.basePath ?? "",
        devcontainerSubpath: workspace.devcontainerSubpath ?? null,
        environmentTemplate: null,
        provider: workspace.serverSettings.agent.provider,
        adapter: workspace.serverSettings.agent.adapter,
        mode: "restart",
        targetDirectory: workspace.sourceDirectory ?? null,
        workspaceId: workspace.id,
        ...(isDedicatedWorkerWorkspace ? { channel: "default" } : {}),
      });
      if (!snapshot) {
        setStartJobFailed(true);
      } else {
        setConfirm(null);
      }
    } catch (failure) {
      setLocalError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setStartingJob(false);
    }
  }, [canProvision, provisioning, workspace]);

  const runContainerMutation = useCallback(async (action: "stop" | "remove") => {
    setMutating(true);
    setLocalError(null);
    setStartJobFailed(false);
    try {
      await apiRequest(action === "stop" ? `${path}/stop` : path, {
        method: action === "stop" ? "POST" : "DELETE",
        headers: { "Content-Type": "application/json" },
        ...(action === "remove" ? { body: JSON.stringify({ resetCredentials: false }) } : {}),
        action: action === "stop" ? "Stop workspace environment" : "Remove workspace container",
        fallbackMessage: "The environment operation could not be confirmed. Inspect the provisioning host before retrying.",
      });
      setConfirm(null);
      await refreshQuery();
    } catch (failure) {
      setLocalError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setMutating(false);
    }
  }, [path, refreshQuery]);

  const confirmPendingAction = useCallback(async () => {
    if (!confirm) return;
    if (confirm === "restart") {
      await runRestartJob();
      return;
    }
    await runContainerMutation(confirm);
  }, [confirm, runContainerMutation, runRestartJob]);

  const refresh = useCallback(async () => {
    setLocalError(null);
    setStartJobFailed(false);
    await refreshQuery();
  }, [refreshQuery]);

  const openRebuild = useCallback(() => {
    onNavigate?.({ view: "rebuild-workspace", workspaceId: workspace.id });
  }, [onNavigate, workspace.id]);

  const openLogs = useCallback(() => {
    if (!activeJob) return;
    onNavigate?.({
      view: "provisioning-job",
      provisioningJobId: activeJob.config.id,
      returnView,
      returnId: workspace.id,
    });
  }, [activeJob, onNavigate, returnView, workspace.id]);

  const actionError = localError
    ?? (startJobFailed ? (provisioning?.error ?? "Failed to start the environment operation.") : null);
  const busy = mutating || startingJob || Boolean(provisioning?.starting);

  return {
    managed,
    hostName,
    canProvision,
    canNavigate: Boolean(onNavigate),
    viewState,
    actionError,
    busy,
    startingJob,
    confirm,
    requestStop: () => setConfirm("stop"),
    requestRestart: () => setConfirm("restart"),
    requestRemove: () => setConfirm("remove"),
    cancelConfirm: () => {
      if (!busy) setConfirm(null);
    },
    confirmPendingAction,
    startOrRecreate: runRestartJob,
    refresh,
    openRebuild,
    openLogs,
  };
}

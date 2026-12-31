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
  workspace: Pick<Workspace, "id" | "provisioningHostBinding">,
): PublicProvisioningJob | null {
  if (!jobs) return null;
  const provisioningHost = workspace.provisioningHostBinding?.host ?? null;
  let latestWorkspaceJob: PublicProvisioningJob | null = null;
  let latestAriseJob: PublicProvisioningJob | null = null;
  for (const job of jobs) {
    if (isProvisioningJobTerminal(job.state.status)) continue;
    if (job.config.workspaceId === workspace.id || job.state.workspaceId === workspace.id) {
      if (!latestWorkspaceJob || job.state.updatedAt > latestWorkspaceJob.state.updatedAt) {
        latestWorkspaceJob = job;
      }
      continue;
    }
    if (
      job.config.mode === "arise"
      && provisioningHost
      && executionHostRefsEqual(job.config.executionHostBinding.host, provisioningHost)
    ) {
      if (!latestAriseJob || job.state.updatedAt > latestAriseJob.state.updatedAt) {
        latestAriseJob = job;
      }
    }
  }
  return latestWorkspaceJob ?? latestAriseJob;
}

function formatFailedProvisioningJobMessage(job: PublicProvisioningJob): string {
  const errorMessage = job.state.error?.message?.trim();
  if (errorMessage) return errorMessage;
  switch (job.state.status) {
    case "cancelled":
      return "The environment operation was cancelled.";
    case "interrupted":
      return "The environment operation was interrupted.";
    case "unconfirmed":
      return "The environment operation could not be confirmed. Inspect the provisioning host before retrying.";
    case "connection_failed":
      return "The environment started, but the workspace connection check failed.";
    case "not_started":
      return "The environment operation did not start.";
    default:
      return "The environment operation failed.";
  }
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
    () => findActiveWorkspaceEnvironmentJob(provisioning?.jobs, workspace),
    [provisioning?.jobs, workspace],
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
  const [trackedJobId, setTrackedJobId] = useState<string | null>(null);
  const [failedJob, setFailedJob] = useState<{ id: string; message: string } | null>(null);

  const prevActiveJobRef = useRef<{ workspaceId: string; jobId: string | null }>({
    workspaceId: workspace.id,
    jobId: activeJob?.config.id ?? null,
  });
  useEffect(() => {
    const currentId = activeJob?.config.id ?? null;
    const prev = prevActiveJobRef.current;
    prevActiveJobRef.current = { workspaceId: workspace.id, jobId: currentId };
    if (prev.workspaceId !== workspace.id) return;
    if (prev.jobId !== null && prev.jobId !== currentId) {
      const previousJob = provisioning?.jobs.find((entry) => entry.config.id === prev.jobId);
      if (previousJob && isProvisioningJobTerminal(previousJob.state.status)) {
        if (previousJob.state.status === "completed") {
          setFailedJob((existing) => (existing?.id === prev.jobId ? null : existing));
        } else {
          setFailedJob({
            id: previousJob.config.id,
            message: formatFailedProvisioningJobMessage(previousJob),
          });
        }
      }
      if (currentId === null && queryEnabled) {
        void refreshQuery();
      }
    }
  }, [activeJob?.config.id, provisioning?.jobs, queryEnabled, refreshQuery, workspace.id]);

  useEffect(() => {
    if (!trackedJobId || !provisioning?.jobs) return;
    const job = provisioning.jobs.find((entry) => entry.config.id === trackedJobId);
    if (!job || !isProvisioningJobTerminal(job.state.status)) return;
    setTrackedJobId(null);
    if (job.state.status === "completed") {
      setFailedJob(null);
    } else {
      setFailedJob({
        id: job.config.id,
        message: formatFailedProvisioningJobMessage(job),
      });
    }
    if (queryEnabled) {
      void refreshQuery();
    }
  }, [provisioning?.jobs, queryEnabled, refreshQuery, trackedJobId]);

  useEffect(() => {
    setConfirm(null);
    setLocalError(null);
    setStartJobFailed(false);
    setTrackedJobId(null);
    setFailedJob(null);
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
    setTrackedJobId(null);
    setFailedJob(null);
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
        ...(workspace.serverSettings.agents ? { agents: workspace.serverSettings.agents } : {}),
        mode: "restart",
        targetDirectory: workspace.sourceDirectory ?? null,
        workspaceId: workspace.id,
        ...(isDedicatedWorkerWorkspace ? { channel: "default" } : {}),
      });
      if (!snapshot) {
        setStartJobFailed(true);
      } else {
        setConfirm(null);
        const submittedJob = snapshot.job;
        if (isProvisioningJobTerminal(submittedJob.state.status)) {
          if (submittedJob.state.status !== "completed") {
            setFailedJob({
              id: submittedJob.config.id,
              message: formatFailedProvisioningJobMessage(submittedJob),
            });
          }
          if (queryEnabled) {
            void refreshQuery();
          }
        } else {
          setTrackedJobId(submittedJob.config.id);
        }
      }
    } catch (failure) {
      setLocalError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setStartingJob(false);
    }
  }, [canProvision, provisioning, queryEnabled, refreshQuery, workspace]);

  const runContainerMutation = useCallback(async (action: "stop" | "remove") => {
    setMutating(true);
    setLocalError(null);
    setStartJobFailed(false);
    setTrackedJobId(null);
    setFailedJob(null);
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
    setFailedJob(null);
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

  const openFailedJobLogs = useCallback(() => {
    if (!failedJob) return;
    onNavigate?.({
      view: "provisioning-job",
      provisioningJobId: failedJob.id,
      returnView,
      returnId: workspace.id,
    });
  }, [failedJob, onNavigate, returnView, workspace.id]);

  const actionError = localError
    ?? failedJob?.message
    ?? (startJobFailed ? (provisioning?.error ?? "Failed to start the environment operation.") : null);
  const failedJobId = localError ? null : (failedJob?.id ?? null);
  const busy = mutating || startingJob || Boolean(provisioning?.starting);

  return {
    managed,
    hostName,
    canProvision,
    canNavigate: Boolean(onNavigate),
    viewState,
    actionError,
    failedJobId,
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
    openFailedJobLogs,
  };
}

/**
 * Provisioning job types for automatic workspace creation.
 */

import { isAgentSettings, type AgentProvider, type AgentSettings, type HarnessAdapter, type ServerSettings } from "./settings";
import type { PublicServerSettings, PublicWorkspace, Workspace } from "./workspace";
import type { ExecutionHostBinding } from "./execution-host";
import type { CommandExecutionState } from "./job-execution";
import type { StreamDeltaPosition, StreamPosition } from "./stream-position";
import type { WorkerReleaseChannel, WorkerUpdateMode } from "./worker-update";

export const PROVISIONING_JOB_STATUSES = [
  "pending",
  "running",
  "verifying",
  "completed",
  "not_started",
  "connection_failed",
  "failed",
  "cancelled",
  "interrupted",
  "unconfirmed",
] as const;

export type ProvisioningJobStatus = typeof PROVISIONING_JOB_STATUSES[number];

export function isProvisioningJobTerminal(status: ProvisioningJobStatus): boolean {
  return status === "completed"
    || status === "not_started"
    || status === "connection_failed"
    || status === "failed"
    || status === "cancelled"
    || status === "interrupted"
    || status === "unconfirmed";
}

export function canRetryProvisioningJob(job: ProvisioningJob | PublicProvisioningJob): boolean {
  return job.config.mode === "provision"
    && isAgentSettings({ adapter: job.config.adapter, provider: job.config.provider })
    && isProvisioningJobTerminal(job.state.status)
    && job.state.status !== "completed"
    && job.state.status !== "unconfirmed"
    && job.state.execution?.outcome !== "unconfirmed";
}

export type ProvisioningJobMode = "provision" | "rebuild" | "restart" | "arise";
export const PROVISIONING_WORKER_ENROLLMENT_ROUTES = ["direct", "relay"] as const;
export type ProvisioningWorkerEnrollmentRoute =
  typeof PROVISIONING_WORKER_ENROLLMENT_ROUTES[number];

export type ProvisioningStep =
  | "verify_environment"
  | "prepare_directory"
  | "clone_repo"
  | "environment_up"
  | "environment_rebuild"
  | "environment_restart"
  | "environment_arise"
  | "environment_status"
  | "create_workspace"
  | "test_connection"
  | "workspace_ready"
  | "arise_complete";

export type ProvisioningLogSource = "stdout" | "stderr" | "system";

export interface ProvisioningLogEntry {
  id: string;
  source: ProvisioningLogSource;
  text: string;
  timestamp: string;
  step?: ProvisioningStep;
}

export interface ProvisioningCleanupError {
  resource: string;
  message: string;
}

export interface ProvisioningJobError {
  code: string;
  message: string;
  step?: ProvisioningStep;
}

export interface ProvisioningCommandExecution {
  step: ProvisioningStep;
  state: CommandExecutionState;
  outcome?: "succeeded" | "failed" | "interrupted" | "unconfirmed";
  exitCode?: number;
}

export interface ProvisioningJobConfig {
  id: string;
  name: string;
  description?: string;
  executionHostBinding: ExecutionHostBinding;
  workspaceWorkerEnrollmentId?: string;
  workerEnrollmentId?: string;
  workerEnrollmentRoute?: ProvisioningWorkerEnrollmentRoute;
  workerRelayName?: string;
  workerHostAddress?: string;
  workerHostAddressManual?: boolean;
  repoUrl?: string;
  basePath: string;
  devcontainerSubpath?: string;
  environmentTemplate?: string;
  githubUser?: string;
  sshKeyIds?: string[];
  provider: AgentProvider;
  adapter?: HarnessAdapter;
  agents?: AgentSettings[];
  mode?: ProvisioningJobMode;
  createNewRepository?: boolean;
  /** For rebuild/restart mode: directory where the repo lives on the host */
  targetDirectory?: string;
  /** For rebuild/restart mode: existing workspace ID */
  workspaceId?: string;
  channel?: WorkerUpdateMode;
  releaseChannel?: WorkerReleaseChannel;
  /** Read only when recovering jobs saved before stable/latest channel selection. */
  useClankyPrerelease?: boolean;
  createdAt: string;
}

export interface ProvisioningJobState {
  status: ProvisioningJobStatus;
  /** Cumulative dispatch evidence; absent on legacy records. */
  hasDispatchedCommands?: boolean;
  execution?: ProvisioningCommandExecution;
  recovery?: {
    step: ProvisioningStep;
    status: "verifying" | "confirmed" | "unconfirmed";
  };
  currentStep?: ProvisioningStep;
  targetDirectory?: string;
  resolvedDirectory?: string;
  workspaceId?: string;
  workspaceAction?: "created" | "reused";
  serverSettings?: ServerSettings;
  error?: ProvisioningJobError;
  cleanupErrors?: ProvisioningCleanupError[];
  warnings?: string[];
  startedAt?: string;
  completedAt?: string;
  updatedAt: string;
}

export interface PublicProvisioningJobState extends Omit<ProvisioningJobState, "serverSettings"> {
  serverSettings?: PublicServerSettings;
}

export interface ProvisioningJob {
  config: ProvisioningJobConfig;
  state: ProvisioningJobState;
}

export interface PublicProvisioningJob extends Omit<ProvisioningJob, "state"> {
  state: PublicProvisioningJobState;
}

export interface ProvisioningJobSnapshot {
  position: StreamPosition;
  job: ProvisioningJob;
  logs: ProvisioningLogEntry[];
  workspace?: Workspace;
}

export interface PublicProvisioningJobSnapshot extends Omit<ProvisioningJobSnapshot, "job" | "workspace"> {
  job: PublicProvisioningJob;
  workspace?: PublicWorkspace;
}

export interface EnvironmentPublishedPort {
  hostIp: string | null;
  hostPort: number | null;
}

export interface EnvironmentStatusResult {
  running: boolean;
  ports: number[];
  workdir: string;
  publishedPorts: Record<string, EnvironmentPublishedPort[]>;
  hostRuntimeDirectory: string;
  runtimeDirectory: string;
}

export interface ProvisioningStartedEvent {
  type: "provisioning.started";
  provisioningJobId: string;
  job: ProvisioningJob;
  timestamp: string;
}

export interface ProvisioningStepEvent {
  type: "provisioning.step";
  streamPosition: StreamDeltaPosition;
  provisioningJobId: string;
  job: ProvisioningJob;
  step: ProvisioningStep;
  message?: string;
  timestamp: string;
}

export interface ProvisioningUpdatedEvent {
  type: "provisioning.updated";
  streamPosition: StreamDeltaPosition;
  provisioningJobId: string;
  job: ProvisioningJob;
  timestamp: string;
}

export interface ProvisioningOutputEvent {
  type: "provisioning.output";
  streamPosition: StreamDeltaPosition;
  provisioningJobId: string;
  entry: ProvisioningLogEntry;
  timestamp: string;
}

export interface ProvisioningCompletedEvent {
  type: "provisioning.completed";
  provisioningJobId: string;
  job: ProvisioningJob;
  timestamp: string;
}

export interface ProvisioningFailedEvent {
  type: "provisioning.failed";
  provisioningJobId: string;
  job: ProvisioningJob;
  error: ProvisioningJobError;
  timestamp: string;
}

export interface ProvisioningCancelledEvent {
  type: "provisioning.cancelled";
  provisioningJobId: string;
  job: ProvisioningJob;
  timestamp: string;
}

export interface ProvisioningDismissedEvent {
  type: "provisioning.dismissed";
  provisioningJobId: string;
  timestamp: string;
}

export type ProvisioningEvent =
  | ProvisioningStartedEvent
  | ProvisioningStepEvent
  | ProvisioningUpdatedEvent
  | ProvisioningOutputEvent
  | ProvisioningCompletedEvent
  | ProvisioningFailedEvent
  | ProvisioningCancelledEvent
  | ProvisioningDismissedEvent;

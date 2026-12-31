import type {
  AgentProvider,
  AgentSettings,
  HarnessAdapter,
  ExecutionHostRef,
  ProvisioningJob,
  ProvisioningJobMode,
  ProvisioningLogEntry,
  ProvisioningWorkerEnrollmentRoute,
} from "@/shared";
import type { CurrentUser } from "@/platform/contracts";
import type { ProvisioningAttempt } from "./attempt";
import type { StreamVersion } from "../stream-version";
import type { WorkerUpdateMode } from "@/shared/worker-update";

export interface StartProvisioningJobOptions {
  name: string;
  description?: string | null;
  executionHost?: ExecutionHostRef;
  workspaceWorkerEnrollmentId?: string;
  workerEnrollmentRoute?: ProvisioningWorkerEnrollmentRoute;
  workerRelayName?: string;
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
  /** For rebuild/restart mode: directory on the host where the repo lives */
  targetDirectory?: string;
  /** For rebuild/restart mode: existing workspace ID */
  workspaceId?: string;
  channel?: WorkerUpdateMode;
}

export interface ProvisioningJobRecord {
  version: StreamVersion;
  job: ProvisioningJob;
  logs: ProvisioningLogEntry[];
  abortController: AbortController;
  owner: CurrentUser;
  runnerActive: boolean;
  secretValues: string[];
  workerJoinCommand?: string;
  attempt?: ProvisioningAttempt;
}

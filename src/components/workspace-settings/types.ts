import type { WebAppRoute } from "@pablozaiden/webapp/web";
import type { ServerSettings, ConnectionStatus } from "@/shared/settings";
import type { Workspace } from "@/shared/workspace";
import type { ExecutionHostDescriptor, ExecutionHostRef } from "@/shared";
import type { DeleteWorkspaceRequest, UpdateWorkspaceRequest } from "@/contracts/schemas/workspace";
import type { UseProvisioningJobResult } from "../../hooks/useProvisioningJob";

export interface WorkspaceSettingsFormProps {
  workspace: Workspace;
  status: ConnectionStatus | null;
  executionHosts?: readonly ExecutionHostDescriptor[];
  provisioning?: Pick<UseProvisioningJobResult, "jobs" | "starting" | "error" | "startJob">;
  onNavigate?: (route: WebAppRoute) => void;
  onSave: (request: UpdateWorkspaceRequest) => Promise<boolean>;
  /** Refresh workspace surfaces after its icon changes */
  onWorkspaceIconChanged?: () => Promise<void>;
  onTest: (
    settings: ServerSettings,
    executionHost: ExecutionHostRef | null,
  ) => Promise<{ success: boolean; error?: string }>;
  onDeleteWorkspace?: (options?: DeleteWorkspaceRequest) => Promise<{ success: boolean; error?: string }>;
  saving?: boolean;
  testing?: boolean;
  /** Whether remote-only mode is enabled (CLANKY_REMOTE_ONLY) */
  remoteOnly?: boolean;
  /** Form id for external submit buttons */
  formId?: string;
  /** Called after a successful delete */
  onDeleted?: () => void;
}

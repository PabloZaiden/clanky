import type { ServerSettings } from "@/shared/settings";
import type { Workspace } from "@/shared/workspace";
import type { ConnectionStatus } from "@/shared/settings";
import type { ExecutionHostRef } from "@/shared";
import type { UpdateWorkspaceRequest } from "@/contracts/schemas/workspace";

export interface UseWorkspaceServerSettingsResult {
  /** Full workspace data (name, directory, serverSettings) - fetched fresh from API */
  workspace: Workspace | null;
  status: ConnectionStatus | null;
  loading: boolean;
  error: string | null;
  saving: boolean;
  testing: boolean;
  updateWorkspace: (request: UpdateWorkspaceRequest) => Promise<boolean>;
  testConnection: (
    settings: ServerSettings,
    executionHost: ExecutionHostRef | null,
  ) => Promise<{ success: boolean; error?: string }>;
}

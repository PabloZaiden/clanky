import type { ServerSettings } from "@/shared/settings";
import type { Workspace } from "@/shared/workspace";
import type { ConnectionStatus } from "@/shared/settings";
import type { ExecutionHostRef } from "@/shared";
import type { UpdateWorkspaceRequest } from "@/contracts/schemas/workspace";

export interface UseWorkspaceServerSettingsResult {
  /** Full workspace data (name, directory, serverSettings) - fetched fresh from API */
  workspace: Workspace | null;
  /** Current server settings for the workspace */
  settings: ServerSettings | null;
  status: ConnectionStatus | null;
  loading: boolean;
  error: string | null;
  saving: boolean;
  testing: boolean;
  /** Refresh settings from the server */
  refresh: () => Promise<void>;
  /** Update server settings for the workspace */
  updateSettings: (settings: ServerSettings) => Promise<boolean>;
  /** Update workspace name */
  updateName: (name: string) => Promise<boolean>;
  updateWorkspace: (request: UpdateWorkspaceRequest) => Promise<boolean>;
  testConnection: (
    settings: ServerSettings,
    executionHost: ExecutionHostRef | null,
  ) => Promise<{ success: boolean; error?: string }>;
}

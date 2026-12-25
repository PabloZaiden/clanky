import { useEffect } from "react";
import { useWorkspaceFetch } from "./use-fetch";
import { useWorkspaceMutations } from "./use-mutations";
import { useWorkspaceConnection } from "./use-connection";
export type { UseWorkspaceServerSettingsResult } from "./types";
export { useWorkspaceExecutionTargets } from "./use-execution-targets";

/**
 * Hook for managing workspace-specific server settings.
 *
 * IMPORTANT: This hook fetches fresh workspace data from the API to avoid stale in-memory data.
 * Always use the workspace from this hook rather than from the workspaces list.
 *
 * @param workspaceId - The ID of the workspace to manage settings for
 */
export function useWorkspaceServerSettings(workspaceId: string | null) {
  const {
    workspace,
    setWorkspace,
    status,
    setStatus,
    loading,
    error,
    setError,
    fetchWorkspace,
    fetchStatus,
    refresh,
  } = useWorkspaceFetch(workspaceId);

  const { saving, updateWorkspace } = useWorkspaceMutations(
    workspaceId,
    fetchWorkspace,
    fetchStatus,
    setError,
  );

  const { testing, testConnection } = useWorkspaceConnection(
    workspaceId,
    setError,
  );

  useEffect(() => {
    if (workspaceId) {
      refresh();
    } else {
      setWorkspace(null);
      setStatus(null);
    }
  }, [workspaceId, refresh, setWorkspace, setStatus]);

  return {
    workspace,
    status,
    loading,
    error,
    saving,
    testing,
    updateWorkspace,
    testConnection,
  };
}

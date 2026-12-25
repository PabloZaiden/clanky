import { useCallback, useEffect } from "react";
import { createLogger, useAsyncOperation } from "@pablozaiden/webapp/web";
import type { ServerSettings } from "@/shared/settings";
import type { UpdateWorkspaceRequest } from "@/contracts/schemas/workspace";
import { apiRequest } from "../../lib/api-client";

const log = createLogger("useWorkspaceMutations");

export function useWorkspaceMutations(
  workspaceId: string | null,
  fetchWorkspace: () => Promise<void>,
  fetchStatus: () => Promise<void>,
  setError: (error: string | null) => void,
) {
  const { pending: saving, start, finish, isCurrent, invalidate } = useAsyncOperation({ abortOnUnmount: false });

  // A submitted PUT can finish after navigation, but its reads belong to the original view.
  useEffect(() => invalidate, [workspaceId, invalidate]);

  const save = useCallback(async (
    put: () => Promise<unknown>,
    failure: string,
    refreshStatus: boolean,
  ): Promise<boolean> => {
    if (!workspaceId) {
      setError("No workspace selected");
      return false;
    }

    const operation = start();
    if (!operation) return false;
    setError(null);
    try {
      await put();
      if (isCurrent(operation)) await fetchWorkspace();
      if (refreshStatus && isCurrent(operation)) await fetchStatus();
      return true;
    } catch (err) {
      log.error(failure, { workspaceId, error: String(err) });
      if (isCurrent(operation)) setError(String(err));
      return false;
    } finally {
      finish(operation);
    }
  }, [workspaceId, fetchWorkspace, fetchStatus, setError, start, finish, isCurrent]);

  const updateSettings = useCallback((newSettings: ServerSettings) => save(
    () => apiRequest(`/api/workspaces/${workspaceId}/server-settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(newSettings),
      action: "Save workspace server settings",
      fallbackMessage: "Failed to save settings",
    }),
    "Failed to update workspace server settings",
    true,
  ), [workspaceId, save]);

  const updateName = useCallback((name: string) => save(
    () => apiRequest(`/api/workspaces/${workspaceId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
      action: "Update workspace name",
      fallbackMessage: "Failed to update name",
    }),
    "Failed to update workspace name",
    false,
  ), [workspaceId, save]);

  const updateWorkspace = useCallback((request: UpdateWorkspaceRequest) => save(
    () => apiRequest(`/api/workspaces/${workspaceId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
      action: "Update workspace",
      fallbackMessage: "Failed to update workspace",
    }),
    "Failed to update workspace and settings",
    request.serverSettings !== undefined || request.executionHost !== undefined,
  ), [workspaceId, save]);

  return { saving, updateSettings, updateName, updateWorkspace };
}

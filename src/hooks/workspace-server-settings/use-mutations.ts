import { useCallback, useEffect } from "react";
import { createLogger, useAsyncOperation } from "@pablozaiden/webapp/web";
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

  const updateWorkspace = useCallback(async (request: UpdateWorkspaceRequest): Promise<boolean> => {
    if (!workspaceId) {
      setError("No workspace selected");
      return false;
    }

    const operation = start();
    if (!operation) return false;
    setError(null);
    try {
      const refreshStatus = request.serverSettings !== undefined || request.executionHost !== undefined;
      await apiRequest(`/api/workspaces/${workspaceId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
        action: "Update workspace",
        fallbackMessage: "Failed to update workspace",
      });
      if (isCurrent(operation)) await fetchWorkspace();
      if (refreshStatus && isCurrent(operation)) await fetchStatus();
      return true;
    } catch (err) {
      log.error("Failed to update workspace and settings", { workspaceId, error: String(err) });
      if (isCurrent(operation)) setError(String(err));
      return false;
    } finally {
      finish(operation);
    }
  }, [workspaceId, fetchWorkspace, fetchStatus, setError, start, finish, isCurrent]);

  return { saving, updateWorkspace };
}

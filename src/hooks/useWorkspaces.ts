import { useCallback, useState } from "react";
import type {
  PublicWorkspace,
  PublicWorkspaceSummary,
  Workspace,
} from "@/shared/workspace";
import type { CreateWorkspaceRequest, DeleteWorkspaceRequest } from "@/contracts/schemas/workspace";
import type { DeleteWorkspaceResponse } from "@/contracts/api";
import { createLogger, useLiveQuery, useToast } from "@pablozaiden/webapp/web";
import { apiRequest, readApiResponse, requestApiResponse } from "../lib/api-client";
import { isTransientGatewayError } from "../lib/api-error";
import { reconcileWorkspaceIconCache } from "../lib/workspace-icon-cache";

export interface UseWorkspacesResult {
  workspaces: PublicWorkspace[];
  loaded: boolean;
  loading: boolean;
  error: string | null;
  /** Non-transient error when initial workspace list load failed before any data loaded */
  initialLoadError: string | null;
  /** Whether a create, delete, or pull operation is in progress */
  saving: boolean;
  refresh: () => Promise<void>;
  createWorkspace: (request: CreateWorkspaceRequest, controllerId?: string) => Promise<Workspace | null>;
  deleteWorkspace: (id: string, options?: DeleteWorkspaceRequest) => Promise<{ success: boolean; error?: string }>;
  /** Pull latest changes for the workspace default branch */
  pullLatestChanges: (
    id: string,
    repository?: string,
  ) => Promise<{ success: boolean; defaultBranch?: string; currentBranch?: string; error?: string }>;
}

export function useWorkspaces(): UseWorkspacesResult {
  const log = createLogger("useWorkspaces");
  const { warning: notifyWarning } = useToast();
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const query = useLiveQuery<PublicWorkspace[]>({
    load: async (signal) => {
      const workspaces = await apiRequest<PublicWorkspaceSummary[]>("/api/workspaces", {
        signal,
        action: "Load workspaces",
        fallbackMessage: "Failed to fetch workspaces",
      });
      reconcileWorkspaceIconCache(workspaces);
      return workspaces.map((workspace) => ({
        ...workspace,
        scratchpad: "",
        agentInstructions: "",
      }));
    },
    realtime: { resources: ["workspaces"] },
  });
  const mutate = query.mutate;
  const refresh = useCallback(async () => {
    setError(null);
    await query.refresh();
  }, [query.refresh]);

  const createWorkspace = useCallback(async (request: CreateWorkspaceRequest, controllerId?: string): Promise<Workspace | null> => {
    try {
      setSaving(true);
      setError(null);
      return await mutate(async (signal) => {
        const response = await requestApiResponse(`/api/workspaces${controllerId ? `?controllerId=${encodeURIComponent(controllerId)}` : ""}`, {
          signal,
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(request),
          action: "Create workspace",
          fallbackMessage: "Failed to create workspace",
          acceptedStatuses: [409],
        });
        const data = await readApiResponse<Workspace & { existingWorkspace?: Workspace }>(response);
        return response.status === 409 && data.existingWorkspace ? data.existingWorkspace : data;
      });
    } catch (err) {
      log.error("Failed to create workspace", {
        workspaceName: request.name,
        directory: request.directory,
        error: String(err),
      });
      setError(String(err));
      return null;
    } finally {
      setSaving(false);
    }
  }, [mutate]);

  const deleteWorkspace = useCallback(async (
    id: string,
    options: DeleteWorkspaceRequest = {},
  ): Promise<{ success: boolean; error?: string }> => {
    try {
      setSaving(true);
      setError(null);
      const result = await mutate((signal) => apiRequest<DeleteWorkspaceResponse>(`/api/workspaces/${id}`, {
        signal,
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(options),
        action: "Delete workspace",
        fallbackMessage: "Failed to delete workspace",
      }), (previous) => previous?.filter((workspace) => workspace.id !== id));
      for (const warning of result.warnings ?? []) {
        notifyWarning(warning);
      }
      return { success: true };
    } catch (err) {
      log.error("Failed to delete workspace", { workspaceId: id, error: String(err) });
      setError(String(err));
      return { success: false, error: String(err) };
    } finally {
      setSaving(false);
    }
  }, [mutate, notifyWarning]);

  const pullLatestChanges = useCallback(async (
    id: string,
    repository?: string,
  ): Promise<{ success: boolean; defaultBranch?: string; currentBranch?: string; error?: string }> => {
    try {
      setSaving(true);
      setError(null);
      const body = await mutate((signal) => apiRequest<{
        defaultBranch?: string;
        currentBranch?: string;
        message?: string;
      }>(`/api/workspaces/${id}/pull-latest-changes${repository ? `?${new URLSearchParams({ repository })}` : ""}`, {
        signal,
        method: "POST",
        action: "Pull latest workspace changes",
        fallbackMessage: "Failed to pull latest changes",
      }));
      return {
        success: true,
        defaultBranch: body.defaultBranch,
        currentBranch: body.currentBranch,
      };
    } catch (err) {
      log.error("Failed to pull latest changes", { workspaceId: id, error: String(err) });
      setError(String(err));
      return { success: false, error: String(err) };
    } finally {
      setSaving(false);
    }
  }, [mutate]);

  return {
    workspaces: query.data ?? [],
    loaded: query.data !== undefined,
    loading: query.data === undefined && query.loading,
    error: error ?? (query.error ? String(query.error) : null),
    initialLoadError: query.data === undefined && query.error && !isTransientGatewayError(query.error)
      ? String(query.error)
      : null,
    saving,
    refresh,
    createWorkspace,
    deleteWorkspace,
    pullLatestChanges,
  };
}

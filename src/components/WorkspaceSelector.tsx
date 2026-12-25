import type { ChangeEvent } from "react";
import type { Workspace } from "@/shared/workspace";
import { useWorkspaceExecutionTargets } from "../hooks/workspace-server-settings";
import { getWorkspaceDisplayName, getWorkspaceServerLabel } from "../lib/workspace-label";

export interface WorkspaceSelectorProps {
  workspaces: Workspace[];
  selectedWorkspaceId?: string;
  onSelect: (workspaceId: string | null) => void;
}

export function WorkspaceSelector({
  workspaces,
  selectedWorkspaceId,
  onSelect,
}: WorkspaceSelectorProps) {
  const { targets: executionTargets } = useWorkspaceExecutionTargets();

  function handleWorkspaceChange(e: ChangeEvent<HTMLSelectElement>) {
    const value = e.target.value;
    if (!value || workspaces.some((workspace) => workspace.id === value)) onSelect(value || null);
  }

  const hasNoWorkspaces = workspaces.length === 0;

  return (
    <div>
      <label
        htmlFor="workspace"
        className="block text-sm font-medium text-gray-700 dark:text-gray-300"
      >
        Workspace <span className="text-red-500">*</span>
      </label>
      <select
        id="workspace"
        value={selectedWorkspaceId || ""}
        onChange={handleWorkspaceChange}
        disabled={hasNoWorkspaces}
        className="mt-1 block w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-gray-900 shadow-sm focus:border-gray-500 focus:outline-none focus:ring-1 focus:ring-gray-300 dark:border-gray-600 dark:bg-neutral-700 dark:text-gray-100 dark:focus:ring-gray-600 text-sm disabled:opacity-50"
      >
        <option value="">
          {hasNoWorkspaces ? "No workspaces available" : "Select a workspace..."}
        </option>
        
        {workspaces.map((workspace) => (
          <option key={workspace.id} value={workspace.id} disabled={workspace.access === "read"}>
            {!workspace.collaboration
              ? `${getWorkspaceDisplayName(workspace)} — ${getWorkspaceServerLabel(workspace, executionTargets)}`
              : getWorkspaceDisplayName(workspace)}{workspace.access === "read" ? " (Read only)" : ""}
          </option>
        ))}
      </select>
      
      {hasNoWorkspaces && (
        <p className="mt-1 text-sm text-amber-600 dark:text-amber-400">
          Create a workspace from the dashboard first.
        </p>
      )}
    </div>
  );
}

import type { ListWorkspaceAgentsResponse } from "@/contracts/schemas/agent-profile";
import { apiRequest } from "./api-client";

export async function listWorkspaceAgents(
  workspaceId: string,
  signal?: AbortSignal,
): Promise<ListWorkspaceAgentsResponse> {
  return await apiRequest<ListWorkspaceAgentsResponse>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/agents`,
    {
      signal,
      action: "List workspace agents",
      fallbackMessage: "Failed to load agent configurations.",
    },
  );
}

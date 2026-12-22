import { apiRequest } from "../lib/api-client";
import type { PublicWorkspace } from "@/shared";
import type { ModelInfo } from "@/contracts";

export async function fetchQuickChatModels(
  workspace: PublicWorkspace,
  options?: { signal?: AbortSignal },
): Promise<ModelInfo[]> {
  return await apiRequest<ModelInfo[]>(
    `/api/models?workspaceId=${encodeURIComponent(workspace.id)}`,
    {
      signal: options?.signal,
      action: "Load quick chat models",
      fallbackMessage: "Failed to load quick chat models",
    },
  );
}

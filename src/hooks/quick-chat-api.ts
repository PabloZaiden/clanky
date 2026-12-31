import { apiRequest } from "../lib/api-client";
import type { HarnessAdapter, PublicWorkspace } from "@/shared";
import type { ModelInfo } from "@/contracts";

export async function fetchQuickChatModels(
  workspace: PublicWorkspace,
  options?: { signal?: AbortSignal; adapter?: HarnessAdapter },
): Promise<ModelInfo[]> {
  const params = new URLSearchParams({ workspaceId: workspace.id });
  if (options?.adapter) {
    params.set("adapter", options.adapter);
  }
  return await apiRequest<ModelInfo[]>(
    `/api/models?${params.toString()}`,
    {
      signal: options?.signal,
      action: "Load quick chat models",
      fallbackMessage: "Failed to load quick chat models",
    },
  );
}

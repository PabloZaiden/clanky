import { useEffect, useState } from "react";
import type { ModelInfo } from "@/contracts";
import type { HarnessAdapter } from "@/shared/settings";
import { log } from "@pablozaiden/webapp/web";
import { apiRequest } from "../lib/api-client";

export interface UseAvailableModelsOptions {
  workspaceId: string | undefined;
  adapter?: HarnessAdapter;
  request?: (signal: AbortSignal) => Promise<ModelInfo[]>;
  onError?: (workspaceId: string, error: string) => void;
}

export interface UseAvailableModelsResult {
  models: ModelInfo[];
  modelsLoading: boolean;
  modelsError: string | null;
}

export function useAvailableModels({
  workspaceId,
  adapter,
  request,
  onError,
}: UseAvailableModelsOptions): UseAvailableModelsResult {
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);

  useEffect(() => {
    setModelsError(null);
    if (!workspaceId) {
      setModels([]);
      setModelsLoading(false);
      return;
    }

    const controller = new AbortController();
    const resolvedWorkspaceId = workspaceId;

    async function fetchModels() {
      setModelsLoading(true);
      try {
        const params = new URLSearchParams({ workspaceId: resolvedWorkspaceId });
        if (adapter) {
          params.set("adapter", adapter);
        }
        const data = await (request?.(controller.signal) ?? apiRequest<ModelInfo[]>(
          `/api/models?${params.toString()}`,
          {
            signal: controller.signal,
            action: "Load available models",
            fallbackMessage: "Failed to fetch models",
          },
        ));
        if (controller.signal.aborted) {
          return;
        }
        setModels(data);
      } catch (error) {
        if (controller.signal.aborted || (error instanceof DOMException && error.name === "AbortError")) {
          return;
        }
        const message = String(error);
        if (onError) onError(resolvedWorkspaceId, message);
        else log.error("Failed to fetch models:", message);
        setModels([]);
        setModelsError(message);
      } finally {
        if (!controller.signal.aborted) {
          setModelsLoading(false);
        }
      }
    }

    void fetchModels();

    return () => {
      controller.abort();
    };
  }, [workspaceId, adapter, request, onError]);

  return { models, modelsLoading, modelsError };
}

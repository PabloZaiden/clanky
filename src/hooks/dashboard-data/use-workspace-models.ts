import { useState, useCallback, useEffect, useRef } from "react";
import { createLogger, type ToastService } from "@pablozaiden/webapp/web";
import type { HarnessAdapter, ModelConfig, RecentWorkspaceChatModel } from "@/shared";
import type { ModelInfo } from "@/contracts";
import { apiRequest } from "../../lib/api-client";
import { ModelConfigSchema } from "@/contracts/schemas/model";
import { browserPreferences } from "../../client-sdk/browser-preferences";
import { isBrowserCollaborationClient } from "../../client-sdk/browser-runtime";

export interface UseWorkspaceModelsResult {
  models: ModelInfo[];
  modelsLoading: boolean;
  recentWorkspaceModel: RecentWorkspaceChatModel | null;
  lastModel: ModelConfig | null;
  setLastModel: (model: ModelConfig | null) => void;
  modelsWorkspaceId: string | null;
  modelsAdapter: HarnessAdapter | null;
  fetchModels: (
    workspaceId: string | null,
    onError?: ToastService["error"],
    adapter?: HarnessAdapter,
  ) => Promise<void>;
  resetModels: () => void;
}

function normalizeLastModelPreference(value: unknown): ModelConfig | null {
  if (value === null || typeof value !== "object") {
    return null;
  }

  const candidate = value as Record<string, unknown>;
  const validation = ModelConfigSchema.safeParse({
    providerID: candidate["providerID"],
    modelID: candidate["modelID"],
    variant: typeof candidate["variant"] === "string" ? candidate["variant"] : "",
  });

  if (!validation.success) {
    return null;
  }

  return validation.data;
}

export function useWorkspaceModels(): UseWorkspaceModelsResult {
  const log = createLogger("useWorkspaceModels");
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [recentWorkspaceModel, setRecentWorkspaceModel] = useState<RecentWorkspaceChatModel | null>(null);
  const [lastModel, setLastModel] = useState<ModelConfig | null>(null);
  const [modelsWorkspaceId, setModelsWorkspaceId] = useState<string | null>(null);
  const [modelsAdapter, setModelsAdapter] = useState<HarnessAdapter | null>(null);

  const modelsAbortControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      modelsAbortControllerRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    async function fetchLastModel() {
      try {
        const raw = isBrowserCollaborationClient()
          ? browserPreferences.lastModel.read(controller.signal)
          : await apiRequest<unknown>("/api/preferences/last-model", {
          signal: controller.signal,
          action: "Load last model preference",
          fallbackMessage: "Failed to load last model preference",
        });
        if (controller.signal.aborted) return;
        const data = normalizeLastModelPreference(raw);
        if (raw !== null && data === null) {
          log.warn("Failed to normalize last model preference response");
        }
        setLastModel(data);
      } catch (error) {
        if (controller.signal.aborted) return;
        log.warn("Failed to fetch last model preference", { error: String(error) });
      }
    }
    void fetchLastModel();
    const unsubscribeModel = isBrowserCollaborationClient()
      ? browserPreferences.lastModel.subscribe(() => { void fetchLastModel(); })
      : undefined;
    return () => {
      controller.abort();
      unsubscribeModel?.();
    };
  }, []);

  const fetchModels = useCallback(async (
    workspaceId: string | null,
    onError?: ToastService["error"],
    adapter?: HarnessAdapter,
  ) => {
    modelsAbortControllerRef.current?.abort();
    setModelsWorkspaceId(workspaceId);
    setModelsAdapter(adapter ?? null);
    setModels([]);
    setRecentWorkspaceModel(null);

    if (!workspaceId) {
      setModelsLoading(false);
      return;
    }

    const controller = new AbortController();
    modelsAbortControllerRef.current = controller;

    setModelsLoading(true);
    try {
      const params = new URLSearchParams({ workspaceId });
      if (adapter) {
        params.set("adapter", adapter);
      }
      const query = params.toString();
      const [data, recentResult] = await Promise.all([
        apiRequest<ModelInfo[]>(
          `/api/models?${query}`,
          {
            signal: controller.signal,
            action: "Load workspace models",
            fallbackMessage: "Failed to fetch workspace models",
          },
        ),
        apiRequest<{ recent: RecentWorkspaceChatModel | null }>(
          `/api/models/recent?${query}`,
          {
            signal: controller.signal,
            action: "Load recent workspace model",
            fallbackMessage: "Failed to fetch recent workspace model",
          },
        ).catch((recentError: unknown) => {
          if (controller.signal.aborted) return { recent: null };
          log.warn("Failed to fetch recent workspace model", {
            workspaceId,
            error: String(recentError),
          });
          return { recent: null };
        }),
      ]);
      if (controller.signal.aborted) {
        return;
      }
      setModels(data);
      setRecentWorkspaceModel(recentResult.recent);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        return;
      }
      log.error("Failed to fetch workspace models", {
        workspaceId,
        error: String(error),
      });
      if (!controller.signal.aborted) {
        setModels([]);
        setRecentWorkspaceModel(null);
        onError?.(String(error));
      }
    } finally {
      if (!controller.signal.aborted) {
        setModelsLoading(false);
      }
    }
  }, []);

  const resetModels = useCallback(() => {
    modelsAbortControllerRef.current?.abort();
    modelsAbortControllerRef.current = null;
    setModels([]);
    setRecentWorkspaceModel(null);
    setModelsWorkspaceId(null);
    setModelsAdapter(null);
    setModelsLoading(false);
  }, []);

  return {
    models,
    modelsLoading,
    recentWorkspaceModel,
    lastModel,
    setLastModel,
    modelsWorkspaceId,
    modelsAdapter,
    fetchModels,
    resetModels,
  };
}

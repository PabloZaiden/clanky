import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ModelInfo } from "@/contracts";
import {
  getChatWorkspaceId,
  getWorkspaceAgents,
  isWorkspaceChat,
  resolveChatAdapter,
  type Chat,
  type HarnessAdapter,
  type PublicWorkspace,
  type RecentWorkspaceChatModel,
  type Workspace,
} from "@/shared";
import { getHarnessAdapterLabel } from "../components/harness-runtime-selector";
import {
  getAvailableScopedModelKey,
  type ProviderModelGroup,
  type ProviderModelSelection,
} from "../components/ModelSelector";
import { getMostRecentChat, isCreatedAfter } from "../components/app-shell/shell-types";
import { apiRequest } from "../lib/api-client";

interface AdapterCatalogState {
  models: ModelInfo[];
  recent: RecentWorkspaceChatModel | null;
  loading: boolean;
  error: string | null;
}

const EMPTY_WORKSPACE_CATALOG_ENTRIES: Partial<Record<HarnessAdapter, AdapterCatalogState>> = {};

interface RecentSelectionCandidate {
  adapter: HarnessAdapter;
  model: ProviderModelSelection["model"];
  createdAt: string;
  chatId: string;
}

export interface UseMultiProviderWorkspaceModelsOptions {
  workspace: PublicWorkspace | Workspace | null;
  chats?: readonly Chat[];
  includeRecent?: boolean;
  onError?: (adapter: HarnessAdapter, message: string) => void;
}

export interface UseMultiProviderWorkspaceModelsResult {
  providerGroups: ProviderModelGroup[];
  orderedAdapters: HarnessAdapter[];
  loading: boolean;
  anyLoading: boolean;
  allSettled: boolean;
  error: string | null;
  recentSelections: ProviderModelSelection[];
  resolveDefaultScopedModelKey: (discoveredVariants?: Record<string, string[]>) => string;
  refreshAll: () => void;
  retryAdapter: (adapter: HarnessAdapter) => void;
}

export function useMultiProviderWorkspaceModels({
  workspace,
  chats,
  includeRecent = false,
  onError,
}: UseMultiProviderWorkspaceModelsOptions): UseMultiProviderWorkspaceModelsResult {
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const workspaceId = workspace?.id ?? "";
  const workspaceDirectory = workspace?.directory ?? "";
  const defaultAdapter = workspace?.serverSettings.agent.adapter;

  const orderedAdapters = useMemo<HarnessAdapter[]>(() => {
    if (!workspace) return [];
    const enabled = getWorkspaceAgents(workspace.serverSettings).map((entry) => entry.adapter);
    if (!defaultAdapter) return enabled;
    return [defaultAdapter, ...enabled.filter((adapter) => adapter !== defaultAdapter)];
  }, [defaultAdapter, workspace]);

  const adaptersKey = orderedAdapters.join(",");
  const scopeKey = workspaceId ? `${workspaceId}:${workspaceDirectory}:${adaptersKey}` : "";

  const [catalogByScope, setCatalogByScope] = useState<{
    scopeKey: string;
    entries: Partial<Record<HarnessAdapter, AdapterCatalogState>>;
  }>({ scopeKey: "", entries: {} });
  const [reloadVersion, setReloadVersion] = useState(0);
  const [adapterReloadVersions, setAdapterReloadVersions] = useState<Partial<Record<HarnessAdapter, number>>>({});

  const refreshAll = useCallback(() => {
    setReloadVersion((value) => value + 1);
  }, []);

  const retryAdapter = useCallback((adapter: HarnessAdapter) => {
    setAdapterReloadVersions((current) => ({
      ...current,
      [adapter]: (current[adapter] ?? 0) + 1,
    }));
  }, []);

  useEffect(() => {
    if (!workspaceId || !scopeKey || orderedAdapters.length === 0) {
      setCatalogByScope({ scopeKey: "", entries: {} });
      return;
    }

    const controller = new AbortController();
    const initialEntries: Partial<Record<HarnessAdapter, AdapterCatalogState>> = {};
    for (const adapter of orderedAdapters) {
      initialEntries[adapter] = { models: [], recent: null, loading: true, error: null };
    }
    setCatalogByScope({ scopeKey, entries: initialEntries });

    for (const adapter of orderedAdapters) {
      const params = new URLSearchParams({ workspaceId, adapter });
      const query = params.toString();
      const modelsPromise = apiRequest<ModelInfo[]>(`/api/models?${query}`, {
        signal: controller.signal,
        action: "Load workspace models",
        fallbackMessage: "Failed to load workspace models",
      });
      const recentPromise = includeRecent
        ? apiRequest<{ recent: RecentWorkspaceChatModel | null }>(`/api/models/recent?${query}`, {
            signal: controller.signal,
            action: "Load recent workspace model",
            fallbackMessage: "Failed to load recent workspace model",
          }).catch(() => ({ recent: null }))
        : Promise.resolve({ recent: null });

      void Promise.all([modelsPromise, recentPromise])
        .then(([models, recentResult]) => {
          if (controller.signal.aborted) return;
          setCatalogByScope((current) => {
            if (current.scopeKey !== scopeKey) return current;
            return {
              scopeKey,
              entries: {
                ...current.entries,
                [adapter]: {
                  models,
                  recent: recentResult.recent,
                  loading: false,
                  error: null,
                },
              },
            };
          });
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
            return;
          }
          const message = err instanceof Error ? err.message : String(err);
          onErrorRef.current?.(adapter, message);
          setCatalogByScope((current) => {
            if (current.scopeKey !== scopeKey) return current;
            return {
              scopeKey,
              entries: {
                ...current.entries,
                [adapter]: {
                  models: [],
                  recent: null,
                  loading: false,
                  error: message,
                },
              },
            };
          });
        });
    }

    return () => controller.abort();
  }, [adaptersKey, includeRecent, orderedAdapters, reloadVersion, scopeKey, workspaceId]);

  // Individual adapter retries without reloading healthy adapters
  const previousAdapterVersionsRef = useRef<Partial<Record<HarnessAdapter, number>>>({});
  useEffect(() => {
    if (!workspaceId || !scopeKey || orderedAdapters.length === 0) {
      previousAdapterVersionsRef.current = adapterReloadVersions;
      return;
    }

    const retriedAdapters = orderedAdapters.filter(
      (adapter) => (adapterReloadVersions[adapter] ?? 0) > (previousAdapterVersionsRef.current[adapter] ?? 0),
    );
    previousAdapterVersionsRef.current = adapterReloadVersions;
    if (retriedAdapters.length === 0) return;

    const controller = new AbortController();
    for (const adapter of retriedAdapters) {
      setCatalogByScope((current) => {
        if (current.scopeKey !== scopeKey) return current;
        return {
          scopeKey,
          entries: {
            ...current.entries,
            [adapter]: {
              models: current.entries[adapter]?.models ?? [],
              recent: current.entries[adapter]?.recent ?? null,
              loading: true,
              error: null,
            },
          },
        };
      });

      const params = new URLSearchParams({ workspaceId, adapter });
      const query = params.toString();
      const modelsPromise = apiRequest<ModelInfo[]>(`/api/models?${query}`, {
        signal: controller.signal,
        action: "Load workspace models",
        fallbackMessage: "Failed to load workspace models",
      });
      const recentPromise = includeRecent
        ? apiRequest<{ recent: RecentWorkspaceChatModel | null }>(`/api/models/recent?${query}`, {
            signal: controller.signal,
            action: "Load recent workspace model",
            fallbackMessage: "Failed to load recent workspace model",
          }).catch(() => ({ recent: null }))
        : Promise.resolve({ recent: null });

      void Promise.all([modelsPromise, recentPromise])
        .then(([models, recentResult]) => {
          if (controller.signal.aborted) return;
          setCatalogByScope((current) => {
            if (current.scopeKey !== scopeKey) return current;
            return {
              scopeKey,
              entries: {
                ...current.entries,
                [adapter]: {
                  models,
                  recent: recentResult.recent,
                  loading: false,
                  error: null,
                },
              },
            };
          });
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
            return;
          }
          const message = err instanceof Error ? err.message : String(err);
          onErrorRef.current?.(adapter, message);
          setCatalogByScope((current) => {
            if (current.scopeKey !== scopeKey) return current;
            return {
              scopeKey,
              entries: {
                ...current.entries,
                [adapter]: {
                  models: [],
                  recent: null,
                  loading: false,
                  error: message,
                },
              },
            };
          });
        });
    }

    return () => controller.abort();
  }, [adapterReloadVersions, includeRecent, orderedAdapters, scopeKey, workspaceId]);

  const activeEntries = catalogByScope.scopeKey === scopeKey
    ? catalogByScope.entries
    : EMPTY_WORKSPACE_CATALOG_ENTRIES;

  const providerGroups = useMemo<ProviderModelGroup[]>(() => {
    if (!workspaceId) return [];
    return orderedAdapters.map((adapter) => {
      const state = activeEntries[adapter];
      return {
        adapter,
        label: getHarnessAdapterLabel(adapter),
        models: state?.models ?? [],
        loading: state ? state.loading : true,
        error: state?.error ?? null,
        workspaceId,
        onRetry: () => retryAdapter(adapter),
      };
    });
  }, [activeEntries, orderedAdapters, retryAdapter, workspaceId]);

  const recentSelections = useMemo<ProviderModelSelection[]>(() => {
    if (!workspaceId || !includeRecent || orderedAdapters.length === 0) return [];
    const candidates: RecentSelectionCandidate[] = [];

    for (const adapter of orderedAdapters) {
      const serverRecent = activeEntries[adapter]?.recent ?? null;
      const liveRecent = chats
        ? getMostRecentChat(
            chats,
            (chat) =>
              isWorkspaceChat(chat)
              && getChatWorkspaceId(chat) === workspaceId
              && resolveChatAdapter(chat, workspace ?? undefined) === adapter,
          )
        : undefined;

      if (
        liveRecent
        && (
          !serverRecent
          || liveRecent.config.id === serverRecent.chatId
          || isCreatedAfter(liveRecent.config, {
            createdAt: serverRecent.createdAt,
            id: serverRecent.chatId,
          })
        )
      ) {
        candidates.push({
          adapter,
          model: liveRecent.config.model,
          createdAt: liveRecent.config.createdAt,
          chatId: liveRecent.config.id,
        });
      } else if (serverRecent) {
        candidates.push({
          adapter,
          model: serverRecent.model,
          createdAt: serverRecent.createdAt,
          chatId: serverRecent.chatId,
        });
      }
    }

    candidates.sort((a, b) => {
      if (isCreatedAfter({ createdAt: a.createdAt, id: a.chatId }, { createdAt: b.createdAt, id: b.chatId })) {
        return -1;
      }
      if (isCreatedAfter({ createdAt: b.createdAt, id: b.chatId }, { createdAt: a.createdAt, id: a.chatId })) {
        return 1;
      }
      return 0;
    });

    return candidates.map(({ adapter, model }) => ({ adapter, model }));
  }, [activeEntries, chats, includeRecent, orderedAdapters, workspace, workspaceId]);

  const resolveDefaultScopedModelKey = useCallback(
    (discoveredVariants?: Record<string, string[]>): string => {
      for (const recent of recentSelections) {
        const key = getAvailableScopedModelKey(providerGroups, recent, discoveredVariants);
        if (key) return key;
      }
      return getAvailableScopedModelKey(providerGroups, null, discoveredVariants);
    },
    [providerGroups, recentSelections],
  );

  const hasAnyModels = providerGroups.some((group) => group.models.length > 0);
  const anyLoading = Boolean(workspaceId) && providerGroups.some((group) => group.loading);
  const allSettled = !workspaceId || (providerGroups.length > 0 && providerGroups.every((group) => !group.loading));
  const loading = anyLoading && !hasAnyModels;
  const error = allSettled && !hasAnyModels
    ? (providerGroups.find((group) => group.error)?.error ?? null)
    : null;

  return {
    providerGroups,
    orderedAdapters,
    loading,
    anyLoading,
    allSettled,
    error,
    recentSelections,
    resolveDefaultScopedModelKey,
    refreshAll,
    retryAdapter,
  };
}

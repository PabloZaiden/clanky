import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createLogger } from "@pablozaiden/webapp/web";
import type { ModelInfo } from "@/contracts";
import type {
  Chat,
  ExecutionHostDescriptor,
  RecentExecutionHostChatModel,
} from "@/shared";
import {
  getExecutionHostAgentProvider,
  supportsExecutionHostCapability,
} from "@/shared";
import {
  createAgentSettings,
  getHarnessAdapterForProvider,
  isAgentProvider,
  type AgentProvider,
} from "@/shared/settings";
import { AGENT_PROVIDER_OPTIONS, getAgentProviderLabel } from "../../constants/agent-providers";
import { executionHostApiPath } from "../../hooks/executionHostActions";
import { apiRequest } from "../../lib/api-client";
import {
  getAvailableScopedModelKey,
  parseScopedModelKey,
  type ProviderModelGroup,
  type ProviderModelSelection,
} from "../ModelSelector";
import { getMostRecentChat, isCreatedAfter } from "./shell-types";

interface ProviderAvailability {
  providerID: AgentProvider;
  available: boolean;
}

interface ProviderCatalogEntry {
  models: ModelInfo[];
  loading: boolean;
  error: string | null;
}

const EMPTY_HOST_CATALOG_ENTRIES: Partial<Record<AgentProvider, ProviderCatalogEntry>> = {};

const log = createLogger("executionHostModelDiscovery");

function recentHostModel(chats: readonly Chat[], targetKey: string): RecentExecutionHostChatModel | undefined {
  const chat = getMostRecentChat(chats, (item) =>
    item.config.source?.kind === "execution_host"
    && item.config.source.executionHost.targetKey === targetKey);
  if (!chat?.config.id) return undefined;
  const { source, model, createdAt } = chat.config;
  if (!createdAt || !model?.providerID || !model.modelID) return undefined;
  const provider = source?.kind === "execution_host" && source.adapter
    ? createAgentSettings(source.adapter).provider : model.providerID;
  return isAgentProvider(provider) ? {
    chatId: chat.config.id,
    provider,
    model: { providerID: model.providerID, modelID: model.modelID, variant: model.variant ?? "" },
    createdAt,
  } : undefined;
}

export function useExecutionHostModelDiscovery(
  host: ExecutionHostDescriptor,
  directory: string,
  chats?: readonly Chat[],
) {
  const useRecentChatHistory = chats !== undefined;
  const enabled = supportsExecutionHostCapability(host.capabilities, "commandExecution");
  const [manualModel, setManualModel] = useState<{
    key: string;
    recent: RecentExecutionHostChatModel | undefined;
  }>();
  const resetModel = useCallback(() => setManualModel(undefined), []);
  const [availableProviders, setAvailableProviders] = useState<AgentProvider[]>([]);
  const [serverRecent, setServerRecent] = useState<RecentExecutionHostChatModel | null>(null);
  const [providersLoading, setProvidersLoading] = useState(enabled);
  const [providersError, setProvidersError] = useState<string | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const refreshModels = useCallback(() => setRefreshToken((value) => value + 1), []);
  const apiPath = executionHostApiPath(host.ref);

  useEffect(() => {
    const controller = new AbortController();
    setProvidersLoading(true);
    setAvailableProviders([]);
    setServerRecent(null);
    setProvidersError(null);
    if (!enabled) {
      setProvidersLoading(false);
      return;
    }
    void (async () => {
      try {
        const providersPromise = apiRequest<{ providers: ProviderAvailability[] }>(
          `${apiPath}/chat-providers`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({}),
            signal: controller.signal,
            action: "Discover execution-host providers",
            fallbackMessage: "Failed to discover providers on this server",
          },
        );
        const recentPromise = useRecentChatHistory
          ? apiRequest<{ recent: RecentExecutionHostChatModel | null }>(
              `${apiPath}/recent-chat-model`,
              {
                signal: controller.signal,
                action: "Load recent execution-host model",
                fallbackMessage: "Failed to resolve recent model on this server",
              },
            ).catch((recentError: unknown) => {
              if (controller.signal.aborted) return { recent: null };
              log.warn("Failed to load recent execution-host chat model", {
                apiPath,
                error: String(recentError),
              });
              return { recent: null };
            })
          : Promise.resolve({ recent: null });
        const [result, recentResult] = await Promise.all([providersPromise, recentPromise]);
        if (controller.signal.aborted) {
          return;
        }
        setAvailableProviders(result.providers
          .filter((candidate) => candidate.available && isAgentProvider(candidate.providerID))
          .map((candidate) => candidate.providerID));
        setServerRecent(recentResult.recent);
      } catch (discoveryError) {
        if (!controller.signal.aborted) {
          setProvidersError(String(discoveryError));
        }
      } finally {
        if (!controller.signal.aborted) {
          setProvidersLoading(false);
        }
      }
    })();
    return () => controller.abort();
  }, [apiPath, enabled, useRecentChatHistory]);

  const configuredProvider = getExecutionHostAgentProvider(host);
  const orderedProviders = useMemo<AgentProvider[]>(() => {
    const ordered = AGENT_PROVIDER_OPTIONS
      .map((option) => option.id)
      .filter((provider) => availableProviders.includes(provider));
    if (ordered.includes(configuredProvider)) {
      return [configuredProvider, ...ordered.filter((provider) => provider !== configuredProvider)];
    }
    return ordered;
  }, [availableProviders, configuredProvider]);

  const defaultProvider = orderedProviders[0] ?? configuredProvider;
  const resolvedDirectory = directory.trim();
  const providersKey = orderedProviders.join(",");
  const canLoadModels = enabled && !providersLoading && resolvedDirectory !== "" && orderedProviders.length > 0;
  const requestKey = canLoadModels
    ? `${apiPath}:${resolvedDirectory}:${providersKey}:${refreshToken}`
    : "";

  const [catalogState, setCatalogState] = useState<{
    requestKey: string;
    entries: Partial<Record<AgentProvider, ProviderCatalogEntry>>;
  }>({ requestKey: "", entries: {} });
  const requestKeyRef = useRef(requestKey);
  requestKeyRef.current = requestKey;
  const retryControllersRef = useRef<Map<AgentProvider, AbortController>>(new Map());

  const abortAllRetries = useCallback(() => {
    for (const controller of retryControllersRef.current.values()) {
      controller.abort();
    }
    retryControllersRef.current.clear();
  }, []);

  useEffect(() => {
    abortAllRetries();
    if (!requestKey || orderedProviders.length === 0) {
      setCatalogState({ requestKey: "", entries: {} });
      return;
    }

    const controller = new AbortController();
    const initialEntries: Partial<Record<AgentProvider, ProviderCatalogEntry>> = {};
    for (const providerID of orderedProviders) {
      initialEntries[providerID] = { models: [], loading: true, error: null };
    }
    setCatalogState({ requestKey, entries: initialEntries });

    for (const providerID of orderedProviders) {
      void apiRequest<ModelInfo[]>(`${apiPath}/chat-models`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerID, directory: resolvedDirectory }),
        signal: controller.signal,
        action: "Discover execution-host models",
        fallbackMessage: "Failed to discover models on this server",
      })
        .then((models) => {
          if (controller.signal.aborted) return;
          setCatalogState((current) => {
            if (current.requestKey !== requestKey) return current;
            return {
              requestKey,
              entries: {
                ...current.entries,
                [providerID]: { models, loading: false, error: null },
              },
            };
          });
        })
        .catch((discoveryError: unknown) => {
          if (controller.signal.aborted || (discoveryError instanceof DOMException && discoveryError.name === "AbortError")) {
            return;
          }
          setCatalogState((current) => {
            if (current.requestKey !== requestKey) return current;
            return {
              requestKey,
              entries: {
                ...current.entries,
                [providerID]: { models: [], loading: false, error: String(discoveryError) },
              },
            };
          });
        });
    }

    return () => {
      controller.abort();
      abortAllRetries();
    };
  }, [abortAllRetries, apiPath, orderedProviders, requestKey, resolvedDirectory]);

  const retryProvider = useCallback((providerID: AgentProvider) => {
    const activeRequestKey = requestKeyRef.current;
    if (!activeRequestKey || !resolvedDirectory) return;

    retryControllersRef.current.get(providerID)?.abort();
    const controller = new AbortController();
    retryControllersRef.current.set(providerID, controller);

    setCatalogState((current) => {
      if (current.requestKey !== activeRequestKey) return current;
      return {
        requestKey: activeRequestKey,
        entries: {
          ...current.entries,
          [providerID]: {
            models: current.entries[providerID]?.models ?? [],
            loading: true,
            error: null,
          },
        },
      };
    });

    void apiRequest<ModelInfo[]>(`${apiPath}/chat-models`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ providerID, directory: resolvedDirectory }),
      signal: controller.signal,
      action: "Discover execution-host models",
      fallbackMessage: "Failed to discover models on this server",
    })
      .then((models) => {
        if (controller.signal.aborted || requestKeyRef.current !== activeRequestKey) return;
        setCatalogState((current) => {
          if (current.requestKey !== activeRequestKey) return current;
          return {
            requestKey: activeRequestKey,
            entries: {
              ...current.entries,
              [providerID]: { models, loading: false, error: null },
            },
          };
        });
      })
      .catch((discoveryError: unknown) => {
        if (
          controller.signal.aborted
          || requestKeyRef.current !== activeRequestKey
          || (discoveryError instanceof DOMException && discoveryError.name === "AbortError")
        ) {
          return;
        }
        setCatalogState((current) => {
          if (current.requestKey !== activeRequestKey) return current;
          return {
            requestKey: activeRequestKey,
            entries: {
              ...current.entries,
              [providerID]: { models: [], loading: false, error: String(discoveryError) },
            },
          };
        });
      })
      .finally(() => {
        if (retryControllersRef.current.get(providerID) === controller) {
          retryControllersRef.current.delete(providerID);
        }
      });
  }, [apiPath, resolvedDirectory]);

  const activeEntries = catalogState.requestKey === requestKey
    ? catalogState.entries
    : EMPTY_HOST_CATALOG_ENTRIES;

  const providerGroups = useMemo<ProviderModelGroup[]>(() => {
    if (!canLoadModels) return [];
    return orderedProviders.map((providerID) => {
      const entry = activeEntries[providerID];
      return {
        adapter: getHarnessAdapterForProvider(providerID),
        label: getAgentProviderLabel(providerID),
        models: entry?.models ?? [],
        loading: entry ? entry.loading : true,
        error: entry?.error ?? null,
        authHost: host.ref,
        authHostName: host.name,
        onRetry: () => retryProvider(providerID),
      };
    });
  }, [activeEntries, canLoadModels, host.name, host.ref, orderedProviders, retryProvider]);

  const recent = useMemo(() => {
    if (manualModel) return manualModel.recent;
    if (!chats) return undefined;
    const liveRecent = recentHostModel(chats, host.targetKey);
    if (
      liveRecent
      && (
        !serverRecent
        || liveRecent.chatId === serverRecent.chatId
        || isCreatedAfter(
          { createdAt: liveRecent.createdAt, id: liveRecent.chatId },
          { createdAt: serverRecent.createdAt, id: serverRecent.chatId },
        )
      )
    ) {
      return liveRecent;
    }
    return serverRecent ?? undefined;
  }, [chats, host.targetKey, manualModel, serverRecent]);

  const preferredSelection = useMemo<ProviderModelSelection | null>(() => {
    const preferred = host.preferredModel;
    if (!preferred || !isAgentProvider(preferred.providerID)) return null;
    const adapter = getHarnessAdapterForProvider(preferred.providerID);
    const group = providerGroups.find((entry) => entry.adapter === adapter);
    // The host stores a harness provider; its catalog can use an upstream model provider ID.
    const catalogMatch = group?.models.find((entry) => entry.connected && entry.modelID === preferred.modelID);
    if (!catalogMatch) return null;
    return {
      adapter,
      model: {
        providerID: catalogMatch.providerID,
        modelID: preferred.modelID,
        variant: preferred.variant,
      },
    };
  }, [host.preferredModel, providerGroups]);

  const recentSelection = useMemo<ProviderModelSelection | null>(() => {
    if (!recent) return null;
    return {
      adapter: getHarnessAdapterForProvider(recent.provider),
      model: recent.model,
    };
  }, [recent]);

  const manualSelection = manualModel ? parseScopedModelKey(manualModel.key) : null;
  const resolvedManualModelKey = manualSelection
    ? getAvailableScopedModelKey(providerGroups, manualSelection)
    : "";
  const selectedScopedModelKey = manualModel?.key === ""
    ? ""
    : resolvedManualModelKey
      || (recentSelection && getAvailableScopedModelKey(providerGroups, recentSelection))
      || (preferredSelection && getAvailableScopedModelKey(providerGroups, preferredSelection))
      || getAvailableScopedModelKey(providerGroups);

  const selectedSelection = useMemo(
    () => parseScopedModelKey(selectedScopedModelKey),
    [selectedScopedModelKey],
  );
  const activeProvider: AgentProvider = selectedSelection
    ? createAgentSettings(selectedSelection.adapter).provider
    : defaultProvider;

  const hasAnyModels = providerGroups.some((group) => group.models.length > 0);
  const anyLoading = canLoadModels && providerGroups.some((group) => group.loading);
  const allSettled = !canLoadModels || (providerGroups.length > 0 && providerGroups.every((group) => !group.loading));
  const modelsLoading = providersLoading || (anyLoading && !hasAnyModels);
  const providerOptions = AGENT_PROVIDER_OPTIONS.filter((option) =>
    availableProviders.includes(option.id));
  const topLevelCatalogError = allSettled && canLoadModels && !hasAnyModels
    ? (providerGroups.find((group) => group.error)?.error ?? null)
    : null;

  return {
    apiPath,
    provider: activeProvider,
    providerGroups,
    providerOptions,
    providersLoading,
    selectedScopedModelKey,
    selectedSelection,
    resetModel,
    selectModel: (key: string) => setManualModel({ key, recent }),
    refreshModels,
    retryProvider,
    modelsLoading,
    anyLoading,
    allSettled,
    hasManualSelection: Boolean(manualModel?.key === "" || resolvedManualModelKey),
    error: providersError ?? topLevelCatalogError,
  };
}

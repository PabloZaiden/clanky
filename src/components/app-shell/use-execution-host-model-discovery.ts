import { useCallback, useEffect, useMemo, useState } from "react";
import { createLogger } from "@pablozaiden/webapp/web";
import type { ModelInfo } from "@/contracts";
import type {
  Chat,
  ExecutionHostDescriptor,
  RecentExecutionHostChatModel,
} from "@/shared";
import {
  getExecutionHostAgentProvider,
  getExecutionHostSourceId,
  supportsExecutionHostCapability,
} from "@/shared";
import {
  createAgentSettings,
  isAgentProvider,
  type AgentProvider,
} from "@/shared/settings";
import { AGENT_PROVIDER_OPTIONS } from "../../constants/agent-providers";
import { apiRequest } from "../../lib/api-client";
import { getAvailableModelKey, parseModelKey } from "../ModelSelector";
import { getMostRecentChat, getWorkItemLastInteractionAt } from "./shell-types";

interface ProviderAvailability {
  providerID: AgentProvider;
  available: boolean;
}

const log = createLogger("executionHostModelDiscovery");
const EMPTY_MODELS: ModelInfo[] = [];

function executionHostApiPath(host: ExecutionHostDescriptor): string {
  const id = getExecutionHostSourceId(host.ref);
  return `/api/execution-hosts/${host.ref.kind}/${encodeURIComponent(id)}`;
}

function recentHostModel(chats: readonly Chat[], targetKey: string): RecentExecutionHostChatModel | undefined {
  const chat = getMostRecentChat(chats, (item) =>
    item.config.source?.kind === "execution_host"
    && item.config.source.executionHost.targetKey === targetKey);
  if (!chat?.config.id) return undefined;
  const { source, model } = chat.config;
  const lastInteractionAt = getWorkItemLastInteractionAt(chat);
  if (!lastInteractionAt || !model?.providerID || !model.modelID) return undefined;
  const provider = source?.kind === "execution_host" && source.adapter
    ? createAgentSettings(source.adapter).provider : model.providerID;
  return isAgentProvider(provider) ? {
    chatId: chat.config.id,
    provider,
    model: { providerID: model.providerID, modelID: model.modelID, variant: model.variant ?? "" },
    lastInteractionAt,
  } : undefined;
}

export function useExecutionHostModelDiscovery(
  host: ExecutionHostDescriptor,
  directory: string,
  chats?: readonly Chat[],
) {
  const useRecentChatHistory = chats !== undefined;
  const enabled = supportsExecutionHostCapability(host.capabilities, "commandExecution");
  const [providerSelection, setProviderSelection] = useState<AgentProvider | null>(null);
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
  const refreshModels = () => setRefreshToken((value) => value + 1);
  const apiPath = executionHostApiPath(host);

  useEffect(() => {
    const controller = new AbortController();
    setProvidersLoading(true);
    setAvailableProviders([]);
    setServerRecent(null);
    setProviderSelection(null);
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

  const recent = useMemo(() => {
    if (manualModel) return manualModel.recent;
    if (!chats) return undefined;
    const liveRecent = recentHostModel(chats, host.targetKey);
    if (
      liveRecent
      && (
        !serverRecent
        || liveRecent.chatId === serverRecent.chatId
        || liveRecent.lastInteractionAt > serverRecent.lastInteractionAt
      )
    ) {
      return liveRecent;
    }
    return serverRecent ?? undefined;
  }, [chats, host.targetKey, manualModel, serverRecent]);
  const configuredProvider = getExecutionHostAgentProvider(host);
  const defaultProvider = availableProviders.includes(configuredProvider)
    ? configuredProvider : availableProviders[0] ?? configuredProvider;
  const manualProvider = providerSelection && availableProviders.includes(providerSelection)
    ? providerSelection : null;
  const recentAvailable = recent && availableProviders.includes(recent.provider) ? recent : undefined;
  const requestedProvider = manualProvider ?? recentAvailable?.provider ?? defaultProvider;
  const { providerID, modelID, variant = "" } = !manualProvider && recentAvailable && requestedProvider !== defaultProvider
    ? recentAvailable.model : {};
  const recentModel = useMemo(
    () => providerID !== undefined && modelID !== undefined ? { providerID, modelID, variant } : undefined,
    [providerID, modelID, variant],
  );
  const resolvedDirectory = directory.trim();
  const canLoadModels = enabled && !providersLoading && resolvedDirectory !== "" && availableProviders.includes(requestedProvider);
  const request = useMemo(() => canLoadModels ? {
    apiPath,
    directory: resolvedDirectory,
    provider: requestedProvider,
    refreshToken,
    fallback: recentModel ? { provider: defaultProvider, recentModel } : undefined,
  } : null, [apiPath, canLoadModels, defaultProvider, recentModel, refreshToken, requestedProvider, resolvedDirectory]);
  const [catalog, setCatalog] = useState<{
    request: NonNullable<typeof request>;
    provider: AgentProvider;
    models: ModelInfo[];
    error: string | null;
  } | null>(null);

  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    const fetchModels = (providerID: AgentProvider): Promise<ModelInfo[]> =>
      apiRequest<ModelInfo[]>(`${request.apiPath}/chat-models`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerID, directory: request.directory }),
        signal: controller.signal,
        action: "Discover execution-host models",
        fallbackMessage: "Failed to discover models on this server",
      });
    void (async () => {
      let provider = request.provider;
      const fallback = request.fallback;
      try {
        let models = await fetchModels(provider).catch((error: unknown) => {
          if (!fallback || controller.signal.aborted) throw error;
          log.warn("Failed to load the recent provider's models; trying the server default", {
            provider,
            error: String(error),
          });
          return EMPTY_MODELS;
        });
        if (controller.signal.aborted) return;
        if (fallback && !getAvailableModelKey(models, fallback.recentModel)) {
          provider = fallback.provider;
          models = await fetchModels(provider);
        }
        if (!controller.signal.aborted) {
          setCatalog({ request, provider, models, error: null });
        }
      } catch (discoveryError) {
        if (!controller.signal.aborted) {
          setCatalog({ request, provider, models: EMPTY_MODELS, error: String(discoveryError) });
        }
      }
    })();
    return () => controller.abort();
  }, [request]);

  const activeCatalog = catalog?.request === request ? catalog : null;
  const providerOptions = AGENT_PROVIDER_OPTIONS.filter((option) =>
    availableProviders.includes(option.id));
  const provider = activeCatalog?.provider ?? requestedProvider;
  const models = activeCatalog?.models ?? EMPTY_MODELS;
  const preferred = host.preferredModel;
  // The host stores a harness provider; its catalog can use a model provider ID.
  const configuredModel = preferred?.providerID === provider
    ? models.find((model) => model.connected && model.modelID === preferred.modelID)
    : undefined;
  const manualSelection = manualModel ? parseModelKey(manualModel.key) : null;
  const selectedModelKey = manualModel?.key === "" ? "" :
    (manualSelection && getAvailableModelKey(models, manualSelection))
      || (recent?.provider === provider && getAvailableModelKey(models, recent.model))
      || (preferred && configuredModel && getAvailableModelKey(models, {
        ...preferred, providerID: configuredModel.providerID,
      }))
      || getAvailableModelKey(models);

  return {
    apiPath,
    provider,
    setProvider(next: AgentProvider) {
      resetModel();
      setProviderSelection(next);
    },
    refreshModels,
    providerOptions,
    providersLoading,
    selectedModelKey,
    resetModel,
    selectModel: (key: string) => setManualModel({ key, recent }),
    models,
    modelsLoading: request !== null && activeCatalog === null,
    error: providersError ?? activeCatalog?.error ?? null,
  };
}

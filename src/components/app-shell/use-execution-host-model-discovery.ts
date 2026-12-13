import { useEffect, useMemo, useState } from "react";
import { createLogger } from "@pablozaiden/webapp/web";
import type { ModelInfo } from "@/contracts";
import type {
  ExecutionHostDescriptor,
  RecentExecutionHostChatModel,
} from "@/shared";
import {
  getExecutionHostAgentProvider,
  getExecutionHostSourceId,
  supportsExecutionHostCapability,
} from "@/shared";
import {
  isAgentProvider,
  type AgentProvider,
} from "@/shared/settings";
import { AGENT_PROVIDER_OPTIONS } from "../../constants/agent-providers";
import { apiRequest } from "../../lib/api-client";
import { getAvailableModelKey } from "../ModelSelector";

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

export interface UseExecutionHostModelDiscoveryOptions {
  useRecentChatHistory?: boolean;
  liveRecent?: RecentExecutionHostChatModel;
  recentOverride?: { recent: RecentExecutionHostChatModel | undefined };
}

export function useExecutionHostModelDiscovery(
  host: ExecutionHostDescriptor,
  directory: string,
  options?: UseExecutionHostModelDiscoveryOptions,
) {
  const useRecentChatHistory = options?.useRecentChatHistory === true;
  const liveRecent = options?.liveRecent;
  const recentOverride = options?.recentOverride;
  const enabled = supportsExecutionHostCapability(host.capabilities, "commandExecution");
  const [providerSelection, setProvider] = useState<AgentProvider | null>(null);
  const [availableProviders, setAvailableProviders] = useState<AgentProvider[]>([]);
  const [serverRecent, setServerRecent] = useState<RecentExecutionHostChatModel | null>(null);
  const [providersLoading, setProvidersLoading] = useState(enabled);
  const [providersError, setProvidersError] = useState<string | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const refreshModels = () => setRefreshToken((value) => value + 1);
  const apiPath = useMemo(
    () => executionHostApiPath(host),
    [
      host.ref.kind,
      getExecutionHostSourceId(host.ref),
    ],
  );

  useEffect(() => {
    const controller = new AbortController();
    setProvidersLoading(true);
    setAvailableProviders([]);
    setServerRecent(null);
    setProvider(null);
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

  const resolvedRecent = useMemo<RecentExecutionHostChatModel | undefined>(() => {
    if (!useRecentChatHistory) return undefined;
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
  }, [liveRecent, serverRecent, useRecentChatHistory]);
  const recent = recentOverride ? recentOverride.recent : resolvedRecent;
  const configuredProvider = getExecutionHostAgentProvider(host);
  const defaultProvider = availableProviders.includes(configuredProvider)
    ? configuredProvider : availableProviders[0] ?? configuredProvider;
  const manualProvider = providerSelection && availableProviders.includes(providerSelection)
    ? providerSelection : null;
  const recentAvailable = recent && availableProviders.includes(recent.provider) ? recent : undefined;
  const requestedProvider = manualProvider ?? recentAvailable?.provider ?? defaultProvider;
  const recentModelCandidate = !manualProvider && recentAvailable && requestedProvider !== defaultProvider
    ? recentAvailable.model : undefined;
  const recentModel = useMemo(
    () => (recentModelCandidate
      ? {
          providerID: recentModelCandidate.providerID,
          modelID: recentModelCandidate.modelID,
          variant: recentModelCandidate.variant ?? "",
        }
      : undefined),
    [
      recentModelCandidate?.providerID,
      recentModelCandidate?.modelID,
      recentModelCandidate?.variant,
    ],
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

  return {
    provider: activeCatalog?.provider ?? requestedProvider,
    setProvider,
    refreshModels,
    providerOptions,
    providersLoading,
    recent: resolvedRecent,
    models: activeCatalog?.models ?? EMPTY_MODELS,
    modelsLoading: request !== null && activeCatalog === null,
    error: providersError ?? activeCatalog?.error ?? null,
  };
}

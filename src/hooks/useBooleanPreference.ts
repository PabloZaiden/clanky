import { useCallback } from "react";
import { createLogger } from "@pablozaiden/webapp/web";
import { apiRequest } from "../lib/api-client";
import type { BrowserPreference } from "../client-sdk/browser-preferences";
import { isBrowserCollaborationClient } from "../client-sdk/browser-runtime";
import {
  usePreferenceLifecycle,
  type PreferenceErrorContext,
} from "./usePreferenceLifecycle";

export interface BooleanPreferenceResult {
  enabled: boolean;
  loading: boolean;
  error: string | null;
  saving: boolean;
  setEnabled: (enabled: boolean) => Promise<void>;
}

export function useBooleanPreference({
  browserPreference,
  endpoint,
  label,
  logger,
  throwOnError,
}: {
  browserPreference: BrowserPreference<boolean>;
  endpoint: string;
  label: string;
  logger: string;
  throwOnError: boolean;
}): BooleanPreferenceResult {
  const log = createLogger(logger);
  const loadPreference = useCallback(async (signal: AbortSignal): Promise<boolean> => {
    if (isBrowserCollaborationClient()) return browserPreference.read(signal);
    const data = await apiRequest<{ enabled: boolean }>(endpoint, {
      signal,
      action: `Load ${label} preference`,
      fallbackMessage: "Failed to fetch preference",
    });
    return data.enabled;
  }, [browserPreference, endpoint, label]);

  const savePreference = useCallback(async (
    nextEnabled: boolean,
    signal: AbortSignal,
  ): Promise<void> => {
    if (isBrowserCollaborationClient()) {
      browserPreference.write(nextEnabled, signal);
      return;
    }
    await apiRequest(endpoint, {
      signal,
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: nextEnabled }),
      action: `Save ${label} preference`,
      fallbackMessage: "Failed to save preference",
    });
  }, [browserPreference, endpoint, label]);

  const handlePreferenceError = useCallback((context: PreferenceErrorContext<boolean>) => {
    if (context.operation === "load") {
      log.error(`Failed to fetch ${label} preference`, { error: String(context.error) });
      return;
    }
    log.error(`Failed to save ${label} preference`, {
      enabled: context.value,
      error: String(context.error),
    });
  }, [label, log]);

  const preference = usePreferenceLifecycle({
    initialValue: true,
    load: loadPreference,
    save: savePreference,
    onError: handlePreferenceError,
    subscribe: isBrowserCollaborationClient() ? browserPreference.subscribe : undefined,
  });

  const setEnabled = useCallback(async (nextEnabled: boolean) => {
    await preference.saveValue(nextEnabled, { throwOnError });
  }, [preference.saveValue, throwOnError]);

  return {
    enabled: preference.value,
    loading: preference.loading,
    error: preference.error,
    saving: preference.saving,
    setEnabled,
  };
}

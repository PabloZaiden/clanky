/**
 * Inline provider authentication recovery banner shown only when the active
 * provider on an execution host is detected as unauthenticated or when a chat
 * fails with `harness_authentication_required`.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { CodeValue } from "@pablozaiden/webapp/web";
import { serializeExecutionHostRef, type ExecutionHostRef } from "@/shared/execution-host";
import type { ProviderAuthStatus } from "@/shared/provider-auth";
import type { AgentProvider } from "@/shared/settings";
import { getAgentProviderLabel } from "../../constants/agent-providers";
import { getExecutionHostProviderAuthStatus } from "../../lib/provider-auth-api";
import { Button } from "../common";
import { ProviderSignInModal } from "./provider-sign-in-modal";

export interface ProviderAuthBannerProps {
  host: ExecutionHostRef | null;
  hostName?: string;
  providerID?: AgentProvider | null;
  providerIDs?: readonly AgentProvider[];
  /** When true (e.g. after a runtime auth error), show even before status finishes or if status is unknown. */
  forceVisible?: boolean;
  readOnly?: boolean;
  onAuthenticated?: (providerID: AgentProvider) => void;
}

export function ProviderAuthBanner({
  host,
  providerID,
  providerIDs,
  readOnly,
  ...props
}: ProviderAuthBannerProps) {
  const normalizedProviders = useMemo<AgentProvider[]>(() => {
    const unique: AgentProvider[] = [];
    const seen = new Set<AgentProvider>();
    if (providerIDs) {
      for (const id of providerIDs) {
        if (!seen.has(id)) {
          seen.add(id);
          unique.push(id);
        }
      }
    }
    if (providerID && !seen.has(providerID)) {
      seen.add(providerID);
      unique.push(providerID);
    }
    return unique;
  }, [providerID, providerIDs]);

  if (!host || normalizedProviders.length === 0 || readOnly) return null;
  const providersKey = normalizedProviders.join(",");
  return (
    <TargetAuthBanner
      key={`${serializeExecutionHostRef(host)}:${providersKey}`}
      host={host}
      providers={normalizedProviders}
      {...props}
    />
  );
}

function TargetAuthBanner({
  host,
  hostName,
  providers,
  forceVisible = false,
  onAuthenticated,
}: Omit<ProviderAuthBannerProps, "host" | "providerID" | "providerIDs" | "readOnly"> & {
  host: ExecutionHostRef;
  providers: readonly AgentProvider[];
}) {
  const [supported, setSupported] = useState(true);
  const [statuses, setStatuses] = useState<ProviderAuthStatus[]>([]);
  const [activeSignInProvider, setActiveSignInProvider] = useState<AgentProvider | null>(null);
  const [reauthenticatedProviders, setReauthenticatedProviders] = useState<Set<AgentProvider>>(() => new Set());

  useEffect(() => {
    setReauthenticatedProviders(new Set());
  }, [forceVisible]);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await getExecutionHostProviderAuthStatus(host, {
        providers: [...providers],
        signal,
      });
      if (signal?.aborted) return;
      setSupported(response.supported);
      setStatuses(response.providers);
    } catch {
      if (!signal?.aborted) {
        setStatuses([]);
      }
    }
  }, [host, providers]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const visibleEntries = useMemo(() => {
    return providers
      .map((providerID) => {
        const status = statuses.find((entry) => entry.providerID === providerID) ?? null;
        const isUnauthenticated = status?.state === "unauthenticated";
        const shouldShow = isUnauthenticated
          || (forceVisible && providers.length === 1 && !reauthenticatedProviders.has(providerID));
        return shouldShow ? { providerID, status } : null;
      })
      .filter((entry): entry is { providerID: AgentProvider; status: ProviderAuthStatus | null } => entry !== null);
  }, [forceVisible, providers, reauthenticatedProviders, statuses]);

  if (visibleEntries.length === 0) return null;

  const activeSignInStatus = activeSignInProvider
    ? statuses.find((entry) => entry.providerID === activeSignInProvider) ?? null
    : null;

  return (
    <>
      <div className="space-y-2">
        {visibleEntries.map(({ providerID, status }) => {
          const label = getAgentProviderLabel(providerID);
          const canSignIn = Boolean(supported && status?.signInSupported);
          const manualCommand = status?.manualCommand
            ?? (providerID === "claude" ? "claude auth login" : null);
          return (
            <div
              key={providerID}
              role="status"
              className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm dark:border-amber-900/60 dark:bg-amber-950/30"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-amber-900 dark:text-amber-200">
                  {label} requires sign-in{hostName ? ` on ${hostName}` : ""}
                </span>
                <div className="flex shrink-0 items-center gap-2">
                  {canSignIn ? (
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => setActiveSignInProvider(providerID)}
                    >
                      Sign In
                    </Button>
                  ) : manualCommand ? (
                    <CodeValue value={manualCommand} />
                  ) : null}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      <ProviderSignInModal
        host={host}
        hostName={hostName}
        providerStatus={activeSignInStatus}
        onClose={() => setActiveSignInProvider(null)}
        onCompleted={(completedProvider) => {
          setReauthenticatedProviders((current) => {
            const next = new Set(current);
            next.add(completedProvider);
            return next;
          });
          setActiveSignInProvider(null);
          void load();
          onAuthenticated?.(completedProvider);
        }}
      />
    </>
  );
}

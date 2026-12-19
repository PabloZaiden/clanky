/**
 * Execution-host panel showing authentication status for native agent providers
 * and launching official sign-in flows where supported.
 */

import { useCallback, useEffect, useState } from "react";
import {
  CodeValue,
  ErrorState,
  LoadingState,
  Panel,
} from "@pablozaiden/webapp/web";
import { getExecutionHostSourceId, type ExecutionHostDescriptor } from "@/shared/execution-host";
import type {
  ExecutionHostProviderAuthStatusResponse,
  ProviderAuthStatus,
} from "@/shared/provider-auth";
import type { AgentProvider } from "@/shared/settings";
import { getAgentProviderLabel } from "../../constants/agent-providers";
import { getExecutionHostProviderAuthStatus } from "../../lib/provider-auth-api";
import { Badge, Button } from "../common";
import { ProviderSignInModal } from "./provider-sign-in-modal";

export interface ExecutionHostProviderAuthPanelProps {
  host: ExecutionHostDescriptor;
  onAuthenticated?: (providerID: AgentProvider) => void;
}

function accountSummaryText(status: ProviderAuthStatus): string | null {
  const account = status.account;
  if (!account) return null;
  if (account.login && account.host) return `${account.login} (${account.host})`;
  if (account.login) return account.login;
  if (account.email && account.planType) return `${account.email} (${account.planType})`;
  if (account.email) return account.email;
  if (account.authMethod) return account.authMethod;
  return null;
}

function statusBadge(status: ProviderAuthStatus) {
  switch (status.state) {
    case "authenticated":
      return (
        <Badge variant="success">
          {status.providerID === "opencode" && !status.account ? "Ready" : "Signed in"}
        </Badge>
      );
    case "unauthenticated":
      return <Badge variant="warning">Sign-in required</Badge>;
    case "unavailable":
      return <Badge variant="default">Not installed</Badge>;
    case "unknown":
      return <Badge variant="error">Status unavailable</Badge>;
  }
}

export function ExecutionHostProviderAuthPanel({
  host,
  onAuthenticated,
}: ExecutionHostProviderAuthPanelProps) {
  const [data, setData] = useState<ExecutionHostProviderAuthStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [signInTarget, setSignInTarget] = useState<ProviderAuthStatus | null>(null);

  const hostSourceId = getExecutionHostSourceId(host.ref);
  const loadStatus = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const response = await getExecutionHostProviderAuthStatus(host.ref, { signal });
      if (!signal?.aborted) {
        setData(response);
      }
    } catch (failure) {
      if (failure instanceof DOMException && failure.name === "AbortError") return;
      if (!signal?.aborted) {
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    } finally {
      if (!signal?.aborted) {
        setLoading(false);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host.ref.kind, hostSourceId]);

  useEffect(() => {
    const controller = new AbortController();
    void loadStatus(controller.signal);
    return () => controller.abort();
  }, [loadStatus]);

  return (
    <>
      <Panel
        title="Provider authentication"
        actions={(
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={loading}
            onClick={() => void loadStatus()}
          >
            Refresh
          </Button>
        )}
      >
        {loading && !data ? <LoadingState title="Checking providers" /> : null}
        {error ? <ErrorState description={error} /> : null}
        {data && !data.supported ? (
          <div className="text-sm text-gray-500 dark:text-gray-400">
            Update this worker to check and sign in to providers.
          </div>
        ) : null}
        {data && data.supported ? (
          <div className="divide-y divide-gray-200 dark:divide-neutral-800">
            {data.providers.map((status) => {
              const summary = accountSummaryText(status);
              return (
                <div
                  key={status.providerID}
                  className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
                >
                  <div className="min-w-[180px] flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium">
                        {getAgentProviderLabel(status.providerID)}
                      </span>
                      {statusBadge(status)}
                    </div>
                    {summary ? (
                      <div className="truncate text-xs text-gray-500 dark:text-gray-400">
                        {summary}
                      </div>
                    ) : null}
                    {status.state === "unknown" && status.error ? (
                      <div className="truncate text-xs text-red-600 dark:text-red-400">
                        {status.error}
                      </div>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {status.installed && status.signInSupported ? (
                      <Button
                        type="button"
                        size="sm"
                        variant={status.state === "unauthenticated" ? "primary" : "ghost"}
                        onClick={() => setSignInTarget(status)}
                      >
                        {status.state === "authenticated"
                          ? (status.providerID === "opencode" ? "Manage" : "Re-authenticate")
                          : "Sign In"}
                      </Button>
                    ) : null}
                    {status.installed && !status.signInSupported && status.state === "unauthenticated" && status.manualCommand ? (
                      <CodeValue value={status.manualCommand} />
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}
      </Panel>

      <ProviderSignInModal
        host={host.ref}
        hostName={host.name}
        providerStatus={signInTarget}
        onClose={() => setSignInTarget(null)}
        onCompleted={(providerID) => {
          void loadStatus();
          onAuthenticated?.(providerID);
        }}
      />
    </>
  );
}

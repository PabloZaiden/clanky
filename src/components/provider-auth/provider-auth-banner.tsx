/**
 * Inline provider authentication recovery banner shown only when the active
 * provider on an execution host is detected as unauthenticated or when a chat
 * fails with `harness_authentication_required`.
 */

import { useCallback, useEffect, useState } from "react";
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
  providerID: AgentProvider | null;
  /** When true (e.g. after a runtime auth error), show even before status finishes or if status is unknown. */
  forceVisible?: boolean;
  readOnly?: boolean;
  onAuthenticated?: () => void;
}

export function ProviderAuthBanner({ host, providerID, readOnly, ...props }: ProviderAuthBannerProps) {
  if (!host || !providerID || readOnly) return null;
  return (
    <TargetAuthBanner
      key={`${serializeExecutionHostRef(host)}:${providerID}`}
      host={host}
      providerID={providerID}
      {...props}
    />
  );
}

function TargetAuthBanner({
  host,
  hostName,
  providerID,
  forceVisible = false,
  onAuthenticated,
}: ProviderAuthBannerProps & { host: ExecutionHostRef; providerID: AgentProvider }) {
  const [supported, setSupported] = useState(true);
  const [status, setStatus] = useState<ProviderAuthStatus | null>(null);
  const [signInOpen, setSignInOpen] = useState(false);
  const [reauthenticated, setReauthenticated] = useState(false);

  useEffect(() => {
    setReauthenticated(false);
  }, [forceVisible]);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await getExecutionHostProviderAuthStatus(host, {
        providers: [providerID],
        signal,
      });
      if (signal?.aborted) return;
      setSupported(response.supported);
      setStatus(response.providers.find((entry) => entry.providerID === providerID) ?? null);
    } catch {
      if (!signal?.aborted) {
        setStatus(null);
      }
    }
  }, [host, providerID]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const isUnauthenticated = status?.state === "unauthenticated";
  const shouldShow = isUnauthenticated || (forceVisible && !reauthenticated);
  if (!shouldShow) return null;

  const label = getAgentProviderLabel(providerID);
  const canSignIn = Boolean(supported && status?.signInSupported);
  const manualCommand = status?.manualCommand
    ?? (providerID === "claude" ? "claude auth login" : null);

  return (
    <>
      <div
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
                onClick={() => setSignInOpen(true)}
              >
                Sign In
              </Button>
            ) : manualCommand ? (
              <CodeValue value={manualCommand} />
            ) : null}
          </div>
        </div>
      </div>

      <ProviderSignInModal
        host={host}
        hostName={hostName}
        providerStatus={signInOpen ? status : null}
        onClose={() => setSignInOpen(false)}
        onCompleted={() => {
          setSignInOpen(false);
          setReauthenticated(true);
          void load();
          onAuthenticated?.();
        }}
      />
    </>
  );
}

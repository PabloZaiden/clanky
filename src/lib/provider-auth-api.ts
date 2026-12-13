/**
 * Client API helpers for execution-host provider authentication checks
 * and official interactive sign-in sessions.
 */

import {
  getExecutionHostSourceId,
  type ExecutionHostRef,
} from "@/shared/execution-host";
import type {
  ExecutionHostProviderAuthStatusResponse,
  ProviderAuthSessionSnapshot,
  StartProviderAuthSessionRequest,
  SubmitProviderAuthSessionInputRequest,
} from "@/shared/provider-auth";
import type { AgentProvider } from "@/shared/settings";
import { apiRequest } from "./api-client";

function basePath(host: ExecutionHostRef): string {
  const id = getExecutionHostSourceId(host);
  return `/api/execution-hosts/${encodeURIComponent(host.kind)}/${encodeURIComponent(id)}/provider-auth`;
}

function sessionPath(host: ExecutionHostRef, sessionId: string): string {
  return `${basePath(host)}/sessions/${encodeURIComponent(sessionId)}`;
}

export async function getExecutionHostProviderAuthStatus(
  host: ExecutionHostRef,
  options: { providers?: AgentProvider[]; signal?: AbortSignal } = {},
): Promise<ExecutionHostProviderAuthStatusResponse> {
  const params = new URLSearchParams();
  if (options.providers && options.providers.length > 0) {
    params.set("providers", options.providers.join(","));
  }
  const suffix = params.size > 0 ? `?${params.toString()}` : "";
  return await apiRequest<ExecutionHostProviderAuthStatusResponse>(
    `${basePath(host)}${suffix}`,
    {
      signal: options.signal,
      action: "Check provider authentication status",
      fallbackMessage: "Failed to check provider authentication status.",
    },
  );
}

export async function startProviderAuthSession(
  host: ExecutionHostRef,
  request: StartProviderAuthSessionRequest,
  signal?: AbortSignal,
): Promise<ProviderAuthSessionSnapshot> {
  return await apiRequest<ProviderAuthSessionSnapshot>(
    `${basePath(host)}/sessions`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
      signal,
      action: "Start provider sign-in",
      fallbackMessage: "Failed to start provider sign-in.",
    },
  );
}

export async function pollProviderAuthSession(
  host: ExecutionHostRef,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ProviderAuthSessionSnapshot> {
  return await apiRequest<ProviderAuthSessionSnapshot>(
    sessionPath(host, sessionId),
    {
      signal,
      action: "Poll provider sign-in",
      fallbackMessage: "Failed to check provider sign-in status.",
    },
  );
}

export async function submitProviderAuthSessionInput(
  host: ExecutionHostRef,
  sessionId: string,
  input: SubmitProviderAuthSessionInputRequest,
  signal?: AbortSignal,
): Promise<ProviderAuthSessionSnapshot> {
  return await apiRequest<ProviderAuthSessionSnapshot>(
    `${sessionPath(host, sessionId)}/input`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
      signal,
      action: "Submit provider sign-in input",
      fallbackMessage: "Failed to submit provider sign-in input.",
    },
  );
}

export async function cancelProviderAuthSession(
  host: ExecutionHostRef,
  sessionId: string,
): Promise<void> {
  await apiRequest<{ cancelled: true }>(
    sessionPath(host, sessionId),
    {
      method: "DELETE",
      action: "Cancel provider sign-in",
      fallbackMessage: "Failed to cancel provider sign-in.",
    },
  );
}

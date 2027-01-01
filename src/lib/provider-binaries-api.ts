/**
 * Client API helpers for checking and updating native provider CLI binaries
 * on workspaces and execution hosts.
 */

import {
  getExecutionHostSourceId,
  type ExecutionHostRef,
} from "@/shared/execution-host";
import type {
  ProviderBinariesStatusResponse,
  UpdateProviderBinaryResponse,
} from "@/shared/provider-binaries";
import type { HarnessAdapter } from "@/shared/settings";
import { apiRequest } from "./api-client";

function workspaceBasePath(workspaceId: string): string {
  return `/api/workspaces/${encodeURIComponent(workspaceId)}/provider-binaries`;
}

function hostBasePath(host: ExecutionHostRef): string {
  const id = getExecutionHostSourceId(host);
  return `/api/execution-hosts/${encodeURIComponent(host.kind)}/${encodeURIComponent(id)}/provider-binaries`;
}

export async function getWorkspaceProviderBinariesStatus(
  workspaceId: string,
  options: { refresh?: boolean; signal?: AbortSignal } = {},
): Promise<ProviderBinariesStatusResponse> {
  const suffix = options.refresh ? "?refresh=true" : "";
  return await apiRequest<ProviderBinariesStatusResponse>(
    `${workspaceBasePath(workspaceId)}${suffix}`,
    {
      signal: options.signal,
      action: "Check provider binaries",
      fallbackMessage: "Failed to check provider binaries.",
    },
  );
}

export async function updateWorkspaceProviderBinary(
  workspaceId: string,
  adapter: HarnessAdapter,
  signal?: AbortSignal,
): Promise<UpdateProviderBinaryResponse> {
  return await apiRequest<UpdateProviderBinaryResponse>(
    `${workspaceBasePath(workspaceId)}/update`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ adapter }),
      signal,
      action: "Update provider binary",
      fallbackMessage: "Failed to update provider binary.",
    },
  );
}

export async function getExecutionHostProviderBinariesStatus(
  host: ExecutionHostRef,
  options: { refresh?: boolean; signal?: AbortSignal } = {},
): Promise<ProviderBinariesStatusResponse> {
  const suffix = options.refresh ? "?refresh=true" : "";
  return await apiRequest<ProviderBinariesStatusResponse>(
    `${hostBasePath(host)}${suffix}`,
    {
      signal: options.signal,
      action: "Check provider binaries",
      fallbackMessage: "Failed to check provider binaries.",
    },
  );
}

export async function updateExecutionHostProviderBinary(
  host: ExecutionHostRef,
  adapter: HarnessAdapter,
  signal?: AbortSignal,
): Promise<UpdateProviderBinaryResponse> {
  return await apiRequest<UpdateProviderBinaryResponse>(
    `${hostBasePath(host)}/update`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ adapter }),
      signal,
      action: "Update provider binary",
      fallbackMessage: "Failed to update provider binary.",
    },
  );
}

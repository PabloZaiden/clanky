/**
 * Transport-neutral contracts for checking and updating native provider CLI
 * binaries on local and Mesh execution hosts.
 */

import type { AgentProvider, HarnessAdapter } from "./settings";

export const PROVIDER_BINARY_UPDATE_STATUSES = [
  "up_to_date",
  "update_available",
  "not_installed",
  "unknown",
] as const;
export type ProviderBinaryUpdateStatus =
  typeof PROVIDER_BINARY_UPDATE_STATUSES[number];

export interface ProviderBinaryStatus {
  adapter: HarnessAdapter;
  provider: AgentProvider;
  installed: boolean;
  installedVersion: string | null;
  latestVersion: string | null;
  latestVersionError?: string | null;
  status: ProviderBinaryUpdateStatus;
  executablePath: string | null;
  updateCommand: string | null;
  canUpdate: boolean;
  updateUnavailableReason?: string | null;
  checkedAt: string;
  error?: string | null;
}

export interface ProviderBinariesStatusResponse {
  checkedAt: string;
  binaries: ProviderBinaryStatus[];
}

export interface UpdateProviderBinaryRequest {
  adapter: HarnessAdapter;
}

export interface UpdateProviderBinaryResponse {
  binary: ProviderBinaryStatus;
  previousVersion: string | null;
  updated: boolean;
  command: string;
  exitCode: number;
  output?: string | null;
}

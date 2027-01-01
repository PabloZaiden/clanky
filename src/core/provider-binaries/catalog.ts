/**
 * Pure metadata, version parsing, semver comparison, and native update
 * command resolution for supported agent provider CLI binaries.
 */

import { posix as pathPosix } from "node:path";
import type { ProviderBinaryUpdateStatus } from "@/shared/provider-binaries";
import type { HarnessAdapter } from "@/shared/settings";
import { NATIVE_RUNTIME_PACKAGES } from "../provisioning/worker-assets";

export interface ProviderBinarySpec {
  readonly adapter: HarnessAdapter;
  readonly executables: readonly string[];
  readonly npmPackage: string;
  readonly nativeUpdateArgs: readonly string[];
}

export const PROVIDER_BINARY_SPECS: Readonly<Record<HarnessAdapter, ProviderBinarySpec>> = {
  copilot: {
    adapter: "copilot",
    executables: ["copilot"],
    npmPackage: NATIVE_RUNTIME_PACKAGES.copilot.package,
    nativeUpdateArgs: ["update"],
  },
  codex: {
    adapter: "codex",
    executables: ["codex"],
    npmPackage: NATIVE_RUNTIME_PACKAGES.codex.package,
    nativeUpdateArgs: ["update"],
  },
  opencode2: {
    adapter: "opencode2",
    executables: ["opencode2", "opencode"],
    npmPackage: NATIVE_RUNTIME_PACKAGES.opencode2.package,
    nativeUpdateArgs: ["upgrade"],
  },
  claude: {
    adapter: "claude",
    executables: ["claude"],
    npmPackage: NATIVE_RUNTIME_PACKAGES.claude.package,
    nativeUpdateArgs: ["update"],
  },
};

export interface WorkerBinaryProbeResult {
  adapter: HarnessAdapter;
  installed: boolean;
  executablePath: string | null;
  versionOutput: string | null;
  versionExitCode: number | null;
  error?: string | null;
}

export interface ProviderBinaryNativeUpdatePlan {
  executablePath: string;
  args: readonly string[];
  displayCommand: string;
}

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B\[[0-9;]*[A-Za-z]/g;
const SEMVER_RE = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\b/;

export function parseProviderBinaryVersion(output: string | null | undefined): string | null {
  if (!output) return null;
  const cleaned = output.replace(ANSI_ESCAPE_RE, "").trim();
  if (!cleaned) return null;
  const match = SEMVER_RE.exec(cleaned);
  return match?.[1] ?? null;
}

export function compareProviderBinaryStatus(
  installed: boolean,
  installedVersion: string | null,
  latestVersion: string | null,
): ProviderBinaryUpdateStatus {
  if (!installed) return "not_installed";
  if (!installedVersion || !latestVersion) return "unknown";
  try {
    return Bun.semver.order(installedVersion, latestVersion) < 0
      ? "update_available"
      : "up_to_date";
  } catch {
    return "unknown";
  }
}

export function buildNativeProviderUpdatePlan(
  adapter: HarnessAdapter,
  probe: Pick<WorkerBinaryProbeResult, "installed" | "executablePath">,
): ProviderBinaryNativeUpdatePlan | null {
  if (!probe.installed || !probe.executablePath) {
    return null;
  }
  const spec = PROVIDER_BINARY_SPECS[adapter];
  const executableBase = pathPosix.basename(probe.executablePath);
  const displayCommand = [executableBase, ...spec.nativeUpdateArgs].join(" ");
  return {
    executablePath: probe.executablePath,
    args: spec.nativeUpdateArgs,
    displayCommand,
  };
}

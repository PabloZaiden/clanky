/**
 * Pure metadata, version parsing, semver comparison, and update command
 * resolution (native CLI vs. Clanky-managed npm prefix) for supported agent
 * provider CLI binaries.
 */

import { posix as pathPosix } from "node:path";
import type { ProviderBinaryUpdateStatus } from "@/shared/provider-binaries";
import type { HarnessAdapter } from "@/shared/settings";
import { NATIVE_RUNTIME_PACKAGES } from "../provisioning/worker-assets";

export interface ProviderBinarySpec {
  readonly adapter: HarnessAdapter;
  readonly executables: readonly string[];
  readonly managedExecutable: string;
  readonly npmPackage: string;
  readonly nativeUpdateArgs: readonly string[];
}

export const PROVIDER_BINARY_SPECS: Readonly<Record<HarnessAdapter, ProviderBinarySpec>> = {
  copilot: {
    adapter: "copilot",
    executables: ["copilot"],
    managedExecutable: NATIVE_RUNTIME_PACKAGES.copilot.executable,
    npmPackage: NATIVE_RUNTIME_PACKAGES.copilot.package,
    nativeUpdateArgs: ["update"],
  },
  codex: {
    adapter: "codex",
    executables: ["codex"],
    managedExecutable: NATIVE_RUNTIME_PACKAGES.codex.executable,
    npmPackage: NATIVE_RUNTIME_PACKAGES.codex.package,
    nativeUpdateArgs: ["update"],
  },
  opencode2: {
    adapter: "opencode2",
    executables: ["opencode2", "opencode"],
    managedExecutable: NATIVE_RUNTIME_PACKAGES.opencode2.executable,
    npmPackage: NATIVE_RUNTIME_PACKAGES.opencode2.package,
    nativeUpdateArgs: ["upgrade"],
  },
  claude: {
    adapter: "claude",
    executables: ["claude"],
    managedExecutable: NATIVE_RUNTIME_PACKAGES.claude.executable,
    npmPackage: NATIVE_RUNTIME_PACKAGES.claude.package,
    nativeUpdateArgs: ["update"],
  },
  grok: {
    adapter: "grok",
    executables: ["grok"],
    managedExecutable: NATIVE_RUNTIME_PACKAGES.grok.executable,
    npmPackage: NATIVE_RUNTIME_PACKAGES.grok.package,
    nativeUpdateArgs: ["update"],
  },
};

export interface WorkerBinaryProbeResult {
  adapter: HarnessAdapter;
  installed: boolean;
  executablePath: string | null;
  realExecutablePath?: string | null;
  versionOutput: string | null;
  versionExitCode: number | null;
  error?: string | null;
}

export type ProviderBinaryUpdatePlan =
  | {
      kind: "native";
      executablePath: string;
      args: readonly string[];
      displayCommand: string;
    }
  | {
      kind: "managed-npm";
      prefixDir: string;
      npmPackage: string;
      executableName: string;
      displayCommand: string;
    };

// Clanky managed workers install provider CLIs into
// `<root>/runtime/<adapter>-<platform>/node_modules/.bin/<executable>`.
const CLANKY_MANAGED_RUNTIME_RE = /^(.*\/runtime\/([a-z0-9]+)-[^/]+)\/node_modules\//;

export function resolveManagedRuntimePrefix(
  adapter: HarnessAdapter,
  probe: Pick<WorkerBinaryProbeResult, "executablePath" | "realExecutablePath">,
): string | null {
  const target = probe.realExecutablePath ?? probe.executablePath;
  if (typeof target !== "string") {
    return null;
  }
  const match = CLANKY_MANAGED_RUNTIME_RE.exec(target);
  if (!match || match[2] !== adapter) {
    return null;
  }
  return match[1]!;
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

export function buildProviderUpdatePlan(
  adapter: HarnessAdapter,
  probe: Pick<WorkerBinaryProbeResult, "installed" | "executablePath" | "realExecutablePath">,
): ProviderBinaryUpdatePlan | null {
  if (!probe.installed || !probe.executablePath) {
    return null;
  }
  const spec = PROVIDER_BINARY_SPECS[adapter];
  const managedPrefix = resolveManagedRuntimePrefix(adapter, probe);
  if (managedPrefix) {
    return {
      kind: "managed-npm",
      prefixDir: managedPrefix,
      npmPackage: spec.npmPackage,
      executableName: spec.managedExecutable,
      displayCommand: `npm install ${spec.npmPackage}@latest`,
    };
  }
  const executableBase = pathPosix.basename(probe.executablePath);
  const displayCommand = [executableBase, ...spec.nativeUpdateArgs].join(" ");
  return {
    kind: "native",
    executablePath: probe.executablePath,
    args: spec.nativeUpdateArgs,
    displayCommand,
  };
}

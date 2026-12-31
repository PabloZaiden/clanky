/**
 * Publishes durable worker assets through the selected host, with rollback.
 */

import { posix as pathPosix } from "node:path";
import {
  getWorkspaceAgents,
  isAgentSettings,
  normalizeServerSettings,
  type AgentSettings,
  type ServerSettings,
} from "@/shared/settings";
import type { WorkerReleaseChannel } from "@/shared/worker-update";
import { DomainError } from "../../domain/domain-error";
import type { CommandExecutor } from "../command-executor";
import { parseWorkerChannel } from "../worker-channel";
import { buildRuntimeInstaller, buildWorkerLauncher, shellQuote, type AutomaticWorkerChannel, type WorkerPaths } from "./worker-assets";
import { buildWorkerSupervisor } from "./worker-supervisor";

export interface WorkerRuntimeManifest extends AgentSettings {
  agents?: AgentSettings[];
}

export function buildWorkerRuntimeManifest(
  runtime: AgentSettings | ServerSettings,
): WorkerRuntimeManifest {
  const settings = "agent" in runtime
    ? normalizeServerSettings(runtime)
    : { agent: runtime };
  const agents = getWorkspaceAgents(settings);
  if (agents.length <= 1) {
    return {
      adapter: settings.agent.adapter,
      provider: settings.agent.provider,
    };
  }
  return {
    adapter: settings.agent.adapter,
    provider: settings.agent.provider,
    agents,
  };
}

export function parseWorkerRuntimeManifest(value: unknown): WorkerRuntimeManifest | null {
  if (!isAgentSettings(value)) return null;
  const record = value as unknown as Record<string, unknown>;
  const defaultAgent: AgentSettings = {
    adapter: value.adapter,
    provider: value.provider,
  };
  if (record["agents"] === undefined) {
    return defaultAgent;
  }
  if (!Array.isArray(record["agents"]) || record["agents"].length === 0) {
    return null;
  }
  const agents: AgentSettings[] = [];
  const seen = new Set<string>();
  for (const entry of record["agents"]) {
    if (!isAgentSettings(entry)) return null;
    if (seen.has(entry.adapter)) continue;
    seen.add(entry.adapter);
    agents.push({ adapter: entry.adapter, provider: entry.provider });
  }
  return buildWorkerRuntimeManifest({ agent: defaultAgent, agents });
}

const launcherChannelAssignment = /^\s*(?:export\s+)?CLANKY_RELEASE_CHANNEL\s*=\s*(?:(['"])(stable|latest|prerelease)\1|(stable|latest|prerelease))\s*(?:#.*)?$/m;

export function getExistingLauncherChannel(
  launcher: string | null | undefined,
): AutomaticWorkerChannel | undefined {
  const assignment = launcher?.match(launcherChannelAssignment);
  const channel = assignment?.[2] ?? assignment?.[3];
  if (channel === "prerelease" || channel === "stable" || channel === "latest") return channel;
  return undefined;
}

export function withWorkerLauncherChannel(launcher: string, channel: AutomaticWorkerChannel): string {
  if (!getExistingLauncherChannel(launcher)) {
    throw new DomainError("workspace_runtime_assets_failed", "Cannot determine the staged worker launcher's channel.");
  }
  return launcher.replace(launcherChannelAssignment, `CLANKY_RELEASE_CHANNEL=${shellQuote(channel)}`);
}

export async function prepareWorkerRuntimeAssets(
  executor: CommandExecutor,
  {
    paths,
    runtime,
    install = false,
    releaseChannel,
    installedChannel,
  }: {
    paths: WorkerPaths;
    runtime: AgentSettings | ServerSettings;
    install?: boolean;
    releaseChannel?: AutomaticWorkerChannel;
    installedChannel?: WorkerReleaseChannel;
  },
): Promise<{ rollback: () => Promise<void> }> {
  const manifest = buildWorkerRuntimeManifest(runtime);
  const assetPaths = [
    pathPosix.join(paths.hostRoot, "install-runtime.sh"),
    pathPosix.join(paths.hostRoot, "runtime.json"),
    pathPosix.join(paths.hostRoot, "launcher.sh"),
    pathPosix.join(paths.hostRoot, "supervisor.sh"),
    paths.hostChannel,
    paths.hostInstalledChannel,
  ] as const;
  const suffix = `.pending-${crypto.randomUUID()}`;
  const previous = await Promise.all(assetPaths.map(async (assetPath) => {
    if (!await executor.fileExists(assetPath)) return null;
    const content = await executor.readFile(assetPath);
    if (content === null) throw new DomainError("workspace_runtime_assets_failed", "Cannot read the previous workspace runtime configuration.");
    return content;
  }));
  const effectiveChannel = releaseChannel
    ?? (previous[4] === null ? undefined : parseWorkerChannel(previous[4]!))
    ?? getExistingLauncherChannel(previous[2])
    ?? "stable";
  const assets = [
    { path: assetPaths[0], content: buildRuntimeInstaller() },
    { path: assetPaths[1], content: JSON.stringify(manifest) },
    {
      path: assetPaths[2],
      content: buildWorkerLauncher(paths, effectiveChannel),
    },
    { path: assetPaths[3], content: buildWorkerSupervisor(paths) },
    ...(effectiveChannel === "prerelease"
      ? []
      : [{ path: assetPaths[4], content: `${effectiveChannel}\n` }]),
    ...(installedChannel === effectiveChannel
      ? [{ path: assetPaths[5], content: `${installedChannel}\n` }]
      : []),
  ];
  const rollback = async (): Promise<void> => {
    const errors: unknown[] = [];
    for (let index = 0; index < assets.length; index++) {
      const asset = assets[index]!;
      try {
        const original = previous[index];
        if (original === null) {
          if (await executor.fileExists(asset.path) && !await executor.deletePath(asset.path, { kind: "file", recursive: false })) {
            throw new Error("Failed to remove new runtime assets");
          }
        } else {
          await atomicWrite(executor, { path: asset.path, content: original!, suffix });
        }
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, "Workspace runtime asset rollback failed.");
  };
  let published = false;
  let operationError: unknown;
  let hasOperationError = false;
  let cleanupError: unknown;
  try {
    for (const asset of assets) {
      if (!await executor.writeFile(`${asset.path}${suffix}`, asset.content)) {
        throw new DomainError("workspace_runtime_assets_failed", "Cannot stage workspace runtime assets.");
      }
    }
    if (install) {
      const result = await executor.exec("sh", [`${assets[0]!.path}${suffix}`, `${assets[1]!.path}${suffix}`], {
        timeout: 300_000, longRunning: true, logFailures: false,
      });
      if (!result.success) {
        throw new DomainError("workspace_runtime_install_failed", "The selected workspace runtime could not be installed.", {
          details: { adapter: manifest.adapter, diagnostic: result.stderr.trim().slice(-4000) },
        });
      }
    }
    for (const asset of assets) {
      published = true;
      const moved = await executor.movePath(`${asset.path}${suffix}`, asset.path, { overwrite: true });
      if (!moved.success) throw new DomainError("workspace_runtime_assets_failed", "Cannot publish workspace runtime assets.");
    }
  } catch (error) {
    operationError = error;
    hasOperationError = true;
    if (published) {
      try { await rollback(); }
      catch (rollbackError) {
        operationError = new DomainError("workspace_runtime_rollback_failed", "Workspace runtime publication and rollback failed.", {
          cause: new AggregateError([error, rollbackError]),
        });
      }
    }
  } finally {
    const results = await Promise.allSettled(assets.map(async (asset) => {
      const staged = `${asset.path}${suffix}`;
      if (await executor.fileExists(staged) && !await executor.deletePath(staged, { kind: "file", recursive: false })) {
        throw new Error("Cannot remove a staged workspace runtime asset");
      }
    }));
    const errors: unknown[] = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (errors.length) {
      cleanupError = new DomainError("workspace_runtime_assets_failed", "Cannot clean up staged workspace runtime assets.", {
        cause: new AggregateError(operationError === undefined ? errors : [operationError, ...errors]),
      });
    }
  }
  if (cleanupError !== undefined) throw cleanupError;
  if (hasOperationError) throw operationError;
  return { rollback };
}

async function atomicWrite(executor: CommandExecutor, { path, content, suffix }: { path: string; content: string; suffix: string }): Promise<void> {
  if (!await executor.writeFile(`${path}${suffix}`, content)) throw new Error("Cannot stage runtime asset rollback");
  const moved = await executor.movePath(`${path}${suffix}`, path, { overwrite: true });
  if (!moved.success) throw new Error("Cannot restore runtime assets");
}

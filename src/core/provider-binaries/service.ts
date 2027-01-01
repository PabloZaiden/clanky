/**
 * Controller-side orchestration for checking provider CLI binary versions
 * and triggering updates on workspace and global execution hosts.
 */

import {
  isPrivateMeshExecutionHostRef,
  serializeExecutionHostRef,
  type ExecutionHostBinding,
  type ExecutionHostRef,
} from "@/shared/execution-host";
import type {
  ProviderBinariesStatusResponse,
  ProviderBinaryStatus,
  UpdateProviderBinaryResponse,
} from "@/shared/provider-binaries";
import {
  createAgentSettings,
  getWorkspaceAgents,
  HARNESS_ADAPTER_IDS,
  type HarnessAdapter,
} from "@/shared/settings";
import type { Workspace } from "@/shared/workspace";
import { requireExecutionOwnerUserId } from "../../context/user-context";
import { DomainError } from "../../domain/domain-error";
import { backendManager } from "../backend-manager";
import { closeCommandExecutor, type CommandExecutor } from "../command-executor";
import { executionHostService } from "../execution-host-service";
import { invalidateModelsForExecutionHost } from "../model-discovery";
import { withWorkspaceRuntimeLock } from "../workspace-execution-lock";
import {
  buildNativeProviderUpdatePlan,
  compareProviderBinaryStatus,
  getNativeProviderUpdateUnsupportedReason,
  parseProviderBinaryVersion,
  PROVIDER_BINARY_SPECS,
  type ProviderBinaryNativeUpdatePlan,
  type WorkerBinaryProbeResult,
} from "./catalog";
import {
  providerBinaryRegistry,
  type LatestVersionLookupResult,
  type ProviderBinaryRegistry,
} from "./registry";
import {
  executeProviderBinaryUpdateOnHost,
  probeProviderBinariesOnHost,
} from "./worker-ops";

export interface ProviderBinaryCheckOptions {
  refresh?: boolean;
  signal?: AbortSignal;
  userId?: string;
}

export interface ProviderBinaryUpdateOptions {
  signal?: AbortSignal;
  userId?: string;
}

export class ProviderBinaryService {
  private readonly activeUpdates = new Set<string>();

  constructor(
    private readonly registry: ProviderBinaryRegistry = providerBinaryRegistry,
  ) {}

  private buildBinaryStatus(
    adapter: HarnessAdapter,
    probe: WorkerBinaryProbeResult,
    plan: ProviderBinaryNativeUpdatePlan | null,
    latest: LatestVersionLookupResult,
    checkedAt: string,
  ): ProviderBinaryStatus {
    const provider = createAgentSettings(adapter).provider;
    const installedVersion = probe.installed
      ? parseProviderBinaryVersion(probe.versionOutput)
      : null;
    const status = compareProviderBinaryStatus(
      probe.installed,
      installedVersion,
      latest.version,
    );
    const error = probe.error
      ?? (probe.installed && !installedVersion && probe.versionExitCode !== 0 && probe.versionExitCode !== null
        ? `Version check exited with code ${probe.versionExitCode}.`
        : null);

    const updateUnavailableReason = plan === null
      ? getNativeProviderUpdateUnsupportedReason(adapter, probe)
      : null;

    return {
      adapter,
      provider,
      installed: probe.installed,
      installedVersion,
      latestVersion: latest.version,
      latestVersionError: latest.error,
      status,
      executablePath: probe.executablePath,
      updateCommand: plan?.displayCommand ?? null,
      canUpdate: plan !== null,
      updateUnavailableReason,
      checkedAt,
      error,
    };
  }

  private async inspectWithExecutor(
    executor: CommandExecutor,
    adapters: readonly HarnessAdapter[],
    options: { refresh?: boolean; signal?: AbortSignal },
  ): Promise<{
    response: ProviderBinariesStatusResponse;
    plans: Map<HarnessAdapter, ProviderBinaryNativeUpdatePlan | null>;
  }> {
    const uniqueAdapters = [...new Set(adapters)];
    const probes = await probeProviderBinariesOnHost(
      executor,
      uniqueAdapters,
      options.signal,
    );
    const plans = new Map<HarnessAdapter, ProviderBinaryNativeUpdatePlan | null>();
    const registryPackages = new Set<string>();
    for (const adapter of uniqueAdapters) {
      const probe = probes.get(adapter)!;
      plans.set(adapter, buildNativeProviderUpdatePlan(adapter, probe));
      registryPackages.add(PROVIDER_BINARY_SPECS[adapter].npmPackage);
    }

    const latestByPackage = new Map<string, LatestVersionLookupResult>();
    await Promise.all(
      [...registryPackages].map(async (packageName) => {
        const result = await this.registry.getLatestVersion(packageName, {
          refresh: options.refresh,
          signal: options.signal,
        });
        latestByPackage.set(packageName, result);
      }),
    );

    const checkedAt = new Date().toISOString();
    const binaries = uniqueAdapters.map((adapter) => {
      const probe = probes.get(adapter)!;
      const plan = plans.get(adapter) ?? null;
      const latest = latestByPackage.get(PROVIDER_BINARY_SPECS[adapter].npmPackage) ?? {
        version: null,
        error: null,
      };
      return this.buildBinaryStatus(adapter, probe, plan, latest, checkedAt);
    });

    return {
      response: { checkedAt, binaries },
      plans,
    };
  }

  private async runUpdateWithExecutor(
    executor: CommandExecutor,
    binding: ExecutionHostBinding,
    adapter: HarnessAdapter,
    signal?: AbortSignal,
  ): Promise<UpdateProviderBinaryResponse> {
    const lockKey = `${serializeExecutionHostRef(binding.host)}:${adapter}`;
    if (this.activeUpdates.has(lockKey)) {
      throw new DomainError(
        "provider_binary_update_in_progress",
        "An update for this provider is already running on this worker.",
      );
    }

    this.activeUpdates.add(lockKey);
    try {
      const before = await this.inspectWithExecutor(executor, [adapter], {
        refresh: true,
        signal,
      });
      const currentBinary = before.response.binaries[0]!;
      const plan = before.plans.get(adapter) ?? null;

      if (!currentBinary.installed) {
        throw new DomainError(
          "provider_binary_not_installed",
          "This provider binary is not installed on the selected execution host.",
        );
      }

      if (!plan) {
        throw new DomainError(
          "provider_binary_update_unsupported",
          currentBinary.updateUnavailableReason
            ?? "Automatic update is not supported for this provider installation.",
        );
      }

      const execution = await executeProviderBinaryUpdateOnHost(
        executor,
        plan,
        signal,
      );

      if (execution.exitCode === 0) {
        invalidateModelsForExecutionHost(
          binding,
          createAgentSettings(adapter).provider,
        );
      }

      const after = await this.inspectWithExecutor(executor, [adapter], {
        refresh: false,
        signal,
      });

      return {
        binary: after.response.binaries[0]!,
        previousVersion: currentBinary.installedVersion,
        updated: execution.exitCode === 0,
        command: plan.displayCommand,
        exitCode: execution.exitCode,
        output: execution.output,
      };
    } finally {
      this.activeUpdates.delete(lockKey);
    }
  }

  async getWorkspaceStatus(
    workspace: Workspace,
    options: ProviderBinaryCheckOptions = {},
  ): Promise<ProviderBinariesStatusResponse> {
    const adapters = getWorkspaceAgents(workspace.serverSettings).map((entry) => entry.adapter);
    const executor = await backendManager.getCommandExecutorAsync(
      workspace.id,
      workspace.directory,
    );
    const { response } = await this.inspectWithExecutor(executor, adapters, {
      refresh: options.refresh,
      signal: options.signal,
    });
    return response;
  }

  async updateWorkspaceBinary(
    workspace: Workspace,
    adapter: HarnessAdapter,
    options: ProviderBinaryUpdateOptions = {},
  ): Promise<UpdateProviderBinaryResponse> {
    const enabledAdapters = getWorkspaceAgents(workspace.serverSettings).map((entry) => entry.adapter);
    if (!enabledAdapters.includes(adapter)) {
      throw new DomainError(
        "provider_binary_not_enabled",
        "This provider is not enabled on the workspace.",
      );
    }

    const execute = async (): Promise<UpdateProviderBinaryResponse> => {
      const executor = await backendManager.getCommandExecutorAsync(
        workspace.id,
        workspace.directory,
      );
      return await this.runUpdateWithExecutor(
        executor,
        workspace.executionHostBinding,
        adapter,
        options.signal,
      );
    };

    if (isPrivateMeshExecutionHostRef(workspace.executionHostBinding.host)) {
      return await withWorkspaceRuntimeLock(workspace.id, execute);
    }
    return await execute();
  }

  async getExecutionHostStatus(
    ref: ExecutionHostRef,
    options: ProviderBinaryCheckOptions = {},
  ): Promise<ProviderBinariesStatusResponse> {
    const userId = options.userId ?? requireExecutionOwnerUserId();
    await executionHostService.requireCapability(ref, "commandExecution", "global", userId);
    const executor = await executionHostService.getCommandExecutorForRef(ref, {
      operationId: `provider-binaries-status:${serializeExecutionHostRef(ref)}`,
      directory: ".",
      localUserId: userId,
    });
    try {
      const { response } = await this.inspectWithExecutor(executor, HARNESS_ADAPTER_IDS, {
        refresh: options.refresh,
        signal: options.signal,
      });
      return response;
    } finally {
      closeCommandExecutor(executor);
    }
  }

  async updateExecutionHostBinary(
    ref: ExecutionHostRef,
    adapter: HarnessAdapter,
    options: ProviderBinaryUpdateOptions = {},
  ): Promise<UpdateProviderBinaryResponse> {
    const userId = options.userId ?? requireExecutionOwnerUserId();
    await executionHostService.requireCapability(ref, "commandExecution", "global", userId);
    const binding = await executionHostService.getBinding(ref, "global", userId);
    const executor = await executionHostService.getCommandExecutorForRef(ref, {
      operationId: `provider-binaries-update:${serializeExecutionHostRef(ref)}:${adapter}`,
      directory: ".",
      localUserId: userId,
    });
    try {
      return await this.runUpdateWithExecutor(executor, binding, adapter, options.signal);
    } finally {
      closeCommandExecutor(executor);
    }
  }
}

export const providerBinaryService = new ProviderBinaryService();

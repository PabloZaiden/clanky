/**
 * Resolves transport-neutral execution-host operations to concrete adapters.
 */

import type {
  ExecutionHostBinding,
  ExecutionHostCapabilityId,
  ExecutionHostDescriptor,
  ExecutionHostRef,
} from "@/shared/execution-host";
import {
  createExecutionHostRuntimeSnapshot,
  executionHostRefsEqual,
  getExecutionHostAgentProvider,
  getAgentExecutionHostCapability,
  executionHostReferenceMatches,
  isPrivateMeshExecutionHostRef,
  supportsExecutionHostCapability,
} from "@/shared/execution-host";
import type { AgentProvider } from "@/shared/settings";
import { createLogger } from "@pablozaiden/webapp/server";
import {
  getExecutionHostByRef,
  ensureExecutionHost,
  updateExecutionHostRuntimeSnapshot,
  type PersistedExecutionHost,
} from "../persistence/execution-hosts";
import { ensureLocalMeshNodeIdentity } from "../persistence/mesh-node-identity";
import {
  getWorkerRegistration,
  getWorkerRegistrationExecutionHostRef,
  listActiveWorkerRegistrations,
  listGloballyDiscoverableWorkerRegistrations,
} from "../persistence/mesh";
import {
  listControllerRelayPairings,
  type ControllerRelayPairing,
} from "../persistence/controller-relay-pairing";
import { getMeshWorkerDisplayName, type MeshWorkerRegistration } from "@/shared/mesh";
import { HARNESS_ADAPTER_IDS } from "@/shared/harness-events";
import { meshWorkerRouteVersion } from "./mesh-route-version";
import {
  buildLocalTargetKey,
  buildMeshTargetKey,
} from "../persistence/workspace-target-key";
import { ensureLocalInstallationId } from "../persistence/installation-identity";
import {
  closeCommandExecutor,
  type CommandExecutor,
} from "./command-executor";
import { isRemoteOnlyMode } from "./config";
import { DomainError } from "../domain/domain-error";
import { MeshCommandExecutor } from "./mesh-command-executor";
import { CommandExecutorImpl } from "./remote-command-executor";
import { requireExecutionOwnerUserId } from "../context/user-context";
import {
  executionPathStyleForPlatform,
  resolveExecutionPathUnscoped,
} from "./execution-path";
import { AGENT_PROVIDER_IDS } from "../constants/agent-providers";
import { meshHealthService } from "./mesh-health-service";
import { sshKeyAccessService } from "./ssh-key-access-service";
import type { SshKeyAccessTarget } from "@/shared/ssh-key-access";

const log = createLogger("core:execution-host-service");

export type ExecutionHostScope = "all" | "global" | "private";

export interface ListExecutionHostsOptions {
  userId?: string;
  /**
   * Append one explicitly authorized private Mesh host when listing `"global"`
   * targets (for example, the current workspace's own dedicated worker).
   */
  additionalPrivateHost?: ExecutionHostRef;
}

export interface ExecutionHostCommandContext {
  directory: string;
  provider?: AgentProvider;
  operationId: string;
  localUserId?: string;
  sshKeyTarget?: SshKeyAccessTarget;
}

function assertCurrentBinding(
  binding: ExecutionHostBinding,
  persisted: PersistedExecutionHost | null,
): void {
  if (!persisted || persisted.revokedAt) {
    throw new DomainError(
      "execution_host_unavailable",
      "The selected execution host is unavailable.",
    );
  }
  if (
    persisted.targetKey !== binding.targetKey
    || persisted.revision !== binding.revision
  ) {
    throw new DomainError(
      "execution_host_binding_stale",
      "The selected execution host changed after this operation was configured.",
    );
  }
}

function assertExecutionHostAllowedInCurrentMode(ref: ExecutionHostRef): void {
  if (isRemoteOnlyMode() && ref.kind === "local") {
    throw new DomainError(
      "execution_host_unavailable",
      "The local execution host is disabled in remote-only mode.",
    );
  }
}

function capabilityUnavailableError(
  capability: ExecutionHostCapabilityId,
  requiredVersion: number | undefined,
  actualVersion: number | undefined,
): DomainError {
  return new DomainError(
    "execution_host_capability_unavailable",
    `The selected execution host does not provide the ${capability} capability.`,
    {
      details: {
        capability,
        requiredVersion: requiredVersion ?? 1,
        actualVersion: actualVersion ?? 0,
      },
    },
  );
}

export class ExecutionHostService {
  async validateBinding(
    binding: ExecutionHostBinding,
    userId: string = requireExecutionOwnerUserId(),
  ): Promise<PersistedExecutionHost> {
    assertExecutionHostAllowedInCurrentMode(binding.host);
    const persisted = await getExecutionHostByRef(userId, binding.host);
    assertCurrentBinding(binding, persisted);
    return persisted!;
  }

  async requireBindingCapability(
    binding: ExecutionHostBinding,
    capability: ExecutionHostCapabilityId,
    userId: string = requireExecutionOwnerUserId(),
    minimumVersion?: number,
  ): Promise<PersistedExecutionHost> {
    let persisted = await this.validateBinding(binding, userId);
    const runtime = binding.host.kind === "local"
      ? createExecutionHostRuntimeSnapshot(process.platform, process.arch)
      : null;
    if (runtime) {
      persisted = await updateExecutionHostRuntimeSnapshot(
        userId,
        binding.host,
        runtime,
      ) ?? persisted;
    }
    if (!supportsExecutionHostCapability(
      persisted.runtime.capabilities,
      capability,
      minimumVersion,
    )) {
      throw capabilityUnavailableError(
        capability,
        minimumVersion,
        persisted.runtime.capabilities[capability],
      );
    }
    return persisted;
  }

  async listHosts(
    scope: ExecutionHostScope,
    options: ListExecutionHostsOptions = {},
  ): Promise<ExecutionHostDescriptor[]> {
    const userId = options.userId ?? requireExecutionOwnerUserId();
    const additionalHost = options.additionalPrivateHost;
    const includeGlobal = scope === "all" || scope === "global";
    const includePrivate = scope === "all" || scope === "private";
    const descriptors: ExecutionHostDescriptor[] = [];
    let relayPairingsPromise: Promise<ControllerRelayPairing[]> | null = null;
    const getRelayPairings = (): Promise<ControllerRelayPairing[]> => {
      relayPairingsPromise ??= listControllerRelayPairings();
      return relayPairingsPromise;
    };
    const identity = await ensureLocalMeshNodeIdentity();
    const localRuntime = createExecutionHostRuntimeSnapshot(
      process.platform,
      process.arch,
    );
    if (includeGlobal && !isRemoteOnlyMode() && identity.execution?.acceptRemoteExecution !== false) {
      const localHost = await ensureExecutionHost(
        userId,
        { kind: "local", nodeId: identity.nodeId },
        buildLocalTargetKey(await ensureLocalInstallationId()),
        { runtime: localRuntime },
      );
      descriptors.push({
        ref: localHost.ref,
        targetKey: localHost.targetKey,
        name: identity.execution?.name || identity.instanceName || "Local",
        endpoint: identity.execution?.endpoint ?? identity.meshEndpoint,
        meshRouteKind: null,
        meshRelayName: null,
        repositoriesBasePath: identity.execution?.repositoriesBasePath ?? null,
        preferredModel: identity.execution?.preferredModel ?? null,
        configurationRevision: identity.execution?.revision ?? 1,
        accessRequirement: { kind: "none" },
        acceptRemoteExecution: true,
        platform: localHost.runtime.platform,
        capabilities: localHost.runtime.capabilities,
        harnessAdapters: [...HARNESS_ADAPTER_IDS],
        revision: localHost.revision,
      });
    }

    if (includeGlobal) {
      for (const worker of await listGloballyDiscoverableWorkerRegistrations(userId)) {
        if (worker.workerNodeId === identity.nodeId || !worker.workerAcceptRemoteExecution) {
          continue;
        }
        descriptors.push(await this.describeMeshWorker(worker, userId, getRelayPairings));
      }
    }

    if (includePrivate) {
      for (const worker of await listActiveWorkerRegistrations(userId)) {
        if (
          worker.registrationScope === "global"
          || worker.workerNodeId === identity.nodeId
          || !worker.workerAcceptRemoteExecution
        ) {
          continue;
        }
        const ref = getWorkerRegistrationExecutionHostRef(worker);
        const persisted = await getExecutionHostByRef(userId, ref);
        if (!persisted || persisted.revokedAt) {
          continue;
        }
        descriptors.push(await this.describeMeshWorker(worker, userId, getRelayPairings, persisted));
      }
    }

    if (
      additionalHost?.kind === "mesh"
      && isPrivateMeshExecutionHostRef(additionalHost)
      && !descriptors.some((entry) => executionHostRefsEqual(entry.ref, additionalHost))
    ) {
      const worker = await getWorkerRegistration(additionalHost.nodeId, userId);
      if (!worker || !executionHostRefsEqual(getWorkerRegistrationExecutionHostRef(worker), additionalHost)) {
        throw new DomainError("execution_host_unavailable", "The workspace worker execution host is unavailable.");
      }
      descriptors.push(await this.describeMeshWorker(worker, userId, getRelayPairings));
    }

    return descriptors;
  }

  private async describeMeshWorker(
    worker: MeshWorkerRegistration,
    userId: string,
    getRelayPairings: () => Promise<ControllerRelayPairing[]>,
    privateHost?: PersistedExecutionHost,
  ): Promise<ExecutionHostDescriptor> {
    const ref = getWorkerRegistrationExecutionHostRef(worker);
    const persisted = privateHost ?? await getExecutionHostByRef(userId, ref);
    if (isPrivateMeshExecutionHostRef(ref) && !persisted) {
      throw new DomainError("execution_host_unavailable", "The workspace worker execution host is unavailable.");
    }
    const host = await ensureExecutionHost(userId, ref, persisted?.targetKey ?? buildMeshTargetKey(worker.workerNodeId), {
      runtime: { platform: worker.workerPlatform, capabilities: worker.workerCapabilities ?? {} },
    });
    const available = !host.revokedAt && worker.grantStatus === "active" && worker.workerAcceptRemoteExecution;
    let harnessAdapters: ExecutionHostDescriptor["harnessAdapters"] = [];
    let harnessAdapterError: ExecutionHostDescriptor["harnessAdapterError"];
    if (available) {
      try {
        await meshWorkerRouteVersion(worker);
        harnessAdapters = HARNESS_ADAPTER_IDS.filter((adapter) => supportsExecutionHostCapability(
          worker.workerCapabilities ?? {},
          getAgentExecutionHostCapability(adapter),
          1,
        ));
      } catch (error) {
        if (!(error instanceof DomainError) || error.code !== "mesh_execution_protocol_mismatch") throw error;
        harnessAdapterError = error.code;
        log.warn("Harness adapter availability could not be verified", { workerNodeId: worker.workerNodeId, code: error.code });
      }
    }
    let meshRelayName: string | null = null;
    if (worker.route.kind === "relay") {
      const relayRoute = worker.route;
      const pairing = (await getRelayPairings()).find(
        (candidate) => candidate.relayUrl === relayRoute.relayUrl
          && candidate.relayFingerprint === relayRoute.relayFingerprint,
      );
      meshRelayName = pairing?.name ?? null;
    }
    return {
      ref: host.ref,
      targetKey: host.targetKey,
      name: getMeshWorkerDisplayName(worker),
      displayName: worker.displayName,
      reportedName: worker.workerInstanceName,
      endpoint: worker.workerEndpoint,
      meshRouteKind: worker.route.kind,
      meshRelayName,
      repositoriesBasePath: worker.workerDirectory,
      preferredModel: null,
      configurationRevision: worker.workerConfigRevision,
      accessRequirement: { kind: "none" },
      acceptRemoteExecution: available,
      platform: host.runtime.platform,
      capabilities: host.runtime.capabilities,
      harnessAdapters,
      ...(harnessAdapterError ? { harnessAdapterError } : {}),
      revision: host.revision,
      ...(isPrivateMeshExecutionHostRef(ref) ? { isPrivate: true } : {}),
    };
  }

  async requireDescriptor(
    ref: ExecutionHostRef,
    scope: ExecutionHostScope,
    userId: string,
  ): Promise<ExecutionHostDescriptor> {
    const descriptor = (await this.listHosts(scope, { userId }))
      .find((candidate) => executionHostRefsEqual(candidate.ref, ref));
    if (!descriptor) {
      throw new DomainError(
        "execution_host_unavailable",
        "The selected execution host is unavailable.",
      );
    }
    return descriptor;
  }

  async requireCapability(
    ref: ExecutionHostRef,
    capability: ExecutionHostCapabilityId,
    scope: ExecutionHostScope,
    userId: string = requireExecutionOwnerUserId(),
    minimumVersion?: number,
  ): Promise<ExecutionHostDescriptor> {
    let descriptor: ExecutionHostDescriptor | undefined = await this.requireDescriptor(ref, scope, userId);

    if (!supportsExecutionHostCapability(descriptor.capabilities, capability, minimumVersion)
      && ref.kind === "mesh") {
      try {
        await meshHealthService.refreshWorker(userId, ref.nodeId);
        descriptor = (await this.listHosts(scope, { userId }))
          .find((candidate) => executionHostRefsEqual(candidate.ref, ref));
      } catch (error) {
        log.warn("Mesh worker capability refresh failed", {
          workerNodeId: ref.nodeId,
          capability,
          error: String(error),
        });
      }
    }

    if (!descriptor || !supportsExecutionHostCapability(
      descriptor.capabilities,
      capability,
      minimumVersion,
    )) {
      throw capabilityUnavailableError(
        capability,
        minimumVersion,
        descriptor?.capabilities[capability],
      );
    }
    return descriptor;
  }

  async resolveReference(
    reference: string,
    scope: ExecutionHostScope,
    userId: string = requireExecutionOwnerUserId(),
  ): Promise<ExecutionHostDescriptor> {
    const normalized = reference.trim();
    if (!normalized) {
      throw new DomainError(
        "execution_host_reference_required",
        "Execution host is required.",
      );
    }
    const matches = (await this.listHosts(scope, { userId })).filter((host) =>
      executionHostReferenceMatches(host, normalized)
    );
    if (matches.length === 0) {
      throw new DomainError(
        "execution_host_not_found",
        "Execution host not found.",
        { details: { reference: normalized } },
      );
    }
    if (matches.length > 1) {
      throw new DomainError(
        "execution_host_name_ambiguous",
        "Execution host name is ambiguous.",
        {
          details: {
            reference: normalized,
            candidates: matches.map((host) => ({
              name: host.name,
              ref: host.ref,
            })),
          },
        },
      );
    }
    return matches[0]!;
  }

  async resolveWorkingDirectory(
    ref: ExecutionHostRef,
    scope: ExecutionHostScope,
    options: {
      userId?: string;
    } = {},
  ): Promise<{ directory: string; configured: boolean }> {
    const userId = options.userId ?? requireExecutionOwnerUserId();
    const descriptor = await this.requireCapability(
      ref,
      "fileOperations",
      scope,
      userId,
    );
    const configuredDirectory = descriptor.repositoriesBasePath?.trim();
    if (configuredDirectory && configuredDirectory !== ".") {
      return {
        directory: configuredDirectory,
        configured: true,
      };
    }
    if (ref.kind === "local") {
      return {
        directory: process.cwd(),
        configured: configuredDirectory === ".",
      };
    }

    const executor = await this.getCommandExecutorForRef(ref, {
      operationId: `working-directory:${descriptor.targetKey}`,
      directory: ".",
      localUserId: userId,
    });
    const result = await (async () => {
      try {
        return await executor.exec("/bin/pwd", [], {
          cwd: ".",
          maxOutputBytes: 16 * 1024,
        });
      } finally {
        closeCommandExecutor(executor);
      }
    })();
    const directory = result.stdout.trim();
    if (!result.success || !directory) {
      throw new DomainError(
        "execution_host_directory_unavailable",
        "The execution host current directory could not be resolved.",
        { details: { stderr: result.stderr.trim(), exitCode: result.exitCode } },
      );
    }
    return { directory, configured: configuredDirectory === "." };
  }

  async assertDirectoryExists(
    binding: ExecutionHostBinding,
    directory: string,
    options?: {
      userId?: string;
    },
  ): Promise<void>;
  async assertDirectoryExists(
    ref: ExecutionHostRef,
    directory: string,
    options: {
      scope: ExecutionHostScope;
      userId?: string;
    },
  ): Promise<void>;
  async assertDirectoryExists(
    target: ExecutionHostRef | ExecutionHostBinding,
    directory: string,
    options: {
      scope?: ExecutionHostScope;
      userId?: string;
    } = {},
  ): Promise<void> {
    const userId = options.userId ?? requireExecutionOwnerUserId();
    let binding: ExecutionHostBinding;
    if ("targetKey" in target) {
      binding = target;
      await this.requireBindingCapability(binding, "fileOperations", userId);
    } else {
      const scope = options.scope;
      if (!scope) {
        throw new Error("Execution host scope is required when checking a directory by ExecutionHostRef.");
      }
      await this.requireCapability(target, "fileOperations", scope, userId);
      binding = await this.getBinding(target, scope, userId);
    }
    const executor = await this.getCommandExecutor(binding, {
      operationId: `validate-directory:${binding.targetKey}`,
      directory: ".",
      localUserId: userId,
    });
    const directoryExists = await (async () => {
      try {
        const executionDirectory = await executor.getExecutionDirectory();
        const absoluteDirectory = resolveExecutionPathUnscoped(executionDirectory, directory);
        return await executor.directoryExists(absoluteDirectory);
      } finally {
        closeCommandExecutor(executor);
      }
    })();
    if (!directoryExists) {
      throw new DomainError(
        "execution_host_directory_invalid",
        "The selected directory does not exist on the execution host.",
      );
    }
  }

  async resolveAgentProvider(
    ref: ExecutionHostRef,
    scope: ExecutionHostScope,
    userId: string = requireExecutionOwnerUserId(),
  ): Promise<AgentProvider> {
    const descriptor = await this.requireDescriptor(ref, scope, userId);
    return getExecutionHostAgentProvider(descriptor);
  }

  async getBinding(
    ref: ExecutionHostRef,
    scope: ExecutionHostScope,
    userId: string = requireExecutionOwnerUserId(),
  ): Promise<ExecutionHostBinding> {
    assertExecutionHostAllowedInCurrentMode(ref);
    const isPrivate = isPrivateMeshExecutionHostRef(ref);
    if (isPrivate && scope === "global") {
      throw new DomainError(
        "execution_host_private",
        "This execution host is private to its workspace.",
      );
    }
    if (!isPrivate && scope === "private") {
      throw new DomainError(
        "execution_host_unavailable",
        "The selected execution host is unavailable.",
      );
    }
    const host = await getExecutionHostByRef(userId, ref);
    if (!host || host.revokedAt) {
      throw new DomainError(
        "execution_host_unavailable",
        "The selected execution host is unavailable.",
      );
    }
    return {
      host: host.ref,
      targetKey: host.targetKey,
      revision: host.revision,
    };
  }

  async discoverAgentProviders(
    ref: ExecutionHostRef,
    scope: ExecutionHostScope,
    context: ExecutionHostCommandContext,
  ): Promise<Array<{ providerID: AgentProvider; available: boolean }>> {
    const userId = context.localUserId ?? requireExecutionOwnerUserId();
    await this.requireCapability(ref, "commandExecution", scope, userId, 1);
    const binding = await this.getBinding(ref, scope, userId);
    const executor = await this.getCommandExecutor(binding, {
      ...context,
      localUserId: userId,
    });
    try {
      return await Promise.all(
        AGENT_PROVIDER_IDS.map(async (providerID) => ({
          providerID,
          available: await executor.isAgentProviderAvailable(providerID),
        })),
      );
    } finally {
      closeCommandExecutor(executor);
    }
  }

  async getCommandExecutor(
    binding: ExecutionHostBinding,
    context: ExecutionHostCommandContext,
  ): Promise<CommandExecutor> {
    const userId = context.localUserId ?? requireExecutionOwnerUserId();
    await this.validateBinding(binding, userId);
    return await this.getCommandExecutorForRef(binding.host, {
      ...context,
      localUserId: userId,
    });
  }

  async getCommandExecutorForRef(
    host: ExecutionHostRef,
    context: ExecutionHostCommandContext,
  ): Promise<CommandExecutor> {
    assertExecutionHostAllowedInCurrentMode(host);
    const userId = context.localUserId ?? requireExecutionOwnerUserId();
    const environment = context.sshKeyTarget && !isPrivateMeshExecutionHostRef(host)
      ? await sshKeyAccessService.environment(userId, context.sshKeyTarget) : undefined;
    if (host.kind === "local") {
      const localIdentity = await ensureLocalMeshNodeIdentity();
      if (localIdentity.nodeId !== host.nodeId) {
        throw new DomainError(
          "execution_host_unavailable",
          "The selected local execution host does not belong to this installation.",
        );
      }
      return new CommandExecutorImpl({
        directory: context.directory,
        environment,
      });
    }

    if (host.kind === "mesh") {
      const runtime = (await getExecutionHostByRef(userId, host))?.runtime;
      const pathStyle = runtime?.platform
        ? executionPathStyleForPlatform(runtime.platform.os)
        : null;
      return new MeshCommandExecutor({
        workspaceId: context.operationId,
        directory: context.directory,
        executionNodeId: host.nodeId,
        provider: context.provider
          ?? (isPrivateMeshExecutionHostRef(host)
            ? "copilot"
            : await this.resolveAgentProvider(host, "global", userId)),
        localUserId: userId,
        pathStyle,
        capabilities: runtime?.capabilities ?? {},
        managedEnvironment: environment,
      });
    }

    throw new DomainError("execution_host_unavailable", "The selected execution host is unavailable.");
  }
}

export const executionHostService = new ExecutionHostService();

/**
 * Backend manager for Clanky.
 * Manages multiple workspace-specific backend connections.
 *
 * Each workspace can have its own server settings and connection,
 * allowing parallel operation of conversations across different workspaces.
 */

import type { Backend, BackendConnectionConfig } from "../../backends/types";
import { createLocalHarnessBackend } from "../../backends/harness-factory";
import { HarnessError } from "../../backends/harness-errors";
import { getWorkspace } from "../../persistence/workspaces";
import {
  getDefaultServerSettings,
  getWorkspaceAgents,
  createAgentSettings,
  getHarnessAdapterForProvider,
  areServerSettingsEqual,
  type AgentSettings,
  type HarnessAdapter,
  type RuntimeServerSettings,
  type ServerSettings,
} from "@/shared/settings";
import type { Workspace } from "@/shared/workspace";
import { meshStateEventEmitter, type MeshStateEvent } from "../event-emitter";
import {
  closeCommandExecutor,
  resolveCommandExecutorDirectory,
  type CommandExecutor,
} from "../command-executor";
import { GitService } from "../git";
import { log } from "@pablozaiden/webapp/server";
import { buildConnectionConfig } from "./backend-connection-pool";
import {
  DEFAULT_CONNECTION_TIMEOUT_MS,
  type WorkspaceConnectionState,
  type ConversationConnectionState,
} from "./backend-state";
import { ensureLocalMeshNodeIdentity } from "../../persistence/mesh-node-identity";
import { getWorkerRegistration } from "../../persistence/mesh";
import { requireExecutionOwnerUserId } from "../../context/user-context";
import { executionHostService } from "../execution-host-service";
import {
  clearReadOnlyWorkspaceCommandExecutors,
  invalidateReadOnlyWorkspaceCommandExecutorsForMeshWorkers,
} from "../readonly-command-executor";
import { invalidateSshAgentContexts, sshKeyAccessService } from "../ssh-key-access-service";
import type { SshKeyAccessTarget } from "@/shared/ssh-key-access";
import { executionHostBindingsEqual, getAgentExecutionHostCapability } from "@/shared/execution-host";
import type {
  ExecutionHostBinding,
  ExecutionHostRef,
} from "@/shared/execution-host";
import type { AgentProvider } from "@/shared/settings";
import { assertHarnessHostPolicy } from "./harness-host-policy";
import { isRemoteOnlyMode } from "../config";
import { MeshHarnessBackend } from "../../backends/mesh-harness-backend";
import { createRetryableAsyncOperation } from "../../utils/async-operation";
import { harnessActivityService } from "../harness-activity-service";

interface WorkspaceBackendOptions {
  workspaceId: string;
  localNodeId: string;
  executionHostBinding: ExecutionHostBinding;
}

interface CachedCommandExecutor {
  executor: CommandExecutor;
  workspaceId: string;
  userId: string;
  executionHostBinding: ExecutionHostBinding;
  capabilitySnapshot: string | null;
}

interface PendingExecutionHost {
  userId: string;
  executionHostBinding: ExecutionHostBinding;
  workspaceId?: string;
  invalidated: boolean;
}

interface PendingConversationDisconnect {
  state: ConversationConnectionState;
  promise: Promise<boolean>;
}

interface OperationConnection {
  userId: string;
  workspaceId: string;
  executionHostBinding: ExecutionHostBinding;
  controller: AbortController;
  close: () => Promise<void>;
}

class BackendManager {
  /** Map of `${workspaceId}:${adapter}` to connection state (for workspace-level operations) */
  private connections = new Map<string, WorkspaceConnectionState>();

  private workspaceConnectionKey(workspaceId: string, adapter: HarnessAdapter): string {
    return `${workspaceId}:${adapter}`;
  }

  private findWorkspaceState(workspaceId: string, adapter?: HarnessAdapter): WorkspaceConnectionState | undefined {
    if (adapter) {
      return this.connections.get(this.workspaceConnectionKey(workspaceId, adapter));
    }
    for (const state of this.connections.values()) {
      if (state.workspaceId === workspaceId) {
        return state;
      }
    }
    return undefined;
  }
  /** Map of conversation ID to its own dedicated backend connection */
  private conversationConnections = new Map<string, ConversationConnectionState>();
  /** In-flight teardown results keyed by the conversation backend owner. */
  private readonly conversationDisconnects = new Map<string, PendingConversationDisconnect>();
  private readonly operationConnections = new Map<Backend, OperationConnection>();
  private commandExecutors = new Map<string, CachedCommandExecutor>();
  private readonly pendingExecutionHosts = new Set<PendingExecutionHost>();
  private initialized = false;
  private shuttingDown = false;
  private unsubscribeMeshState: (() => void) | undefined;
  private readonly connectionTimeoutMs = DEFAULT_CONNECTION_TIMEOUT_MS;
  private localMeshNodeId: string | null = null;
  private localMeshNodeIdPromise: Promise<string> | null = null;
  private localMeshNodeIdGeneration = 0;

  private async getLocalMeshNodeId(): Promise<string> {
    if (this.localMeshNodeId) {
      return this.localMeshNodeId;
    }

    if (!this.localMeshNodeIdPromise) {
      const generation = this.localMeshNodeIdGeneration;
      const identityPromise = ensureLocalMeshNodeIdentity().then((identity) => {
        if (this.localMeshNodeIdGeneration === generation) {
          this.localMeshNodeId = identity.nodeId;
        }
        return identity.nodeId;
      });
      this.localMeshNodeIdPromise = identityPromise;
    }

    const identityPromise = this.localMeshNodeIdPromise;
    try {
      return await identityPromise;
    } finally {
      if (this.localMeshNodeIdPromise === identityPromise) {
        this.localMeshNodeIdPromise = null;
      }
    }
  }

  invalidateLocalMeshNodeIdCache(): void {
    this.localMeshNodeIdGeneration += 1;
    this.localMeshNodeId = null;
    this.localMeshNodeIdPromise = null;
  }

  private async getWorkspaceBackendOptions(
    workspace: Workspace,
  ): Promise<WorkspaceBackendOptions> {
    const localNodeId = await this.getLocalMeshNodeId();
    return {
      workspaceId: workspace.id,
      localNodeId,
      executionHostBinding: workspace.executionHostBinding,
    };
  }

  private async buildRuntimeSettings(
    binding: ExecutionHostBinding,
    agent: AgentSettings,
  ): Promise<RuntimeServerSettings> {
    assertHarnessHostPolicy(agent, binding.host.kind);
    await executionHostService.requireBindingCapability(
      binding,
      getAgentExecutionHostCapability(agent.adapter),
      undefined,
      1,
    );
    return {
      agent: {
        ...agent,
        transport: "stdio",
      },
    };
  }

  private createBackendForSettings(
    settings: RuntimeServerSettings,
    workspaceOptions: WorkspaceBackendOptions,
  ): Backend {
    this.assertAcceptingConnections();
    if (workspaceOptions.executionHostBinding.host.nodeId !== workspaceOptions.localNodeId) {
      const host = workspaceOptions.executionHostBinding.host;
      if (host.kind !== "mesh") throw new HarnessError("harness_unsupported_feature", "The selected execution host does not support native Mesh routing.");
      return new MeshHarnessBackend({
        adapter: settings.agent.adapter, workspaceId: workspaceOptions.workspaceId, executionNodeId: host.nodeId,
      });
    }
    if (isRemoteOnlyMode()) {
      throw new HarnessError("harness_unsupported_feature", "Local harness execution is disabled in remote-only mode.");
    }
    return createLocalHarnessBackend(settings.agent.adapter);
  }

  /**
   * Static capabilities exposed to the status endpoint.
   */
  private getAgentCapabilities(): string[] {
    return ["createSession", "sendPromptAsync", "abortSession", "subscribeToEvents", "models"];
  }

  /**
   * Ensure a workspace connection state exists and is hydrated from persisted settings.
   *
   * This avoids caching default local/stdio settings before the real workspace
   * configuration has been loaded from persistence.
   */
  private async ensureWorkspaceState(
    workspaceId: string,
    workspaceOverride?: Workspace,
    adapterOverride?: HarnessAdapter,
  ): Promise<WorkspaceConnectionState> {
    const userId = requireExecutionOwnerUserId();
    const workspace = workspaceOverride ?? await getWorkspace(workspaceId);
    if (!workspace) {
      throw new Error(`Workspace not found: ${workspaceId}`);
    }

    const targetAdapter = adapterOverride ?? workspace.serverSettings.agent.adapter;
    const targetAgent = createAgentSettings(targetAdapter);
    const key = this.workspaceConnectionKey(workspaceId, targetAdapter);

    const pending = this.trackPendingExecutionHost(userId, workspace.executionHostBinding, workspaceId);
    try {
      const settings = await this.buildRuntimeSettings(
        workspace.executionHostBinding,
        targetAgent,
      );
      const workspaceOptions = await this.getWorkspaceBackendOptions(workspace);
      const current = await getWorkspace(workspaceId);
      this.assertPendingExecutionHost(pending);
      if (
        !current
        || !executionHostBindingsEqual(current.executionHostBinding, workspace.executionHostBinding)
        || (!adapterOverride && current.serverSettings.agent.adapter !== targetAdapter)
      ) {
        throw new HarnessError("harness_connection_aborted", "The workspace context changed while preparing its connection.");
      }
      const existing = this.connections.get(key);
      if (
        existing && existing.userId === userId
        && areServerSettingsEqual(existing.settings, settings)
        && executionHostBindingsEqual(existing.executionHostBinding, workspaceOptions.executionHostBinding)
      ) {
        return existing;
      }
      if (existing) {
        this.clearCommandExecutorsForWorkspace(workspaceId);
        if (!await this.closeWorkspaceBackend(workspaceId, existing)) {
          throw new Error("The previous workspace backend could not be closed.");
        }
        if (this.connections.get(key) === existing) this.connections.delete(key);
        this.assertPendingExecutionHost(pending);
        if (this.connections.has(key)) {
          return await this.ensureWorkspaceState(workspaceId, undefined, adapterOverride);
        }
      }
      const state: WorkspaceConnectionState = {
        workspaceId,
        userId, backend: this.createBackendForSettings(settings, workspaceOptions),
        settings, connectionError: null, localNodeId: workspaceOptions.localNodeId,
        executionHostBinding: structuredClone(workspaceOptions.executionHostBinding),
      };
      this.connections.set(key, state);
      return state;
    } finally {
      this.pendingExecutionHosts.delete(pending);
    }
  }

  private trackPendingExecutionHost(userId: string, binding: ExecutionHostBinding, workspaceId?: string): PendingExecutionHost {
    this.assertAcceptingConnections();
    const pending = { userId, executionHostBinding: structuredClone(binding), workspaceId, invalidated: false };
    this.pendingExecutionHosts.add(pending);
    return pending;
  }

  private assertPendingExecutionHost(pending: PendingExecutionHost): void {
    this.assertAcceptingConnections();
    if (pending.invalidated) {
      throw new HarnessError("harness_connection_aborted", "The execution host changed while preparing its connection.");
    }
  }

  private assertAcceptingConnections(): void {
    if (this.shuttingDown) {
      throw new HarnessError("harness_connection_aborted", "The server is shutting down.");
    }
  }

  private buildCommandExecutorCacheKey(workspaceId: string, directory: string): string {
    return JSON.stringify({
      workspaceId,
      directory,
      executionHostBinding: this.findWorkspaceState(workspaceId)?.executionHostBinding ?? null,
    });
  }

  private clearCommandExecutorsForWorkspace(workspaceId: string): void {
    clearReadOnlyWorkspaceCommandExecutors(workspaceId);
    for (const [key, cached] of this.commandExecutors) {
      if (cached.workspaceId === workspaceId) {
        this.evictCommandExecutor(key);
      }
    }
  }

  private clearAllCommandExecutors(): void {
    clearReadOnlyWorkspaceCommandExecutors();
    for (const key of this.commandExecutors.keys()) {
      this.evictCommandExecutor(key);
    }
  }

  private evictCommandExecutor(cacheKey: string): void {
    const cached = this.commandExecutors.get(cacheKey);
    if (!cached) {
      return;
    }

    this.commandExecutors.delete(cacheKey);
    try {
      closeCommandExecutor(cached.executor);
    } catch (error) {
      log.error("[BackendManager] Error closing cached CommandExecutor", {
        error: String(error),
      });
    }
  }

  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }
    this.initialized = true;
    this.unsubscribeMeshState = meshStateEventEmitter.subscribe((event) => {
      if (event.impact === "inventory") {
        return;
      }
      void this.invalidateMeshExecutionConnections(event).catch((error: unknown) => {
        log.error("Failed to invalidate Mesh execution connections", {
          error: String(error),
        });
      });
    });
  }

  /**
   * Borrow only a matching workspace connection; incompatible operations own
   * a separate backend until their callback and session cleanup have finished.
   */
  async withWorkspaceBackend<T>(
    options: {
      workspaceId: string;
      directory: string;
      settings?: ServerSettings;
      adapter?: HarnessAdapter;
      expectedBinding?: ExecutionHostBinding;
    },
    operation: (backend: Backend) => Promise<T>,
  ): Promise<T> {
    const userId = requireExecutionOwnerUserId();
    const expectedBinding = options.expectedBinding && structuredClone(options.expectedBinding);
    const workspace = await getWorkspace(options.workspaceId);
    if (!workspace) {
      throw new Error(`Workspace not found: ${options.workspaceId}`);
    }
    if (expectedBinding && !executionHostBindingsEqual(expectedBinding, workspace.executionHostBinding)) {
      throw new HarnessError("harness_connection_aborted", "The workspace execution host changed before preparing its operation.");
    }
    const targetAdapter = options.adapter ?? options.settings?.agent.adapter ?? workspace.serverSettings.agent.adapter;
    const targetAgent = createAgentSettings(targetAdapter);
    const key = this.workspaceConnectionKey(workspace.id, targetAdapter);
    const pending = this.trackPendingExecutionHost(userId, workspace.executionHostBinding, workspace.id);
    try {
      const state = await this.ensureWorkspaceState(workspace.id, workspace, targetAdapter);
      if (!executionHostBindingsEqual(state.executionHostBinding, workspace.executionHostBinding)) {
        throw new HarnessError("harness_connection_aborted", "The workspace execution host changed while preparing its operation.");
      }
      const settings = await this.buildRuntimeSettings(workspace.executionHostBinding, targetAgent);
      this.assertPendingExecutionHost(pending);
      const backend = areServerSettingsEqual(state.settings, settings)
        ? await this.acquireWorkspaceBackend(workspace.id, state, options.directory)
        : null;
      this.assertPendingExecutionHost(pending);
      if (this.connections.get(key) !== state) {
        throw new HarnessError("harness_connection_aborted", "The workspace connection changed while preparing its operation.");
      }
      if (backend) {
        return await operation(backend);
      }
      return await this.withTemporaryBackend({
        workspaceId: workspace.id,
        sshKeyTarget: { kind: "workspace", id: workspace.id },
        localNodeId: state.localNodeId,
        executionHostBinding: workspace.executionHostBinding,
        userId,
        settings,
        directory: options.directory,
      }, operation);
    } finally {
      this.pendingExecutionHosts.delete(pending);
    }
  }

  private async acquireWorkspaceBackend(
    workspaceId: string,
    state: WorkspaceConnectionState,
    directory: string,
  ): Promise<Backend | null> {
    if (state.connection?.pending) {
      if (state.connection.directory !== directory) return null;
      await state.connection.pending;
    }
    if (state.connection?.controller.signal.aborted) return null;
    if (state.backend.isConnected()) {
      return state.backend.getDirectory() === directory ? state.backend : null;
    }
    if (state.connection) return null;
    const connection: NonNullable<WorkspaceConnectionState["connection"]> = {
      directory,
      controller: new AbortController(),
    };
    state.connection = connection;
    connection.pending = this.connectWorkspaceBackend(workspaceId, state, connection);
    try {
      await connection.pending;
      return state.backend;
    } finally {
      delete connection.pending;
    }
  }

  private async connectWorkspaceBackend(
    workspaceId: string,
    state: WorkspaceConnectionState,
    connection: NonNullable<WorkspaceConnectionState["connection"]>,
  ): Promise<void> {
    state.connectionError = null;
    try {
      await this.connectBackend(
        state.backend,
        buildConnectionConfig(state.settings, connection.directory,
          await sshKeyAccessService.environment(state.userId, { kind: "workspace", id: workspaceId }),
        ),
        connection.controller,
      );
    } catch (error) {
      state.connectionError = String(error);
      try {
        await this.disconnectBackend(state.backend);
        if (state.connection === connection) delete state.connection;
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Workspace connection and cleanup failed.", { cause: error });
      }
      throw error;
    }
  }

  private async connectBackend(
    backend: Backend,
    config: BackendConnectionConfig,
    controller: AbortController,
  ): Promise<void> {
    const timeoutError = new HarnessError("harness_connection_timed_out", "The harness connection timed out.", {
      details: { timeoutMs: this.connectionTimeoutMs },
    });

    const timeoutId = setTimeout(() => controller.abort(timeoutError), this.connectionTimeoutMs);
    try {
      // Production backends are abort-aware and settle only after their
      // transport cleanup. A Promise.race here would return on timeout while
      // leaving a connection lifecycle running in the background.
      await backend.connect(config, controller.signal);
    } catch (error) {
      controller.abort(error);
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private async withTemporaryBackend<T>(
    context: WorkspaceBackendOptions & {
      userId: string;
      settings: RuntimeServerSettings;
      directory: string;
      sshKeyTarget: SshKeyAccessTarget;
    },
    operation: (backend: Backend) => Promise<T>,
  ): Promise<T> {
    const backend = this.createBackendForSettings(context.settings, context);
    const controller = new AbortController();
    const close = createRetryableAsyncOperation(async () => {
      const reason = controller.signal.aborted && controller.signal.reason instanceof Error
        ? controller.signal.reason
        : undefined;
      controller.abort();
      await this.disconnectBackend(backend, reason);
      this.operationConnections.delete(backend);
    });
    this.operationConnections.set(backend, {
      userId: context.userId,
      workspaceId: context.workspaceId,
      executionHostBinding: structuredClone(context.executionHostBinding),
      controller,
      close,
    });
    await using connection = { backend, [Symbol.asyncDispose]: close };
    await this.connectBackend(
      connection.backend,
      buildConnectionConfig(context.settings, context.directory,
        await sshKeyAccessService.environment(context.userId, context.sshKeyTarget),
      ),
      controller,
    );
    return await operation(connection.backend);
  }

  private async closeWorkspaceBackend(
    workspaceId: string,
    state: WorkspaceConnectionState,
    reason?: Error,
  ): Promise<boolean> {
    state.connection?.controller.abort(reason);
    return await this.closeBackend(state.backend, workspaceId, reason);
  }

  /**
   * Reset connection for a specific workspace.
   * Disconnects the backend and clears the cached instance.
   * Used for recovery when connections become stale.
   */
  async resetWorkspaceConnection(workspaceId: string): Promise<void> {
    const errors: unknown[] = [];
    for (const pending of this.pendingExecutionHosts) {
      if (pending.workspaceId === workspaceId) pending.invalidated = true;
    }
    this.clearCommandExecutorsForWorkspace(workspaceId);

    for (const [key, state] of [...this.connections.entries()]) {
      if (state.workspaceId !== workspaceId) continue;
      if (await this.closeWorkspaceBackend(workspaceId, state)) {
        if (this.connections.get(key) === state) this.connections.delete(key);
      } else {
        errors.push(new Error(`Failed to close workspace connection ${key}.`));
      }
    }
    try {
      await this.closeOperationConnections(
        [...this.operationConnections.values()].filter((connection) => connection.workspaceId === workspaceId),
      );
    } catch (error) {
      errors.push(error);
    }

    if (errors.length > 0) {
      throw new AggregateError(errors, "Failed to reset workspace connections.");
    }
  }

  /**
   * Retire affected cache entries before awaiting teardown. Existing conversation
   * bindings, not mutable workspace settings, determine session ownership.
   */
  async invalidateMeshExecutionConnections(event: Exclude<MeshStateEvent, { impact: "inventory" }>): Promise<void> {
    const { userId, workerNodeIds } = event.scope;
    const matches = (state: { userId: string; executionHostBinding: ExecutionHostBinding }): boolean =>
      state.userId === userId
      && state.executionHostBinding.host.kind === "mesh"
      && workerNodeIds.includes(state.executionHostBinding.host.nodeId);
    const teardown: Promise<unknown>[] = [];
    const reason = new HarnessError(
      "harness_transport_closed",
      `The Mesh worker connection was invalidated (${event.reason}).`,
      { details: { reason: event.reason, workerNodeIds } },
    );
    for (const pending of this.pendingExecutionHosts) {
      if (matches(pending)) pending.invalidated = true;
    }
    invalidateReadOnlyWorkspaceCommandExecutorsForMeshWorkers(userId, workerNodeIds);
    for (const [key, cached] of this.commandExecutors) {
      if (matches(cached)) this.evictCommandExecutor(key);
    }
    for (const [key, state] of this.connections) {
      if (!matches(state)) continue;
      this.connections.delete(key);
      teardown.push(this.closeWorkspaceBackend(state.workspaceId, state, reason));
    }
    for (const connection of this.operationConnections.values()) {
      if (!matches(connection)) continue;
      connection.controller.abort(reason);
      teardown.push(connection.close());
    }
    if (event.impact === "resources") {
      teardown.push(invalidateSshAgentContexts(userId, workerNodeIds));
      for (const [contextId, state] of this.conversationConnections) {
        if (!matches(state)) continue;
        teardown.push(this.disconnectConversation(contextId, reason).then(() => {}));
      }
    }
    log.debug("Invalidating scoped Mesh execution resources", {
      userId, workerNodeIds, impact: event.impact, reason: event.reason,
    });
    await Promise.all(teardown);
  }

  private async closeOperationConnections(connections: OperationConnection[]): Promise<void> {
    const results = await Promise.allSettled(connections.map((connection) => connection.close()));
    const errors: unknown[] = [];
    for (const [index, result] of results.entries()) {
      if (result.status === "rejected") {
        log.error("Error closing helper connection", {
          contextId: connections[index]!.workspaceId,
          error: String(result.reason),
        });
        errors.push(result.reason);
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, "Failed to close helper connections.");
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.unsubscribeMeshState?.();
    this.unsubscribeMeshState = undefined;
    await this.resetAllConnections();
  }

  /**
   * Reset all workspace connections.
   * Disconnects all backends and clears all cached instances.
   */
  async resetAllConnections(): Promise<void> {
    const errors: unknown[] = [];
    for (const pending of this.pendingExecutionHosts) {
      pending.invalidated = true;
    }
    for (const [key, state] of this.connections) {
      if (await this.closeWorkspaceBackend(state.workspaceId, state)) {
        if (this.connections.get(key) === state) this.connections.delete(key);
      } else {
        errors.push(new Error(`Failed to close workspace connection ${key}.`));
      }
    }
    try {
      await this.closeOperationConnections([...this.operationConnections.values()]);
    } catch (error) {
      errors.push(error);
    }

    for (const contextId of this.conversationConnections.keys()) {
      const disconnected = await this.disconnectConversation(contextId);
      if (!disconnected) {
        errors.push(new Error(`Failed to close conversation connection ${contextId}.`));
      }
    }

    this.clearAllCommandExecutors();
    this.invalidateLocalMeshNodeIdCache();

    if (errors.length > 0) {
      throw new AggregateError(errors, "Failed to reset backend connections.");
    }
  }

  /**
   * Test connection with provided settings (without updating workspace settings).
   * Returns true if connection succeeds, false otherwise.
   * Uses a timeout + AbortController to prevent indefinite hangs when the
   * remote server is unreachable.
   */
  async testConnection(
    settings: ServerSettings,
    directory: string,
    executionHost?: ExecutionHostRef,
    bindingOverride?: ExecutionHostBinding,
  ): Promise<{ success: boolean; error?: string }> {
    const binding = bindingOverride
      ?? (executionHost
        ? await executionHostService.getBinding(executionHost, "global")
        : undefined);
    if (!binding) {
      return { success: false, error: "An execution host is required" };
    }
    const localNodeId = await this.getLocalMeshNodeId();
    const agents = getWorkspaceAgents(settings);
    for (const agent of agents) {
      const runtimeSettings = await this.buildRuntimeSettings(binding, agent);
      const backend = this.createBackendForSettings(
        runtimeSettings,
        {
          workspaceId: crypto.randomUUID(),
          localNodeId,
          executionHostBinding: binding,
        },
      );
      const config = buildConnectionConfig(runtimeSettings, directory);
      const abortController = new AbortController();
      let timeoutId: ReturnType<typeof setTimeout> | undefined;

      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          timeoutId = setTimeout(
            () => reject(new Error(`Connection timed out after ${this.connectionTimeoutMs}ms`)),
            this.connectionTimeoutMs,
          );
        });

        await Promise.race([
          backend.connect(config, abortController.signal),
          timeoutPromise,
        ]);

        await backend.disconnect();
      } catch (error) {
        abortController.abort();
        try {
          await backend.disconnect();
        } catch {
          // Ignore disconnect errors during cleanup
        }
        return {
          success: false,
          error: agents.length > 1 ? `${agent.provider}: ${String(error)}` : String(error),
        };
      } finally {
        clearTimeout(timeoutId);
      }
    }
    return { success: true };
  }

  private async probeDirectory(executor: CommandExecutor, directory: string) {
    const executionDirectory = await resolveCommandExecutorDirectory(executor, directory);
    const directoryExists = await executor.directoryExists(executionDirectory);
    const isGitRepo = directoryExists && await GitService.withExecutor(executor).isGitRepo(directory);
    return { directoryExists, isGitRepo };
  }

  /**
   * Validate that a directory exists and report whether it is a git repository.
   * Workspace creation decides whether the reported Git capability is required.
   */
  async validateRemoteDirectory(
    settings: ServerSettings,
    directory: string,
    executionHost?: ExecutionHostRef,
    bindingOverride?: ExecutionHostBinding,
  ): Promise<{ success: boolean; isGitRepo?: boolean; directoryExists?: boolean; error?: string }> {
    log.debug("Validating remote directory", {
      directory,
      provider: settings.agent.provider,
      transport: executionHost?.kind,
    });

    try {
      const binding = bindingOverride
        ?? (executionHost
          ? await executionHostService.getBinding(executionHost, "global")
          : undefined);
      const executor = binding
        ? await executionHostService.getCommandExecutor(
            binding,
            {
              operationId: `validate-directory:${binding.targetKey}`,
              directory,
              provider: settings.agent.provider,
            },
          )
        : null;
      if (!executor) {
        return { success: false, error: "An execution host is required" };
      }

      const result = await this.probeDirectory(executor, directory);
      if (!result.directoryExists) {
        log.debug("Directory does not exist on execution target", { directory });
      }
      return { success: true, ...result };
    } catch (error) {
      log.error("Failed to validate remote directory", { directory, error: String(error) });
      return { success: false, error: String(error) };
    }
  }

  async getWorkspaceStatus(workspaceId: string): Promise<import("@/shared/settings").ConnectionStatus> {
    const workspace = await getWorkspace(workspaceId);
    const { provider, adapter } = (workspace?.serverSettings ?? getDefaultServerSettings()).agent;
    const state = this.connections.get(this.workspaceConnectionKey(workspaceId, adapter));
    const status: import("@/shared/settings").ConnectionStatus = {
      connected: state?.backend.isConnected() ?? false,
      provider,
      adapter,
      transport: workspace?.executionHostBinding.host.kind ?? "local",
      capabilities: state ? this.getAgentCapabilities() : [],
      error: state?.connectionError ?? undefined,
    };

    if (!workspace) {
      status.connected = false;
      status.error = "Workspace not found";
      return status;
    }

    const host = workspace.executionHostBinding.host;
    if (host.kind === "local") {
      status.executionAvailability = "local";
    } else if (host.kind === "mesh") {
      const localNodeId = await this.getLocalMeshNodeId();
      const registration = await getWorkerRegistration(host.nodeId, requireExecutionOwnerUserId());
      status.executionAvailability = (
        host.nodeId !== localNodeId
        && registration?.grantStatus === "active"
        && Boolean(registration.workerEndpoint)
      )
        ? "remote-connected"
        : "remote-unavailable";
    }

    try {
      const executor = await this.getCommandExecutorAsync(workspaceId, workspace.directory);
      const { directoryExists, isGitRepo } = await this.probeDirectory(executor, workspace.directory);
      status.directoryExists = directoryExists;
      status.isGitRepo = isGitRepo;
      status.connected = status.connected && directoryExists;
    } catch (error) {
      status.connected = false;
      if (status.executionAvailability === "remote-connected") {
        status.executionAvailability = "remote-unavailable";
      }
      status.error = state?.connectionError ?? String(error);
    }

    return status;
  }

  /**
   * @throws Error if workspace not found
   */
  async getWorkspaceSettings(workspaceId: string, adapter?: HarnessAdapter): Promise<RuntimeServerSettings> {
    this.assertAcceptingConnections();
    const workspace = await getWorkspace(workspaceId);
    if (!workspace) {
      throw new Error(`Workspace not found: ${workspaceId}`);
    }
    return await this.buildRuntimeSettings(
      workspace.executionHostBinding,
      adapter ? createAgentSettings(adapter) : workspace.serverSettings.agent,
    );
  }

  /**
   * Get the backend instance for a workspace, hydrating persisted settings first.
   */
  async getBackendAsync(workspaceId: string, adapter?: HarnessAdapter): Promise<Backend> {
    const state = await this.ensureWorkspaceState(workspaceId, undefined, adapter);
    return state.backend;
  }

  /**
   * Get a dedicated backend instance for a conversation.
   * Each conversation gets its own backend so that concurrent conversations
   * in the same workspace don't interfere with each other.
   *
   * The actual directory binding happens later when conversation runtime calls
   * backend.connect() in setupSession() with the worktree directory.
   */
  getChatBackend(contextId: string, workspaceId: string, adapter?: HarnessAdapter): Backend {
    this.assertAcceptingConnections();
    if (this.conversationDisconnects.has(contextId)) {
      throw new Error(`[BackendManager] Backend teardown is still in progress for context ${contextId}.`);
    }
    const existing = this.conversationConnections.get(contextId);
    if (existing) {
      if (existing.userId !== requireExecutionOwnerUserId() || existing.workspaceId !== workspaceId) {
        throw new HarnessError("harness_session_not_owned", "The backend belongs to a different conversation context.");
      }
      return existing.backend;
    }

    const workspaceState = this.findWorkspaceState(workspaceId, adapter);
    if (!workspaceState) {
      throw new Error(
        `[BackendManager] Workspace ${workspaceId}${adapter ? ` (${adapter})` : ""} not initialized. Use getBackendAsync() first.`,
      );
    }
    if (workspaceState.userId !== requireExecutionOwnerUserId()) {
      throw new HarnessError("harness_session_not_owned", "The workspace backend belongs to a different user.");
    }
    const backend = this.createBackendForSettings(workspaceState.settings, {
      workspaceId,
      localNodeId: workspaceState.localNodeId,
      executionHostBinding: workspaceState.executionHostBinding,
    });
    this.conversationConnections.set(contextId, {
      userId: workspaceState.userId,
      backend,
      workspaceId,
      settings: structuredClone(workspaceState.settings),
      executionHostBinding: structuredClone(workspaceState.executionHostBinding),
    });
    log.debug(`[BackendManager] Created dedicated backend for conversation ${contextId}`);
    return backend;
  }

  getInitializedContextBackend(contextId: string): Backend | null {
    const state = this.conversationConnections.get(contextId);
    if (state && state.userId !== requireExecutionOwnerUserId()) {
      throw new HarnessError("harness_session_not_owned", "The backend belongs to a different user.");
    }
    return state?.backend ?? null;
  }

  /**
   * Disconnect and clean up the backend for an owned conversation.
   * Called when a conversation is stopped, completed, or failed.
   *
   * @param contextId - The conversation ID to clean up
   */
  async disconnectConversation(contextId: string, reason?: Error): Promise<boolean> {
    const pending = this.conversationDisconnects.get(contextId);
    if (pending) {
      if (!reason) {
        return await pending.promise;
      }

      this.retireConversationConnection(contextId, pending.state);
      try {
        pending.state.backend.abortAllSubscriptions(reason);
      } catch (error) {
        log.error("[BackendManager] Error aborting invalidated conversation subscriptions", {
          contextId: contextId,
          error: String(error),
        });
      }
      return await pending.promise;
    }

    const state = this.conversationConnections.get(contextId);
    if (!state) {
      return true;
    }

    let resolveDisconnect!: (succeeded: boolean) => void;
    const disconnect = new Promise<boolean>((resolve) => {
      resolveDisconnect = resolve;
    });
    const pendingDisconnect = { state, promise: disconnect };
    this.conversationDisconnects.set(contextId, pendingDisconnect);
    if (reason) {
      this.retireConversationConnection(contextId, state);
    }

    try {
      const succeeded = await this.closeBackend(state.backend, contextId, reason);
      resolveDisconnect(succeeded);
      if (succeeded) {
        this.retireConversationConnection(contextId, state);
        log.debug(`[BackendManager] Cleaned up backend for conversation ${contextId}`);
      }
      return succeeded;
    } catch (error) {
      log.error("[BackendManager] Error closing backend", { contextId: contextId, error: String(error) });
      resolveDisconnect(false);
      return false;
    } finally {
      if (this.conversationDisconnects.get(contextId) === pendingDisconnect) {
        this.conversationDisconnects.delete(contextId);
      }
    }
  }

  private retireConversationConnection(contextId: string, state: ConversationConnectionState): void {
    if (this.conversationConnections.get(contextId) === state) {
      this.conversationConnections.delete(contextId);
    }
  }

  private async closeBackend(backend: Backend, contextId: string, reason?: Error): Promise<boolean> {
    try {
      await this.disconnectBackend(backend, reason);
      return true;
    } catch (error) {
      log.error("[BackendManager] Error closing backend", { contextId, error: String(error) });
      return false;
    }
  }

  private async disconnectBackend(backend: Backend, reason?: Error): Promise<void> {
    await using connection = { backend, [Symbol.asyncDispose]: async () => await backend.disconnect() };
    await harnessActivityService.closeBackend(backend);
    connection.backend.abortAllSubscriptions(reason);
  }

  async getCommandExecutor(workspaceId: string, dir: string): Promise<CommandExecutor> {
    const state = this.findWorkspaceState(workspaceId);
    if (!state) {
      throw new Error(`[BackendManager] Workspace ${workspaceId} not initialized`);
    }
    const stateKey = this.workspaceConnectionKey(workspaceId, state.settings.agent.adapter);

    const cacheKey = this.buildCommandExecutorCacheKey(workspaceId, dir);
    const capabilities = state.executionHostBinding.host.kind === "mesh"
      ? JSON.stringify((await executionHostService.validateBinding(state.executionHostBinding, state.userId)).runtime.capabilities)
      : null;
    const sshEnvironment = await sshKeyAccessService.environment(state.userId, { kind: "workspace", id: workspaceId });
    const capabilitySnapshot = JSON.stringify({ capabilities, sshSocket: sshEnvironment?.["SSH_AUTH_SOCK"] ?? null });
    const cachedExecutor = this.commandExecutors.get(cacheKey);
    if (cachedExecutor) {
      if (cachedExecutor.capabilitySnapshot === capabilitySnapshot) {
        return cachedExecutor.executor;
      }
      this.evictCommandExecutor(cacheKey);
    }

    const commandExecutorLogContext: Record<string, string | number> = {
      directory: dir,
      executionProvider: state.executionHostBinding.host.kind,
    };
    log.debug(`[BackendManager] Creating CommandExecutor for workspace ${workspaceId}`, commandExecutorLogContext);
    const commandContext = {
      operationId: workspaceId,
      sshKeyTarget: { kind: "workspace" as const, id: workspaceId },
      directory: dir,
      provider: state.settings.agent.provider,
      localUserId: requireExecutionOwnerUserId(),
    };
    const executor = await executionHostService.getCommandExecutor(
      state.executionHostBinding,
      commandContext,
    );
    if (this.connections.get(stateKey) !== state) {
      closeCommandExecutor(executor);
      throw new HarnessError("harness_connection_aborted", "The workspace execution host changed while creating its command executor.");
    }
    const concurrent = this.commandExecutors.get(cacheKey);
    if (concurrent) {
      if (concurrent.capabilitySnapshot === capabilitySnapshot) {
        closeCommandExecutor(executor);
        return concurrent.executor;
      }
      this.evictCommandExecutor(cacheKey);
    }
    this.commandExecutors.set(cacheKey, {
      executor, workspaceId, userId: state.userId,
      executionHostBinding: structuredClone(state.executionHostBinding),
      capabilitySnapshot,
    });
    return executor;
  }

  async getCommandExecutorAsync(workspaceId: string, directory: string): Promise<CommandExecutor> {
    await this.ensureWorkspaceState(workspaceId);

    return await this.getCommandExecutor(workspaceId, directory);
  }

  async withExecutionHostBackend<T>(
    context: {
      binding: ExecutionHostBinding;
      provider: AgentProvider;
      adapter?: AgentSettings["adapter"];
      directory: string;
    },
    operation: (backend: Backend, settings: RuntimeServerSettings) => Promise<T>,
  ): Promise<T> {
    const userId = requireExecutionOwnerUserId();
    const pending = this.trackPendingExecutionHost(userId, context.binding);
    try {
      const settings = await this.buildRuntimeSettings(
        context.binding,
        createAgentSettings(context.adapter ?? getHarnessAdapterForProvider(context.provider)),
      );
      const localNodeId = await this.getLocalMeshNodeId();
      this.assertPendingExecutionHost(pending);
      return await this.withTemporaryBackend({
        workspaceId: `execution-host:${crypto.randomUUID()}`,
        sshKeyTarget: { kind: "host", host: context.binding.host },
        localNodeId,
        executionHostBinding: context.binding,
        settings,
        userId,
        directory: context.directory,
      }, async (backend) => await operation(backend, settings));
    } finally {
      this.pendingExecutionHosts.delete(pending);
    }
  }

  async getConnectedExecutionHostBackend(context: {
    connectionId: string;
    binding: ExecutionHostBinding;
    provider: AgentProvider;
    directory: string;
  }): Promise<Backend | null> {
    this.assertAcceptingConnections();
    const state = this.conversationConnections.get(context.connectionId);
    if (!state) return null;
    if (state.userId !== requireExecutionOwnerUserId()) {
      throw new HarnessError("harness_session_not_owned", "The backend belongs to a different user.");
    }
    if (
      state.workspaceId !== ""
      || !executionHostBindingsEqual(state.executionHostBinding, context.binding)
      || !state.backend.isConnected()
      || state.backend.getDirectory() !== context.directory
    ) {
      return null;
    }
    const settings = await this.buildRuntimeSettings(
      context.binding,
      createAgentSettings(getHarnessAdapterForProvider(context.provider)),
    );
    return this.conversationConnections.get(context.connectionId) === state
      && state.backend.isConnected()
      && areServerSettingsEqual(state.settings, settings)
      ? state.backend
      : null;
  }

  async createBackendForExecutionHost(
    connectionId: string,
    binding: ExecutionHostBinding,
    provider: AgentProvider,
  ): Promise<{ backend: Backend; settings: RuntimeServerSettings }> {
    const userId = requireExecutionOwnerUserId();
    const pending = this.trackPendingExecutionHost(userId, binding);
    try {
      const settings = await this.buildRuntimeSettings(binding, createAgentSettings(getHarnessAdapterForProvider(provider)));
      const localNodeId = await this.getLocalMeshNodeId();
      this.assertPendingExecutionHost(pending);
      const options: WorkspaceBackendOptions = {
        workspaceId: connectionId, localNodeId, executionHostBinding: binding,
      };
      const existing = this.conversationConnections.get(connectionId);
      if (existing && (existing.userId !== userId || existing.workspaceId !== "")) {
        throw new HarnessError("harness_session_not_owned", "The backend belongs to a different conversation context.");
      }
      const backend = this.createBackendForSettings(settings, options);
      this.conversationConnections.set(connectionId, {
        userId, backend, workspaceId: "", settings: structuredClone(settings),
        executionHostBinding: structuredClone(binding),
      });
      if (existing) await this.closeBackend(existing.backend, connectionId);
      if (pending.invalidated || this.conversationConnections.get(connectionId)?.backend !== backend) {
        if (this.conversationConnections.get(connectionId)?.backend === backend) {
          this.conversationConnections.delete(connectionId);
          await this.closeBackend(backend, connectionId);
        }
        throw new HarnessError("harness_connection_aborted", "The execution host changed while replacing its connection.");
      }
      return { backend, settings };
    } finally {
      this.pendingExecutionHosts.delete(pending);
    }
  }
}

export const backendManager = new BackendManager();

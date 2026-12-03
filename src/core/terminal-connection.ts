/**
 * Resolves canonical workspace terminal sessions to local or Mesh adapters.
 */

import type { CurrentUser } from "@/platform/contracts";
import type {
  ExecutionHostBinding,
  ExecutionHostPlatform,
  Workspace,
  TerminalSession,
} from "@/shared";
import { INTERACTIVE_TERMINAL_RETENTION_VERSION } from "@/shared/execution-host";
import { createLogger } from "@pablozaiden/webapp/server";
import { backendManager } from "./backend-manager";
import { DomainError, isDomainError } from "../domain/domain-error";
import { managedContextIdentityResolver } from "./managed-context-identity";
import { buildManagedContextEnvironment, mergeRuntimeEnvironment } from "./managed-context-environment";
import { sshKeyAccessService } from "./ssh-key-access-service";
import { managedCredentialService, type ManagedRuntimeCredential } from "./managed-credential-service";
import { terminalSessionManager } from "./terminal-session-manager";
import {
  LocalTerminalConnection,
  MeshInteractiveTerminalConnection,
  type InteractiveTerminalCallbacks,
  type InteractiveTerminalConnection,
  type InteractiveTerminalConnectResult,
} from "./terminal";
import type { MeshTerminalConnectionConfig } from "./terminal/mesh-terminal-connection";
import { DEFAULT_TERMINAL_COMMAND_TIMEOUT_MS } from "./terminal/constants";
import { hasPersistentSession } from "./terminal/persistent-session";
import { requireExecutionOwnerUser, runWithExecutionOwner } from "../context/user-context";
import { workspaceManager } from "./workspace-manager";
import { resolveWorkspaceExecutionTarget } from "./workspace-execution-target";
import { isTerminalAttachmentBlocked } from "./terminal-attachment-registry";
import { executionHostService } from "./execution-host-service";
import { closeCommandExecutor } from "./command-executor";

const log = createLogger("core:terminal-connection");

export interface ResolvedTerminal {
  session: TerminalSession;
  workspace?: Workspace;
  executionHostBinding: ExecutionHostBinding;
  executionHostPlatform: ExecutionHostPlatform | null;
}

function targetMismatch(message: string, session: TerminalSession): DomainError {
  return new DomainError("terminal_execution_target_changed", message, {
    details: {
      terminalSessionId: session.config.id,
      workspaceId: session.config.workspaceId,
    },
  });
}

export async function resolveTerminal(
  sessionId: string,
): Promise<ResolvedTerminal> {
  const session = await terminalSessionManager.getSession(sessionId);
  if (!session) {
    throw new DomainError("terminal_session_not_found", "Terminal session not found.", {
      details: { terminalSessionId: sessionId },
    });
  }
  if (!session.config.workspaceId) {
    const binding = session.config.executionHostBinding;
    const executionHost = executionHostService.requireBindingCapability(
      binding,
      "interactiveTerminal",
      undefined,
      binding.host.kind === "mesh" ? INTERACTIVE_TERMINAL_RETENTION_VERSION : undefined,
    );
    return {
      session,
      executionHostBinding: binding,
      executionHostPlatform: executionHost.runtime.platform,
    };
  }
  const workspace = await workspaceManager.requireWorkspace(session.config.workspaceId);
  const binding = session.config.executionHostBinding;
  const executionHost = executionHostService.requireBindingCapability(
    binding,
    "interactiveTerminal",
    undefined,
    binding.host.kind === "mesh" ? INTERACTIVE_TERMINAL_RETENTION_VERSION : undefined,
  );
  const target = await resolveWorkspaceExecutionTarget(workspace);
  if (
    binding.targetKey !== target.targetKey
    || binding.revision !== target.binding.revision
    || session.config.workspaceExecutionTargetRevision
      !== workspace.executionTargetRevision
  ) {
    throw targetMismatch("The workspace execution target changed after this session was created.", session);
  }

  return {
    session,
    workspace,
    executionHostBinding: binding,
    executionHostPlatform: executionHost.runtime.platform,
  };
}

class StatusManagedTerminalConnection implements InteractiveTerminalConnection {
  private disposed = false;
  private disposal?: Promise<void>;
  private connectFailed = false;
  private connected = false;
  private launchCleanupDone = false;

  constructor(
    private readonly sessionId: string,
    private readonly user: CurrentUser,
    private readonly connection: InteractiveTerminalConnection,
    private readonly configuredMode: TerminalSession["config"]["connectionMode"],
    private readonly lifecycle: { exitStatus?: "disconnected" | "failed" },
    private readonly cleanupFailedLaunch?: (error: unknown) => Promise<void>,
    private readonly remote = false,
  ) {}

  async connect(): Promise<InteractiveTerminalConnectResult> {
    if (this.disposed) {
      throw new DomainError("terminal_connection_closed", "The terminal connection is closed.");
    }
    try {
      if (!this.remote) await runWithExecutionOwner(
        this.user,
        async () => await terminalSessionManager.markStatus(this.sessionId, "connecting"),
      );
      if (this.disposed) {
        throw new DomainError("terminal_connection_closed", "The terminal connection is closed.");
      }
      const result = await this.connection.connect();
      if (this.disposed) {
        await this.connection.dispose();
        throw new DomainError("terminal_connection_closed", "The terminal connection was closed while connecting.");
      }
      await runWithExecutionOwner(
        this.user,
        async () => {
          await terminalSessionManager.updateRuntimeConnectionState(this.sessionId, {
            runtimeConnectionMode: result.runtimeConnectionMode === this.configuredMode
              ? undefined
              : result.runtimeConnectionMode,
            notice: result.notice,
          });
          await terminalSessionManager.markStatus(this.sessionId, "connected");
        },
      );
      this.connected = true;
      return result;
    } catch (error) {
      if (this.disposed) {
        await this.cleanupLaunchCredential(error);
        throw error;
      }
      this.connectFailed = true;
      let failure = error;
      try {
        await this.cleanupLaunchCredential(error);
      } catch (cleanupError) {
        failure = cleanupError;
      }
      if (!this.remote) await runWithExecutionOwner(
        this.user,
        async () => await terminalSessionManager.markStatus(
          this.sessionId,
          "failed",
          failure instanceof Error ? failure.message : String(failure),
        ),
      );
      throw failure;
    }
  }

  private async cleanupLaunchCredential(error: unknown): Promise<void> {
    if (!this.cleanupFailedLaunch || this.launchCleanupDone || this.connected) {
      return;
    }
    this.launchCleanupDone = true;
    await this.cleanupFailedLaunch(error);
  }

  sendInput(data: string): void {
    this.connection.sendInput(data);
  }

  async resize(cols: number, rows: number): Promise<void> {
    await this.connection.resize(cols, rows);
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.disposed = true;
    return this.disposal = this.disposeInternal().catch((error: unknown) => {
      this.disposal = undefined;
      throw error;
    });
  }

  private async disposeInternal(): Promise<void> {
    let disposeError: unknown;
    let disposeFailed = false;
    try {
      await this.connection.dispose();
    } catch (error) {
      disposeFailed = true;
      disposeError = error;
    }
    if (!this.connected) {
      try {
        await this.cleanupLaunchCredential(
          disposeError ?? new DomainError(
            "terminal_connection_closed",
            "The terminal connection was closed before it connected.",
          ),
        );
      } catch (error) {
        if (!(isDomainError(error) && error.code === "terminal_connection_closed")) {
          log.warn("Failed to clean up a cancelled terminal launch", {
            terminalSessionId: this.sessionId,
            error: String(error),
          });
        }
      }
    }
    if (
      !disposeFailed
      && !this.remote
      && !isTerminalAttachmentBlocked(this.sessionId)
      && !this.connectFailed
      && !this.lifecycle.exitStatus
    ) {
      try {
        await runWithExecutionOwner(
          this.user,
          async () => await terminalSessionManager.markStatus(this.sessionId, "disconnected"),
        );
      } catch (error) {
        log.warn("Failed to mark terminal session disconnected", {
          terminalSessionId: this.sessionId,
          error: String(error),
        });
      }
    }
    if (disposeFailed) {
      throw disposeError;
    }
  }
}

function buildStatusCallbacks(
  sessionId: string,
  user: CurrentUser,
  callbacks: InteractiveTerminalCallbacks,
  lifecycle: { exitStatus?: "disconnected" | "failed" },
): InteractiveTerminalCallbacks {
  return {
    onOutput: callbacks.onOutput,
    onClipboardCopy: callbacks.onClipboardCopy,
    onError: callbacks.onError,
    onExit: (code, signal) => {
      const status = code === 0 || code === null ? "disconnected" : "failed";
      lifecycle.exitStatus = status;
      if (isTerminalAttachmentBlocked(sessionId)) {
        callbacks.onExit?.(code, signal);
        return;
      }
      const error = status === "failed"
        ? `Terminal process exited with code ${String(code)}${signal ? ` (${signal})` : ""}`
        : undefined;
      void runWithExecutionOwner(
        user,
        async () => await terminalSessionManager.markStatus(sessionId, status, error),
      ).catch((statusError: Error) => {
        log.warn("Failed to update terminal session status after exit", {
          terminalSessionId: sessionId,
          error: String(statusError),
        });
      });
      callbacks.onExit?.(code, signal);
    },
  };
}

export async function createTerminalConnection(
  resolved: ResolvedTerminal,
  callbacks: InteractiveTerminalCallbacks,
): Promise<InteractiveTerminalConnection> {
  const sessionId = resolved.session.config.id;
  const user = requireExecutionOwnerUser();
  const host = resolved.executionHostBinding.host;
  if (host.kind !== "local") {
    throw new DomainError("terminal_connection_unavailable", "This terminal requires a Mesh attachment.");
  }
  const sshEnvironment = await sshKeyAccessService.environment(user.id, resolved.workspace
    ? { kind: "workspace", id: resolved.workspace.id }
    : { kind: "host", host });
  const lifecycle: { exitStatus?: "disconnected" | "failed" } = {};
  let credential: ManagedRuntimeCredential | undefined;
  let environment: Record<string, string> | undefined;
  let allowPersistentSessionCreate = true;
  const executor = resolved.workspace
    ? await backendManager.getCommandExecutorAsync(
        resolved.workspace.id,
        resolved.session.config.directory,
      )
    : await executionHostService.getCommandExecutor(
        resolved.executionHostBinding,
        {
          operationId: `terminal:${sessionId}`,
          directory: resolved.session.config.directory,
          localUserId: user.id,
        },
      );
  const runtimeMode = resolved.session.state.runtimeConnectionMode
    ?? resolved.session.config.connectionMode;
  const persistentRuntimeExists = runtimeMode === "dtach"
    && await hasPersistentSession(
      executor,
      {
        config: {
          id: resolved.session.config.id,
          remoteSessionName: resolved.session.config.remoteSessionName,
        },
      },
      resolved.session.config.directory,
      DEFAULT_TERMINAL_COMMAND_TIMEOUT_MS,
    );
  allowPersistentSessionCreate = !persistentRuntimeExists;
  if (allowPersistentSessionCreate && resolved.workspace) {
    const identity = await managedContextIdentityResolver.forTerminalSession(
      sessionId,
      resolved.workspace.id,
    );
    credential = await managedCredentialService.ensureCredentialForRuntime(identity, "recreate");
    environment = buildManagedContextEnvironment(credential);
  }
  environment = mergeRuntimeEnvironment(environment, sshEnvironment);
  const statusCallbacks = buildStatusCallbacks(sessionId, user, callbacks, lifecycle);
  try {
    if (!executor) {
      throw new DomainError("terminal_connection_unavailable", "The local terminal executor is unavailable.");
    }
    const connection = new LocalTerminalConnection({
      sessionId,
      remoteSessionName: resolved.session.config.remoteSessionName,
      directory: resolved.session.config.directory,
      connectionMode: resolved.session.config.connectionMode,
      runtimeConnectionMode: resolved.session.state.runtimeConnectionMode,
      useTmux: resolved.session.config.useTmux,
      executor,
      environment,
      allowPersistentSessionCreate,
      callbacks: statusCallbacks,
      onRuntimeConnectionState: async (state) => {
        await runWithExecutionOwner(
          user,
          async () => await terminalSessionManager.updateRuntimeConnectionState(sessionId, state),
        );
      },
      onPersistentSessionAttachUnavailable: async () => {
        if (!resolved.workspace) {
          return { environment: sshEnvironment };
        }
        const identity = await managedContextIdentityResolver.forTerminalSession(
          sessionId,
          resolved.workspace.id,
        );
        credential = await managedCredentialService.ensureCredentialForRuntime(identity, "recreate");
        return {
          environment: mergeRuntimeEnvironment(buildManagedContextEnvironment(credential), sshEnvironment),
        };
      },
    });
    return new StatusManagedTerminalConnection(
      sessionId,
      user,
      connection,
      resolved.session.config.connectionMode,
      lifecycle,
      credential
        ? async (error) => {
            await runWithExecutionOwner(
              user,
              async () => await managedCredentialService.cleanupFailedLaunch(credential, error),
            );
          }
        : undefined,
    );
  } catch (error) {
    if (credential) {
      await runWithExecutionOwner(
        user,
        async () => await managedCredentialService.cleanupFailedLaunch(credential, error),
      );
    }
    throw error;
  }
}

export async function createMeshTerminalAttachment(
  resolved: ResolvedTerminal,
  view: Pick<MeshTerminalConnectionConfig, "callbacks" | "onRestore" | "onDisconnect" | "restore">,
) {
  const host = resolved.executionHostBinding.host;
  if (host.kind !== "mesh") {
    throw new DomainError("terminal_connection_unavailable", "This terminal is not on a Mesh worker.");
  }
  const user = requireExecutionOwnerUser();
  const { config, state } = resolved.session;
  const workspace = resolved.workspace;
  const lifecycle: { exitStatus?: "disconnected" | "failed" } = {};
  const mode = state.runtimeConnectionMode ?? config.connectionMode;
  const prepareEnvironment = async (createCredential: boolean) => {
    const ssh = await sshKeyAccessService.environment(user.id, workspace
      ? { kind: "workspace", id: workspace.id }
      : { kind: "host", host });
    if (!workspace || !createCredential) return { environment: ssh };
    const identity = await managedContextIdentityResolver.forTerminalSession(config.id, workspace.id);
    const credential = await managedCredentialService.ensureCredentialForRuntime(identity, "recreate");
    return {
      environment: mergeRuntimeEnvironment(buildManagedContextEnvironment(credential), ssh),
      cleanupFailedLaunch: credential
        ? (error: unknown) => runWithExecutionOwner(
            user,
            async () => await managedCredentialService.cleanupFailedLaunch(credential, error),
          )
        : undefined,
    };
  };
  const connection = new MeshInteractiveTerminalConnection({
    ...view,
    workspaceId: workspace?.id ?? `execution-host:${resolved.executionHostBinding.targetKey}`,
    executionRoot: workspace?.directory ?? config.directory,
    directory: config.directory,
    executionNodeId: host.nodeId,
    provider: workspace?.serverSettings.agent.provider ?? await executionHostService.resolveAgentProvider(host, user.id),
    terminalSessionId: config.id,
    remoteSessionName: config.remoteSessionName,
    connectionMode: mode,
    useTmux: config.useTmux,
    callbacks: buildStatusCallbacks(config.id, user, view.callbacks, lifecycle),
    localUserId: user.id,
    prepareLaunch: async () => {
      let existingDtach = false;
      if (mode === "dtach") {
        const executor = await executionHostService.getCommandExecutor(resolved.executionHostBinding, {
          operationId: `terminal:${config.id}`,
          directory: config.directory,
          localUserId: user.id,
        });
        try {
          existingDtach = await hasPersistentSession(executor, resolved.session, config.directory, DEFAULT_TERMINAL_COMMAND_TIMEOUT_MS);
        } finally {
          closeCommandExecutor(executor);
        }
      }
      return { ...await prepareEnvironment(!existingDtach), allowPersistentSessionCreate: !existingDtach };
    },
    onPersistentSessionAttachUnavailable: async () => await prepareEnvironment(true),
  });
  return {
    connection: new StatusManagedTerminalConnection(config.id, user, connection, config.connectionMode, lifecycle, undefined, true),
    acknowledge: (sequence: number) => connection.acknowledge(sequence),
  };
}

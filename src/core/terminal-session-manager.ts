/**
 * Core manager for terminal sessions.
 *
 * Workspace terminal sessions are transport-neutral — they work with local
 * and Mesh workspaces. Each session is bound to an immutable
 * snapshot of the workspace execution target at creation time.
 *
 * Direct host sessions use the same lifecycle as workspace sessions.
 */

import type { CurrentUser } from "@/platform/contracts";
import { createLogger } from "@pablozaiden/webapp/server";
import {
  type ExecutionHostRef,
  type TerminalSession,
  type TerminalSessionStatus,
  type Workspace,
} from "@/shared";
import type { CreateTerminalSessionRequest, UpdateTerminalSessionRequest } from "@/contracts";
import { INTERACTIVE_TERMINAL_RETENTION_VERSION, supportsExecutionHostCapability } from "@/shared/execution-host";
import { getWorkspace, touchWorkspace } from "../persistence/workspaces";
import {
  countTerminalSessionsByWorkspace,
  deleteTerminalSession,
  getTerminalSession,
  listTerminalSessions,
  listTerminalSessionsByWorkspace,
  saveTerminalSession,
  resetTerminalConnections,
} from "../persistence/terminal-sessions";
import { terminalSessionEventEmitter } from "./event-emitter";
import { DomainError } from "../domain/domain-error";
import { managedContextIdentityResolver } from "./managed-context-identity";
import { managedCredentialService } from "./managed-credential-service";
import { withWorkspaceExecutionLock } from "./workspace-execution-lock";
import {
  blockAndCloseTerminalAttachment,
  unblockTerminalAttachment,
} from "./terminal-attachment-registry";
import { executionHostService } from "./execution-host-service";
import { getInteractiveResourceInternal } from "./collaboration-interactive";
import { getWorkerRegistration } from "../persistence/mesh";
import { requireExecutionOwnerUser, requireExecutionOwnerUserId, runWithExecutionOwner } from "../context/user-context";
import { stopMeshTerminalRuntime } from "./terminal/mesh-terminal-connection";

const log = createLogger("core:terminal-session-manager");

function buildDefaultTerminalSessionName(workspaceName: string, existingSessionCount: number): string {
  const normalizedWorkspaceName = workspaceName.trim() || "Terminal";
  const normalizedCount = Math.max(0, Math.floor(existingSessionCount));
  return `${normalizedWorkspaceName} ${String(normalizedCount + 1)}`;
}

async function requireWorkspace(workspaceId: string): Promise<Workspace> {
  const workspace = await getWorkspace(workspaceId);
  if (!workspace) {
    throw new DomainError("workspace_not_found", "Workspace not found", {
      details: { workspaceId },
    });
  }
  return workspace;
}

export class TerminalSessionManager {
  private readonly pendingWorkerStops = new Set<{
    controller: AbortController;
    promise: Promise<void>;
  }>();

  reconcileStartupState(): Promise<number> {
    return resetTerminalConnections();
  }

  async stopPendingWorkerStops(): Promise<void> {
    const entries = [...this.pendingWorkerStops];
    for (const entry of entries) {
      entry.controller.abort();
    }
    await Promise.allSettled(entries.map((entry) => entry.promise));
  }

  async listSessions(workspaceId?: string): Promise<TerminalSession[]> {
    if (workspaceId) {
      return await listTerminalSessionsByWorkspace(workspaceId);
    }
    return await listTerminalSessions();
  }

  async getSession(id: string): Promise<TerminalSession | null> {
    return await getTerminalSession(id);
  }

  async disposeSessionRuntime(session: TerminalSession): Promise<void> {
    try {
      await blockAndCloseTerminalAttachment(session.config.id);
      await this.stopWorkerRuntimeBestEffort(session);
    } finally {
      unblockTerminalAttachment(session.config.id);
    }
  }

  async createSession(
    request: CreateTerminalSessionRequest,
  ): Promise<TerminalSession> {
    if (request.executionHost) {
      return await this.createExecutionHostSession({
        host: request.executionHost,
        name: request.name,
        directory: request.directory!,
      });
    }
    if (!request.workspaceId) {
      throw new DomainError(
        "terminal_session_source_required",
        "A workspace or execution host is required.",
      );
    }
    const workspaceId = request.workspaceId;
    return await withWorkspaceExecutionLock(workspaceId, async () => {
      const workspace = await requireWorkspace(workspaceId);
      await touchWorkspace(workspace.id);

      const requestedName = request.name?.trim();
      const sessionName = requestedName && requestedName.length > 0
        ? requestedName
        : await this.buildDefaultSessionName(workspace);
      return await this.createAndSaveSession({
        workspace,
        name: sessionName,
        directory: request.directory?.trim() || workspace.directory,
      });
    });
  }

  async updateSession(id: string, request: UpdateTerminalSessionRequest): Promise<TerminalSession> {
    const session = await this.requireSession(id);
    return await this.withSessionLock(session, async () => {
      const currentSession = await this.requireSession(id);
      const updatedSession: TerminalSession = {
        config: {
          ...currentSession.config,
          ...(request.name !== undefined ? { name: request.name.trim() } : {}),
          ...(request.isPrivate !== undefined ? { isPrivate: request.isPrivate } : {}),
          updatedAt: new Date().toISOString(),
        },
        state: currentSession.state,
      };
      await saveTerminalSession(updatedSession);
      terminalSessionEventEmitter.emit({
        type: "terminal_session.updated",
        terminalSessionId: updatedSession.config.id,
        session: updatedSession,
        timestamp: updatedSession.config.updatedAt,
      });
      return updatedSession;
    });
  }

  async deleteSession(id: string): Promise<boolean> {
    const session = await this.requireSession(id);
    return await this.withSessionLock(
      session,
      async () => {
        try {
          await blockAndCloseTerminalAttachment(id);
          return await this.deleteSessionUnlocked(id);
        } finally {
          unblockTerminalAttachment(id);
        }
      },
    );
  }

  async deleteSessionsForWorkspace(
    workspaceId: string,
    options: { lockAlreadyHeld?: boolean } = {},
  ): Promise<void> {
    // Workspace deletion already owns this lock across its full cleanup transaction.
    const operation = async (): Promise<void> => {
      for (const session of await listTerminalSessionsByWorkspace(workspaceId)) {
        try {
          await blockAndCloseTerminalAttachment(session.config.id);
          await this.deleteSessionUnlocked(session.config.id);
        } finally {
          unblockTerminalAttachment(session.config.id);
        }
      }
    };
    if (options.lockAlreadyHeld) {
      await operation();
      return;
    }
    await withWorkspaceExecutionLock(workspaceId, operation);
  }

  async markStatus(id: string, status: TerminalSessionStatus, error?: string): Promise<TerminalSession> {
    const session = await this.requireSession(id);
    return await this.withSessionLock(session, async () => {
      const currentSession = await this.requireSession(id);
      const updatedSession: TerminalSession = {
        config: {
          ...currentSession.config,
          updatedAt: new Date().toISOString(),
        },
        state: {
          ...currentSession.state,
          status,
          error: error?.trim() || undefined,
          lastConnectedAt: status === "connected"
            ? new Date().toISOString()
            : currentSession.state.lastConnectedAt,
        },
      };
      await saveTerminalSession(updatedSession);
      terminalSessionEventEmitter.emit({
        type: "terminal_session.status",
        terminalSessionId: id,
        status,
        error: updatedSession.state.error,
        timestamp: updatedSession.config.updatedAt,
      });
      return updatedSession;
    });
  }

  private async buildDefaultSessionName(workspace: Workspace): Promise<string> {
    const existingSessionCount = await countTerminalSessionsByWorkspace(workspace.id);
    return buildDefaultTerminalSessionName(workspace.name, existingSessionCount);
  }

  private async createExecutionHostSession(options: {
    host: ExecutionHostRef;
    name: string;
    directory: string;
  }): Promise<TerminalSession> {
    await executionHostService.requireCapability(
      options.host,
      "interactiveTerminal",
      "global",
      undefined,
      options.host.kind === "mesh" ? INTERACTIVE_TERMINAL_RETENTION_VERSION : undefined,
    );
    const binding = await executionHostService.getBinding(options.host, "global");
    const now = new Date().toISOString();
    const sessionId = crypto.randomUUID();
    const session: TerminalSession = {
      config: {
        id: sessionId,
        name: options.name.trim(),
        directory: options.directory.trim(),
        executionHostBinding: binding,
        createdAt: now,
        updatedAt: now,
      },
      state: { status: "ready" },
    };
    await saveTerminalSession(session);
    terminalSessionEventEmitter.emit({
      type: "terminal_session.created",
      terminalSessionId: sessionId,
      session,
      timestamp: now,
    });
    return session;
  }

  private async withSessionLock<T>(
    session: TerminalSession,
    operation: () => Promise<T>,
  ): Promise<T> {
    return session.config.workspaceId
      ? await withWorkspaceExecutionLock(session.config.workspaceId, operation)
      : await operation();
  }

  private async createAndSaveSession(options: {
    workspace: Workspace;
    name: string;
    directory: string;
  }): Promise<TerminalSession> {
    await executionHostService.requireBindingCapability(
      options.workspace.executionHostBinding,
      "interactiveTerminal",
      undefined,
      options.workspace.executionHostBinding.host.kind === "mesh" ? INTERACTIVE_TERMINAL_RETENTION_VERSION : undefined,
    );
    const now = new Date().toISOString();
    const sessionId = crypto.randomUUID();
    const session: TerminalSession = {
      config: {
        id: sessionId,
        name: options.name,
        workspaceId: options.workspace.id,
        directory: options.directory,
        workspaceExecutionTargetRevision: options.workspace.executionTargetRevision,
        executionHostBinding: options.workspace.executionHostBinding,
        createdAt: now,
        updatedAt: now,
      },
      state: {
        status: "ready",
      },
    };

    await saveTerminalSession(session);

    terminalSessionEventEmitter.emit({
      type: "terminal_session.created",
      terminalSessionId: session.config.id,
      session,
      timestamp: now,
    });
    return session;
  }

  private async requireSession(id: string): Promise<TerminalSession> {
    const session = await getTerminalSession(id);
    if (!session) {
      throw new DomainError("terminal_session_not_found", "Terminal session not found", {
        details: { sessionId: id },
      });
    }
    return session;
  }

  private async deleteSessionUnlocked(id: string): Promise<boolean> {
    const currentSession = await this.getSession(id);
    if (!currentSession) {
      return false;
    }
    const owner = currentSession.config.executionHostBinding.host.kind === "mesh"
      ? requireExecutionOwnerUser()
      : undefined;
    if (currentSession.config.workspaceId) {
      const identity = await managedContextIdentityResolver.forTerminalSession(
        currentSession.config.id,
        currentSession.config.workspaceId,
      );
      await managedCredentialService.revokeContextIfConfigured(identity);
    }

    const workspaceId = currentSession.config.workspaceId;
    const membershipId = workspaceId
      ? (await getInteractiveResourceInternal({ kind: "terminal", id, workspaceId }))?.membershipId ?? null
      : undefined;
    const deleted = await deleteTerminalSession(id);
    if (deleted) {
      terminalSessionEventEmitter.emit({
        type: "terminal_session.deleted",
        terminalSessionId: id,
        workspaceId,
        membershipId,
        timestamp: new Date().toISOString(),
      });
      if (owner) {
        // The persisted terminal session is already deleted; stop the Mesh worker runtime best-effort without blocking or failing deletion.
        this.scheduleWorkerRuntimeStop(currentSession, owner);
      }
    }
    return deleted;
  }

  private scheduleWorkerRuntimeStop(session: TerminalSession, owner: CurrentUser): void {
    const controller = new AbortController();
    const entry: { controller: AbortController; promise: Promise<void> } = {
      controller,
      promise: Promise.resolve(),
    };
    entry.promise = runWithExecutionOwner(owner, async () => {
      await this.stopWorkerRuntimeBestEffort(session, controller.signal);
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      log.warn("Failed to confirm Mesh terminal runtime stop after deletion", {
        terminalSessionId: session.config.id,
        nodeId: session.config.executionHostBinding.host.kind === "mesh"
          ? session.config.executionHostBinding.host.nodeId
          : undefined,
        error: String(error),
      });
    }).finally(() => {
      this.pendingWorkerStops.delete(entry);
    });
    this.pendingWorkerStops.add(entry);
  }

  private async stopWorkerRuntimeBestEffort(
    session: TerminalSession,
    signal?: AbortSignal,
  ): Promise<void> {
    const host = session.config.executionHostBinding.host;
    if (host.kind !== "mesh") return;
    try {
      const registration = await getWorkerRegistration(host.nodeId, requireExecutionOwnerUserId());
      if (!registration || registration.grantStatus !== "active" || !supportsExecutionHostCapability(
        registration.workerCapabilities ?? {}, "interactiveTerminal", INTERACTIVE_TERMINAL_RETENTION_VERSION,
      )) return;
      await stopMeshTerminalRuntime(host.nodeId, session.config.id, signal);
    } catch (error) {
      if (signal?.aborted) return;
      log.warn("Failed to confirm Mesh terminal runtime stop after deletion", {
        terminalSessionId: session.config.id,
        nodeId: host.nodeId,
        error: String(error),
      });
    }
  }
}

export const terminalSessionManager = new TerminalSessionManager();

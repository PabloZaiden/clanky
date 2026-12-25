/**
 * Controller-side orchestration for checking provider authentication status
 * and managing interactive provider sign-in sessions on local and Mesh
 * execution hosts.
 */

import {
  PROVIDER_AUTH_BASE_VERSION,
  executionHostRefsEqual,
  serializeExecutionHostRef,
  supportsExecutionHostCapability,
  type ExecutionHostBinding,
  type ExecutionHostRef,
} from "@/shared/execution-host";
import type {
  ExecutionHostProviderAuthStatusResponse,
  ProviderAuthSessionSnapshot,
  ProviderAuthStatus,
  StartProviderAuthSessionRequest,
  SubmitProviderAuthSessionInputRequest,
} from "@/shared/provider-auth";
import type { AgentProvider } from "@/shared/settings";
import { DomainError } from "../domain/domain-error";
import { requireExecutionOwnerUserId } from "../context/user-context";
import { getWorkspace } from "../persistence/workspaces";
import { closeCommandExecutor } from "./command-executor";
import { executionHostService, type ExecutionHostScope } from "./execution-host-service";
import { meshHealthService } from "./mesh-health-service";
import { invalidateModelsForExecutionHost } from "./model-discovery";

interface TrackedProviderAuthSession {
  ownerUserId: string;
  hostKey: string;
  binding: ExecutionHostBinding;
  providerID: AgentProvider;
  createdAtMs: number;
  terminalAtMs: number | null;
  modelsInvalidated: boolean;
}

const SESSION_TRACK_TTL_MS = 30 * 60 * 1000;
const TERMINAL_TRACK_RETENTION_MS = 60_000;
const TERMINAL_STATES = new Set(["completed", "failed", "expired", "cancelled"]);

function hostRefKey(ref: ExecutionHostRef): string {
  return serializeExecutionHostRef(ref);
}

export class ProviderAuthService {
  private readonly trackedSessions = new Map<string, TrackedProviderAuthSession>();

  private pruneTracked(): void {
    const now = Date.now();
    for (const [sessionId, entry] of this.trackedSessions) {
      if (
        now - entry.createdAtMs >= SESSION_TRACK_TTL_MS
        || (entry.terminalAtMs !== null && now - entry.terminalAtMs >= TERMINAL_TRACK_RETENTION_MS)
      ) {
        this.trackedSessions.delete(sessionId);
      }
    }
  }

  private recordSnapshotOutcome(
    tracked: TrackedProviderAuthSession,
    snapshot: ProviderAuthSessionSnapshot,
  ): void {
    if (snapshot.state === "completed" && !tracked.modelsInvalidated) {
      tracked.modelsInvalidated = true;
      invalidateModelsForExecutionHost(tracked.binding, tracked.providerID);
    }
    if (TERMINAL_STATES.has(snapshot.state) && tracked.terminalAtMs === null) {
      tracked.terminalAtMs = Date.now();
    }
  }

  private requireTrackedSession(
    sessionId: string,
    ref: ExecutionHostRef,
    userId: string,
  ): TrackedProviderAuthSession {
    this.pruneTracked();
    const tracked = this.trackedSessions.get(sessionId);
    if (
      !tracked
      || tracked.ownerUserId !== userId
      || tracked.hostKey !== hostRefKey(ref)
    ) {
      throw new DomainError(
        "provider_auth_session_not_found",
        "The provider sign-in session was not found or has expired.",
      );
    }
    return tracked;
  }

  private async resolveHostAccess(
    ref: ExecutionHostRef,
    userId: string,
    requireSupported: boolean,
  ): Promise<{ binding: ExecutionHostBinding; supported: boolean }> {
    const isWorkspaceScopedPrivate =
      ref.kind === "mesh" && "scope" in ref && ref.scope === "workspace";
    const scope: ExecutionHostScope = isWorkspaceScopedPrivate ? "private" : "global";

    if (isWorkspaceScopedPrivate) {
      const workspace = await getWorkspace(ref.workspaceId);
      if (!workspace || !executionHostRefsEqual(workspace.executionHostBinding.host, ref)) {
        throw new DomainError(
          "execution_host_unavailable",
          "The selected execution host is unavailable.",
        );
      }
    }

    if (requireSupported) {
      await executionHostService.requireCapability(
        ref,
        "providerAuth",
        scope,
        userId,
        PROVIDER_AUTH_BASE_VERSION,
      );
      const binding = await executionHostService.getBinding(ref, scope, userId);
      return { binding, supported: true };
    }

    let descriptor = (await executionHostService.listHosts(scope, { userId }))
      .find((entry) => executionHostRefsEqual(entry.ref, ref));
    if (!descriptor) {
      throw new DomainError(
        "execution_host_unavailable",
        "The selected execution host is unavailable.",
      );
    }
    let supported = supportsExecutionHostCapability(
      descriptor.capabilities,
      "providerAuth",
      PROVIDER_AUTH_BASE_VERSION,
    );
    if (!supported && ref.kind === "mesh") {
      try {
        await meshHealthService.refreshWorker(userId, ref.nodeId);
        descriptor = (await executionHostService.listHosts(scope, { userId }))
          .find((entry) => executionHostRefsEqual(entry.ref, ref));
        supported = Boolean(
          descriptor && supportsExecutionHostCapability(
            descriptor.capabilities,
            "providerAuth",
            PROVIDER_AUTH_BASE_VERSION,
          ),
        );
      } catch {
        // Keep the last known capability snapshot when refresh fails.
      }
    }
    return {
      binding: await executionHostService.getBinding(ref, scope, userId),
      supported,
    };
  }

  private async runOnHost<T>(
    ref: ExecutionHostRef,
    userId: string,
    operationId: string,
    callback: (executor: Awaited<ReturnType<typeof executionHostService.getCommandExecutorForRef>>) => Promise<T>,
  ): Promise<T> {
    const executor = await executionHostService.getCommandExecutorForRef(ref, {
      operationId,
      directory: ".",
      localUserId: userId,
    });
    try {
      return await callback(executor);
    } finally {
      closeCommandExecutor(executor);
    }
  }

  async getStatus(
    ref: ExecutionHostRef,
    options: {
      providers?: AgentProvider[];
      userId?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<ExecutionHostProviderAuthStatusResponse> {
    const userId = options.userId ?? requireExecutionOwnerUserId();
    const { supported } = await this.resolveHostAccess(ref, userId, false);
    if (!supported) {
      return {
        supported: false,
        providers: [],
      };
    }

    const providers = await this.runOnHost(
      ref,
      userId,
      `provider-auth-status:${ref.nodeId}`,
      async (executor) =>
        await executor.executeProviderAuthOperation(
          {
            operation: "status",
            ...(options.providers && options.providers.length > 0
              ? { providers: options.providers }
              : {}),
          },
          options.signal,
        ) as ProviderAuthStatus[],
    );

    return {
      supported: true,
      providers,
    };
  }

  async startSession(
    ref: ExecutionHostRef,
    request: StartProviderAuthSessionRequest,
    options: { userId?: string; signal?: AbortSignal } = {},
  ): Promise<ProviderAuthSessionSnapshot> {
    const userId = options.userId ?? requireExecutionOwnerUserId();
    const { binding } = await this.resolveHostAccess(ref, userId, true);

    const snapshot = await this.runOnHost(
      ref,
      userId,
      `provider-auth-start:${ref.nodeId}`,
      async (executor) =>
        await executor.executeProviderAuthOperation(
          {
            operation: "start",
            request,
          },
          options.signal,
        ) as ProviderAuthSessionSnapshot,
    );

    if (snapshot.state === "completed") {
      invalidateModelsForExecutionHost(binding, request.providerID);
    } else if (!TERMINAL_STATES.has(snapshot.state)) {
      this.pruneTracked();
      this.trackedSessions.set(snapshot.sessionId, {
        ownerUserId: userId,
        hostKey: hostRefKey(ref),
        binding,
        providerID: request.providerID,
        createdAtMs: Date.now(),
        terminalAtMs: null,
        modelsInvalidated: false,
      });
    }

    return snapshot;
  }

  async pollSession(
    ref: ExecutionHostRef,
    sessionId: string,
    options: { userId?: string; signal?: AbortSignal } = {},
  ): Promise<ProviderAuthSessionSnapshot> {
    const userId = options.userId ?? requireExecutionOwnerUserId();
    const tracked = this.requireTrackedSession(sessionId, ref, userId);
    await this.resolveHostAccess(ref, userId, true);

    const snapshot = await this.runOnHost(
      ref,
      userId,
      `provider-auth-poll:${ref.nodeId}`,
      async (executor) =>
        await executor.executeProviderAuthOperation(
          {
            operation: "poll",
            sessionId,
          },
          options.signal,
        ) as ProviderAuthSessionSnapshot,
    );

    this.recordSnapshotOutcome(tracked, snapshot);
    return snapshot;
  }

  async submitSessionInput(
    ref: ExecutionHostRef,
    sessionId: string,
    input: SubmitProviderAuthSessionInputRequest,
    options: { userId?: string; signal?: AbortSignal } = {},
  ): Promise<ProviderAuthSessionSnapshot> {
    const userId = options.userId ?? requireExecutionOwnerUserId();
    const tracked = this.requireTrackedSession(sessionId, ref, userId);
    await this.resolveHostAccess(ref, userId, true);

    const snapshot = await this.runOnHost(
      ref,
      userId,
      `provider-auth-submit:${ref.nodeId}`,
      async (executor) =>
        await executor.executeProviderAuthOperation(
          {
            operation: "submit",
            sessionId,
            input,
          },
          options.signal,
        ) as ProviderAuthSessionSnapshot,
    );

    this.recordSnapshotOutcome(tracked, snapshot);
    return snapshot;
  }

  async cancelSession(
    ref: ExecutionHostRef,
    sessionId: string,
    options: { userId?: string; signal?: AbortSignal } = {},
  ): Promise<{ cancelled: true }> {
    const userId = options.userId ?? requireExecutionOwnerUserId();
    const tracked = this.trackedSessions.get(sessionId);
    if (!tracked || tracked.ownerUserId !== userId || tracked.hostKey !== hostRefKey(ref)) {
      return { cancelled: true };
    }
    await this.resolveHostAccess(ref, userId, true);

    await this.runOnHost(
      ref,
      userId,
      `provider-auth-cancel:${ref.nodeId}`,
      async (executor) =>
        await executor.executeProviderAuthOperation(
          {
            operation: "cancel",
            sessionId,
          },
          options.signal,
        ),
    );

    if (this.trackedSessions.get(sessionId) === tracked) {
      this.trackedSessions.delete(sessionId);
    }
    return { cancelled: true };
  }
}

export const providerAuthService = new ProviderAuthService();

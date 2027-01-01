/**
 * Worker-side bounded registry for provider authentication checks and
 * interactive sign-in sessions. Runs on both local and Mesh execution hosts.
 */

import type {
  ProviderAuthSessionSnapshot,
  ProviderAuthStatus,
  WorkerProviderAuthOperation,
  WorkerProviderAuthOperationResult,
} from "@/shared/provider-auth";
import { AGENT_PROVIDER_IDS, type AgentProvider } from "@/shared/settings";
import { DomainError } from "../../domain/domain-error";
import { checkClaudeAuthStatus } from "./claude";
import { checkCodexAuthStatus, startCodexAuthSession } from "./codex";
import { checkCopilotAuthStatus, startCopilotAuthSession } from "./copilot";
import { checkGrokAuthStatus, startGrokAuthSession } from "./grok";
import { checkOpenCodeAuthStatus, startOpenCodeAuthSession } from "./opencode2";
import type { ActiveProviderAuthSession } from "./types";

const MAX_ACTIVE_SESSIONS = 16;
const TERMINAL_RETENTION_MS = 60_000;
const SWEEP_INTERVAL_MS = 30_000;

export interface WorkerProviderAuthContext {
  ownerScope: string;
  directory: string;
  signal?: AbortSignal;
}

async function checkSingleProviderStatus(
  providerID: AgentProvider,
  directory: string,
  signal?: AbortSignal,
): Promise<ProviderAuthStatus> {
  switch (providerID) {
    case "copilot":
      return await checkCopilotAuthStatus(directory, signal);
    case "codex":
      return await checkCodexAuthStatus(directory, signal);
    case "opencode":
      return await checkOpenCodeAuthStatus(directory, signal);
    case "claude":
      return await checkClaudeAuthStatus(directory, signal);
    case "grok":
      return await checkGrokAuthStatus(directory, signal);
  }
}

export class WorkerProviderAuthManager {
  private readonly sessions = new Map<string, ActiveProviderAuthSession>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  private ensureSweepTimer(): void {
    if (this.sweepTimer || this.sessions.size === 0) return;
    this.sweepTimer = setInterval(() => {
      void this.sweepExpiredSessions();
    }, SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  private stopSweepTimerIfIdle(): void {
    if (this.sessions.size === 0 && this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  private async sweepExpiredSessions(): Promise<void> {
    const now = Date.now();
    const toRemove: ActiveProviderAuthSession[] = [];
    for (const session of this.sessions.values()) {
      // Touch snapshot() so overdue sessions transition to expired and close.
      session.snapshot();
      if (session.terminalAtMs !== null && now - session.terminalAtMs >= TERMINAL_RETENTION_MS) {
        toRemove.push(session);
      }
    }
    for (const session of toRemove) {
      this.sessions.delete(session.sessionId);
      await session.close().catch(() => {});
    }
    this.stopSweepTimerIfIdle();
  }

  private requireOwnedSession(sessionId: string, ownerScope: string): ActiveProviderAuthSession {
    const session = this.sessions.get(sessionId);
    if (!session || session.ownerScope !== ownerScope) {
      throw new DomainError(
        "provider_auth_session_not_found",
        "The provider sign-in session was not found or has expired.",
      );
    }
    return session;
  }

  async execute(
    operation: WorkerProviderAuthOperation,
    context: WorkerProviderAuthContext,
  ): Promise<WorkerProviderAuthOperationResult> {
    await this.sweepExpiredSessions();

    switch (operation.operation) {
      case "status": {
        const targets = operation.providers && operation.providers.length > 0
          ? [...new Set(operation.providers)]
          : [...AGENT_PROVIDER_IDS];
        return await Promise.all(
          targets.map((providerID) =>
            checkSingleProviderStatus(providerID, context.directory, context.signal),
          ),
        );
      }

      case "start": {
        const activeCount = [...this.sessions.values()].filter(
          (entry) => entry.terminalAtMs === null,
        ).length;
        if (activeCount >= MAX_ACTIVE_SESSIONS) {
          throw new DomainError(
            "provider_auth_capacity_exceeded",
            "Too many provider sign-in sessions are currently active on this execution host.",
          );
        }

        const sessionId = crypto.randomUUID();
        const startOptions = {
          sessionId,
          ownerScope: context.ownerScope,
          directory: context.directory,
          signal: context.signal,
        };

        let session: ActiveProviderAuthSession;
        const { request } = operation;
        if (request.providerID === "copilot") {
          session = await startCopilotAuthSession(request, startOptions);
        } else if (request.providerID === "codex") {
          session = await startCodexAuthSession(request, startOptions);
        } else if (request.providerID === "opencode") {
          session = await startOpenCodeAuthSession(request, startOptions);
        } else if (request.providerID === "grok") {
          session = await startGrokAuthSession(request, startOptions);
        } else {
          throw new DomainError(
            "provider_auth_unsupported",
            "Interactive sign-in is not supported for this provider.",
          );
        }

        if (context.signal?.aborted) {
          await session.cancel().catch(() => {});
          throw new DomainError(
            "provider_auth_cancelled",
            "The provider sign-in request was cancelled.",
          );
        }

        const snapshot: ProviderAuthSessionSnapshot = session.snapshot();
        if (session.terminalAtMs === null) {
          this.sessions.set(sessionId, session);
          this.ensureSweepTimer();
        } else {
          await session.close().catch(() => {});
        }
        return snapshot;
      }

      case "poll": {
        const session = this.requireOwnedSession(operation.sessionId, context.ownerScope);
        return await session.poll();
      }

      case "submit": {
        const session = this.requireOwnedSession(operation.sessionId, context.ownerScope);
        return await session.submit(operation.input);
      }

      case "cancel": {
        const session = this.sessions.get(operation.sessionId);
        if (session && session.ownerScope === context.ownerScope) {
          this.sessions.delete(operation.sessionId);
          await session.cancel();
          this.stopSweepTimerIfIdle();
        }
        return { cancelled: true };
      }
    }
  }

  async closeForOwner(ownerScope: string): Promise<void> {
    const owned = [...this.sessions.values()].filter((entry) => entry.ownerScope === ownerScope);
    for (const session of owned) {
      this.sessions.delete(session.sessionId);
    }
    await Promise.allSettled(owned.map((session) => session.cancel()));
    this.stopSweepTimerIfIdle();
  }

  async closeAll(): Promise<void> {
    const all = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled(all.map((session) => session.cancel()));
    this.stopSweepTimerIfIdle();
  }
}

export const workerProviderAuthManager = new WorkerProviderAuthManager();

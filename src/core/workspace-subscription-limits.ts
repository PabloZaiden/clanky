/**
 * Standalone provider subscription-limit lookup and per-workspace controller cache.
 */

import type {
  WorkspaceProviderSubscriptionLimits,
  WorkspaceSubscriptionLimitsResponse,
} from "@/contracts/schemas/harness-usage";
import { getAgentExecutionHostCapability } from "@/shared/execution-host";
import {
  supportsStandaloneSubscriptionLimits,
  type SubscriptionLimitsSnapshot,
} from "@/shared/harness-usage";
import {
  getWorkspaceAgents,
  hasWorkspaceAdapter,
  type HarnessAdapter,
} from "@/shared/settings";
import type { Workspace } from "@/shared/workspace";
import { requireExecutionOwnerUserId } from "../context/user-context";
import { DomainError } from "../domain/domain-error";
import { backendManager } from "./backend-manager";
import { executionHostService } from "./execution-host-service";

const MAX_CACHE_ENTRIES = 256;

export class WorkspaceSubscriptionLimitsService {
  private readonly cache = new Map<string, SubscriptionLimitsSnapshot>();
  private readonly inFlight = new Map<string, Promise<SubscriptionLimitsSnapshot | null>>();

  private cacheKey(workspace: Workspace, adapter: HarnessAdapter): string {
    return JSON.stringify([
      requireExecutionOwnerUserId(),
      workspace.id,
      workspace.executionHostBinding.targetKey,
      adapter,
      workspace.directory,
    ]);
  }

  private setCached(key: string, limits: SubscriptionLimitsSnapshot | null): void {
    if (!limits || limits.items.length === 0) {
      this.cache.delete(key);
      return;
    }
    this.cache.delete(key);
    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, limits);
  }

  private buildProvidersSnapshot(workspace: Workspace): WorkspaceProviderSubscriptionLimits[] {
    return getWorkspaceAgents(workspace.serverSettings).map((agent) => {
      const supported = supportsStandaloneSubscriptionLimits(agent.adapter);
      return {
        adapter: agent.adapter,
        provider: agent.provider,
        supported,
        limits: supported ? (this.cache.get(this.cacheKey(workspace, agent.adapter)) ?? null) : null,
      };
    });
  }

  getCached(workspace: Workspace, adapter?: HarnessAdapter): WorkspaceSubscriptionLimitsResponse {
    const providers = this.buildProvidersSnapshot(workspace);
    const providersField = providers.length > 1 ? { providers } : {};
    if (adapter) {
      const matched = providers.find((entry) => entry.adapter === adapter);
      if (matched) {
        return {
          supported: matched.supported,
          limits: matched.limits,
          ...providersField,
        };
      }
      const supported = supportsStandaloneSubscriptionLimits(adapter);
      return {
        supported,
        limits: supported ? (this.cache.get(this.cacheKey(workspace, adapter)) ?? null) : null,
        ...providersField,
      };
    }
    const primary = providers.find((entry) => entry.adapter === workspace.serverSettings.agent.adapter && entry.supported)
      ?? providers.find((entry) => entry.supported);
    return {
      supported: Boolean(primary),
      limits: primary?.limits ?? null,
      ...providersField,
    };
  }

  private async refreshAdapter(
    workspace: Workspace,
    adapter: HarnessAdapter,
  ): Promise<SubscriptionLimitsSnapshot | null> {
    if (!supportsStandaloneSubscriptionLimits(adapter)) {
      throw new DomainError(
        "harness_unsupported_feature",
        "This provider does not support checking subscription limits without an active session.",
      );
    }
    await executionHostService.requireBindingCapability(
      workspace.executionHostBinding,
      getAgentExecutionHostCapability(adapter),
      undefined,
      1,
    );

    const key = this.cacheKey(workspace, adapter);
    let pending = this.inFlight.get(key);
    if (!pending) {
      pending = (async () => {
        const limits = await backendManager.withWorkspaceBackend(
          {
            workspaceId: workspace.id,
            directory: workspace.directory,
            adapter,
            expectedBinding: workspace.executionHostBinding,
          },
          async (backend) => {
            if (!backend.getSubscriptionLimits) {
              throw new DomainError(
                "harness_unsupported_feature",
                "This provider does not support checking subscription limits without an active session.",
              );
            }
            return await backend.getSubscriptionLimits(workspace.directory);
          },
        );
        const normalized = limits && limits.items.length > 0 ? limits : null;
        this.setCached(key, normalized);
        return normalized;
      })().finally(() => {
        if (this.inFlight.get(key) === pending) {
          this.inFlight.delete(key);
        }
      });
      this.inFlight.set(key, pending);
    }

    return await pending;
  }

  async refresh(
    workspace: Workspace,
    adapter?: HarnessAdapter,
  ): Promise<WorkspaceSubscriptionLimitsResponse> {
    if (adapter) {
      if (!hasWorkspaceAdapter(workspace.serverSettings, adapter)) {
        throw new DomainError(
          "workspace_provider_not_enabled",
          `The selected provider (${adapter}) is not enabled for this workspace.`,
          { details: { workspaceId: workspace.id, adapter } },
        );
      }
      const limits = await this.refreshAdapter(workspace, adapter);
      const providers = this.buildProvidersSnapshot(workspace);
      return {
        supported: true,
        limits,
        ...(providers.length > 1 ? { providers } : {}),
      };
    }

    const supportedAgents = getWorkspaceAgents(workspace.serverSettings).filter((agent) =>
      supportsStandaloneSubscriptionLimits(agent.adapter),
    );
    if (supportedAgents.length === 0) {
      throw new DomainError(
        "harness_unsupported_feature",
        "This workspace has no provider that supports checking subscription limits without an active session.",
      );
    }
    if (supportedAgents.length === 1) {
      const limits = await this.refreshAdapter(workspace, supportedAgents[0]!.adapter);
      const providers = this.buildProvidersSnapshot(workspace);
      return {
        supported: true,
        limits,
        ...(providers.length > 1 ? { providers } : {}),
      };
    }

    const results = await Promise.allSettled(
      supportedAgents.map((agent) => this.refreshAdapter(workspace, agent.adapter)),
    );
    const firstRejection = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    const anySucceeded = results.some((result) => result.status === "fulfilled");
    if (!anySucceeded && firstRejection) {
      throw firstRejection.reason;
    }
    return this.getCached(workspace);
  }
}

export const workspaceSubscriptionLimitsService = new WorkspaceSubscriptionLimitsService();

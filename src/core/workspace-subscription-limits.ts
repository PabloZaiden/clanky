/**
 * Standalone provider subscription-limit lookup and per-workspace controller cache.
 */

import type { WorkspaceSubscriptionLimitsResponse } from "@/contracts/schemas/harness-usage";
import { getAgentExecutionHostCapability } from "@/shared/execution-host";
import {
  supportsStandaloneSubscriptionLimits,
  type SubscriptionLimitsSnapshot,
} from "@/shared/harness-usage";
import type { Workspace } from "@/shared/workspace";
import { requireExecutionOwnerUserId } from "../context/user-context";
import { DomainError } from "../domain/domain-error";
import { backendManager } from "./backend-manager";
import { executionHostService } from "./execution-host-service";

const MAX_CACHE_ENTRIES = 256;

export class WorkspaceSubscriptionLimitsService {
  private readonly cache = new Map<string, SubscriptionLimitsSnapshot>();
  private readonly inFlight = new Map<string, Promise<SubscriptionLimitsSnapshot | null>>();

  private cacheKey(workspace: Workspace): string {
    return JSON.stringify([
      requireExecutionOwnerUserId(),
      workspace.id,
      workspace.executionHostBinding.targetKey,
      workspace.serverSettings.agent.adapter,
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

  getCached(workspace: Workspace): WorkspaceSubscriptionLimitsResponse {
    const supported = supportsStandaloneSubscriptionLimits(workspace.serverSettings.agent.adapter);
    if (!supported) {
      return { supported: false, limits: null };
    }
    const key = this.cacheKey(workspace);
    return {
      supported: true,
      limits: this.cache.get(key) ?? null,
    };
  }

  async refresh(workspace: Workspace): Promise<WorkspaceSubscriptionLimitsResponse> {
    const adapter = workspace.serverSettings.agent.adapter;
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

    const key = this.cacheKey(workspace);
    let pending = this.inFlight.get(key);
    if (!pending) {
      pending = (async () => {
        const limits = await backendManager.withWorkspaceBackend(
          {
            workspaceId: workspace.id,
            directory: workspace.directory,
            settings: workspace.serverSettings,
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

    const limits = await pending;
    return { supported: true, limits };
  }
}

export const workspaceSubscriptionLimitsService = new WorkspaceSubscriptionLimitsService();

/**
 * Native task control and admission recovery; ACKs never imply process settlement.
 */

import { isDeepStrictEqual } from "node:util";
import { logHarnessFailure } from "../harness-diagnostics";
import type {
  HarnessActivitySnapshot, HarnessActivityStopResult, HarnessCapabilities,
  HarnessCleanupResult, HarnessControl, HarnessInputAdmission,
  HarnessInputRecoveryRequest, HarnessSteerRequest,
} from "@/shared/harness-control";
import { HarnessError } from "../harness-errors";
import { MAX_NATIVE_ACTIVITIES } from "@/shared/harness-control";
import type { CopilotConnection } from "./connection";
import { toCopilotMessage } from "./prompt";
import { settleCopilotWork, stopCopilotActivity } from "./work-service";
import {
  TOKEN_USAGE_FIELDS,
  type HarnessUsageSnapshot,
  type SubscriptionLimitsSnapshot,
  type TokenCounts,
} from "@/shared/harness-usage";
import { mapCopilotQuotaProjection } from "./subscription-limits";
import { SUBSCRIPTION_LIMIT_POLL_INTERVAL_MS } from "../subscription-limits";

export class CopilotControl implements HarnessControl {
  private readonly quotaRefreshedAt = new Map<string, number>();
  private readonly subscriptionLimits = new Map<string, SubscriptionLimitsSnapshot>();

  constructor(private readonly connection: CopilotConnection) {}

  get capabilities(): HarnessCapabilities {
    return {
      adapter: "copilot", experimental: true,
      steering: "active-session", activity: "native",
      stopScopes: ["child-execution", "command"],
      questionPolicy: "session",
      clankyControlTools: true,
      secretFiles: 1,
      history: "completed",
      subagentHistory: "completed",
      subagentCheckpoints: 1,
      usage: "tokens",
      subscriptionLimits: 1,
      customInstructions: 1,
      sessionFork: 1,
    };
  }

  private async readSubscriptionLimits(sessionId: string, force = false): Promise<SubscriptionLimitsSnapshot | undefined> {
    const native = this.connection.requireServices().sessions.get(sessionId).native;
    const quota = native.rpc.quota;
    if (!quota?.get) return undefined;

    const previous = this.subscriptionLimits.get(sessionId);
    const now = Date.now();
    const lastRefresh = this.quotaRefreshedAt.get(sessionId) ?? 0;
    const refreshDue = force || lastRefresh === 0 || now - lastRefresh >= SUBSCRIPTION_LIMIT_POLL_INTERVAL_MS;

    try {
      let projection = await quota.get();
      let refreshed = false;
      if (refreshDue && quota.refresh) {
        this.quotaRefreshedAt.set(sessionId, now);
        try {
          projection = await quota.refresh();
          refreshed = true;
        } catch {
          // Keep the local projection if remote quota refresh fails or is unsupported.
        }
      }
      const mapped = mapCopilotQuotaProjection(projection, new Date().toISOString());
      if (mapped) {
        const next = !refreshed && previous && isDeepStrictEqual({ ...previous, observedAt: mapped.observedAt }, mapped)
          ? previous
          : mapped;
        if (this.subscriptionLimits.size >= 256 && !this.subscriptionLimits.has(sessionId)) {
          this.subscriptionLimits.clear();
          this.quotaRefreshedAt.clear();
        }
        this.subscriptionLimits.set(sessionId, next);
        return next;
      }
      this.subscriptionLimits.delete(sessionId);
      return undefined;
    } catch {
      return previous;
    }
  }

  async getUsage(sessionId: string, options?: { forceRefreshLimits?: boolean }): Promise<HarnessUsageSnapshot> {
    const native = this.connection.requireServices().sessions.get(sessionId).native;
    const metrics = await native.rpc.usage.getMetrics();
    const tokens: TokenCounts = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    // Session model totals already include child agents; agentMetrics is a breakdown.
    const models: NonNullable<HarnessUsageSnapshot["models"]> = [];
    for (const [model, metric] of Object.entries(metrics.modelMetrics)) {
      if (!metric) continue;
      const counts: TokenCounts = {};
      for (const field of TOKEN_USAGE_FIELDS) {
        const value = metric.usage[field];
        if (value !== undefined) {
          counts[field] = value;
          tokens[field] = (tokens[field] ?? 0) + value;
        }
      }
      models.push({ model, tokens: counts });
    }
    const subscriptionLimits = await this.readSubscriptionLimits(sessionId, options?.forceRefreshLimits);
    return {
      observedAt: new Date().toISOString(), coverage: "complete",
      contributors: [{ id: sessionId, tokens }], models,
      ...(subscriptionLimits ? { subscriptionLimits } : {}),
    };
  }

  async getActivity(sessionId: string, options?: { principalOnly?: boolean }): Promise<HarnessActivitySnapshot> {
    if (!this.connection.isConnected()) return { observation: "unavailable", reason: "disconnected" };
    const session = this.connection.requireServices().sessions.get(sessionId).native;
    if (options?.principalOnly) {
      const { processing } = await session.rpc.metadata.isProcessing();
      return { observation: "available", coverage: "partial", observedAt: new Date().toISOString(), principalProcessing: processing, activities: [] };
    }
    await session.rpc.tasks.refresh();
    const [listing, processing] = await Promise.all([
      session.rpc.tasks.list(), session.rpc.metadata.isProcessing(),
    ]);
    if (listing.tasks.length > MAX_NATIVE_ACTIVITIES) throw new HarnessError("harness_event_gap", "Native activity observation capacity reached.");
    return {
      observation: "available",
      coverage: listing.tasks.some((task) => task.type === "client") ? "partial" : "native",
      observedAt: new Date().toISOString(),
      principalProcessing: processing.processing,
      activities: listing.tasks.map((task) => ({
        id: task.id,
        kind: task.type === "agent" ? "subagent" : task.type === "shell" ? "process" : "external",
        description: task.description.slice(0, 4096),
        status: task.status === "cancelled" ? "stopped" : task.status === "orphaned" ? "unknown" : task.status,
        ownership: task.type === "client" ? "unverified" : "owned",
        workspaceWrites: task.type === "client" ? "unknown" : "possible",
        native: { adapter: "copilot", conversationId: sessionId, activityId: task.id },
        spawningToolCallId: task.type === "agent" ? task.toolCallId : undefined,
        requestedModel: task.type === "agent" ? task.model ?? undefined : undefined,
        effectiveModel: task.type === "agent" ? task.resolvedModel ?? undefined : undefined,
        lastActivity: task.type === "agent" ? task.latestResponse?.slice(-4096) : undefined,
      })),
    };
  }

  async stopActivity(sessionId: string, activityId: string): Promise<HarnessActivityStopResult> {
    const session = this.connection.requireServices().sessions.get(sessionId).native;
    return stopCopilotActivity(session, activityId);
  }

  async steer(sessionId: string, request: HarnessSteerRequest): Promise<HarnessInputAdmission> {
    const session = this.connection.requireServices().sessions.get(sessionId).native;
    if (request.expectedTurnId) return { status: "rejected", inputId: request.inputId, code: "turn-changed" };
    if (request.prompt.model) {
      throw new HarnessError("harness_invalid_model_option", "Steering cannot change the active model.");
    }
    if (!(await session.rpc.metadata.isProcessing()).processing) {
      return { status: "rejected", inputId: request.inputId, code: "not-running" };
    }
    this.connection.requireServices().sessions.prepareSteering(sessionId, request.clientId);
    try {
      const nativeMessageId = await session.send({ ...toCopilotMessage(request.prompt), mode: "immediate" });
      return { status: "accepted", inputId: request.inputId, nativeMessageId };
    } catch (error) {
      // A failed admission RPC may have reached the runtime. Never retry it blindly.
      logHarnessFailure(error, { adapter: "copilot", operation: "steer", conversationId: sessionId, inputId: request.inputId }, "warn");
      return { status: "unknown", inputId: request.inputId };
    }
  }

  async reconcileInput(sessionId: string, request: HarnessInputRecoveryRequest): Promise<HarnessInputAdmission> {
    if (!request.nativeMessageId) return { status: "unknown", inputId: request.inputId };
    const session = this.connection.requireServices().sessions.get(sessionId).native;
    let cursor: string | undefined;
    for (let page = 0; page < 100; page += 1) {
      const history = await session.rpc.eventLog.read({
        cursor, direction: "backward", includeEphemeral: false, max: 200,
      });
      if (history.cursorStatus !== "ok") break;
      if (history.events.some((event) => event.type === "user.message" && event.data.messageId === request.nativeMessageId)) {
        return { status: "delivered", inputId: request.inputId, nativeMessageId: request.nativeMessageId };
      }
      if (!history.hasMore) break;
      cursor = history.cursor;
    }
    return { status: "unknown", inputId: request.inputId };
  }

  async settleOwnedWork(sessionId: string): Promise<HarnessCleanupResult> {
    return settleCopilotWork(this.connection.requireServices().sessions.get(sessionId).native);
  }
}

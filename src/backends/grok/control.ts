/**
 * Harness control for Grok Build: usage, subscription limits, activity observation,
 * mid-turn steering (`_x.ai/interject`), cancellation (`session/cancel`), and cleanup.
 */

import { logHarnessFailure } from "../harness-diagnostics";
import type {
  HarnessActivitySnapshot,
  HarnessActivityStopResult,
  HarnessCapabilities,
  HarnessCleanupResult,
  HarnessControl,
  HarnessInputAdmission,
  HarnessInputRecoveryRequest,
  HarnessSteerRequest,
} from "@/shared/harness-control";
import type { HarnessUsageSnapshot } from "@/shared/harness-usage";
import { HarnessError } from "../harness-errors";
import { toGrokInterjection } from "./prompt";
import type { GrokRuntime } from "./runtime";
import type { GrokSessionService } from "./session-service";
import type { GrokQuestionCoordinator } from "./question-coordinator";

const STOP_SETTLE_WAIT_MS = 5_000;

export class GrokControl implements HarnessControl {
  readonly capabilities: HarnessCapabilities = {
    adapter: "grok",
    experimental: true,
    steering: "active-session",
    activity: "partial",
    stopScopes: [],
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

  constructor(
    private readonly resolve: () => {
      runtime: GrokRuntime;
      sessions: GrokSessionService;
      questions: GrokQuestionCoordinator;
    },
  ) {}

  async getUsage(
    rootId: string,
    options?: { forceRefreshLimits?: boolean },
  ): Promise<HarnessUsageSnapshot> {
    const { sessions } = this.resolve();
    await sessions.refreshUsage(rootId);
    await sessions.refreshSubscriptionLimits(rootId, options?.forceRefreshLimits);
    return sessions.getUsage(rootId);
  }

  async getActivity(
    rootId: string,
    options?: { principalOnly?: boolean },
  ): Promise<HarnessActivitySnapshot> {
    const { runtime, sessions } = this.resolve();
    if (!runtime.isOpen()) {
      return { observation: "unavailable", reason: "disconnected" };
    }
    const session = sessions.get(rootId);
    const principalProcessing = Boolean(session.activeTurn);
    if (options?.principalOnly) {
      return {
        observation: "available",
        coverage: "partial",
        observedAt: new Date().toISOString(),
        principalProcessing,
        activities: [],
      };
    }
    const activities = await sessions.reconcileRunningSubagents(rootId);
    return {
      observation: "available",
      coverage: "partial",
      observedAt: new Date().toISOString(),
      principalProcessing,
      activities,
    };
  }

  async abort(rootId: string): Promise<void> {
    const { runtime, sessions, questions } = this.resolve();
    const session = sessions.get(rootId);
    questions.cancelForSession(rootId);
    const active = session.activeTurn;
    if (active) {
      active.abort.abort();
      if (runtime.isOpen()) {
        try {
          await runtime.rpc.notify("session/cancel", { sessionId: rootId });
        } catch (error) {
          logHarnessFailure(error, { adapter: "grok", operation: "abort", conversationId: rootId }, "warn");
        }
      }
      await Promise.race([active.turnPromise.catch(() => {}), Bun.sleep(STOP_SETTLE_WAIT_MS)]);
    }
  }

  async stopActivity(_rootId: string, _activityId: string): Promise<HarnessActivityStopResult> {
    throw new HarnessError(
      "harness_unsupported_feature",
      "Individual subagent stop is not supported by Grok; abort the root session instead.",
    );
  }

  async steer(rootId: string, request: HarnessSteerRequest): Promise<HarnessInputAdmission> {
    const { runtime, sessions } = this.resolve();
    const session = sessions.get(rootId);
    if (request.prompt.model) {
      throw new HarnessError("harness_invalid_model_option", "Steering cannot change the active model.");
    }
    if (!session.activeTurn) {
      return { status: "rejected", inputId: request.inputId, code: "not-running" };
    }
    const payload = toGrokInterjection(request.prompt);
    try {
      const response = await runtime.rpc.request<{ status?: string }>(
        "_x.ai/interject",
        {
          sessionId: rootId,
          interjectionId: request.inputId,
          text: payload.text,
          ...(payload.content ? { content: payload.content } : {}),
        },
        { timeoutMs: 15_000 },
      );
      if (response?.status === "rejected" || response?.status === "not_running") {
        return { status: "rejected", inputId: request.inputId, code: "not-running" };
      }
      sessions.recordSteeredInput(rootId, request.inputId);
      return {
        status: "accepted",
        inputId: request.inputId,
        nativeClientInputId: request.inputId,
      };
    } catch (error) {
      logHarnessFailure(
        error,
        { adapter: "grok", operation: "steer", conversationId: rootId, inputId: request.inputId },
        "warn",
      );
      return { status: "unknown", inputId: request.inputId };
    }
  }

  async reconcileInput(
    rootId: string,
    request: HarnessInputRecoveryRequest,
  ): Promise<HarnessInputAdmission> {
    const { sessions } = this.resolve();
    sessions.get(rootId);
    const clientId = request.nativeClientInputId ?? request.inputId;
    if (sessions.hasReceivedInput(rootId, clientId)) {
      return {
        status: "delivered",
        inputId: request.inputId,
        nativeClientInputId: clientId,
      };
    }
    return { status: "unknown", inputId: request.inputId };
  }

  async settleOwnedWork(rootId: string): Promise<HarnessCleanupResult> {
    await this.abort(rootId);
    const deadline = performance.now() + STOP_SETTLE_WAIT_MS;
    for (;;) {
      const snapshot = await this.getActivity(rootId);
      if (snapshot.observation === "unavailable") {
        return { status: "unavailable", reason: snapshot.reason };
      }
      const activeIds = snapshot.activities
        .filter((activity) => ["running", "waiting", "stopping", "unknown"].includes(activity.status))
        .map((activity) => activity.id);
      if (snapshot.principalProcessing) activeIds.push(rootId);
      if (activeIds.length === 0) {
        return { status: "settled", observedAt: snapshot.observedAt };
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        return { status: "pending", activityIds: activeIds };
      }
      await Bun.sleep(Math.min(100, remaining));
    }
  }
}

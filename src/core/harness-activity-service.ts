/**
 * Owns session-lived activity observation independently of prompt consumers.
 */

import type { Backend } from "../backends/types";
import type { EventStream } from "../utils/event-stream";
import type { HarnessEvent } from "@/shared/harness-events";
import type { HarnessActivitySnapshot, HarnessConversationBinding, HarnessConversationState } from "@/shared/harness-control";
import { requireExecutionOwnerUser, runWithExecutionOwner } from "../context/user-context";
import { mergeHarnessProjection, type HarnessContext, type HarnessProjectionUpdate } from "../persistence/harness-state";
import { harnessEventEmitter } from "./event-emitter";
import { HarnessError } from "../backends/harness-errors";
import { createLogger } from "@pablozaiden/webapp/server";
import { KeyedOperationQueue } from "../utils/keyed-operation-queue";
import { isDomainError } from "../domain/domain-error";
import { HarnessUsageObserver } from "./harness-usage-observer";
import { SubagentTranscriptObserver } from "./subagent-transcript-observer";

const log = createLogger("harness-activity");

type CloseMode = "detach" | "release" | "settle";

function activityProjection(activity: HarnessActivitySnapshot): HarnessActivitySnapshot {
  if (activity.observation !== "available" || activity.activities.length <= 1000) return activity;
  // Keep the chat row small. The complete child list has its own paginated store.
  const activities = activity.activities.filter((entry) => entry.kind !== "subagent"
    || entry.ownership !== "owned" || !["completed", "idle", "failed", "stopped"].includes(entry.status));
  return activities.length === activity.activities.length ? activity : { ...activity, activities, coverage: "partial" };
}

interface Observation {
  context: HarnessContext;
  binding: HarnessConversationBinding;
  backend: Pick<Backend, "harness" | "subscribeToEvents" | "isConnected" | "readSubagentHistory" | "unchangedSubagents" | "acknowledgeEvent" | "isObservationRecovering" | "abortAllSubscriptions">;
  stream: EventStream<HarnessEvent>;
  stopped: boolean;
  interval?: ReturnType<typeof setInterval>;
  pending?: ReturnType<typeof setTimeout>;
  reconnect?: { timer: ReturnType<typeof setTimeout>; wake: () => void };
  refresh?: Promise<void>;
  backfill?: { controller: AbortController; done: Promise<void> };
  loop: Promise<void>;
  onEvent?: (event: HarnessEvent) => Promise<void>;
  failures: number;
  nextRefreshAt: number;
  usage: HarnessUsageObserver;
  subagents: SubagentTranscriptObserver;
  publish(projection: Pick<HarnessConversationState, "activity" | "cleanup">): Promise<HarnessProjectionUpdate>;
}

export class HarnessActivityService {
  private readonly observations = new Map<string, Observation>();
  private readonly operations = new KeyedOperationQueue();

  observe(context: HarnessContext, binding: HarnessConversationBinding, backend: Observation["backend"], onEvent?: Observation["onEvent"]): Promise<void> {
    return this.operations.run(this.key(context), () => this.observeCurrent(context, binding, backend, onEvent));
  }

  private async observeCurrent(context: HarnessContext, binding: HarnessConversationBinding, backend: Observation["backend"], onEvent?: Observation["onEvent"]): Promise<void> {
    if (backend.harness.capabilities.activity === "unavailable") return;
    const user = requireExecutionOwnerUser();
    if (binding.ownerId !== user.id || binding.contextId !== context.id || binding.adapter !== backend.harness.capabilities.adapter) {
      throw new HarnessError("harness_session_not_owned", "Activity observation requires the current owned conversation.");
    }
    const key = this.key(context);
    const previous = this.observations.get(key);
    if (previous?.backend === backend && previous.binding.nativeId === binding.nativeId && !previous.stopped) return;
    await this.closeCurrent(context);
    if (this.observations.size >= 1000) throw new HarnessError("harness_request_failed", "Activity observation capacity reached.");
    const stream = await backend.subscribeToEvents(binding.nativeId);
    const observation: Observation = {
      context, binding, backend, stream, stopped: false, loop: Promise.resolve(),
      failures: 0, nextRefreshAt: 0,
      usage: new HarnessUsageObserver({ context, binding, control: backend.harness }),
      subagents: new SubagentTranscriptObserver(context, binding, backend),
      onEvent: onEvent ? (event) => runWithExecutionOwner(user, () => onEvent(event)) : undefined,
      publish: (projection) => runWithExecutionOwner(user, async () => {
        const saved = await mergeHarnessProjection(context, binding, projection);
        if (saved === "changed") harnessEventEmitter.emit({ type: "harness.changed", context }, { userId: user.id });
        return saved;
      }),
    };
    this.observations.set(key, observation);
    try {
      const saved = await runWithExecutionOwner(user, () => mergeHarnessProjection(context, binding, { capabilities: backend.harness.capabilities }));
      if (saved === "invalid") throw new HarnessError("harness_session_not_owned", "The activity conversation is not persisted.");
      // The owned loop has its own visible failure path and remains alive after prompt completion.
      observation.loop = this.consume(observation).catch((error) => {
        log.error("Unable to persist observation failure", { context, error: String(error) });
      });
      observation.usage.start();
      this.scheduleRefresh(observation);
      if (!observation.stopped) observation.interval = setInterval(() => this.scheduleRefresh(observation), 5_000);
    } catch (error) {
      await this.closeCurrent(context);
      throw error;
    }
  }

  close(context: HarnessContext, mode: CloseMode = "settle"): Promise<void> {
    return this.operations.run(this.key(context), () => this.closeCurrent(context, mode));
  }

  async closeBackend(backend: Observation["backend"]): Promise<void> {
    const observations = [...this.observations.values()].filter((observation) => observation.backend === backend);
    for (const observation of observations) await this.close(observation.context);
  }

  private async closeCurrent(context: HarnessContext, mode: CloseMode = "detach"): Promise<void> {
    const observation = this.observations.get(this.key(context));
    if (!observation) return;
    this.stop(observation);
    try {
      await observation.loop;
      let settled = mode !== "settle";
      if (mode === "settle" && observation.backend.isConnected()) {
        try {
          const cleanup = await observation.backend.harness.settleOwnedWork(observation.binding.nativeId);
          if (cleanup.status !== "settled") {
            throw new HarnessError("harness_request_failed", "Native work did not settle before its final usage checkpoint.");
          }
          settled = true;
        } catch (error) {
          log.warn("Unable to settle native work before closing observation", { context, error: String(error) });
        }
      }
      await observation.usage.close();
      if (!settled) await observation.usage.markStale();
      if (observation.refresh) {
        try { await observation.refresh; } catch (error) {
          log.warn("Closing a failed activity refresh", { context, error: String(error) });
        }
      }
      await observation.backfill?.done;
      try {
        if (mode !== "detach" && observation.backend.isConnected()) {
          const activity = await observation.backend.harness.getActivity(observation.binding.nativeId);
          await observation.subagents.reconcile(activity);
          if (activity.observation === "available") await observation.subagents.recoverPending("final");
        }
      } catch (error) {
        log.warn("Unable to recover final child history", { context, error: String(error) });
      }
    } finally {
      try {
        await observation.publish({ activity: { observation: "unavailable", reason: "disconnected" } });
      } catch (error) {
        log.warn("Unable to mark harness activity disconnected on observation close", { context, error: String(error) });
      }
      try { await observation.subagents.disconnect(); } finally {
        if (this.observations.get(this.key(context)) === observation) this.observations.delete(this.key(context));
      }
    }
  }

  async settle(context: HarnessContext, binding: HarnessConversationBinding, backend: Pick<Backend, "harness">) {
    this.assertOwned(context, binding, backend);
    const cleanup = await backend.harness.settleOwnedWork(binding.nativeId);
    await this.publishCurrent(context, binding, { cleanup });
    return cleanup;
  }

  async getActivity(context: HarnessContext, binding: HarnessConversationBinding, backend: Pick<Backend, "harness">): Promise<HarnessActivitySnapshot> {
    this.assertOwned(context, binding, backend);
    const activity = await backend.harness.getActivity(binding.nativeId);
    await this.publishCurrent(context, binding, { activity: activityProjection(activity) });
    return activity;
  }

  async stopActivity(context: HarnessContext, binding: HarnessConversationBinding, backend: Pick<Backend, "harness">, activityId: string) {
    this.assertOwned(context, binding, backend);
    const result = await backend.harness.stopActivity(binding.nativeId, activityId);
    await this.getActivity(context, binding, backend);
    return result;
  }

  async refreshObservedForUser(
    userId: string,
    options?: { meshWorkerNodeId?: string },
  ): Promise<void> {
    const meshWorkerNodeId = options?.meshWorkerNodeId;
    const matching = [...this.observations.values()].filter((observation) => {
      if (observation.stopped || observation.binding.ownerId !== userId) {
        return false;
      }
      if (meshWorkerNodeId !== undefined) {
        const host = observation.binding.executionHost?.host;
        return host?.kind === "mesh" && host.nodeId === meshWorkerNodeId;
      }
      return true;
    });
    await Promise.allSettled(
      matching.map((observation) =>
        this.refresh(observation).catch((error: unknown) => this.failedRefresh(observation, error)),
      ),
    );
  }

  hasActiveObservation(context: HarnessContext, userId: string): boolean {
    const observation = this.observations.get(this.key(context));
    return Boolean(observation && !observation.stopped && observation.binding.ownerId === userId);
  }

  usageFor(binding: HarnessConversationBinding, backend: Pick<Backend, "harness">): HarnessUsageObserver | undefined {
    const observation = this.observations.get(this.key({ kind: "chat", id: binding.contextId }));
    if (!observation || observation.stopped || observation.backend !== backend
      || observation.binding.ownerId !== binding.ownerId || observation.binding.nativeId !== binding.nativeId) return;
    return observation.usage;
  }

  private assertOwned(context: HarnessContext, binding: HarnessConversationBinding, backend: Pick<Backend, "harness">): void {
    if (binding.ownerId !== requireExecutionOwnerUser().id || binding.contextId !== context.id || binding.adapter !== backend.harness.capabilities.adapter) {
      throw new HarnessError("harness_session_not_owned", "Activity control requires the current owned conversation.");
    }
  }

  private async publishCurrent(context: HarnessContext, binding: HarnessConversationBinding, projection: Pick<HarnessConversationState, "activity" | "cleanup">): Promise<void> {
    const saved = await mergeHarnessProjection(context, binding, projection);
    if (saved === "invalid") throw new HarnessError("harness_session_not_owned", "The activity conversation was replaced.");
    if (saved === "changed") harnessEventEmitter.emit({ type: "harness.changed", context }, { userId: binding.ownerId });
  }

  private async consume(observation: Observation): Promise<void> {
    let failures = 0;
    while (!observation.stopped) {
      try {
        const event = await observation.stream.next();
        if (event) {
          failures = 0;
          await observation.subagents.consume(event);
          // The serialized principal observer takes its own terminal checkpoint before the next prompt.
          if (event.scope.kind !== "principal" && (event.type === "prompt.complete" || event.type === "error")) {
            void observation.usage.refresh();
          }
          if (observation.onEvent) await observation.onEvent(event);
          await observation.backend.acknowledgeEvent?.(observation.binding.nativeId, event, "activity");
          if (event.type === "activity.changed" || event.type === "prompt.complete" || event.type === "session.status" || event.type === "tool.start" || event.type === "tool.complete") {
            this.scheduleRefresh(observation);
          }
          continue;
        }
        if (!observation.stopped) {
          observation.backfill?.controller.abort();
          await observation.publish({ activity: { observation: "unavailable", reason: "disconnected" } });
          await observation.subagents.reconcile({ observation: "unavailable", reason: "disconnected" });
        }
      } catch (error) {
        log.warn("Harness activity observation interrupted", { context: observation.context, error: String(error) });
        if (observation.backend.harness.capabilities.remoteContinuity === 1) {
          observation.backend.abortAllSubscriptions(error instanceof Error ? error
            : new HarnessError("harness_event_gap", "Native activity recovery failed.", { cause: error }));
        }
        await this.publishUnavailable(observation, error);
        await observation.subagents.reconcile({ observation: "unavailable", reason: "gap" });
        if (this.isPermanentFailure(error)) {
          this.stop(observation);
          return;
        }
      }
      observation.stream.close();
      while (!observation.stopped) {
        failures = Math.min(failures + 1, 6);
        await new Promise<void>((wake) => {
          const timer = setTimeout(wake, Math.min(30_000, 1000 * 2 ** failures));
          observation.reconnect = { timer, wake };
        });
        observation.reconnect = undefined;
        if (observation.stopped) return;
        try {
          const stream = await observation.backend.subscribeToEvents(observation.binding.nativeId);
          if (observation.stopped) { stream.close(); return; }
          observation.stream = stream;
          this.scheduleRefresh(observation);
          break;
        } catch (error) {
          await this.failedRefresh(observation, error);
        }
      }
    }
  }

  private scheduleRefresh(observation: Observation): void {
    if (observation.stopped || observation.pending || Date.now() < observation.nextRefreshAt) return;
    observation.pending = setTimeout(() => {
      observation.pending = undefined;
      void this.refresh(observation).catch((error) => this.failedRefresh(observation, error)).catch((error) => {
        log.error("Unable to persist activity refresh failure", { context: observation.context, error: String(error) });
      });
    }, 100);
  }

  private refresh(observation: Observation): Promise<void> {
    if (observation.refresh) return observation.refresh;
    const operation = (async () => {
      const activity = await observation.backend.harness.getActivity(observation.binding.nativeId);
      if (activity.observation !== "available") observation.backfill?.controller.abort();
      await observation.subagents.reconcile(activity);
      if (!observation.stopped && await observation.publish({ activity: activityProjection(activity) }) === "invalid") this.stop(observation);
      // Only one sweep owns native child cursors, even across overlapping activity notifications.
      if (!observation.stopped && activity.observation === "available" && !observation.backfill) {
        const controller = new AbortController();
        const done = observation.subagents.recoverPending(controller.signal)
          .catch((error) => {
            log.error("Unable to reconcile child history", { context: observation.context, error: String(error) });
          })
          .finally(() => { observation.backfill = undefined; });
        observation.backfill = { controller, done };
      }
      observation.failures = 0;
      observation.nextRefreshAt = 0;
    })();
    observation.refresh = operation;
    void operation.finally(() => { if (observation.refresh === operation) observation.refresh = undefined; }).catch((error) => {
      log.debug("Activity refresh rejected", { context: observation.context, error: String(error) });
    });
    return operation;
  }

  private async failedRefresh(observation: Observation, error: unknown): Promise<void> {
    const permanent = this.isPermanentFailure(error);
    log[permanent ? "error" : "warn"]("Harness activity refresh failed", { context: observation.context, error: String(error) });
    await this.publishUnavailable(observation, error);
    await observation.subagents.reconcile({ observation: "unavailable", reason: "gap" });
    if (permanent) this.stop(observation);
    else {
      observation.failures = Math.min(observation.failures + 1, 6);
      observation.nextRefreshAt = Date.now() + Math.min(30_000, 1000 * 2 ** observation.failures);
    }
  }

  private async publishUnavailable(observation: Observation, error: unknown): Promise<void> {
    observation.backfill?.controller.abort();
    if (!observation.stopped) {
      let reason: "unsupported" | "disconnected" | "gap" = "gap";
      if (isDomainError(error)) {
        if (error.code === "harness_unsupported_feature") {
          reason = "unsupported";
        } else if (
          error.code === "harness_transport_closed"
          || error.code === "harness_session_not_found"
          || error.code === "harness_session_not_owned"
        ) {
          reason = "disconnected";
        }
      }
      await observation.publish({
        activity: {
          observation: "unavailable",
          reason,
        },
      });
    }
  }

  private stop(observation: Observation): void {
    observation.stopped = true;
    observation.backfill?.controller.abort();
    observation.usage.stop();
    clearInterval(observation.interval);
    clearTimeout(observation.pending);
    if (observation.reconnect) {
      clearTimeout(observation.reconnect.timer);
      observation.reconnect.wake();
    }
    observation.stream.close();
  }

  private isPermanentFailure(error: unknown): boolean {
    return isDomainError(error) && ["harness_session_not_owned", "harness_session_not_found", "harness_unsupported_feature"].includes(error.code);
  }

  private key(context: HarnessContext): string { return `${context.kind}:${context.id}`; }
}

export const harnessActivityService = new HarnessActivityService();

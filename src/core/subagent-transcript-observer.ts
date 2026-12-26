import { createLogger } from "@pablozaiden/webapp/server";
import { setImmediate } from "node:timers/promises";
import type { Backend } from "../backends/types";
import { MAX_NATIVE_ACTIVITIES, type HarnessActivity, type HarnessActivitySnapshot, type HarnessConversationBinding } from "@/shared/harness-control";
import type { HarnessEvent } from "@/shared/harness-events";
import { SUBAGENT_CHECKPOINT_BATCH_SIZE, type Subagent, type SubagentCheckpoint, type SubagentContext } from "@/shared/subagent";
import type { PersistedMessage, ConversationLogEntry, ToolCallRecord, TranscriptEntryUpsert, TranscriptStreamEvent, StreamPosition } from "@/shared";
import { createToolCallSummary, mergeToolCallRecord } from "@/shared";
import { HarnessError } from "../backends/harness-errors";
import { harnessBindingsMatch } from "../backends/harness-binding";
import { getSubagentLog, listSubagents, retainSubagent, updateSubagent, writeSubagentEntry } from "../persistence/subagents";
import { subagentTranscriptStore } from "../persistence/transcripts/subagent-store";
import { KeyedOperationQueue } from "../utils/keyed-operation-queue";
import { StreamVersion } from "./stream-version";
import { subagentEventEmitter } from "./event-emitter";
import { requireExecutionOwnerUser, runWithExecutionOwner } from "../context/user-context";
import { reconcileHarnessDelta } from "./agent-event-transcript-interpreter";

const log = createLogger("subagent-transcripts");
const livePositions = new Map<string, { version: StreamVersion; operations: KeyedOperationQueue }>();

export function getSubagentStreamPosition(id: string): StreamPosition | undefined {
  return livePositions.get(id)?.version.position;
}

export function withSubagentSnapshot<T>(id: string, read: (position: StreamPosition | undefined) => Promise<T>): Promise<T> {
  const live = livePositions.get(id);
  return live ? live.operations.run("capture", () => read(getSubagentStreamPosition(id))) : read(undefined);
}

interface Child {
  record: Subagent;
  version: StreamVersion;
  recovered: boolean;
  recoveryFailures: number;
  nextRecoveryAt: number;
}

type CaptureBackend = Pick<Backend, "harness" | "readSubagentHistory" | "unchangedSubagents">;

function inactive(record: Subagent): boolean {
  return record.coverage === "complete" && !record.unfinishedMessageIds?.length && !record.error
    && ["completed", "idle", "stopped", "failed"].includes(record.activity.status);
}

export class SubagentTranscriptObserver {
  private readonly owner = requireExecutionOwnerUser();
  private readonly children = new Map<string, Child>();
  private readonly liveChildren = new Set<string>();
  private readonly operations = new KeyedOperationQueue();
  private restored = false;
  private inventory = new Map<string, HarnessActivity>();

  constructor(
    private readonly context: SubagentContext,
    private readonly binding: HarnessConversationBinding,
    private readonly backend: CaptureBackend,
  ) {}

  consume(event: HarnessEvent): Promise<void> {
    if (event.scope.kind !== "child" && event.type !== "activity.changed") return Promise.resolve();
    return this.operations.run("capture", () => runWithExecutionOwner(this.owner, async () => {
      if (event.type === "activity.changed" && event.activity?.kind === "subagent" && event.activity.ownership === "owned") {
        await this.child(event.activity);
      }
      if (event.scope.kind === "child") {
        const child = await this.childForEvent(event);
        if (child.record.historyCheckpoint || inactive(child.record)) {
          child.recovered = false;
          child.record = { ...child.record, historyCheckpoint: undefined };
        }
        try {
          await this.project(child, event, false);
        } catch (error) {
          log.error("Native child event could not be saved", { subagentId: child.record.id, error: String(error) });
          child.record = await updateSubagent(child.record, {
            coverage: "partial", observation: "error", error: "Some native subagent events could not be saved.",
          });
          this.changed(child);
          if (event.delivery) throw error;
        }
      }
    }));
  }

  reconcile(snapshot: HarnessActivitySnapshot): Promise<void> {
    return runWithExecutionOwner(this.owner, async () => {
      if (snapshot.observation !== "available") {
        await this.operations.run("capture", () => this.unavailable(snapshot.reason === "unsupported" ? "unsupported" : "disconnected"));
        return;
      }
      this.inventory = new Map(snapshot.activities
        .filter((entry) => entry.kind === "subagent" && entry.ownership === "owned")
        .map((entry) => [entry.id, entry]));
      if (this.restored) await this.applyInventory();
    });
  }

  private async applyInventory(signal?: AbortSignal): Promise<void> {
    let count = 0;
    for (const activity of this.inventory.values()) {
      if (++count % 32 === 0) await setImmediate();
      if (signal?.aborted) return;
      const saved = this.children.get(activity.id)?.record;
      if (saved?.observation === "connected" && this.liveChildren.has(activity.id)
        && livePositions.has(saved.id) && Bun.deepEquals(saved.activity, activity)) continue;
      await this.operations.run("capture", () => this.child(activity));
    }
  }

  private async restore(signal?: AbortSignal): Promise<void> {
    let before: string | undefined;
    do {
      const page = await listSubagents(this.context, before);
      if (signal?.aborted) return;
      const archived: Child[] = [];
      await this.operations.run("capture", async () => {
        for (const record of page.items) {
          if (this.children.has(record.activity.id) || !harnessBindingsMatch(record.binding, this.binding)) continue;
          const child = this.adopt(record, false);
          if (!this.inventory.has(record.activity.id) && inactive(record)) archived.push(child);
        }
      });
      if (archived.length) {
        await this.recoverBatch(archived, signal);
        await this.operations.run("capture", async () => {
          for (const child of archived) {
            if (child.recovered && inactive(child.record) && !this.inventory.has(child.record.activity.id)
              && !this.liveChildren.has(child.record.activity.id)) {
              this.children.delete(child.record.activity.id);
              livePositions.delete(child.record.id);
            }
          }
        });
      }
      before = page.nextCursor;
      if (before) await setImmediate();
    } while (before);
    await this.applyInventory(signal);
    if (!signal?.aborted) {
      this.restored = true;
      if (this.children.size) this.changed();
    }
  }

  recoverPending(mode: AbortSignal | "final"): Promise<void> {
    return runWithExecutionOwner(this.owner, async () => {
      const signal = mode === "final" ? undefined : mode;
      if (!this.restored) await this.restore(signal);
      const pending = [...this.children.values()].filter((child) => mode === "final"
        ? !child.recovered || !inactive(child.record) || child.record.activity.status !== "completed"
        : !child.recovered && Date.now() >= child.nextRecoveryAt);
      if (mode === "final") for (const child of pending) child.recovered = false;
      for (let index = 0; index < pending.length; index += SUBAGENT_CHECKPOINT_BATCH_SIZE) {
        if (signal?.aborted) return;
        await this.recoverBatch(pending.slice(index, index + SUBAGENT_CHECKPOINT_BATCH_SIZE), signal);
      }
    });
  }

  private async recoverBatch(batch: Child[], signal?: AbortSignal): Promise<void> {
    await this.verify(batch, signal);
    for (const child of batch) {
      if (signal?.aborted) return;
      if (child.recovered && inactive(child.record)) continue;
      await this.recover(child, signal);
    }
  }

  private async verify(batch: Child[], signal?: AbortSignal): Promise<void> {
    if (!this.backend.unchangedSubagents || this.backend.harness.capabilities.subagentCheckpoints !== 1) return;
    const candidates = new Map<string, Subagent>();
    const entries: SubagentCheckpoint[] = [];
    for (const { record } of batch) {
      if (!inactive(record) || !record.historyCheckpoint || !harnessBindingsMatch(record.binding, this.binding)) continue;
      candidates.set(record.activity.id, record);
      entries.push({ activityId: record.activity.id, checkpoint: record.historyCheckpoint });
    }
    if (!entries.length) return;
    try {
      const unchanged = await this.backend.unchangedSubagents(this.binding.nativeId, entries, signal);
      await this.operations.run("capture", async () => {
        if (signal?.aborted) return;
        for (const id of unchanged) {
          const child = this.children.get(id);
          if (child && candidates.get(id) === child.record) child.recovered = true;
        }
      });
    } catch (error) {
      if (!signal?.aborted) log.warn("Unable to verify child history; recovering from the provider", {
        adapter: this.binding.adapter, code: error instanceof HarnessError ? error.code : "harness_request_failed",
      });
    }
  }

  disconnect(): Promise<void> {
    return this.operations.run("capture", () => runWithExecutionOwner(this.owner, async () => {
      try {
        await this.unavailable("disconnected");
      } finally {
        for (const child of this.children.values()) livePositions.delete(child.record.id);
        this.children.clear();
        this.liveChildren.clear();
      }
    }));
  }

  private trackLive(id: string): void {
    if (this.liveChildren.has(id)) return;
    if (this.liveChildren.size >= MAX_NATIVE_ACTIVITIES) throw new HarnessError("harness_event_gap", "The captured native child graph exceeded its limit.");
    this.liveChildren.add(id);
  }

  private adopt(record: Subagent, notify = true): Child {
    const existing = this.children.get(record.activity.id);
    if (existing) return existing;
    // Records outside the inventory can be verified a page at a time even at live capacity.
    if (notify || this.inventory.has(record.activity.id)) this.trackLive(record.activity.id);
    const child: Child = { record, version: new StreamVersion(), recovered: false, recoveryFailures: 0, nextRecoveryAt: 0 };
    this.children.set(record.activity.id, child);
    livePositions.set(record.id, { version: child.version, operations: this.operations });
    if (notify) this.changed(child);
    return child;
  }

  private async child(activity: HarnessActivity): Promise<Child> {
    let child = this.children.get(activity.id);
    if (child) this.trackLive(activity.id);
    else child = this.adopt(await retainSubagent(this.context, this.binding, activity));
    const previous = child.record.activity;
    activity = { ...activity, parentId: activity.parentId ?? previous.parentId,
      spawningToolCallId: activity.spawningToolCallId ?? previous.spawningToolCallId };
    if (!livePositions.has(child.record.id)) livePositions.set(child.record.id, { version: child.version, operations: this.operations });
    if (!Bun.deepEquals(previous, activity) || child.record.observation !== "connected") {
      if (previous.status !== activity.status) {
        child.recovered = false;
        child.nextRecoveryAt = 0;
      }
      child.record = await updateSubagent(child.record, {
        activity, observation: "connected", historyCheckpoint: previous.status === activity.status ? child.record.historyCheckpoint : undefined,
      });
      this.changed(child);
    }
    return child;
  }

  private async childForEvent(event: HarnessEvent): Promise<Child> {
    if (event.scope.kind !== "child") throw new HarnessError("harness_event_gap", "Child capture requires an identified native actor.");
    const known = this.children.get(event.scope.activityId);
    if (known) {
      this.trackLive(event.scope.activityId);
      return known;
    }
    return this.child({
      id: event.scope.activityId, kind: "subagent", description: "Subagent",
      status: "unknown", ownership: "owned", workspaceWrites: "unknown",
      native: { adapter: this.binding.adapter, ...event.scope.native, activityId: event.scope.activityId },
    });
  }

  private async recover(child: Child, signal?: AbortSignal): Promise<void> {
    // Fetch outside the capture queue. If live events overtook this read, the next refresh
    // will reconcile again rather than overwrite newer content with a stale page.
    let record = child.record;
    let revision = child.version.position.revision;
    const apply = (operation: () => Promise<void>) => this.operations.run("capture", async () => {
      if (signal?.aborted || record !== child.record || revision !== child.version.position.revision) return false;
      try {
        await operation();
        return true;
      } finally {
        record = child.record;
        revision = child.version.position.revision;
      }
    });
    if (!this.backend.readSubagentHistory || this.backend.harness.capabilities.subagentHistory !== "completed") {
      await apply(async () => {
        child.record = await updateSubagent(child.record, { coverage: "partial", observation: "unsupported" });
        child.recovered = true;
        this.changed(child);
      });
      return;
    }
    const scan = new AbortController();
    const readSignal = signal ? AbortSignal.any([signal, scan.signal]) : scan.signal;
    try {
      let cursor: string | undefined;
      let incomplete = false;
      const reasoning = new Map<string, string>();
      do {
        if (signal?.aborted) return;
        const page = await this.backend.readSubagentHistory(this.binding.nativeId, child.record.activity.id, cursor, readSignal);
        const applied = await apply(async () => {
          for (let event of page.events) {
            if (event.scope.kind !== "child" || event.scope.activityId !== child.record.activity.id) {
              throw new HarnessError("harness_session_not_owned", "Native history returned content from another actor.");
            }
            if (event.type === "reasoning.delta") {
              if (!event.reasoningId) throw new HarnessError("harness_event_gap", "The native child reasoning has no identity.");
              if (!reasoning.has(event.reasoningId) && reasoning.size >= 1000) {
                throw new HarnessError("harness_event_gap", "Too many native child reasoning records.");
              }
              const content = event.complete ? event.content : `${reasoning.get(event.reasoningId) ?? ""}${event.content}`;
              reasoning.set(event.reasoningId, content);
              event = { ...event, content };
            }
            incomplete ||= event.type === "error" || event.type === "request.error";
            await this.project(child, event, true);
          }
          if (page.nextCursor) return;
          const partial = incomplete || page.processing || child.record.unfinishedMessageIds?.length;
          child.record = await updateSubagent(child.record, {
            coverage: partial ? "partial" : "complete", historyCheckpoint: partial ? undefined : page.checkpoint,
            observation: "connected", error: undefined,
          });
          child.recovered = true;
          child.recoveryFailures = 0;
          child.nextRecoveryAt = 0;
          this.changed(child);
        });
        if (!applied) return;
        cursor = page.nextCursor;
      } while (cursor);
    } catch (error) {
      if (signal?.aborted) return;
      log.warn("Native child history recovery failed", {
        subagentId: child.record.id, code: error instanceof HarnessError ? error.code : "harness_request_failed",
      });
      const unsupported = error instanceof HarnessError && error.code === "harness_unsupported_feature";
      await apply(async () => {
        child.record = await updateSubagent(child.record, {
          coverage: "partial", observation: unsupported ? "unsupported" : "error",
          error: "Some native subagent history could not be recovered.",
        });
        child.recovered = unsupported;
        child.recoveryFailures = Math.min(child.recoveryFailures + 1, 6);
        child.nextRecoveryAt = Date.now() + Math.min(30_000, 1000 * 2 ** child.recoveryFailures);
        this.changed(child);
      });
    } finally {
      // A live update or failed page write may abandon a paused local cursor.
      scan.abort();
    }
  }

  private async project(child: Child, event: HarnessEvent, recovered: boolean): Promise<void> {
    const timestamp = event.timestamp ?? new Date().toISOString();
    const store = subagentTranscriptStore;
    const userId = this.binding.ownerId;
    if (event.type === "message.start" || event.type === "message.delta" || event.type === "message.complete") {
      if (!event.messageId) throw new HarnessError("harness_event_gap", "The native child message has no identity.");
      const previous = await store.getMessageForUser(child.record.id, userId, event.messageId);
      const pending = new Set(child.record.unfinishedMessageIds ?? []);
      if (event.type !== "message.complete" && previous && !pending.has(event.messageId)) return;
      const delta = event.type === "message.delta"
        ? reconcileHarnessDelta(event.content, previous?.content ?? "", event.delivery?.offset) : undefined;
      if (delta === "") return;
      if (event.type === "message.start") {
        if (pending.size >= 1000) throw new HarnessError("harness_event_gap", "Too many unfinished child messages.");
        pending.add(event.messageId);
      } else if (event.type === "message.complete") pending.delete(event.messageId);
      else pending.add(event.messageId);
      child.record = { ...child.record, unfinishedMessageIds: [...pending] };
      const message: PersistedMessage = {
        id: event.messageId, role: "assistant", timestamp: previous?.timestamp ?? timestamp,
        content: event.type === "message.start" ? previous?.content ?? ""
          : event.type === "message.delta"
            ? `${previous?.content ?? ""}${delta}`
            : event.content,
        attachments: event.type === "message.complete" ? event.attachments ?? previous?.attachments : previous?.attachments,
      };
      await this.write(child, { id: message.id, kind: "message", timestamp: message.timestamp, payload: message },
        event.type === "message.delta" ? {
          type: "transcript.message.delta", messageId: message.id, role: "assistant",
          delta: delta!, baseLength: previous?.content.length ?? 0, messageTimestamp: message.timestamp,
        } : { type: "transcript.message", message });
    } else if (event.type === "user.message") {
      const id = event.messageId ?? event.scope.native?.messageId ?? event.sourceEventId;
      if (!id) throw new HarnessError("harness_event_gap", "The native child input has no identity.");
      const previous = await store.getMessageForUser(child.record.id, userId, id);
      const message: PersistedMessage = { id, role: "user", content: event.content, timestamp: previous?.timestamp ?? timestamp };
      await this.write(child, { id, kind: "message", timestamp: message.timestamp, payload: message }, { type: "transcript.message", message });
    } else if (event.type === "reasoning.delta") {
      if (!event.reasoningId) throw new HarnessError("harness_event_gap", "The native child reasoning has no identity.");
      const id = `reasoning:${event.reasoningId}`;
      const previous = await getSubagentLog(child.record.id, id);
      if (!event.complete && previous?.details?.["complete"] === true) return;
      const oldText = previous?.details?.["responseContent"];
      const content = recovered || event.complete
        ? !event.complete && typeof oldText === "string" && oldText.startsWith(event.content) ? oldText : event.content
        : `${typeof oldText === "string" ? oldText : ""}${reconcileHarnessDelta(event.content, typeof oldText === "string" ? oldText : "", event.delivery?.offset)}`;
      const entry: ConversationLogEntry = {
        id, level: "agent", message: "AI reasoning...", timestamp: previous?.timestamp ?? timestamp,
        details: { logKind: "reasoning", responseContent: content, complete: event.complete === true },
      };
      await this.write(child, { id, kind: "log", timestamp: entry.timestamp, payload: entry }, { type: "transcript.log", log: entry });
    } else if (event.type === "tool.start" || event.type === "tool.complete") {
      if (!event.toolCallId) throw new HarnessError("harness_event_gap", "The native child tool has no identity.");
      const previous = await store.getToolCallForUser(child.record.id, userId, event.toolCallId);
      if (event.type === "tool.start" && previous?.status === "completed") return;
      const tool: ToolCallRecord = mergeToolCallRecord(previous ?? undefined, {
        id: event.toolCallId, name: event.toolName, input: event.input ?? previous?.input,
        output: event.type === "tool.complete" ? event.output : previous?.output,
        ...(event.type === "tool.complete" && event.extras?.length ? { extras: event.extras } : {}),
        status: event.type === "tool.complete" ? "completed" : "running", timestamp: previous?.timestamp ?? timestamp,
      });
      await this.write(child, { id: tool.id, kind: "tool", timestamp: tool.timestamp, payload: tool },
        { type: "transcript.tool", tool: createToolCallSummary(tool) });
    } else if (event.type === "error" || event.type === "request.error") {
      const entry: ConversationLogEntry = {
        id: event.sourceEventId ?? (event.delivery
          ? `mesh-event:${event.delivery.executionId}:${event.delivery.sequence}` : crypto.randomUUID()),
        timestamp, level: "error", message: event.message,
        details: { logKind: "subagent-error" },
      };
      await this.write(child, { id: entry.id, kind: "log", timestamp, payload: entry }, { type: "transcript.log", log: entry });
      child.record = await updateSubagent(child.record, {
        ...(event.type === "error" ? { activity: { ...child.record.activity, status: "failed" as const } } : {}),
        coverage: "partial",
      });
      this.changed(child);
    } else if (event.type === "question.asked" || event.type === "question.resolved" || event.type === "permission.asked") {
      const entry: ConversationLogEntry = {
        id: `interaction:${event.requestId}:${event.type}`, timestamp, level: "agent",
        details: { logKind: "interaction" },
        message: event.type === "question.asked"
          ? `${event.questions.map((question) => question.question).join("\n")}\nAnswer in the parent conversation.`
          : event.type === "permission.asked" ? `Permission requested: ${event.permission}. Managed by the parent conversation.`
            : `Question ${event.outcome}.`,
      };
      await this.write(child, { id: entry.id, kind: "log", timestamp, payload: entry }, { type: "transcript.log", log: entry });
    } else if (!recovered && (event.type === "prompt.complete" || event.type === "session.status")) {
      const status = event.type === "prompt.complete" ? event.outcome === "interrupted" ? "stopped" : "idle"
        : event.status === "idle" ? "idle" : "running";
      child.record = await updateSubagent(child.record, { activity: { ...child.record.activity, status } });
      child.recovered = false;
      this.changed(child);
    }
  }

  private async write(child: Child, entry: TranscriptEntryUpsert, event: TranscriptStreamEvent): Promise<void> {
    await writeSubagentEntry(child.record, entry);
    child.version.advance();
    subagentEventEmitter.emit({
      type: "subagent.transcript", subagentId: child.record.id, chatId: child.record.chatId,
      timestamp: new Date().toISOString(), event, streamPosition: child.version.change,
    }, { userId: this.binding.ownerId });
  }

  private changed(child?: Child): void {
    subagentEventEmitter.emit({
      type: "subagent.changed", subagentId: child?.record.id, chatId: this.context.id,
      timestamp: new Date().toISOString(),
    }, { userId: this.binding.ownerId });
  }

  private async unavailable(observation: Subagent["observation"]): Promise<void> {
    this.restored = false;
    let detached = false;
    for (const child of this.children.values()) {
      child.recovered = false;
      // Saved reads derive disconnection from the absence of a live stream position.
      if (observation === "disconnected" && inactive(child.record)) {
        if (livePositions.delete(child.record.id)) detached = true;
        continue;
      }
      child.record = await updateSubagent(child.record, { observation });
      this.changed(child);
    }
    if (detached) this.changed();
  }
}

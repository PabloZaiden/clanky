/**
 * Owns session bindings, descendant attribution and the native lifetime stream.
 */

import type { SessionInfo as NativeSession, OpenCodeClient, OpenCodeEvent } from "@opencode/client";
import { ClientError } from "@opencode/client";
import type { AgentSession, ConfigOption, CreateSessionOptions, ForkSessionOptions, PromptInput, ResumeSessionOptions } from "../types";
import { MAX_NATIVE_ACTIVITIES, type HarnessConversationBinding } from "@/shared/harness-control";
import type { HarnessEventScope } from "@/shared/harness-events";
import type { HarnessEventHub } from "../harness-event-hub";
import { HarnessError } from "../harness-errors";
import { requireMatchingHarnessBinding } from "../harness-binding";
import type { OpenCodeModelCatalog } from "./model-catalog";
import { OpenCodeEventTranslator } from "./event-translator";
import { toOpenCodePrompt } from "./prompt";
import type { OpenCodeControlTools } from "./control-tools";
import { buildAgentInstructions } from "@/shared/agent-instructions";

interface Conversation { info: AgentSession; native: NativeSession; admitting?: boolean }
type ActivitySession = Pick<NativeSession, "id" | "parentID" | "projectID" | "location" | "title" | "agent" | "model" | "time" | "outcome">;
interface TrackedSession { rootId: string; native: ActivitySession; translator: OpenCodeEventTranslator }

export function isSessionNotFoundHttpError(error: unknown): boolean {
  if (!(error instanceof ClientError) || error.reason !== "UnexpectedStatus") {
    return false;
  }
  const cause = error.cause;
  return typeof cause === "object"
    && cause !== null
    && "status" in cause
    && cause.status === 404;
}

export class OpenCodeSessionService {
  private readonly conversations = new Map<string, Conversation>();
  private readonly tracked = new Map<string, TrackedSession>();
  private readonly observationAbort = new AbortController();
  private readonly observing: Promise<void>;
  private readonly ready = Promise.withResolvers<void>();
  private readonly operations = new Set<Promise<AgentSession>>();
  private closing = false;
  private observationFailure?: Error;
  private readonly resumes = new Map<string, { binding: HarnessConversationBinding; promise: Promise<AgentSession> }>();

  constructor(private readonly dependencies: {
    client: OpenCodeClient; directory: string; catalog: OpenCodeModelCatalog; events: HarnessEventHub;
    controlTools: OpenCodeControlTools; ensureLocationReady: (signal?: AbortSignal) => Promise<void>;
  }) {
    void this.ready.promise.catch((error: unknown) => {
      this.observationFailure = error instanceof Error ? error : new Error(String(error));
    });
    this.observing = this.observe();
  }

  create(options: CreateSessionOptions): Promise<AgentSession> {
    return this.runOperation(async () => {
      if (!options.ownership || options.directory !== this.dependencies.directory) {
        throw new HarnessError("harness_session_not_owned", "Native sessions require matching Clanky ownership.");
      }
      await this.ready.promise;
      const [, model] = await Promise.all([
        (options.ownership.controlTools || options.ownership.questionPolicy === "interactive" || options.ownership.secretFiles === 1)
          ? this.dependencies.controlTools.requireAvailable(this.dependencies.client, this.dependencies.directory, this.dependencies.ensureLocationReady)
          : Promise.resolve(),
        options.model ? this.dependencies.catalog.requireModel(options.model, undefined, options.providerID) : Promise.resolve(undefined),
      ]);
      const native = await this.dependencies.client.session.create({
        title: options.title, location: { directory: options.directory },
        model: model ? { id: model.id, providerID: model.providerID } : undefined,
        permissions: this.questionPermissions(options.ownership),
      });
      const binding: HarnessConversationBinding = { ...options.ownership, adapter: "opencode2", nativeId: native.id, directory: options.directory };
      try {
        await this.dependencies.client.session.update({ sessionID: native.id, metadata: { "clanky/binding": JSON.stringify(binding) } });
        return await this.attach(native, binding, options.customInstructions, { isNewSession: true });
      } catch (error) {
        try { await this.dependencies.client.session.remove({ sessionID: native.id }); } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], "Native session creation and rollback failed.");
        }
        throw error;
      }
    });
  }

  fork(sourceSessionId: string, options: ForkSessionOptions): Promise<AgentSession> {
    return this.runOperation(async () => {
      if (!options.ownership || options.directory !== this.dependencies.directory) {
        throw new HarnessError("harness_session_not_owned", "Native sessions require matching Clanky ownership.");
      }
      await this.ready.promise;
      const [, model] = await Promise.all([
        (options.ownership.controlTools || options.ownership.questionPolicy === "interactive" || options.ownership.secretFiles === 1)
          ? this.dependencies.controlTools.requireAvailable(this.dependencies.client, this.dependencies.directory, this.dependencies.ensureLocationReady)
          : Promise.resolve(),
        options.model ? this.dependencies.catalog.requireModel(options.model, undefined, options.providerID) : Promise.resolve(undefined),
      ]);
      const native = await this.dependencies.client.session.fork({ sessionID: sourceSessionId });
      const binding: HarnessConversationBinding = { ...options.ownership, adapter: "opencode2", nativeId: native.id, directory: options.directory };
      try {
        await this.dependencies.client.session.update({
          sessionID: native.id,
          ...(options.title ? { title: options.title } : {}),
          permissions: this.questionPermissions(options.ownership),
          metadata: { "clanky/binding": JSON.stringify(binding) },
        });
        if (model) {
          await this.dependencies.client.session.switchModel({
            sessionID: native.id,
            model: { id: model.id, providerID: model.providerID },
          });
        }
        return await this.attach(native, binding, options.customInstructions, { isNewSession: true });
      } catch (error) {
        try { await this.dependencies.client.session.remove({ sessionID: native.id }); } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], "Native session fork and rollback failed.");
        }
        throw error;
      }
    });
  }

  resume(binding: HarnessConversationBinding, options?: ResumeSessionOptions): Promise<AgentSession> {
    const pending = this.resumes.get(binding.nativeId);
    if (pending) {
      requireMatchingHarnessBinding(JSON.stringify(pending.binding), binding);
      return pending.promise;
    }
    const promise = this.runOperation(async () => {
      await this.ready.promise;
      if (binding.adapter !== "opencode2" || binding.directory !== this.dependencies.directory) {
        throw new HarnessError("harness_session_not_owned", "The native binding does not match this execution host.");
      }
      let native: NativeSession;
      try {
        native = await this.dependencies.client.session.get({ sessionID: binding.nativeId });
      } catch (error) {
        if (isSessionNotFoundHttpError(error)) {
          throw new HarnessError(
            "harness_session_not_found",
            "The owned OpenCode conversation is unavailable.",
            { cause: error },
          );
        }
        throw error;
      }
      const raw = native.metadata?.["clanky/binding"];
      requireMatchingHarnessBinding(typeof raw === "string" ? raw : undefined, binding);
      if (native.location.directory !== binding.directory || native.parentID) throw new HarnessError("harness_session_not_owned", "The native root does not match this binding.");
      if (binding.controlTools || binding.questionPolicy === "interactive" || binding.secretFiles === 1) await this.dependencies.controlTools.requireAvailable(this.dependencies.client, this.dependencies.directory, this.dependencies.ensureLocationReady);
      await this.dependencies.client.session.update({
        sessionID: native.id, permissions: this.questionPermissions(binding, native.permissions),
        metadata: { "clanky/binding": JSON.stringify(binding) },
      });
      const existing = this.conversations.get(native.id);
      const info = existing?.info ?? await this.attach(native, binding, options?.customInstructions);
      if (existing && (existing.info.binding?.controlTools !== binding.controlTools || existing.info.binding?.secretFiles !== binding.secretFiles)) await this.dependencies.controlTools.register(binding);
      if (existing) await this.instructions(native.id, binding, options?.customInstructions);
      info.binding = binding;
      if (binding.questionPolicy !== "interactive") {
        // Persisted children retain their own permission snapshots on resume.
        const descendants = await this.reconcileDescendants(native.id);
        for (const descendant of descendants) {
          const child = await this.dependencies.client.session.get({ sessionID: descendant.id });
          if (child.parentID !== descendant.parentID) throw new HarnessError("harness_session_not_owned", "The native child lineage changed during resume.");
          const permissions = this.questionPermissions(binding, child.permissions ?? []);
          if (JSON.stringify(permissions) !== JSON.stringify(child.permissions)) {
            await this.dependencies.client.session.update({ sessionID: child.id, permissions });
          }
        }
      }
      return info;
    }).finally(() => { this.resumes.delete(binding.nativeId); });
    this.resumes.set(binding.nativeId, { binding, promise });
    return promise;
  }

  private async instructions(
    sessionID: string,
    binding: HarnessConversationBinding,
    customInstructions?: string,
    options?: { isNewSession?: boolean },
  ): Promise<void> {
    const entries = this.dependencies.client.experimental.session.instructions.entry;
    const key = "clanky.guidance";
    const base = buildAgentInstructions({
      controlTools: binding.controlTools,
      operationTools: this.dependencies.controlTools.hasOperationTools(sessionID),
      htmlArtifacts: this.dependencies.controlTools.hasHtmlTools(sessionID),
      baseSkills: this.dependencies.controlTools.inheritsBaseSkills(),
      chatId: binding.controlChatId,
      customInstructions,
    });
    const sections = [
      ...(base ? [base] : []),
      ...(binding.questionPolicy === "interactive" ? [
        "When asking the user questions with the native form tool, use only plain string, select, multiselect, boolean, number, or integer fields; do not use conditional (`when`), hidden, regex/format-constrained, or external fields.",
      ] : []),
    ];
    const value = sections.length > 0 ? sections.join("\n\n") : undefined;
    if (options?.isNewSession) {
      if (value) await entries.put({ sessionID, key, value });
      return;
    }
    const current = (await entries.list({ sessionID })).find((entry) => entry.key === key);
    if (value) {
      if (current?.value !== value) await entries.put({ sessionID, key, value });
    } else if (current) await entries.remove({ sessionID, key });
  }
  private questionPermissions(
    binding: Pick<HarnessConversationBinding, "questionPolicy">,
    permissions: NonNullable<NativeSession["permissions"]> = [{ action: "*", resource: "*", effect: "allow" }],
  ) {
    if (binding.questionPolicy === "interactive") return permissions;
    return [...permissions.filter((rule) => rule.action !== "question" || rule.resource !== "*"),
      { action: "question", resource: "*", effect: "deny" as const }];
  }
  get(id: string): Conversation {
    if (this.observationFailure) throw this.observationFailure;
    const session = this.conversations.get(id);
    if (!session) throw new HarnessError("harness_session_not_found", "The owned OpenCode conversation is unavailable.");
    return session;
  }
  getInfo(id: string): AgentSession | null { return this.conversations.get(id)?.info ?? null; }
  getTracked(id: string): TrackedSession | undefined { return this.tracked.get(id); }
  async resolveOwnedRoot(id: string): Promise<string | undefined> {
    const existing = this.tracked.get(id);
    if (existing) {
      return this.conversations.has(existing.rootId) ? existing.rootId : undefined;
    }
    const chain: NativeSession[] = [];
    const visited = new Set<string>();
    let currentId: string | undefined = id;
    for (let depth = 0; depth < 16 && currentId; depth += 1) {
      if (visited.has(currentId)) return undefined;
      visited.add(currentId);
      const tracked = this.tracked.get(currentId);
      if (tracked) {
        if (!this.conversations.has(tracked.rootId)) return undefined;
        for (let index = chain.length - 1; index >= 0; index -= 1) {
          this.track(chain[index]!, tracked.rootId);
        }
        return tracked.rootId;
      }
      let session: NativeSession;
      try {
        session = await this.dependencies.client.session.get({ sessionID: currentId });
      } catch (error) {
        if (isSessionNotFoundHttpError(error)) return undefined;
        throw error;
      }
      if (session.location.directory !== this.dependencies.directory) return undefined;
      chain.push(session);
      currentId = session.parentID;
    }
    return undefined;
  }
  roots(): string[] { return [...this.conversations.keys()]; }
  descendants(rootId: string): ActivitySession[] {
    this.get(rootId);
    return [...this.tracked.values()].filter((entry) => entry.rootId === rootId && entry.native.id !== rootId).map((entry) => entry.native);
  }
  async reconcileDescendants(rootId: string, signal?: AbortSignal): Promise<NativeSession[]> {
    this.get(rootId);
    const parents = new Set([rootId]);
    const descendants: NativeSession[] = [];
    for (const parentID of parents) {
      let cursor: string | undefined;
      for (let page = 0; ; page += 1) {
        if (page >= MAX_NATIVE_ACTIVITIES / 50) throw new HarnessError("harness_event_gap", "The native descendant list exceeded its limit.");
        const result = await this.dependencies.client.session.list({ parentID, cursor, limit: 50 }, { signal });
        for (const child of result.data) {
          if (child.parentID !== parentID) throw new HarnessError("harness_session_not_owned", "The native descendant list contains a foreign session.");
          this.track(child, rootId);
          if (!parents.has(child.id)) {
            parents.add(child.id);
            descendants.push(child);
          }
        }
        if (!result.cursor.next) break;
        cursor = result.cursor.next;
      }
    }
    return descendants;
  }
  async send(id: string, prompt: PromptInput): Promise<void> {
    await this.admit(id, async (session) => {
      await this.requireIdle(id);
      if (prompt.model) {
        const changed = await this.applyModel(session, prompt.model.modelID, prompt.model.variant, prompt.model.providerID, { alreadyIdle: true });
        if (changed) await this.requireIdle(id);
      }
      this.dependencies.controlTools.begin(id, prompt.controlContext);
      try {
        await this.dependencies.client.session.prompt({ sessionID: id, delivery: "queue", ...toOpenCodePrompt(prompt) });
      } catch (error) {
        this.dependencies.controlTools.end(id);
        throw error;
      }
    });
  }
  async setModel(id: string, modelID: string, variant?: string, providerID?: string): Promise<ConfigOption[]> {
    return await this.admit(id, async (session) => {
      await this.applyModel(session, modelID, variant, providerID);
      return session.info.configOptions ?? [];
    });
  }
  private async applyModel(
    session: Conversation,
    modelID: string,
    variant?: string,
    providerID?: string,
    options?: { alreadyIdle?: boolean },
  ): Promise<boolean> {
    const id = session.info.id;
    const model = await this.dependencies.catalog.requireModel(modelID, variant, providerID);
    const known = session.native.model;
    if (
      known?.id === model.id
      && known.providerID === model.providerID
      && (variant === undefined || (known.variant ?? "") === (variant || ""))
    ) {
      return false;
    }
    const current = await this.dependencies.client.session.get({ sessionID: id });
    session.native = current;
    if (current.model?.id === model.id && current.model.providerID === model.providerID
      && (variant === undefined || (current.model.variant ?? "") === (variant || ""))) {
      return false;
    }
    if (!options?.alreadyIdle) await this.requireIdle(id);
    await this.dependencies.client.session.switchModel({ sessionID: id, model: { id: model.id, providerID: model.providerID, variant: variant || undefined } });
    session.native = await this.dependencies.client.session.get({ sessionID: id });
    await this.updateInfo(session);
    return true;
  }
  private async requireIdle(id: string): Promise<void> {
    if ((await this.dependencies.client.session.active())[id]) {
      throw new HarnessError("harness_session_busy", "The native conversation is already processing.");
    }
  }
  private async admit<T>(id: string, operation: (session: Conversation) => Promise<T>): Promise<T> {
    const session = this.get(id);
    if (session.admitting) throw new HarnessError("harness_session_busy", "A native input or model change is already being admitted.");
    session.admitting = true;
    try { return await operation(session); } finally { session.admitting = false; }
  }
  async finishOperations(): Promise<void> {
    this.closing = true;
    this.ready.reject(new HarnessError("harness_transport_closed", "Native conversations are closing."));
    await Promise.allSettled(this.operations);
  }
  async close(): Promise<void> {
    this.dependencies.controlTools.cancelAll();
    this.observationAbort.abort();
    await this.observing;
    this.dependencies.events.closeAll();
    this.conversations.clear();
    this.tracked.clear();
  }
  forget(id: string): void {
    this.get(id);
    this.dependencies.controlTools.forget(id);
    this.conversations.delete(id);
    for (const [key, entry] of this.tracked) if (entry.rootId === id) this.tracked.delete(key);
    this.dependencies.events.closeSession(id);
  }
  private async attach(
    native: NativeSession,
    binding: HarnessConversationBinding,
    customInstructions?: string,
    options?: { isNewSession?: boolean },
  ): Promise<AgentSession> {
    if (this.observationFailure) throw this.observationFailure;
    const conversation: Conversation = {
      native, info: { id: native.id, binding, title: native.title, createdAt: new Date(native.time.created).toISOString() },
    };
    await this.updateInfo(conversation);
    await this.dependencies.controlTools.register(binding);
    await this.instructions(native.id, binding, customInstructions, options);
    this.conversations.set(native.id, conversation);
    this.track(native, native.id);
    return conversation.info;
  }
  private async updateInfo(session: Conversation): Promise<void> {
    const models = await this.dependencies.catalog.getModels();
    session.info.model = session.native.model?.id;
    session.info.configOptions = [{
      id: "model", name: "Model", category: "model", type: "select",
      currentValue: session.native.model?.id ?? "", options: models.filter((model) => model.connected).map((model) => ({ value: model.modelID, name: model.modelName })),
    }];
    const variants = models.find((model) => model.modelID === session.native.model?.id
      && model.providerID === session.native.model?.providerID)?.variants;
    if (variants?.length) session.info.configOptions.push({
      id: "variant", name: "Variant", category: "thought_level", type: "select",
      currentValue: session.native.model?.variant ?? "", options: variants.map((value) => ({ value, name: value || "Default" })),
    });
  }
  private track(native: ActivitySession, rootId: string): void {
    const previous = this.tracked.get(native.id);
    if (!previous && this.tracked.size > MAX_NATIVE_ACTIVITIES) throw new HarnessError("harness_event_gap", "The native session graph exceeded its limit.");
    this.tracked.set(native.id, { rootId, native, translator: previous?.translator ?? new OpenCodeEventTranslator() });
  }
  private async observe(): Promise<void> {
    const timeout = setTimeout(() => {
      this.ready.reject(new HarnessError("harness_event_gap", "The native event stream did not become ready."));
      this.observationAbort.abort();
    }, 30_000);
    try {
      for await (const event of this.dependencies.client.event.subscribe({ signal: this.observationAbort.signal })) {
        this.ready.resolve();
        clearTimeout(timeout);
        await this.receive(event);
      }
      if (!this.observationAbort.signal.aborted) throw new HarnessError("harness_event_gap", "The native event stream ended unexpectedly.");
    } catch (error) {
      if (this.observationAbort.signal.aborted) return;
      const failure = new HarnessError("harness_event_gap", "Native session observation failed.", { cause: error });
      this.observationFailure = failure;
      this.dependencies.controlTools.cancelAll();
      this.ready.reject(failure);
      for (const id of this.conversations.keys()) this.dependencies.events.failSession(id, failure);
    } finally { clearTimeout(timeout); }
  }
  private async receive(event: OpenCodeEvent): Promise<void> {
    if (event.type === "session.created") {
      const parent = event.data.parentID ? this.tracked.get(event.data.parentID) : undefined;
      if (parent) {
        const native: ActivitySession = {
          id: event.data.sessionID, parentID: event.data.parentID, projectID: event.data.projectID,
          location: { directory: event.data.location.directory }, title: event.data.title, agent: event.data.agent, model: event.data.model,
          time: { created: event.created, updated: event.created },
        };
        this.track(native, parent.rootId);
      }
    }
    const sessionID = "durable" in event ? event.durable.aggregateID
      : "sessionID" in event.data ? event.data.sessionID : undefined;
    if (!sessionID) return;
    const tracked = this.tracked.get(sessionID);
    if (!tracked) return;
    if (tracked.rootId === sessionID && event.type === "session.execution.started" && !this.closing) {
      this.dependencies.controlTools.beginContinuation(sessionID);
    }
    if (tracked.rootId === sessionID && (
      event.type === "session.execution.succeeded" || event.type === "session.execution.interrupted"
      || event.type === "session.execution.failed"
    )) this.dependencies.controlTools.end(sessionID);
    const native = { adapter: "opencode2" as const, conversationId: tracked.native.id, activityId: tracked.native.id };
    const scope = tracked.rootId === tracked.native.id ? { kind: "principal" as const, native }
      : { kind: "child" as const, activityId: tracked.native.id, native };
    if ("durable" in event && tracked.translator.sequence !== undefined && event.durable.seq > tracked.translator.sequence + 1) {
      await this.reconcileEvents(tracked, event.durable.seq, scope);
    }
    for (const translated of tracked.translator.translate(event, scope)) this.dependencies.events.publish(tracked.rootId, translated);
  }
  private async reconcileEvents(tracked: TrackedSession, through: number, scope: HarnessEventScope): Promise<void> {
    // The public live stream omits storage-only events that still consume a sequence.
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(new HarnessError("harness_event_gap", "Native event reconciliation timed out.")), 30_000);
    const signal = AbortSignal.any([abort.signal, this.observationAbort.signal]);
    try {
      let count = 0;
      let syncedSeq: number | undefined;
      for await (const event of this.dependencies.client.session.log({
        sessionID: tracked.native.id, after: tracked.translator.sequence, follow: false,
      }, { signal })) {
        if (event.type === "log.synced") {
          if (event.aggregateID === tracked.native.id) syncedSeq = event.seq;
          break;
        }
        if (++count > 1000) throw new HarnessError("harness_event_gap", "Native event reconciliation exceeded its limit.");
        for (const translated of tracked.translator.translate(event, scope)) this.dependencies.events.publish(tracked.rootId, translated);
        if (event.durable.seq >= through) break;
      }
      if ((tracked.translator.sequence ?? -1) < through) {
        if (count === 0 && syncedSeq !== undefined && syncedSeq >= through - 1) {
          tracked.translator.advanceSequence(through - 1);
          return;
        }
        throw new HarnessError("harness_event_gap", "The native log could not reconcile the live event gap.");
      }
    } finally { clearTimeout(timeout); }
  }
  private runOperation(operation: () => Promise<AgentSession>): Promise<AgentSession> {
    if (this.closing) throw new HarnessError("harness_transport_closed", "Native conversations are closing.");
    if (this.observationFailure) throw this.observationFailure;
    if (this.conversations.size + this.operations.size >= 128) throw new HarnessError("harness_request_failed", "Native conversation capacity reached.");
    const pending = operation().finally(() => { this.operations.delete(pending); });
    this.operations.add(pending);
    return pending;
  }
}

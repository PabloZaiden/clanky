/**
 * Stable facade over the native app-server collaborators.
 */

import type {
  Backend, BackendConnectionConfig, CreateSessionOptions, ForkSessionOptions, ResumeSessionOptions, AgentSession, AgentResponse,
  ConfigOption, PromptInput,
} from "../types";
import type { HarnessConversationBinding } from "@/shared/harness-control";
import { HarnessError } from "../harness-errors";
import { CodexConnection } from "./connection";
import { CodexControl } from "./control";
import { CodexRpcError } from "./rpc-session";
import { collectCodexBuckets, mapCodexSubscriptionLimits } from "./subscription-limits";
import type { SubscriptionLimitsSnapshot } from "@/shared/harness-usage";
import { consumeHarnessPrompt } from "../harness-prompt";
import { readCodexSessionHistory, readCodexSubagentHistory, isCodexSessionProcessing } from "./session-history";
import { NativeHistoryReader } from "../native-history-reader";
import type { HarnessEvent } from "@/shared/harness-events";
import type { SubagentCheckpoint } from "@/shared/subagent";

function retryableHistoryError(error: unknown): boolean {
  return error instanceof CodexRpcError && (error.rpcCode === -32001 || error.rpcCode === -32603);
}

export class CodexBackend implements Backend {
  readonly name = "codex";
  private readonly connection = new CodexConnection();
  private readonly history = new NativeHistoryReader("codex", retryableHistoryError);
  private readonly childHistory = new NativeHistoryReader<HarnessEvent>("codex", retryableHistoryError);
  readonly harness = new CodexControl(this.connection.requireServices.bind(this.connection));

  async connect(config: BackendConnectionConfig, signal?: AbortSignal): Promise<void> {
    await this.history.close();
    await this.childHistory.close();
    await this.connection.connect(config, signal);
    this.history.open();
    this.childHistory.open();
  }
  async disconnect(): Promise<void> {
    try { await Promise.all([this.history.close(), this.childHistory.close()]); } finally { await this.connection.disconnect(); }
  }
  isConnected(): boolean { return this.connection.isConnected(); }
  createSession(options: CreateSessionOptions): Promise<AgentSession> { return this.connection.requireServices().sessions.create(options); }
  forkSession(sourceSessionId: string, options: ForkSessionOptions): Promise<AgentSession> { return this.connection.requireServices().sessions.fork(sourceSessionId, options); }
  resumeSession(binding: HarnessConversationBinding, options?: ResumeSessionOptions): Promise<AgentSession> { return this.connection.requireServices().sessions.resume(binding, options); }
  sendPromptAsync(id: string, prompt: PromptInput): Promise<void> { return this.connection.requireServices().sessions.send(id, prompt); }
  sendPrompt(id: string, prompt: PromptInput): Promise<AgentResponse> { return consumeHarnessPrompt(this, id, prompt); }
  abortSession(id: string): Promise<void> { return this.harness.abort(id); }
  async subscribeToEvents(id: string) {
    this.connection.requireServices().sessions.get(id);
    return this.connection.events.subscribe(id);
  }
  async readSessionHistory(id: string, cursor?: string) {
    const { sessions, runtime } = this.connection.requireServices();
    sessions.get(id);
    return await this.history.read({
      sessionId: id, cursor,
      source: (read) => readCodexSessionHistory(runtime.rpc, id, read),
      processing: (signal) => isCodexSessionProcessing(runtime.rpc, id, signal),
    });
  }
  async unchangedSubagents(id: string, entries: SubagentCheckpoint[], signal?: AbortSignal) {
    const { sessions, runtime } = this.connection.requireServices();
    sessions.get(id);
    const unchanged: string[] = [];
    for (const { activityId, checkpoint } of entries) {
      signal?.throwIfAborted();
      const tracked = sessions.getThread(activityId);
      if (activityId === id || tracked?.rootId !== id || tracked.thread.status.type !== "idle") continue;
      const { data } = await runtime.rpc.request("thread/turns/list", {
        threadId: activityId, limit: 1, sortDirection: "desc", itemsView: "notLoaded",
      }, signal);
      if (data[0]?.status === "completed" && data[0].id === checkpoint) unchanged.push(activityId);
    }
    return unchanged;
  }
  async readSubagentHistory(id: string, activityId: string, cursor?: string, signal?: AbortSignal) {
    const { sessions, runtime } = this.connection.requireServices();
    sessions.get(id);
    if (!sessions.getThread(activityId)) await sessions.reconcileDescendants(id, signal);
    if (sessions.getThread(activityId)?.rootId !== id || activityId === id) {
      throw new HarnessError("harness_activity_not_owned", "The native thread is not a child of this conversation.");
    }
    const page = await this.childHistory.read({
      sessionId: id, activityId, cursor, signal,
      source: (read) => readCodexSubagentHistory(runtime.rpc, activityId, read),
      processing: (recovery) => isCodexSessionProcessing(runtime.rpc, activityId, recovery),
    });
    return { events: page.events, processing: page.principalProcessing, nextCursor: page.nextCursor, checkpoint: page.checkpoint };
  }
  async replyToPermission(_requestId: string, _response: string): Promise<void> {
    throw new HarnessError("harness_unsupported_feature", "Native permissions are automatically approved.");
  }
  async replyToQuestion(requestId: string, answers: string[][]): Promise<void> { this.connection.requireServices().questions.reply(requestId, answers); }
  replyToSecret(requestId: string, value: string | null): Promise<void> { return this.connection.requireServices().sessions.secrets.reply(requestId, value); }
  async setConfigOption(id: string, configId: string, value: string): Promise<ConfigOption[]> {
    const { sessions } = this.connection.requireServices();
    if (configId === "model") return sessions.setModel(id, value);
    if (configId === "reasoning_effort") {
      const model = sessions.get(id).info.model;
      if (!model) throw new HarnessError("harness_invalid_model_option", "The native model is not resolved.");
      return sessions.setModel(id, model, value);
    }
    throw new HarnessError("harness_invalid_model_option", "The native option is unsupported.");
  }
  async setSessionModel(id: string, modelId: string): Promise<void> { await this.connection.requireServices().sessions.setModel(id, modelId); }
  abortAllSubscriptions(): void { this.connection.events.closeAll(); }
  getDirectory(): string { return this.connection.getDirectory(); }
  async getSession(id: string): Promise<AgentSession | null> { return this.connection.requireServices().sessions.getInfo(id); }
  async deleteSession(id: string): Promise<void> {
    const services = this.connection.requireServices();
    const cleanup = await this.harness.settleOwnedWork(id);
    if (cleanup.status !== "settled") throw new HarnessError("harness_request_failed", "Owned native work has not settled.");
    await this.history.forget(id);
    await services.runtime.rpc.request("thread/delete", { threadId: id });
    services.sessions.forget(id);
  }
  async getModels(_directory: string) { return this.connection.requireServices().catalog.getModels(true); }
  async getModelVariants(_directory: string, modelID: string): Promise<string[]> {
    const { model } = await this.connection.requireServices().catalog.requireModel(modelID, undefined, { forceRefresh: true });
    return ["", ...model.supportedReasoningEfforts.map((option) => option.reasoningEffort)];
  }
  async getSubscriptionLimits(_directory: string): Promise<SubscriptionLimitsSnapshot | null> {
    const { runtime } = this.connection.requireServices();
    try {
      const response = await runtime.rpc.request("account/rateLimits/read", undefined);
      return mapCodexSubscriptionLimits(collectCodexBuckets(response), new Date().toISOString()) ?? null;
    } catch (error) {
      if (error instanceof CodexRpcError && error.rpcCode === -32601) return null;
      throw error;
    }
  }

}

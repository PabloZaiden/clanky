/**
 * Provider-neutral facade; collaborators own every mutable runtime resource.
 */

import type {
  Backend, BackendConnectionConfig, CreateSessionOptions, ForkSessionOptions, ResumeSessionOptions, AgentSession,
  PromptInput, AgentResponse, ConfigOption,
} from "../types";
import type { HarnessConversationBinding } from "@/shared/harness-control";
import { HarnessError } from "../harness-errors";
import { consumeHarnessPrompt } from "../harness-prompt";
import { CopilotConnection } from "./connection";
import { CopilotControl } from "./control";
import { mapCopilotAccountQuota } from "./subscription-limits";
import type { SubscriptionLimitsSnapshot } from "@/shared/harness-usage";
import { readCopilotSessionHistory, readCopilotSubagentHistory, unchangedCopilotSubagents } from "./session-history";
import type { SubagentCheckpoint } from "@/shared/subagent";
import { NativeHistoryReader } from "../native-history-reader";
import type { HarnessEvent } from "@/shared/harness-events";

// Cold-start eviction can invalidate several consecutive page assemblies.
function retryableHistoryError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === -32603;
}

export class CopilotBackend implements Backend {
  readonly name = "copilot";
  private readonly connection = new CopilotConnection();
  private readonly history = new NativeHistoryReader("copilot", retryableHistoryError);
  private readonly childHistory = new NativeHistoryReader<HarnessEvent>("copilot", retryableHistoryError);
  readonly harness = new CopilotControl(this.connection);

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
  createSession(options: CreateSessionOptions): Promise<AgentSession> {
    return this.connection.requireServices().sessions.create(options);
  }
  forkSession(sourceSessionId: string, options: ForkSessionOptions): Promise<AgentSession> {
    return this.connection.requireServices().sessions.fork(sourceSessionId, options);
  }
  resumeSession(binding: HarnessConversationBinding, options?: ResumeSessionOptions): Promise<AgentSession> {
    return this.connection.requireServices().sessions.resume(binding, options);
  }
  async sendPromptAsync(sessionId: string, prompt: PromptInput): Promise<void> {
    await this.connection.requireServices().sessions.send(sessionId, prompt);
  }
  async sendPrompt(sessionId: string, prompt: PromptInput): Promise<AgentResponse> {
    const response = await consumeHarnessPrompt(this, sessionId, prompt);
    if (!response.id) throw new HarnessError("harness_request_failed", "The native prompt produced no principal response.");
    return response;
  }
  abortSession(sessionId: string): Promise<void> {
    return this.connection.requireServices().sessions.abort(sessionId);
  }
  async subscribeToEvents(sessionId: string) {
    this.connection.requireServices().sessions.get(sessionId);
    return this.connection.events.subscribe(sessionId);
  }
  async readSessionHistory(sessionId: string, cursor?: string) {
    const session = this.connection.requireServices().sessions.get(sessionId).native;
    return await this.history.read({
      sessionId, cursor,
      source: (read) => readCopilotSessionHistory(session, read),
      processing: async () => (await session.rpc.metadata.isProcessing()).processing,
    });
  }
  unchangedSubagents(id: string, entries: SubagentCheckpoint[], signal?: AbortSignal) {
    return unchangedCopilotSubagents(this.connection.requireServices().sessions.get(id).native, entries, signal);
  }
  async readSubagentHistory(sessionId: string, activityId: string, cursor?: string, signal?: AbortSignal) {
    const session = this.connection.requireServices().sessions.get(sessionId).native;
    const page = await this.childHistory.read({
      sessionId, activityId, cursor, signal,
      source: (read) => readCopilotSubagentHistory(session, activityId, read),
      processing: async () => {
        const current = (await session.rpc.tasks.list()).tasks.find((entry) => entry.id === activityId);
        return current?.status === "running";
      },
    });
    return { events: page.events, processing: page.principalProcessing, nextCursor: page.nextCursor, checkpoint: page.checkpoint };
  }
  async replyToPermission(_requestId: string, _response: string): Promise<void> {
    throw new HarnessError("harness_unsupported_feature", "Native permissions are automatically approved.");
  }
  async replyToQuestion(requestId: string, answers: string[][]): Promise<void> {
    this.connection.requireServices().questions.reply(requestId, answers);
  }
  replyToSecret(requestId: string, value: string | null): Promise<void> {
    return this.connection.requireServices().sessions.secrets.reply(requestId, value);
  }
  async setConfigOption(sessionId: string, configId: string, value: string): Promise<ConfigOption[]> {
    const { sessions } = this.connection.requireServices();
    if (configId === "model") return sessions.setModel(sessionId, value);
    if (configId === "reasoning_effort") {
      const info = sessions.get(sessionId).info;
      if (!info.model) throw new HarnessError("harness_invalid_model_option", "The native model is not resolved.");
      return sessions.setModel(sessionId, info.model, value);
    }
    throw new HarnessError("harness_invalid_model_option", "The native option is unsupported.");
  }
  async setSessionModel(sessionId: string, modelId: string): Promise<void> {
    await this.connection.requireServices().sessions.setModel(sessionId, modelId);
  }
  abortAllSubscriptions(): void { this.connection.events.closeAll(); }
  getDirectory(): string { return this.connection.getDirectory(); }
  async getSession(id: string): Promise<AgentSession | null> {
    return this.connection.requireServices().sessions.getInfo(id);
  }
  async deleteSession(id: string): Promise<void> {
    const cleanup = await this.harness.settleOwnedWork(id);
    if (cleanup.status !== "settled") throw new HarnessError("harness_request_failed", "Owned native work has not settled.");
    await this.history.forget(id);
    await this.connection.requireServices().sessions.delete(id);
  }
  async getModels(_directory: string) { return this.connection.requireServices().catalog.getModels(true); }
  async getModelVariants(_directory: string, modelID: string): Promise<string[]> {
    const { model } = await this.connection.requireServices().catalog.requireModel(modelID, undefined, { forceRefresh: true });
    return model.supportedReasoningEfforts ? ["", ...model.supportedReasoningEfforts] : [];
  }
  async getSubscriptionLimits(_directory: string): Promise<SubscriptionLimitsSnapshot | null> {
    const { runtime } = this.connection.requireServices();
    const result = await runtime.client.rpc.account.getQuota({});
    return mapCopilotAccountQuota(result, new Date().toISOString()) ?? null;
  }

}

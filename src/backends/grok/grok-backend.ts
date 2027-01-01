/**
 * Stable Backend facade over the native Grok Build ACP + `_x.ai/*` runtime.
 */

import type {
  AgentResponse,
  AgentSession,
  Backend,
  BackendConnectionConfig,
  ConfigOption,
  CreateSessionOptions,
  ForkSessionOptions,
  PromptInput,
  ResumeSessionOptions,
} from "../types";
import type { HarnessConversationBinding } from "@/shared/harness-control";
import type { HarnessEvent } from "@/shared/harness-events";
import type { SubscriptionLimitsSnapshot } from "@/shared/harness-usage";
import type { SubagentCheckpoint } from "@/shared/subagent";
import { HarnessError } from "../harness-errors";
import { consumeHarnessPrompt } from "../harness-prompt";
import { NativeHistoryReader } from "../native-history-reader";
import { GrokConnection } from "./connection";
import { GrokControl } from "./control";
import { GrokRpcError } from "./rpc-session";
import {
  isGrokSessionProcessing,
  readGrokSessionHistory,
  readGrokSubagentHistory,
} from "./session-history";

function retryableHistoryError(error: unknown): boolean {
  return error instanceof GrokRpcError && (error.rpcCode === -32001 || error.rpcCode === -32603);
}

export class GrokBackend implements Backend {
  readonly name = "grok";
  private readonly connection = new GrokConnection();
  private readonly history = new NativeHistoryReader("grok", retryableHistoryError);
  private readonly childHistory = new NativeHistoryReader<HarnessEvent>("grok", retryableHistoryError);
  readonly harness = new GrokControl(this.connection.requireServices.bind(this.connection));

  async connect(config: BackendConnectionConfig, signal?: AbortSignal): Promise<void> {
    await this.history.close();
    await this.childHistory.close();
    await this.connection.connect(config, signal);
    this.history.open();
    this.childHistory.open();
  }

  async disconnect(): Promise<void> {
    try {
      await Promise.all([this.history.close(), this.childHistory.close()]);
    } finally {
      await this.connection.disconnect();
    }
  }

  isConnected(): boolean {
    return this.connection.isConnected();
  }

  createSession(options: CreateSessionOptions): Promise<AgentSession> {
    return this.connection.requireServices().sessions.create(options);
  }

  forkSession(sourceSessionId: string, options: ForkSessionOptions): Promise<AgentSession> {
    return this.connection.requireServices().sessions.fork(sourceSessionId, options);
  }

  resumeSession(
    binding: HarnessConversationBinding,
    options?: ResumeSessionOptions,
  ): Promise<AgentSession> {
    return this.connection.requireServices().sessions.resume(binding, options);
  }

  sendPromptAsync(id: string, prompt: PromptInput): Promise<void> {
    return this.connection.requireServices().sessions.send(id, prompt);
  }

  sendPrompt(id: string, prompt: PromptInput): Promise<AgentResponse> {
    return consumeHarnessPrompt(this, id, prompt);
  }

  abortSession(id: string): Promise<void> {
    return this.harness.abort(id);
  }

  async subscribeToEvents(id: string) {
    this.connection.requireServices().sessions.get(id);
    return this.connection.events.subscribe(id);
  }

  async readSessionHistory(id: string, cursor?: string) {
    const { sessions, runtime } = this.connection.requireServices();
    const session = sessions.get(id);
    return await this.history.read({
      sessionId: id,
      cursor,
      source: (read) => readGrokSessionHistory(
        runtime.rpc,
        id,
        session.directory,
        read,
        (count) => sessions.seedMessageCounter(id, id, count),
      ),
      processing: (signal) => isGrokSessionProcessing(runtime.rpc, id, session.directory, signal),
    });
  }

  async unchangedSubagents(
    id: string,
    entries: SubagentCheckpoint[],
    signal?: AbortSignal,
  ): Promise<string[]> {
    const { sessions } = this.connection.requireServices();
    const session = sessions.get(id);
    const unchanged: string[] = [];
    for (const { activityId } of entries) {
      signal?.throwIfAborted();
      const activity = session.subagents.get(activityId);
      if (activity && activity.status === "idle") {
        // Re-check lazily when needed; idle subagents without new updates stay stable.
      }
    }
    return unchanged;
  }

  async readSubagentHistory(
    id: string,
    activityId: string,
    cursor?: string,
    signal?: AbortSignal,
  ) {
    const { sessions, runtime } = this.connection.requireServices();
    const session = sessions.get(id);
    const owned = await sessions.verifySubagentOwnership(id, activityId, signal);
    if (!owned) {
      throw new HarnessError("harness_activity_not_owned", "The native subagent is not a child of this conversation.");
    }
    const page = await this.childHistory.read({
      sessionId: id,
      activityId,
      cursor,
      signal,
      source: (read) => readGrokSubagentHistory(
        runtime.rpc,
        id,
        activityId,
        session.directory,
        read,
        (count) => sessions.seedMessageCounter(id, activityId, count),
      ),
      processing: (recovery) => isGrokSessionProcessing(runtime.rpc, activityId, session.directory, recovery),
    });
    return {
      events: page.events,
      processing: page.principalProcessing,
      nextCursor: page.nextCursor,
      checkpoint: page.checkpoint,
    };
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

  async setConfigOption(id: string, configId: string, value: string): Promise<ConfigOption[]> {
    const { sessions } = this.connection.requireServices();
    if (configId === "model") return sessions.setModel(id, value);
    if (configId === "reasoning_effort") return sessions.setReasoningEffort(id, value);
    throw new HarnessError("harness_invalid_model_option", `Unsupported Grok config option: ${configId}`);
  }

  async setSessionModel(id: string, modelId: string): Promise<void> {
    await this.connection.requireServices().sessions.setModel(id, modelId);
  }

  abortAllSubscriptions(): void {
    this.connection.events.closeAll();
  }

  getDirectory(): string {
    return this.connection.getDirectory();
  }

  async getSession(id: string): Promise<AgentSession | null> {
    return this.connection.requireServices().sessions.getInfo(id);
  }

  async deleteSession(id: string): Promise<void> {
    const services = this.connection.requireServices();
    const cleanup = await this.harness.settleOwnedWork(id);
    if (cleanup.status !== "settled") {
      throw new HarnessError("harness_request_failed", "Owned native work has not settled.");
    }
    await this.history.forget(id);
    await services.sessions.delete(id);
  }

  async getModels(_directory: string) {
    return this.connection.requireServices().catalog.getModels();
  }

  async getModelVariants(_directory: string, modelID: string): Promise<string[]> {
    return this.connection.requireServices().catalog.getModelVariants(modelID);
  }

  async getSubscriptionLimits(_directory: string): Promise<SubscriptionLimitsSnapshot | null> {
    return this.connection.requireServices().sessions.fetchStandaloneSubscriptionLimits();
  }
}

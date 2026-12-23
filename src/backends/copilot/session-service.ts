/**
 * Owns Clanky-created SDK conversations, native bindings and lifetime listeners.
 */

import { approveAll, convertMcpCallToolResult, type CopilotSession, type Tool } from "@microsoft/copilot-sdk";
import type { AgentSession, CreateSessionOptions, ResumeSessionOptions, ConfigOption, PromptInput } from "../types";
import type { HarnessConversationBinding } from "@/shared/harness-control";
import type { ClankyControlContext } from "@/shared/clanky-control";
import { ClankyControlToolService } from "../clanky-control-tools";
import type { ControlToolConnection } from "../../core/control-tool-transport";
import type { HarnessEventHub } from "../harness-event-hub";
import { HarnessError } from "../harness-errors";
import { createHarnessObservationError, getHarnessObservationDetails } from "../harness-observation-errors";
import { createLogger } from "@pablozaiden/webapp/server";
import { requireMatchingHarnessBinding } from "../harness-binding";
import { CopilotEventTranslator } from "./event-translator";
import { toCopilotMessage } from "./prompt";
import type { CopilotRuntime } from "./runtime";
import type { CopilotModelCatalog } from "./model-catalog";
import type { CopilotQuestionCoordinator } from "./question-coordinator";
import { COPILOT_WORK_RPC_TIMEOUT_MS, settleCopilotWork, withCopilotWorkTimeout } from "./work-service";
import { listSecretsToolDefinition, SecretCoordinator, secretToolDefinition } from "../secret-coordinator";
import type { WorkspaceSecretResolver } from "@/shared/harness-secrets";
import { buildAgentInstructions } from "@/shared/agent-instructions";
import { controlResultContent, readControlImageResult } from "@/shared/control-tool-result";
import type { HarnessMcpProxyEndpoint } from "@/shared/workspace-mcp";

const log = createLogger("backend:copilot:sessions");

interface Conversation {
  native: CopilotSession;
  info: AgentSession;
  translator: CopilotEventTranslator;
  unsubscribe: () => void;
  activeControlTurn?: { context?: ClankyControlContext; abort: AbortController };
  currentModelId?: string;
  currentReasoningEffort?: string;
  admitting?: boolean;
}

interface SessionServiceDependencies {
  runtime: CopilotRuntime;
  catalog: CopilotModelCatalog;
  events: HarnessEventHub;
  questions: CopilotQuestionCoordinator;
  control?: ControlToolConnection;
  mcpServers?: readonly HarnessMcpProxyEndpoint[];
  workspaceSecrets?: WorkspaceSecretResolver;
}

export class CopilotSessionService {
  private readonly conversations = new Map<string, Conversation>();
  private readonly resuming = new Map<string, Promise<AgentSession>>();
  private readonly operations = new Set<Promise<AgentSession>>();
  private closing = false;
  private readonly runtime: CopilotRuntime;
  private readonly catalog: CopilotModelCatalog;
  private readonly events: HarnessEventHub;
  private readonly questions: CopilotQuestionCoordinator;
  private readonly control?: ControlToolConnection;
  private readonly mcpServers: readonly HarnessMcpProxyEndpoint[];
  private controlTools?: ClankyControlToolService;
  readonly secrets: SecretCoordinator;

  constructor(dependencies: SessionServiceDependencies) {
    this.runtime = dependencies.runtime;
    this.catalog = dependencies.catalog;
    this.events = dependencies.events;
    this.questions = dependencies.questions;
    this.control = dependencies.control;
    this.mcpServers = dependencies.mcpServers ?? [];
    this.secrets = new SecretCoordinator(this.events, dependencies.workspaceSecrets);
  }

  private buildMcpOptions() {
    if (this.mcpServers.length === 0) return undefined;
    return {
      servers: Object.fromEntries(
        this.mcpServers.map((endpoint) => [
          endpoint.serverKey,
          endpoint.transport === "stdio"
            ? {
                type: "stdio" as const,
                command: endpoint.command,
                args: [...endpoint.args],
                ...(endpoint.env && Object.keys(endpoint.env).length > 0 ? { env: endpoint.env } : {}),
                ...(endpoint.cwd ? { workingDirectory: endpoint.cwd } : {}),
                tools: ["*"],
              }
            : {
                type: "http" as const,
                url: endpoint.url,
                headers: endpoint.headers,
                tools: ["*"],
              },
        ]),
      ),
    };
  }

  create(options: CreateSessionOptions): Promise<AgentSession> {
    return this.runOperation(() => this.createNative(options));
  }

  private async createNative(options: CreateSessionOptions): Promise<AgentSession> {
    if (!options.ownership) throw new HarnessError("harness_session_not_owned", "Native conversations require Clanky ownership.");
    if (options.directory !== this.runtime.directory) throw new HarnessError("harness_session_not_owned", "Native conversations must use their selected execution host directory.");
    const [choice, tools] = await Promise.all([
      options.model ? this.catalog.requireModel(options.model) : Promise.resolve(undefined),
      this.nativeTools(options.ownership),
    ]);
    const session = await this.runtime.client.createSession({
      workingDirectory: options.directory,
      enableConfigDiscovery: true,
      systemMessage: {
        mode: "append",
        content: buildAgentInstructions({
          controlTools: options.ownership.controlTools,
          operationTools: tools.some((tool) => tool.name === "clanky_list_operations"),
          htmlArtifacts: tools.some((tool) => tool.name === "clanky_html_render"),
          chatId: options.ownership.controlChatId,
          customInstructions: options.customInstructions,
        }),
      },
      model: choice?.model.id,
      inference: { reasoningEffort: choice?.reasoningEffort },
      events: { streaming: true },
      permissions: { onRequest: approveAll },
      tools: {
        definitions: tools,
        excludedTools: options.ownership.questionPolicy === "interactive" ? [] : ["ask_user"],
      },
      ...(this.buildMcpOptions() ? { mcp: this.buildMcpOptions() } : {}),
      interaction: {
        askUserVariant: "legacy",
        onUserInputRequest: this.questions.handler(options.ownership.questionPolicy),
      },
    });
    const binding: HarnessConversationBinding = {
      ...options.ownership,
      adapter: "copilot",
      nativeId: session.sessionId,
      directory: options.directory,
    };
    try {
      await session.rpc.metadata.updateClientMetadata({ set: { "clanky/binding": JSON.stringify(binding) } });
      return await this.attach(session, binding, options.title);
    } catch (error) {
      await this.rollback(session, error);
      throw error;
    }
  }

  resume(binding: HarnessConversationBinding, options?: ResumeSessionOptions): Promise<AgentSession> {
    if (binding.adapter !== "copilot" || binding.directory !== this.runtime.directory) {
      throw new HarnessError("harness_session_not_owned", "The native conversation binding does not match this runtime.");
    }
    const existing = this.conversations.get(binding.nativeId);
    if (existing) {
      requireMatchingHarnessBinding(JSON.stringify(existing.info.binding), binding);
      return Promise.resolve(existing.info);
    }
    const pending = this.resuming.get(binding.nativeId);
    if (pending) return pending.then((session) => {
      requireMatchingHarnessBinding(JSON.stringify(session.binding), binding);
      return session;
    });
    const resumed = this.runOperation(() => this.resumeNative(binding, options)).finally(() => { this.resuming.delete(binding.nativeId); });
    this.resuming.set(binding.nativeId, resumed);
    return resumed;
  }

  private async resumeNative(binding: HarnessConversationBinding, options?: ResumeSessionOptions): Promise<AgentSession> {
    const tools = await this.nativeTools(binding);
    const metadata = await this.runtime.client.getSessionMetadata(binding.nativeId);
    if (!metadata) {
      throw new HarnessError(
        "harness_session_not_found",
        "The Clanky-owned native conversation is unavailable.",
      );
    }
    const session = await this.runtime.client.resumeSession(binding.nativeId, {
      workingDirectory: binding.directory,
      enableConfigDiscovery: true,
      systemMessage: {
        mode: "append",
        content: buildAgentInstructions({
          controlTools: binding.controlTools,
          operationTools: tools.some((tool) => tool.name === "clanky_list_operations"),
          htmlArtifacts: tools.some((tool) => tool.name === "clanky_html_render"),
          chatId: binding.controlChatId,
          customInstructions: options?.customInstructions,
        }),
      },
      events: { streaming: true },
      continuePendingWork: false,
      permissions: { onRequest: approveAll },
      tools: {
        definitions: tools,
        excludedTools: binding.questionPolicy === "interactive" ? [] : ["ask_user"],
      },
      ...(this.buildMcpOptions() ? { mcp: this.buildMcpOptions() } : {}),
      interaction: {
        askUserVariant: "legacy",
        onUserInputRequest: this.questions.handler(binding.questionPolicy),
      },
    });
    try {
      const metadata = await session.rpc.metadata.getClientMetadata();
      requireMatchingHarnessBinding(metadata["clanky/binding"], binding);
      await session.rpc.metadata.updateClientMetadata({ set: { "clanky/binding": JSON.stringify(binding) } });
      return await this.attach(session, binding);
    } catch (error) {
      await this.rollback(session, error);
      throw error;
    }
  }

  get(sessionId: string): Conversation {
    const conversation = this.conversations.get(sessionId);
    if (!conversation) throw new HarnessError("harness_session_not_found", "The Clanky-owned native conversation is unavailable.");
    return conversation;
  }

  getInfo(sessionId: string): AgentSession | null {
    return this.conversations.get(sessionId)?.info ?? null;
  }

  async abort(sessionId: string): Promise<void> {
    const conversation = this.get(sessionId);
    conversation.translator.interrupted = true;
    this.questions.close(sessionId, "cancelled");
    this.endControlTurn(conversation);
    try {
      await withCopilotWorkTimeout(
        conversation.native.abort(),
        COPILOT_WORK_RPC_TIMEOUT_MS,
        "Copilot session abort timed out.",
      );
    } finally {
      this.endControlTurn(conversation);
    }
  }

  async send(sessionId: string, prompt: PromptInput): Promise<void> {
    await this.admit(sessionId, async (conversation) => {
      await this.requireIdle(conversation);
      if (prompt.model) {
        const changed = await this.applyModel(conversation, prompt.model.modelID, prompt.model.variant, { alreadyIdle: true });
        if (changed) await this.requireIdle(conversation);
      }
      this.beginControlTurn(conversation, prompt.controlContext);
      conversation.translator.beginPrompt();
      try {
        await conversation.native.send(toCopilotMessage(prompt));
      } catch (error) {
        this.endControlTurn(conversation);
        throw error;
      }
    });
  }

  async setModel(sessionId: string, modelID: string, variant?: string): Promise<ConfigOption[]> {
    return await this.admit(sessionId, async (conversation) => {
      await this.applyModel(conversation, modelID, variant);
      return conversation.info.configOptions ?? [];
    });
  }

  private async applyModel(
    conversation: Conversation,
    modelID: string,
    variant?: string,
    options?: { alreadyIdle?: boolean },
  ): Promise<boolean> {
    const choice = await this.catalog.requireModel(modelID, variant);
    if (
      conversation.currentModelId === choice.model.id
      && (variant === undefined || (conversation.currentReasoningEffort ?? "") === (choice.reasoningEffort ?? ""))
    ) {
      return false;
    }
    const current = await conversation.native.rpc.model.getCurrent();
    conversation.currentModelId = current.modelId;
    conversation.currentReasoningEffort = current.reasoningEffort ?? "";
    if (current.modelId === choice.model.id
      && (variant === undefined || (current.reasoningEffort ?? "") === (choice.reasoningEffort ?? ""))) {
      return false;
    }
    if (!options?.alreadyIdle) await this.requireIdle(conversation);
    await conversation.native.setModel(choice.model.id, { reasoningEffort: choice.reasoningEffort });
    await this.refreshInfo(conversation);
    return true;
  }

  private async requireIdle(conversation: Conversation): Promise<void> {
    if ((await conversation.native.rpc.metadata.isProcessing()).processing) {
      throw new HarnessError("harness_session_busy", "The native conversation is already processing.");
    }
  }

  private async admit<T>(sessionId: string, operation: (conversation: Conversation) => Promise<T>): Promise<T> {
    const conversation = this.get(sessionId);
    if (conversation.admitting) throw new HarnessError("harness_session_busy", "A native input or model change is already being admitted.");
    conversation.admitting = true;
    try { return await operation(conversation); } finally { conversation.admitting = false; }
  }

  async delete(sessionId: string): Promise<void> {
    this.get(sessionId);
    await this.closeSession(sessionId);
    await this.runtime.client.deleteSession(sessionId);
  }

  async close(): Promise<void> {
    this.closing = true;
    this.controlTools?.close();
    const errors: unknown[] = [];
    if (this.operations.size > 0) {
      try {
        await withCopilotWorkTimeout(
          Promise.allSettled(this.operations),
          COPILOT_WORK_RPC_TIMEOUT_MS,
          "Pending Copilot session operations did not settle during teardown.",
        );
      } catch (error) {
        errors.push(error);
      }
    }
    for (const id of [...this.conversations.keys()]) {
      try {
        await this.closeSession(id, { teardown: true });
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, "Native conversation cleanup failed.");
  }

  private async attach(session: CopilotSession, binding: HarnessConversationBinding, title?: string): Promise<AgentSession> {
    if (this.conversations.size >= 128) throw new HarnessError("harness_request_failed", "Native conversation capacity reached.");
    const translator = new CopilotEventTranslator(session.sessionId);
    const conversation: Conversation = {
      native: session,
      info: { id: session.sessionId, createdAt: new Date().toISOString(), title, binding },
      translator,
      unsubscribe: session.on((event) => {
        try {
          for (const translated of translator.translate(event)) {
            if (translated.scope.kind === "principal"
              && translated.type === "session.status"
              && translated.status === "busy"
              && !conversation.activeControlTurn
              && !this.closing
              && !conversation.translator.interrupted) {
              this.beginControlTurn(conversation, undefined);
            }
            if (translated.scope.kind === "principal"
              && (translated.type === "prompt.complete" || translated.type === "error")) {
              this.endControlTurn(conversation);
            }
            this.events.publish(session.sessionId, translated);
          }
        } catch (error) {
          this.endControlTurn(conversation);
          const failure = createHarnessObservationError("native_translation_failed", {}, error);
          log.error("Native event translation failed", {
            conversationId: session.sessionId,
            contextId: binding.contextId,
            nativeEventType: event.type,
            ...getHarnessObservationDetails(failure),
          });
          this.events.failSession(session.sessionId, failure);
        }
      }),
    };
    this.conversations.set(session.sessionId, conversation);
    await this.refreshInfo(conversation);
    return conversation.info;
  }

  private async refreshInfo(conversation: Conversation): Promise<void> {
    const [current, models] = await Promise.all([
      conversation.native.rpc.model.getCurrent(),
      this.catalog.getModels(),
    ]);
    conversation.currentModelId = current.modelId;
    conversation.currentReasoningEffort = current.reasoningEffort ?? "";
    const model = models.find((entry) => entry.modelID === current.modelId);
    conversation.info.model = current.modelId;
    conversation.info.configOptions = [{
      id: "model", name: "Model", category: "model", type: "select",
      currentValue: current.modelId ?? "",
      options: models.filter((entry) => entry.connected).map((entry) => ({ value: entry.modelID, name: entry.modelName })),
    }];
    if (model?.variants?.length) {
      conversation.info.configOptions.push({
        id: "reasoning_effort", name: "Reasoning effort", category: "thought_level", type: "select",
        currentValue: current.reasoningEffort ?? "",
        options: model.variants.map((value) => ({ value, name: value || "Default" })),
      });
    }
  }

  prepareSteering(id: string, clientId: string | undefined): void {
    const conversation = this.get(id);
    const active = conversation.activeControlTurn;
    const context = active?.context;
    if (active && context?.clientId && context.clientId !== clientId) {
      active.context = { ...context, clientId: undefined };
    }
  }

  private beginControlTurn(conversation: Conversation, context: ClankyControlContext | undefined): void {
    const binding = conversation.info.binding;
    if (binding?.controlTools !== true) {
      if (context) throw new HarnessError("harness_session_not_owned", "Clanky control context is not enabled for this conversation.");
      if (binding?.questionPolicy !== "interactive" && binding?.secretFiles !== 1) return;
    }
    if (context && (context.chatId !== binding?.controlChatId || !context.workspaceId || !context.turnId)) {
      throw new HarnessError("harness_session_not_owned", "The active Clanky control turn does not match its native conversation.");
    }
    if (conversation.activeControlTurn) {
      throw new HarnessError("harness_request_failed", "A Clanky control turn is already active in this conversation.");
    }
    conversation.activeControlTurn = { context, abort: new AbortController() };
  }

  private endControlTurn(conversation: Conversation): void {
    conversation.activeControlTurn?.abort.abort();
    conversation.activeControlTurn = undefined;
    this.secrets.cancel(conversation.info.id);
  }

  private async nativeTools(binding: Pick<HarnessConversationBinding, "controlTools" | "controlChatId" | "questionPolicy" | "secretFiles">): Promise<Tool[]> {
    const tools = binding.controlTools ? await this.nativeControlTools(binding.controlChatId) : [];
    if (binding.secretFiles === 1) {
      tools.push({
        name: secretToolDefinition.name,
        description: secretToolDefinition.description,
        parameters: secretToolDefinition.inputSchema,
        skipPermission: true,
        handler: async (input, invocation) => {
          const conversation = this.conversations.get(invocation.sessionId);
          const active = conversation?.activeControlTurn;
          const binding = conversation?.info.binding;
          if (!binding || !active || this.closing) {
            throw new HarnessError("harness_session_not_owned", "Secret requests require an active owned conversation.");
          }
          return await this.secrets.request(binding, input, AbortSignal.any([
            active.abort.signal, ...(invocation.signal ? [invocation.signal] : []),
          ]), { interactivePromptAllowed: !invocation.agentId });
        },
      });
      tools.push({
        name: listSecretsToolDefinition.name,
        description: listSecretsToolDefinition.description,
        parameters: listSecretsToolDefinition.inputSchema,
        skipPermission: true,
        handler: async (input, invocation) => {
          const conversation = this.conversations.get(invocation.sessionId);
          const active = conversation?.activeControlTurn;
          const binding = conversation?.info.binding;
          if (!binding || !active || this.closing) {
            throw new HarnessError("harness_session_not_owned", "Secret listing requires an active owned conversation.");
          }
          return await this.secrets.listNames(binding, input, AbortSignal.any([
            active.abort.signal, ...(invocation.signal ? [invocation.signal] : []),
          ]));
        },
      });
    }
    return tools;
  }

  private async nativeControlTools(chatId?: string): Promise<Tool[]> {
    const service = this.getControlToolService();
    return (await service.listTools({ chatId })).map((definition) => ({
      name: definition.name,
      description: definition.description,
      parameters: definition.inputSchema,
      skipPermission: true,
      handler: async (args, invocation) => {
        const conversation = this.conversations.get(invocation.sessionId);
        const active = conversation?.activeControlTurn;
        if (!conversation?.info.binding?.controlTools || !active) return {
          ok: false,
          error: {
            code: "control_context_unavailable",
            message: "The Clanky tool call is not correlated with an active owned turn.",
          },
        };
        const result = await service.invoke(definition.name, args, active.context, AbortSignal.any([
          ...(invocation.signal ? [invocation.signal] : []),
          active.abort.signal,
        ]));
        return readControlImageResult(result)
          ? convertMcpCallToolResult({ content: controlResultContent(result) })
          : result;
      },
    }));
  }

  private getControlToolService(): ClankyControlToolService {
    if (!this.controlTools) {
      try {
        if (!this.control) throw new HarnessError("harness_runtime_unavailable", "Execution-owned Clanky control is unavailable.");
        this.controlTools = new ClankyControlToolService(this.control);
      } catch (error) {
        throw new HarnessError("harness_runtime_unavailable", "Managed Clanky API credentials are unavailable for control tools.", { cause: error });
      }
    }
    return this.controlTools;
  }

  private async closeSession(sessionId: string, options: { teardown?: boolean } = {}): Promise<void> {
    const conversation = this.get(sessionId);
    this.endControlTurn(conversation);
    this.questions.close(sessionId, "expired");
    const errors: unknown[] = [];
    let settlementFailed = false;
    try {
      const cleanup = await settleCopilotWork(conversation.native);
      if (cleanup.status !== "settled") throw new HarnessError("harness_request_failed", "Native conversation cleanup did not settle.");
    } catch (error) {
      settlementFailed = true;
      errors.push(error);
    }
    this.conversations.delete(sessionId);
    conversation.unsubscribe();
    this.events.closeSession(sessionId);
    if (!(options.teardown && settlementFailed)) {
      try {
        await withCopilotWorkTimeout(
          conversation.native.disconnect(),
          COPILOT_WORK_RPC_TIMEOUT_MS,
          "Native Copilot session disconnect timed out.",
        );
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, "Native conversation teardown failed.");
  }

  private async rollback(session: CopilotSession, original: unknown): Promise<void> {
    const conversation = this.conversations.get(session.sessionId);
    if (conversation) this.endControlTurn(conversation);
    this.conversations.delete(session.sessionId);
    conversation?.unsubscribe();
    this.questions.close(session.sessionId, "expired");
    this.events.closeSession(session.sessionId);
    try {
      await withCopilotWorkTimeout(
        session.disconnect(),
        COPILOT_WORK_RPC_TIMEOUT_MS,
        "Native Copilot session rollback disconnect timed out.",
      );
    } catch (error) {
      throw new AggregateError([original, error], "Native session creation and rollback failed.");
    }
  }

  private runOperation(operation: () => Promise<AgentSession>): Promise<AgentSession> {
    if (this.closing) throw new HarnessError("harness_transport_closed", "Native conversations are closing.");
    if (this.conversations.size + this.operations.size >= 128) throw new HarnessError("harness_request_failed", "Native conversation capacity reached.");
    const pending = operation().finally(() => { this.operations.delete(pending); });
    this.operations.add(pending);
    return pending;
  }
}

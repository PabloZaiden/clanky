/**
 * Owns Clanky-created SDK conversations, native bindings and lifetime listeners.
 */

import { approveAll, convertMcpCallToolResult, ToolSet, type CopilotSession, type SessionOptionsBase, type Tool } from "@microsoft/copilot-sdk";
import type { AutomationProviderTools } from "@/contracts/schemas/automation";
import { permitsTool, referencedTools } from "@/shared/automation-workflow";
import type { AgentSession, CreateSessionOptions, ForkSessionOptions, ResumeSessionOptions, ConfigOption, PromptInput } from "../types";
import type { HarnessConversationBinding } from "@/shared/harness-control";
import type { ClankyControlContext } from "@/shared/clanky-control";
import { ClankyControlToolService, type ClankyControlToolDefinition } from "../clanky-control-tools";
import { AUTOMATION_RESULT_TOOL, type ControlToolConnection } from "../../core/control-tool-transport";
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
import { prepareChatSkills, type PreparedChatSkills } from "../../core/harness-skills";
import { controlResultContent, readControlImageResult } from "@/shared/control-tool-result";
import type { HarnessMcpProxyEndpoint } from "@/shared/workspace-mcp";
import { permitsSecretTool, selectWorkspaceMcpServers, validateWorkspaceMcpReferences } from "../provider-tool-policy";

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

  private buildMcpOptions(scoped?: AutomationProviderTools) {
    const servers = selectWorkspaceMcpServers(this.mcpServers, scoped);
    if (!servers.length) return undefined;
    return {
      servers: Object.fromEntries(
        servers.map(({ endpoint, tools }) => [
          endpoint.serverKey,
          endpoint.transport === "stdio"
            ? {
                type: "stdio" as const,
                command: endpoint.command,
                args: [...endpoint.args],
                ...(endpoint.env && Object.keys(endpoint.env).length > 0 ? { env: endpoint.env } : {}),
                ...(endpoint.cwd ? { workingDirectory: endpoint.cwd } : {}),
                tools: tools === "*" ? ["*"] : tools,
              }
            : {
                type: "http" as const,
                url: endpoint.url,
                headers: endpoint.headers,
                tools: tools === "*" ? ["*"] : tools,
              },
        ]),
      ),
    };
  }

  private async toolFilters(
    scoped: AutomationProviderTools,
    definitions: Tool[],
    questionPolicy: NonNullable<CreateSessionOptions["ownership"]>["questionPolicy"],
    model?: string,
  ) {
    const { policy } = scoped;
    validateWorkspaceMcpReferences(scoped, this.mcpServers);
    const allowed = policy.allow && new ToolSet();
    const excluded = new ToolSet();
    if (questionPolicy !== "interactive") excluded.addBuiltIn("ask_user");
    for (const tool of definitions) allowed?.addCustom(tool.name);
    const ids = referencedTools(policy);
    const native = ids.some(id => id.startsWith("native:"))
      ? (await this.runtime.client.rpc.tools.list({ model })).tools : [];
    let includeMcp = false;
    for (const id of ids) {
      const [source, name] = id.split(":");
      const include = permitsTool(policy, id);
      if (source === "native") {
        if (!native.some(entry => entry.name === name) || (name === "ask_user" && include && questionPolicy !== "interactive")) {
          throw new HarnessError("harness_unsupported_feature", `Unavailable Copilot tool: ${id}`);
        }
        (include ? allowed : excluded)?.addBuiltIn(name!);
      } else if (source === "mcp" && include) {
        includeMcp = true;
      }
    }
    // Server configs select exact raw names. Copilot's wire names can differ
    // (e.g. dotted MCP names), so bind the hook to the verified inventory below.
    if (includeMcp) allowed?.addMcp("*");
    return { availableTools: allowed?.toArray(), excludedTools: excluded.toArray() };
  }

  private async verifyToolFilters(
    session: CopilotSession,
    scoped: AutomationProviderTools,
    definitions: Tool[],
    permitted: Set<string>,
    questionPolicy: NonNullable<CreateSessionOptions["ownership"]>["questionPolicy"],
  ) {
    const { policy } = scoped;
    await session.rpc.tools.initializeAndValidate();
    const { tools } = await session.rpc.tools.getCurrentMetadata();
    if (!tools) throw new HarnessError("harness_unsupported_feature", "Copilot did not confirm the automation tool inventory.");
    const registered = new Set(definitions.map(tool => tool.name));
    const offered = new Set<string>();
    for (const tool of tools) {
      if (!tool.mcpServerName && registered.has(tool.name)) {
        registered.delete(tool.name);
        continue;
      }
      const id = tool.mcpServerName ? `mcp:${tool.mcpServerName}:${tool.mcpToolName}` : `native:${tool.name}`;
      if (!permitsTool(policy, id) || (id === "native:ask_user" && questionPolicy !== "interactive")) {
        throw new HarnessError("harness_unsupported_feature", `Copilot still offers ${id} despite the tool policy.`);
      }
      offered.add(id);
    }
    for (const id of policy.allow ?? policy.add ?? []) {
      if ((id.startsWith("native:") || id.startsWith("mcp:")) && permitsTool(policy, id) && !offered.has(id)) {
        throw new HarnessError("harness_unsupported_feature", `Copilot did not offer ${id}.`);
      }
    }
    if (registered.size) {
      throw new HarnessError("harness_unsupported_feature", `Copilot did not register ${[...registered].join(", ")}.`);
    }
    for (const tool of tools) permitted.add(tool.name);
  }

  private readonly stagedSkillsCleanups = new Map<string, PreparedChatSkills>();

  private async replaceStagedSkills(key: string, staged: PreparedChatSkills | undefined): Promise<void> {
    const prev = this.stagedSkillsCleanups.get(key);
    if (prev && prev !== staged) {
      this.stagedSkillsCleanups.delete(key);
      await prev.cleanup();
    }
    if (staged) this.stagedSkillsCleanups.set(key, staged);
  }

  private async sessionOptions(
    directory: string, ownership: NonNullable<CreateSessionOptions["ownership"]>, customInstructions?: string, model?: string, isolateInstructions = false,
  ) {
    const inventory = ownership.controlTools
      ? await this.getControlToolService().inventory({ chatId: ownership.controlChatId })
      : undefined;
    const stagedSkills = ownership.controlTools
      ? await prepareChatSkills(inventory?.skills)
      : undefined;
    await this.replaceStagedSkills(ownership.contextId, stagedSkills);
    const scoped = inventory?.providerTools;
    const tools = this.nativeTools(ownership, inventory?.tools ?? [], scoped);
    const filters = scoped ? await this.toolFilters(scoped, tools, ownership.questionPolicy, model) : undefined;
    const permitted = new Set<string>();
    const mcp = this.buildMcpOptions(scoped);
    const inheritBaseSkills = inventory?.skills?.inheritBase !== false;
    const sessionOptions = {
      workingDirectory: directory,
      enableConfigDiscovery: !isolateInstructions && !scoped?.policy.allow && inheritBaseSkills,
      ...(stagedSkills && stagedSkills.directories.length > 0 ? { skills: { directories: stagedSkills.directories } } : {}),
      systemMessage: {
        mode: "append",
        content: buildAgentInstructions({
          controlTools: ownership.controlTools,
          operationTools: tools.some((tool) => tool.name === "clanky_list_operations"),
          htmlArtifacts: tools.some((tool) => tool.name === "clanky_html_render"),
          baseSkills: inheritBaseSkills,
          chatId: ownership.controlChatId,
          customInstructions,
        }),
      },
      events: { streaming: true },
      permissions: { onRequest: approveAll },
      // Keep the same ceiling for delegated calls and tools loaded after discovery.
      ...(filters ? { hooks: { handlers: {
        onPreToolUse: ({ toolName }) => {
          if (!permitted.has(toolName)) {
            return { permissionDecision: "deny", permissionDecisionReason: "Tool outside this agent's tool policy." };
          }
        },
      } } } : {}),
      tools: {
        definitions: tools,
        ...filters ?? { excludedTools: ownership.questionPolicy === "interactive" ? [] : ["ask_user"] },
      },
      ...(mcp ? { mcp } : {}),
      interaction: {
        askUserVariant: "legacy",
        onUserInputRequest: this.questions.handler(ownership.questionPolicy),
      },
    } satisfies SessionOptionsBase;
    return { sessionOptions, verify: async (session: CopilotSession) => {
      if (scoped) await this.verifyToolFilters(session, scoped, tools, permitted, ownership.questionPolicy);
    } };
  }

  create(options: CreateSessionOptions): Promise<AgentSession> {
    return this.runOperation(() => this.createNative(options));
  }

  fork(sourceSessionId: string, options: ForkSessionOptions): Promise<AgentSession> {
    return this.runOperation(() => this.forkNative(sourceSessionId, options));
  }

  private async forkNative(sourceSessionId: string, options: ForkSessionOptions): Promise<AgentSession> {
    if (!options.ownership) throw new HarnessError("harness_session_not_owned", "Native conversations require Clanky ownership.");
    if (options.directory !== this.runtime.directory) throw new HarnessError("harness_session_not_owned", "Native conversations must use their selected execution host directory.");
    const [choice, { sessionOptions, verify }] = await Promise.all([
      options.model ? this.catalog.requireModel(options.model) : Promise.resolve(undefined),
      this.sessionOptions(options.directory, options.ownership, options.customInstructions, options.model, options.isolateInstructions === true),
    ]);
    const forked = await this.runtime.client.rpc.sessions.fork({
      sessionId: sourceSessionId,
      ...(options.title ? { name: options.title } : {}),
    });
    const session = await this.runtime.client.resumeSession(forked.sessionId, {
      ...sessionOptions,
      ...(choice?.model.id ? { model: choice.model.id } : {}),
      ...(choice?.reasoningEffort ? { inference: { reasoningEffort: choice.reasoningEffort } } : {}),
      continuePendingWork: false,
    });
    const binding: HarnessConversationBinding = {
      ...options.ownership,
      adapter: "copilot",
      nativeId: session.sessionId,
      directory: options.directory,
    };
    try {
      await verify(session);
      await session.rpc.metadata.updateClientMetadata({ set: { "clanky/binding": JSON.stringify(binding) } });
      return await this.attach(session, binding, options.title);
    } catch (error) {
      await this.rollback(session, error);
      throw error;
    }
  }

  private async createNative(options: CreateSessionOptions): Promise<AgentSession> {
    if (!options.ownership) throw new HarnessError("harness_session_not_owned", "Native conversations require Clanky ownership.");
    if (options.directory !== this.runtime.directory) throw new HarnessError("harness_session_not_owned", "Native conversations must use their selected execution host directory.");
    const [choice, { sessionOptions, verify }] = await Promise.all([
      options.model ? this.catalog.requireModel(options.model) : Promise.resolve(undefined),
      this.sessionOptions(options.directory, options.ownership, options.customInstructions, options.model, options.isolateInstructions === true),
    ]);
    const session = await this.runtime.client.createSession({
      ...sessionOptions,
      model: choice?.model.id,
      inference: { reasoningEffort: choice?.reasoningEffort },
    });
    const binding: HarnessConversationBinding = {
      ...options.ownership,
      adapter: "copilot",
      nativeId: session.sessionId,
      directory: options.directory,
    };
    try {
      await verify(session);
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
    const [{ sessionOptions, verify }, metadata] = await Promise.all([
      this.sessionOptions(binding.directory, binding, options?.customInstructions, undefined, options?.isolateInstructions === true),
      this.runtime.client.getSessionMetadata(binding.nativeId),
    ]);
    if (!metadata) {
      throw new HarnessError(
        "harness_session_not_found",
        "The Clanky-owned native conversation is unavailable.",
      );
    }
    const session = await this.runtime.client.resumeSession(binding.nativeId, {
      ...sessionOptions,
      continuePendingWork: false,
    });
    try {
      const metadata = await session.rpc.metadata.getClientMetadata();
      requireMatchingHarnessBinding(metadata["clanky/binding"], binding);
      await verify(session);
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
    for (const [key, staged] of this.stagedSkillsCleanups) {
      this.stagedSkillsCleanups.delete(key);
      await staged.cleanup();
    }
    if (errors.length) throw new AggregateError(errors, "Native conversation cleanup failed.");
  }

  private async attach(session: CopilotSession, binding: HarnessConversationBinding, title?: string): Promise<AgentSession> {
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

  private nativeTools(
    binding: Pick<HarnessConversationBinding, "controlTools" | "controlChatId" | "secretFiles">,
    definitions: ClankyControlToolDefinition[], scoped?: AutomationProviderTools,
  ): Tool[] {
    const tools = binding.controlTools ? this.nativeControlTools(definitions, binding.controlChatId) : [];
    if (binding.secretFiles !== 1) return tools;
    for (const definition of [secretToolDefinition, listSecretsToolDefinition]) {
      if (!permitsSecretTool(true, definition.name, scoped)) continue;
      const request = definition === secretToolDefinition;
      tools.push({
        name: definition.name,
        description: definition.description,
        parameters: definition.inputSchema,
        skipPermission: true,
        handler: async (input, invocation) => {
          const conversation = this.conversations.get(invocation.sessionId);
          const active = conversation?.activeControlTurn;
          const current = conversation?.info.binding;
          if (!current || !active || this.closing) {
            throw new HarnessError("harness_session_not_owned", request
              ? "Secret requests require an active owned conversation."
              : "Secret listing requires an active owned conversation.");
          }
          const signal = AbortSignal.any([active.abort.signal, ...(invocation.signal ? [invocation.signal] : [])]);
          return request
            ? await this.secrets.request(current, input, signal, { interactivePromptAllowed: !invocation.agentId })
            : await this.secrets.listNames(current, input, signal);
        },
      });
    }
    return tools;
  }

  private nativeControlTools(definitions: ClankyControlToolDefinition[], chatId?: string): Tool[] {
    const service = this.getControlToolService();
    return definitions.map((definition) => ({
      name: definition.name,
      description: definition.description,
      parameters: definition.inputSchema,
      skipPermission: true,
      handler: async (args, invocation) => {
        const conversation = this.conversations.get(invocation.sessionId);
        const active = conversation?.activeControlTurn;
        if (!conversation?.info.binding?.controlTools || !active
          || (definition.name === AUTOMATION_RESULT_TOOL || definition.name.startsWith("custom_"))
            && (invocation.agentId || conversation.info.binding.controlChatId !== chatId)) return {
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
    return this.controlTools ??= ClankyControlToolService.create(this.control);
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

/**
 * Owns created roots, descendant lineage, turn identity and native listeners.
 */

import type { AgentSession, ConfigOption, CreateSessionOptions, ForkSessionOptions, PromptInput, ResumeSessionOptions } from "../types";
import { MAX_NATIVE_ACTIVITIES, type HarnessConversationBinding } from "@/shared/harness-control";
import type { HarnessEventScope } from "@/shared/harness-events";
import type { Thread } from "./generated/v2/Thread";
import type { ReasoningEffort } from "./generated/ReasoningEffort";
import type { DynamicToolSpec } from "./generated/v2/DynamicToolSpec";
import type { CodexNotification, CodexRateLimitSnapshot } from "./protocol";
import type { CodexRuntime } from "./runtime";
import { CodexRpcError } from "./rpc-session";
import type { CodexModelCatalog } from "./model-catalog";
import { collectCodexBuckets, mapCodexSubscriptionLimits } from "./subscription-limits";
import {
  SUBSCRIPTION_LIMIT_EVENT_COOLDOWN_MS,
  SUBSCRIPTION_LIMIT_POLL_INTERVAL_MS,
} from "../subscription-limits";
import type { HarnessEventHub } from "../harness-event-hub";
import type { ClankyControlContext } from "@/shared/clanky-control";
import { HarnessError } from "../harness-errors";
import { requireMatchingHarnessBinding } from "../harness-binding";
import { CodexEventTranslator } from "./event-translator";
import { toCodexInput } from "./prompt";
import { codexQuestionConfig } from "./question-policy";
import { ClankyControlToolService, type ClankyControlToolDefinition } from "../clanky-control-tools";
import { CodexControlMcpServer } from "./control-mcp-server";
import { SIDE_CHAT_PARENT_TOOL_NAME } from "../../core/side-chat-parent-tool";
import { AUTOMATION_RUN_INSPECT_TOOL_NAME } from "../../core/automation-run-inspect-tool";
import type { ControlToolConnection } from "../../core/control-tool-transport";
import { listSecretsToolDefinition, SecretCoordinator, secretToolDefinition } from "../secret-coordinator";
import { LIST_SECRETS_TOOL_NAME, SECRET_TOOL_NAME, type WorkspaceSecretResolver } from "@/shared/harness-secrets";
import { z } from "zod";
import type { HarnessUsageSnapshot, SubscriptionLimitsSnapshot, TokenCounts } from "@/shared/harness-usage";
import { buildAgentInstructions } from "@/shared/agent-instructions";
import { prepareChatSkills, type PreparedChatSkills } from "../../core/harness-skills";
import type { AgentSkillInventory } from "@/shared/agent-profile";
import { controlResultContent } from "@/shared/control-tool-result";
import type { HarnessMcpProxyEndpoint } from "@/shared/workspace-mcp";
import type { AutomationProviderTools } from "@/contracts/schemas/automation";
import { permitsSecretTool, selectWorkspaceMcpServers, validateWorkspaceMcpReferences } from "../provider-tool-policy";

const DynamicToolCallParamsSchema = z.object({
  threadId: z.string().min(1),
  turnId: z.string().min(1),
  callId: z.string().min(1),
  namespace: z.string().nullable().optional(),
  tool: z.string().min(1),
  arguments: z.unknown(),
});

function dynamicToolResponse(result: unknown) {
  return {
    contentItems: controlResultContent(result).map((content) => content.type === "text"
      ? { type: "inputText" as const, text: content.text }
      : { type: "inputImage" as const, imageUrl: `data:${content.mimeType};base64,${content.data}` }),
    success: !(typeof result === "object" && result !== null && "ok" in result && result.ok === false),
  };
}

interface Conversation {
  info: AgentSession;
  model?: string;
  effort?: ReasoningEffort;
  providerTools?: AutomationProviderTools;
  activeControlTurn?: { context?: ClankyControlContext; abort: AbortController };
  interrupting?: boolean;
  admitting?: boolean;
}

interface TrackedThread {
  rootId: string;
  thread: Thread;
  turnId?: string;
  completedTurnId?: string;
  spawningToolCallId?: string;
  translator: CodexEventTranslator;
  usage?: TokenCounts;
}

export class CodexSessionService {
  private readonly conversations = new Map<string, Conversation>();
  private readonly threads = new Map<string, TrackedThread>();
  private readonly unsubscribe: () => void;
  private readonly unsubscribeFailure: () => void;
  private readonly operations = new Set<Promise<AgentSession>>();
  private readonly resuming = new Map<string, Promise<AgentSession>>();
  private readonly resumingUsage = new Map<string, TokenCounts>();
  private rateLimitBuckets = new Map<string, CodexRateLimitSnapshot>();
  private subscriptionLimits?: SubscriptionLimitsSnapshot;
  private rateLimitsFetchedAt = 0;
  private rateLimitsDirty = false;
  private rateLimitsUnsupported = false;
  private closing = false;
  private controlTools?: ClankyControlToolService;
  private readonly sideChatMcpServers = new Map<string, CodexControlMcpServer>();
  private readonly stagedSkills = new Map<string, PreparedChatSkills>();
  private customExtraRootsActive = false;
  readonly secrets: SecretCoordinator;

  constructor(private readonly dependencies: {
    runtime: CodexRuntime;
    catalog: CodexModelCatalog;
    events: HarnessEventHub;
    control?: ControlToolConnection;
    mcpServers?: readonly HarnessMcpProxyEndpoint[];
    workspaceSecrets?: WorkspaceSecretResolver;
  }) {
    this.secrets = new SecretCoordinator(dependencies.events, dependencies.workspaceSecrets);
    const failSessions = (error: Error) => {
      for (const [id, conversation] of this.conversations) {
        this.endControlTurn(conversation);
        dependencies.events.failSession(id, error);
      }
    };
    this.unsubscribe = dependencies.runtime.rpc.onNotification((event) => {
      try { this.receive(event); } catch (error) {
        failSessions(new HarnessError("harness_event_gap", "Codex event observation failed.", { cause: error }));
      }
    });
    this.unsubscribeFailure = dependencies.runtime.onFailure(failSessions);
  }

  create(options: CreateSessionOptions): Promise<AgentSession> {
    return this.runOperation(() => this.createNative(options));
  }

  fork(sourceSessionId: string, options: ForkSessionOptions): Promise<AgentSession> {
    return this.runOperation(() => this.forkNative(sourceSessionId, options));
  }

  private async forkNative(sourceSessionId: string, options: ForkSessionOptions): Promise<AgentSession> {
    if (!options.ownership || options.directory !== this.dependencies.runtime.directory) {
      throw new HarnessError("harness_session_not_owned", "Native threads require a matching Clanky ownership binding.");
    }
    const [, controlInventory] = await Promise.all([
      options.model ? this.dependencies.catalog.requireModel(options.model) : Promise.resolve(undefined),
      options.ownership.controlTools ? this.nativeControlInventory(options.ownership.controlChatId) : Promise.resolve({ tools: [], definitions: [], scoped: undefined, skills: undefined }),
    ]);
    const scoped = controlInventory.scoped;
    if (options.ownership.controlTools) {
      await this.syncExtraSkillRoots(options.ownership.controlChatId ?? options.directory, controlInventory.skills);
    }
    const dynamicToolNames = [
      ...controlInventory.tools.map((tool) => tool.name),
      ...(permitsSecretTool(options.ownership.secretFiles === 1, secretToolDefinition.name, scoped) ? [secretToolDefinition.name] : []),
      ...(permitsSecretTool(options.ownership.secretFiles === 1, listSecretsToolDefinition.name, scoped) ? [listSecretsToolDefinition.name] : []),
    ];
    const sideChatMcpKey = options.ownership.controlChatId ?? `fork:${sourceSessionId}`;
    const sideChatMcp = this.ensureSideChatControlMcp(sideChatMcpKey, controlInventory.definitions);
    const threadConfig = await this.buildThreadConfig(
      options.ownership.questionPolicy,
      scoped,
      dynamicToolNames,
      sideChatMcp,
    );
    const developerInstructions = await this.instructions({
      ...options.ownership,
      htmlArtifacts: dynamicToolNames.includes("clanky_html_render") ? 1 : undefined,
    }, dynamicToolNames.includes("clanky_list_operations"), options.customInstructions, controlInventory.skills?.inheritBase !== false, options.isolateInstructions === true);
    const sourceTracked = this.threads.get(sourceSessionId);
    const lastTurnId = sourceTracked?.turnId && sourceTracked.completedTurnId
      ? sourceTracked.completedTurnId
      : undefined;
    let result;
    try {
      result = await this.dependencies.runtime.rpc.request("thread/fork", {
        threadId: sourceSessionId,
        ...(lastTurnId ? { lastTurnId } : {}),
        cwd: options.directory,
        ...(options.model ? { model: options.model } : {}),
        ephemeral: false,
        excludeTurns: true,
        approvalPolicy: "never",
        sandbox: "danger-full-access",
        config: threadConfig,
        developerInstructions,
      });
    } catch (error) {
      this.stopSideChatControlMcp(sideChatMcpKey);
      throw error;
    }
    const binding: HarnessConversationBinding = {
      ...options.ownership, adapter: "codex", nativeId: result.thread.id, directory: options.directory,
      ...(dynamicToolNames.includes("clanky_html_render") ? { htmlArtifacts: 1 as const } : {}),
    };
    try {
      return await this.attach(result.thread, binding, options.title, scoped);
    } catch (error) {
      this.stopSideChatControlMcp(sideChatMcpKey);
      try { await this.dependencies.runtime.rpc.request("thread/delete", { threadId: result.thread.id }); } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Native root fork and rollback failed.");
      }
      throw error;
    }
  }

  private async createNative(options: CreateSessionOptions): Promise<AgentSession> {
    if (!options.ownership || options.directory !== this.dependencies.runtime.directory) {
      throw new HarnessError("harness_session_not_owned", "Native threads require a matching Clanky ownership binding.");
    }
    const [, controlInventory] = await Promise.all([
      options.model ? this.dependencies.catalog.requireModel(options.model) : Promise.resolve(undefined),
      options.ownership.controlTools ? this.nativeControlInventory(options.ownership.controlChatId) : Promise.resolve({ tools: [], definitions: [], scoped: undefined, skills: undefined }),
    ]);
    const scoped = controlInventory.scoped;
    if (options.ownership.controlTools) {
      await this.syncExtraSkillRoots(options.ownership.controlChatId ?? options.directory, controlInventory.skills);
    }
    const dynamicTools: DynamicToolSpec[] = [...controlInventory.tools];
    if (permitsSecretTool(options.ownership.secretFiles === 1, secretToolDefinition.name, scoped)) {
      dynamicTools.push({ type: "function", ...secretToolDefinition });
    }
    if (permitsSecretTool(options.ownership.secretFiles === 1, listSecretsToolDefinition.name, scoped)) {
      dynamicTools.push({ type: "function", ...listSecretsToolDefinition });
    }
    const threadConfig = await this.buildThreadConfig(
      options.ownership.questionPolicy,
      scoped,
      dynamicTools.map((tool) => tool.name),
    );
    const developerInstructions = await this.instructions({
      ...options.ownership,
      htmlArtifacts: dynamicTools.some((tool) => tool.name === "clanky_html_render") ? 1 : undefined,
    }, dynamicTools.some((tool) => tool.name === "clanky_list_operations"), options.customInstructions, controlInventory.skills?.inheritBase !== false, options.isolateInstructions === true);
    const result = await this.dependencies.runtime.rpc.request("thread/start", {
      cwd: options.directory, model: options.model, ephemeral: false,
      approvalPolicy: "never", sandbox: "danger-full-access", allowProviderModelFallback: false,
      config: threadConfig,
      developerInstructions,
      ...(dynamicTools ? { dynamicTools } : {}),
    });
    const binding: HarnessConversationBinding = {
      ...options.ownership, adapter: "codex", nativeId: result.thread.id, directory: options.directory,
      ...(dynamicTools.some((tool) => tool.name === "clanky_html_render") ? { htmlArtifacts: 1 as const } : {}),
    };
    try {
      return await this.attach(result.thread, binding, options.title, scoped);
    } catch (error) {
      try { await this.dependencies.runtime.rpc.request("thread/delete", { threadId: result.thread.id }); } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Native root creation and rollback failed.");
      }
      throw error;
    }
  }

  resume(binding: HarnessConversationBinding, options?: ResumeSessionOptions): Promise<AgentSession> {
    if (binding.adapter !== "codex" || binding.directory !== this.dependencies.runtime.directory) {
      throw new HarnessError("harness_session_not_owned", "The native thread binding does not match this execution host.");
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
    const resumed = this.runOperation(() => this.resumeNative(binding, options)).finally(() => {
      this.resuming.delete(binding.nativeId);
      this.resumingUsage.delete(binding.nativeId);
    });
    this.resuming.set(binding.nativeId, resumed);
    return resumed;
  }

  private async resumeNative(binding: HarnessConversationBinding, options?: ResumeSessionOptions): Promise<AgentSession> {
    const controlInventory = binding.controlTools
      ? await this.nativeControlInventory(binding.controlChatId)
      : { tools: [], definitions: [], scoped: undefined, skills: undefined };
    const scoped = controlInventory.scoped;
    if (binding.controlTools) {
      await this.syncExtraSkillRoots(binding.controlChatId ?? binding.nativeId, controlInventory.skills);
    }
    const dynamicToolNames = [
      ...controlInventory.tools.map((tool) => tool.name),
      ...(permitsSecretTool(binding.secretFiles === 1, secretToolDefinition.name, scoped) ? [secretToolDefinition.name] : []),
      ...(permitsSecretTool(binding.secretFiles === 1, listSecretsToolDefinition.name, scoped) ? [listSecretsToolDefinition.name] : []),
    ];
    const sideChatMcpKey = binding.controlChatId ?? binding.nativeId;
    const sideChatMcp = this.ensureSideChatControlMcp(sideChatMcpKey, controlInventory.definitions);
    // Core supplies only its persisted owned binding; no native directory/session import.
    const threadConfig = await this.buildThreadConfig(binding.questionPolicy, scoped, dynamicToolNames, sideChatMcp);
    const result = await this.dependencies.runtime.rpc.request("thread/resume", {
      threadId: binding.nativeId, excludeTurns: true, cwd: binding.directory,
      approvalPolicy: "never", sandbox: "danger-full-access",
      config: threadConfig,
      developerInstructions: await this.instructions(
        binding,
        controlInventory.tools.some((tool) => tool.name === "clanky_list_operations"),
        options?.customInstructions,
        controlInventory.skills?.inheritBase !== false,
        options?.isolateInstructions === true,
      ),
    });
    if (result.thread.cwd !== binding.directory || result.thread.parentThreadId !== null) {
      throw new HarnessError("harness_session_not_owned", "The native root thread does not match its persisted binding.");
    }

    return this.attach(result.thread, binding, undefined, scoped);
  }

  private async buildThreadConfig(
    questionPolicy: HarnessConversationBinding["questionPolicy"],
    scoped?: AutomationProviderTools,
    dynamicToolNames: readonly string[] = [],
    sideChatMcp?: { url: string; headers: Record<string, string>; toolNames: string[] },
  ) {
    const mcpServers = this.dependencies.mcpServers ?? [];
    if (scoped) validateWorkspaceMcpReferences(scoped, mcpServers);
    const selectedMcp = selectWorkspaceMcpServers(mcpServers, scoped);
    const effectiveDynamicToolNames = sideChatMcp
      ? [
          ...dynamicToolNames,
          ...sideChatMcp.toolNames.map((tool) => `mcp__clanky_side_chat__${tool}`),
        ]
      : dynamicToolNames;
    const { config: base, globalMcpServerKeys } = await codexQuestionConfig(
      this.dependencies.runtime,
      questionPolicy,
      { scoped, dynamicToolNames: effectiveDynamicToolNames, selectedMcp, allMcpServers: mcpServers },
    );
    const selectedKeys = new Set(selectedMcp.map((entry) => entry.endpoint.serverKey));
    const excludedWorkspaceKeys = new Set(
      mcpServers
        .map((endpoint) => endpoint.serverKey)
        .filter((key) => !selectedKeys.has(key)),
    );
    const disabledGlobal = scoped?.policy.allow
      ? globalMcpServerKeys.filter((key) => !selectedKeys.has(key))
      : scoped
        ? globalMcpServerKeys.filter((key) => excludedWorkspaceKeys.has(key))
        : [];
    if (selectedMcp.length === 0 && disabledGlobal.length === 0 && !sideChatMcp) {
      return base;
    }
    const mcpConfig: Record<
      string,
      | { enabled: false }
      | { url: string; http_headers: Record<string, string>; enabled_tools?: string[] }
      | { command: string; args: string[]; env?: Record<string, string>; cwd?: string; enabled_tools?: string[] }
    > = {};
    for (const key of disabledGlobal) {
      mcpConfig[key] = { enabled: false };
    }
    for (const { endpoint, tools } of selectedMcp) {
      const toolSelection = tools === "*" ? {} : { enabled_tools: tools };
      if (endpoint.transport === "stdio") {
        mcpConfig[endpoint.serverKey] = {
          command: endpoint.command,
          args: [...endpoint.args],
          ...(endpoint.env && Object.keys(endpoint.env).length > 0 ? { env: endpoint.env } : {}),
          ...(endpoint.cwd ? { cwd: endpoint.cwd } : {}),
          ...toolSelection,
        };
      } else {
        mcpConfig[endpoint.serverKey] = {
          url: endpoint.url,
          http_headers: endpoint.headers,
          ...toolSelection,
        };
      }
    }
    if (sideChatMcp) {
      mcpConfig["clanky_side_chat"] = {
        url: sideChatMcp.url,
        http_headers: sideChatMcp.headers,
        enabled_tools: sideChatMcp.toolNames,
      };
    }
    return {
      ...base,
      mcp_servers: mcpConfig,
    };
  }

  private async instructions(
    binding: Pick<HarnessConversationBinding, "controlTools" | "controlChatId" | "htmlArtifacts" | "questionPolicy" | "secretFiles">,
    operationTools = false,
    customInstructions?: string,
    baseSkills = true,
    isolateInstructions = false,
  ): Promise<string | undefined> {
    const guidance = [
      buildAgentInstructions({
        controlTools: binding.controlTools,
        operationTools,
        htmlArtifacts: binding.htmlArtifacts === 1,
        baseSkills,
        chatId: binding.controlChatId,
        customInstructions,
      }),
      binding.questionPolicy === "interactive" ? [
        "## Questions in Clanky",
        "When you need a decision or clarification, call request_user_input and wait for the answer. Put the question only in the tool arguments, not in an assistant message before or after the call. Use request_user_input_async only when the user explicitly asks you to continue while waiting for the answer.",
        ...(binding.secretFiles === 1 ? [
          "For credentials, call clanky_list_secrets to see saved workspace secret names and clanky_request_secret directly. Matching workspace secrets are delivered automatically; otherwise it shows a private form and waits. Do not precede it with a question or a request for the value in chat.",
        ] : []),
      ].join("\n\n") : (binding.secretFiles === 1 ? [
        "## Secrets in Clanky",
        "For credentials, call clanky_list_secrets to see saved workspace secret names and clanky_request_secret to obtain a matching saved workspace secret as a private file.",
      ].join("\n\n") : undefined),
    ].filter(Boolean);
    if (!guidance.length) return undefined;
    if (isolateInstructions) return guidance.join("\n\n");
    const { config } = await this.dependencies.runtime.rpc.request("config/read", {
      cwd: this.dependencies.runtime.directory, includeLayers: false,
    });
    if (config.developer_instructions != null && typeof config.developer_instructions !== "string") {
      throw new HarnessError("harness_runtime_unavailable", "Codex returned invalid configured developer instructions.");
    }
    return [config.developer_instructions, ...guidance].filter(Boolean).join("\n\n");
  }

  get(id: string): Conversation {
    const session = this.conversations.get(id);
    if (!session) throw new HarnessError("harness_session_not_found", "The owned Codex conversation is unavailable.");
    return session;
  }
  getInfo(id: string): AgentSession | null { return this.conversations.get(id)?.info ?? null; }
  getThread(id: string): TrackedThread | undefined { return this.threads.get(id); }
  roots(): string[] { return [...this.conversations.keys()]; }
  async finishOperations(): Promise<void> {
    this.closing = true;
    this.controlTools?.close();
    await Promise.allSettled(this.operations);
  }
  descendants(rootId: string): TrackedThread[] {
    this.get(rootId);
    return [...this.threads.values()].filter((entry) => entry.rootId === rootId && entry.thread.id !== rootId);
  }

  async refreshSubscriptionLimits(rootId: string, force = false): Promise<void> {
    if (this.rateLimitsUnsupported || !this.dependencies.runtime.isOpen()) return;
    const now = Date.now();
    const minInterval = this.rateLimitsDirty
      ? SUBSCRIPTION_LIMIT_EVENT_COOLDOWN_MS
      : SUBSCRIPTION_LIMIT_POLL_INTERVAL_MS;
    if (!force && this.rateLimitsFetchedAt > 0 && now - this.rateLimitsFetchedAt < minInterval) return;

    this.rateLimitsFetchedAt = now;
    this.rateLimitsDirty = false;
    try {
      let response;
      try {
        response = await this.dependencies.runtime.rpc.request("account/rateLimits/read", {
          threadId: rootId,
          excludeResetCreditDetails: true,
        });
      } catch (error) {
        if (error instanceof CodexRpcError && (error.rpcCode === -32600 || error.rpcCode === -32602)) {
          response = await this.dependencies.runtime.rpc.request("account/rateLimits/read", undefined);
        } else {
          throw error;
        }
      }
      this.rateLimitBuckets = collectCodexBuckets(response);
      this.subscriptionLimits = mapCodexSubscriptionLimits(this.rateLimitBuckets, new Date().toISOString());
    } catch (error) {
      if (error instanceof CodexRpcError && error.rpcCode === -32601) {
        this.rateLimitsUnsupported = true;
      }
    }
  }

  getUsage(rootId: string): HarnessUsageSnapshot {
    this.get(rootId);
    const threads = [...this.threads.values()].filter((entry) => entry.rootId === rootId);
    return {
      observedAt: new Date().toISOString(),
      coverage: threads.every((entry) => entry.usage !== undefined) ? "complete" : "partial",
      contributors: threads.map((entry) => ({ id: entry.thread.id, tokens: entry.usage ?? {} })),
      ...(this.subscriptionLimits ? { subscriptionLimits: this.subscriptionLimits } : {}),
    };
  }

  getScope(threadId: string): HarnessEventScope | null {
    const entry = this.threads.get(threadId);
    if (!entry) return null;
    const native = { adapter: "codex" as const, conversationId: threadId, turnId: entry.turnId };
    return entry.rootId === threadId ? { kind: "principal", native }
      : { kind: "child", activityId: threadId, native: { ...native, activityId: threadId } };
  }

  async reconcileDescendants(rootId: string, signal?: AbortSignal): Promise<void> {
    this.get(rootId);
    let cursor: string | null | undefined;
    const discovered: Thread[] = [];
    for (let page = 0; page < MAX_NATIVE_ACTIVITIES / 50; page += 1) {
      const result = await this.dependencies.runtime.rpc.request("thread/list", {
        ancestorThreadId: rootId, cursor, limit: 50,
        sourceKinds: ["subAgent", "subAgentThreadSpawn", "subAgentOther", "subAgentReview", "subAgentCompact"],
      }, signal);
      discovered.push(...result.data);
      if (!result.nextCursor) {
        const remaining = new Map(discovered.map((thread) => [thread.id, thread]));
        while (remaining.size > 0) {
          const connected = [...remaining.values()].filter((thread) => thread.parentThreadId && this.threads.get(thread.parentThreadId)?.rootId === rootId);
          if (!connected.length) throw new HarnessError("harness_event_gap", "The native descendant lineage is incomplete.");
          for (const thread of connected) { this.trackThread(thread, rootId); remaining.delete(thread.id); }
        }
        return;
      }
      cursor = result.nextCursor;
    }
    throw new HarnessError("harness_event_gap", "The native activity graph exceeded its pagination limit.");
  }

  async send(id: string, prompt: PromptInput): Promise<void> {
    await this.admit(id, async (conversation) => {
      await this.requireIdle(id);
      const catalogWasCached = this.dependencies.catalog.hasCachedModels();
      const choice = prompt.model ? await this.dependencies.catalog.requireModel(prompt.model.modelID, prompt.model.variant) : undefined;
      const input = toCodexInput(prompt);
      if (prompt.model && !catalogWasCached) {
        await this.requireIdle(id);
      }
      conversation.interrupting = false;
      this.beginControlTurn(conversation, prompt.controlContext);
      try {
        const result = await this.dependencies.runtime.rpc.request("turn/start", {
          threadId: id, input,
          model: choice?.model.model ?? conversation.model,
          effort: choice ? choice.effort : conversation.effort,
          approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" },
        });
        const tracked = this.threads.get(id)!;
        if (result.turn.status === "inProgress" && tracked.completedTurnId !== result.turn.id) tracked.turnId = result.turn.id;
      } catch (error) {
        this.endControlTurn(conversation);
        throw error;
      }
    });
  }

  prepareSteering(id: string, clientId: string | undefined): void {
    const conversation = this.get(id);
    const active = conversation.activeControlTurn;
    const context = active?.context;
    // A native turn cannot distinguish which steered input caused a UI tool.
    // Keep domain tools active but remove UI routing after mixed provenance.
    if (active && context?.clientId && context.clientId !== clientId) {
      active.context = { ...context, clientId: undefined };
    }
  }

  async handleToolCall(request: { method: string; params: unknown; signal: AbortSignal }): Promise<unknown> {
    if (request.method !== "item/tool/call") {
      throw new HarnessError("harness_unsupported_feature", "The native callback is unsupported.");
    }
    const params = DynamicToolCallParamsSchema.parse(request.params);
    const tracked = this.threads.get(params.threadId);
    const isRootThread = tracked !== undefined && tracked.rootId === params.threadId;
    const conversation = tracked ? this.conversations.get(tracked.rootId) : undefined;
    const active = conversation?.activeControlTurn;
    if (
      !tracked
      || !conversation?.info.binding
      || !active
      || tracked.turnId !== params.turnId
      || (params.namespace ?? null) !== null
    ) {
      return dynamicToolResponse({
        ok: false,
        error: {
          code: "control_context_unavailable",
          message: "This Clanky tool call is not correlated with an active owned turn.",
        },
      });
    }
    if (params.tool === SECRET_TOOL_NAME) {
      if (!permitsSecretTool(conversation.info.binding.secretFiles === 1, SECRET_TOOL_NAME, conversation.providerTools)) {
        return dynamicToolResponse({
          ok: false,
          error: {
            code: "tool_not_permitted",
            message: `Tool "${SECRET_TOOL_NAME}" is not permitted by this automation step policy.`,
          },
        });
      }
      return dynamicToolResponse(await this.secrets.request(
        conversation.info.binding,
        params.arguments,
        AbortSignal.any([request.signal, active.abort.signal]),
        { interactivePromptAllowed: isRootThread },
      ));
    }
    if (params.tool === LIST_SECRETS_TOOL_NAME) {
      if (!permitsSecretTool(conversation.info.binding.secretFiles === 1, LIST_SECRETS_TOOL_NAME, conversation.providerTools)) {
        return dynamicToolResponse({
          ok: false,
          error: {
            code: "tool_not_permitted",
            message: `Tool "${LIST_SECRETS_TOOL_NAME}" is not permitted by this automation step policy.`,
          },
        });
      }
      return dynamicToolResponse(await this.secrets.listNames(
        conversation.info.binding,
        params.arguments,
        AbortSignal.any([request.signal, active.abort.signal]),
      ));
    }
    if (!isRootThread || !conversation.info.binding.controlTools) {
      return dynamicToolResponse({ ok: false, error: {
        code: "control_context_unavailable",
        message: isRootThread
          ? "Clanky Control is unavailable for this conversation."
          : "This Clanky tool call is not correlated with an active owned turn.",
      } });
    }
    return dynamicToolResponse(await this.getControlToolService().invoke(
      params.tool,
      params.arguments,
      active.context,
      AbortSignal.any([request.signal, active.abort.signal]),
    ));
  }

  async setModel(id: string, modelID: string, variant?: string): Promise<ConfigOption[]> {
    return await this.admit(id, async (conversation) => {
      const choice = await this.dependencies.catalog.requireModel(modelID, variant);
      if (conversation.model === choice.model.model && (variant === undefined || conversation.effort === choice.effort)) {
        return conversation.info.configOptions ?? [];
      }
      await this.requireIdle(id);
      conversation.model = choice.model.model;
      conversation.effort = choice.effort;
      await this.updateInfo(conversation);
      return conversation.info.configOptions ?? [];
    });
  }

  private async requireIdle(id: string): Promise<void> {
    const current = await this.dependencies.runtime.rpc.request("thread/read", { threadId: id, includeTurns: false });
    if (current.thread.status.type === "active") {
      throw new HarnessError("harness_session_busy", "The native conversation is already processing.");
    }
    if (current.thread.status.type !== "idle" && current.thread.status.type !== "systemError") {
      throw new HarnessError("harness_session_not_found", "The native conversation is not loaded.");
    }
  }

  private async admit<T>(id: string, operation: (conversation: Conversation) => Promise<T>): Promise<T> {
    const conversation = this.get(id);
    if (conversation.admitting) throw new HarnessError("harness_session_busy", "A native input or model change is already being admitted.");
    conversation.admitting = true;
    try { return await operation(conversation); } finally { conversation.admitting = false; }
  }

  forget(id: string): void {
    const conversation = this.get(id);
    this.endControlTurn(conversation);
    const sideChatMcpKey = conversation.info.binding?.controlChatId ?? id;
    this.stopSideChatControlMcp(sideChatMcpKey);
    for (const [threadId, entry] of this.threads) if (entry.rootId === id) this.threads.delete(threadId);
    this.conversations.delete(id);
    this.dependencies.events.closeSession(id);
  }
  close(): void {
    this.controlTools?.close();
    for (const mcp of this.sideChatMcpServers.values()) mcp.stop();
    this.sideChatMcpServers.clear();
    for (const conversation of this.conversations.values()) this.endControlTurn(conversation);
    for (const staged of this.stagedSkills.values()) void staged.cleanup();
    this.stagedSkills.clear();
    this.customExtraRootsActive = false;
    this.unsubscribe();
    this.unsubscribeFailure();
    this.dependencies.events.closeAll();
    this.conversations.clear();
    this.threads.clear();
    this.resumingUsage.clear();
    this.rateLimitBuckets.clear();
    this.subscriptionLimits = undefined;
  }

  private async attach(
    thread: Thread,
    binding: HarnessConversationBinding,
    title?: string,
    providerTools?: AutomationProviderTools,
  ): Promise<AgentSession> {
    const conversation: Conversation = {
      info: { id: thread.id, binding, title, createdAt: new Date(thread.createdAt * 1000).toISOString() },
      model: thread.model ?? undefined, effort: thread.reasoningEffort ?? undefined,
      providerTools,
    };
    await this.updateInfo(conversation);
    this.conversations.set(thread.id, conversation);
    this.trackThread(thread, thread.id);
    return conversation.info;
  }

  private async updateInfo(conversation: Conversation): Promise<void> {
    const models = await this.dependencies.catalog.getModels();
    conversation.info.model = conversation.model;
    const model = models.find((entry) => entry.modelID === conversation.model);
    conversation.info.configOptions = [{
      id: "model", name: "Model", category: "model", type: "select",
      currentValue: conversation.model ?? "",
      options: models.map((entry) => ({ value: entry.modelID, name: entry.modelName })),
    }];
    if (model?.variants?.length) conversation.info.configOptions.push({
      id: "reasoning_effort", name: "Reasoning effort", category: "thought_level", type: "select",
      currentValue: conversation.effort ?? "",
      options: model.variants.map((value) => ({ value, name: value || "Default" })),
    });
  }

  private trackThread(thread: Thread, rootId: string): void {
    const previous = this.threads.get(thread.id);
    if (!previous && this.threads.size > MAX_NATIVE_ACTIVITIES) throw new HarnessError("harness_event_gap", "The native thread graph limit was exceeded.");
    const includeProviderImageFileReference =
      this.conversations.get(rootId)?.info.binding?.executionHost?.host.kind === "mesh";
    this.threads.set(thread.id, previous ? { ...previous, thread } : {
      thread,
      rootId,
      translator: new CodexEventTranslator({ includeProviderImageFileReference }),
      usage: this.resumingUsage.get(thread.id),
    });
  }

  private receive(event: CodexNotification): void {
    if (event.method === "account/rateLimits/updated") {
      const snapshot = event.params.rateLimits;
      const key = snapshot.limitId ?? "codex";
      this.rateLimitBuckets.set(key, snapshot);
      this.subscriptionLimits = mapCodexSubscriptionLimits(this.rateLimitBuckets, new Date().toISOString());
      this.rateLimitsFetchedAt = Date.now();
      this.rateLimitsDirty = false;
      return;
    }
    if (event.method === "thread/started") {
      const thread = event.params.thread;
      const parent = thread.parentThreadId ? this.threads.get(thread.parentThreadId) : undefined;
      if (parent) this.trackThread(thread, parent.rootId);
      return;
    }
    if (!("threadId" in event.params)) return;
    const entry = this.threads.get(event.params.threadId);
    if (event.method === "thread/tokenUsage/updated") {
      const usage = event.params.tokenUsage.total;
      const tokens: TokenCounts = {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        reasoningTokens: usage.reasoningOutputTokens,
        cacheReadTokens: usage.cachedInputTokens,
        cacheWriteTokens: usage.cacheWriteInputTokens,
      };
      if (entry) entry.usage = tokens;
      // Resume can emit its usage checkpoint before the owned thread is attached.
      else if (this.resuming.has(event.params.threadId)) {
        this.resumingUsage.set(event.params.threadId, tokens);
      }
      return;
    }
    if (!entry) return;
    if ((event.method === "item/started" || event.method === "item/completed")
      && event.params.item.type === "collabAgentToolCall" && event.params.item.tool === "spawnAgent") {
      for (const childId of event.params.item.receiverThreadIds) {
        const child = this.threads.get(childId);
        if (child && child.rootId === entry.rootId) child.spawningToolCallId = event.params.item.id;
      }
    }
    if (event.method === "turn/started") {
      entry.turnId = event.params.turn.id;
      if (entry.rootId === entry.thread.id && !this.closing) {
        const conversation = this.conversations.get(entry.rootId);
        if (conversation && !conversation.activeControlTurn && !conversation.interrupting) {
          this.beginControlTurn(conversation, undefined);
        }
      }
    }
    if (event.method === "thread/status/changed") entry.thread.status = event.params.status;
    const scope = this.getScope(entry.thread.id)!;
    for (const translated of entry.translator.translate(event, scope)) {
      if (translated.scope.kind === "principal" && translated.type === "error") {
        const conversation = this.conversations.get(entry.rootId);
        if (conversation) {
          conversation.interrupting = false;
          this.endControlTurn(conversation);
        }
      }
      this.dependencies.events.publish(entry.rootId, translated);
    }
    if (event.method === "turn/completed") {
      this.rateLimitsDirty = true;
      entry.completedTurnId = event.params.turn.id;
      if (entry.rootId === entry.thread.id) {
        const conversation = this.conversations.get(entry.rootId);
        if (conversation) conversation.interrupting = false;
        if (conversation?.activeControlTurn && entry.turnId === event.params.turn.id) {
          this.endControlTurn(conversation);
        }
      }
      if (entry.turnId === event.params.turn.id) entry.turnId = undefined;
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

  cancelControlTurn(id: string): void {
    const conversation = this.get(id);
    conversation.interrupting = true;
    this.endControlTurn(conversation);
  }

  finishInterrupt(id: string, interruptedTurnId?: string): void {
    const conversation = this.conversations.get(id);
    if (!conversation) return;
    const tracked = this.threads.get(id);
    if (!interruptedTurnId || !tracked?.turnId || tracked.completedTurnId === interruptedTurnId) {
      conversation.interrupting = false;
    }
  }

  private async nativeControlInventory(chatId?: string): Promise<{
    tools: DynamicToolSpec[];
    definitions: ClankyControlToolDefinition[];
    scoped?: AutomationProviderTools;
    skills?: AgentSkillInventory;
  }> {
    const inventory = await this.getControlToolService().inventory({ chatId });
    return {
      tools: inventory.tools.map((definition) => ({
        type: "function",
        name: definition.name,
        description: definition.description,
        inputSchema: definition.inputSchema,
      })),
      definitions: [...inventory.tools],
      scoped: inventory.providerTools,
      skills: inventory.skills,
    };
  }

  private ensureSideChatControlMcp(
    key: string,
    definitions: readonly ClankyControlToolDefinition[],
  ): { url: string; headers: Record<string, string>; toolNames: string[] } | undefined {
    const bridgedTools = definitions.filter(
      (tool) => tool.name === SIDE_CHAT_PARENT_TOOL_NAME || tool.name === AUTOMATION_RUN_INSPECT_TOOL_NAME,
    );
    if (bridgedTools.length === 0) {
      return undefined;
    }
    let server = this.sideChatMcpServers.get(key);
    if (!server) {
      server = new CodexControlMcpServer(bridgedTools, async (name, input) => {
        const conversation = [...this.conversations.values()].find(
          (entry) => (entry.info.binding?.controlChatId ?? entry.info.id) === key,
        );
        const active = conversation?.activeControlTurn;
        if (!conversation?.info.binding?.controlTools || !active) {
          return {
            ok: false,
            error: {
              code: "control_context_unavailable",
              message: "This Clanky tool call is not correlated with an active owned turn.",
            },
          };
        }
        return await this.getControlToolService().invoke(
          name,
          input,
          active.context,
          active.abort.signal,
        );
      });
      server.start();
      this.sideChatMcpServers.set(key, server);
    } else {
      server.updateDefinitions(bridgedTools);
    }
    return server.getEndpoint();
  }

  private stopSideChatControlMcp(key: string): void {
    const server = this.sideChatMcpServers.get(key);
    if (!server) return;
    server.stop();
    this.sideChatMcpServers.delete(key);
  }

  private async syncExtraSkillRoots(key: string, skills?: AgentSkillInventory): Promise<void> {
    const hasCustom = Boolean(skills && (skills.bundles.length > 0 || skills.inheritBase === false));
    if (!hasCustom && !this.customExtraRootsActive) return;
    const previous = this.stagedSkills.get(key);
    const staged = await prepareChatSkills(skills);
    this.stagedSkills.set(key, staged);
    await this.dependencies.runtime.rpc.request("skills/extraRoots/set", {
      extraRoots: staged.directories,
    });
    this.customExtraRootsActive = hasCustom;
    if (previous) await previous.cleanup();
  }

  private getControlToolService(): ClankyControlToolService {
    return this.controlTools ??= ClankyControlToolService.create(this.dependencies.control);
  }

  private runOperation(operation: () => Promise<AgentSession>): Promise<AgentSession> {
    if (this.closing) throw new HarnessError("harness_transport_closed", "Native conversations are closing.");
    if (this.conversations.size + this.operations.size >= 128) throw new HarnessError("harness_request_failed", "Native conversation capacity reached.");
    const pending = operation().finally(() => { this.operations.delete(pending); });
    this.operations.add(pending);
    return pending;
  }
}

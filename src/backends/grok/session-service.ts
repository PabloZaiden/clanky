/**
 * Manages Grok Build sessions, durable ownership bindings, in-process Clanky MCP
 * servers (`_x.ai/mcp/sdk_call`), blocking `PreToolUse` hooks (`_x.ai/hooks/run`),
 * skills staging, workspace MCP servers, usage, and subscription limits.
 */

import { createLogger } from "@pablozaiden/webapp/server";
import type {
  AgentSession,
  ConfigOption,
  CreateSessionOptions,
  ForkSessionOptions,
  PromptInput,
  ResumeSessionOptions,
} from "../types";
import type {
  HarnessActivity,
  HarnessConversationBinding,
} from "@/shared/harness-control";
import type {
  HarnessUsageSnapshot,
  SubscriptionLimitsSnapshot,
  TokenCounts,
} from "@/shared/harness-usage";
import type { ClankyControlContext } from "@/shared/clanky-control";
import {
  resolveStdioCommandWithCwd,
  type HarnessMcpProxyEndpoint,
} from "@/shared/workspace-mcp";
import type { AutomationProviderTools } from "@/contracts/schemas/automation";
import { LIST_SECRETS_TOOL_NAME, SECRET_TOOL_NAME } from "@/shared/harness-secrets";
import { RequestSecretSchema } from "@/contracts/schemas/harness-secret";
import { buildAgentInstructions } from "@/shared/agent-instructions";
import { controlResultContent } from "@/shared/control-tool-result";
import { permitsTool } from "@/shared/automation-workflow";
import { isReadRecord as isRecord } from "@/shared/record";
import { prepareChatSkills, type PreparedChatSkills } from "../../core/harness-skills";
import type { ClankyControlToolDefinition, ClankyControlToolService } from "../clanky-control-tools";
import { listSecretsToolDefinition, SecretCoordinator, secretToolDefinition } from "../secret-coordinator";
import {
  allowedNativeToolNames,
  deniedNativeToolNames,
  permitsSecretTool,
  selectWorkspaceMcpServers,
  validateWorkspaceMcpReferences,
} from "../provider-tool-policy";
import { requireMatchingHarnessBinding } from "../harness-binding";
import { HarnessError } from "../harness-errors";
import type { HarnessEventHub } from "../harness-event-hub";
import { providerFailure } from "../provider-limit";
import {
  SUBSCRIPTION_LIMIT_POLL_INTERVAL_MS,
} from "../subscription-limits";
import { GrokEventTranslator, type TrackedSubagent } from "./event-translator";
import type { GrokModelCatalog } from "./model-catalog";
import { toGrokContentBlocks } from "./prompt";
import {
  deleteGrokBinding,
  readGrokBindingRaw,
  readGrokDescendants,
  writeGrokBinding,
  writeGrokDescendants,
  type GrokBillingResponse,
  type GrokMcpServerWire,
  type GrokNotification,
  type GrokPromptResult,
  type GrokRunningSubagentsResponse,
  type GrokSessionListResponse,
  type GrokSessionLoadResult,
  type GrokSessionNewResult,
  type GrokSessionStateResponse,
  type GrokSessionUpdatesResponse,
  type GrokUsageCountersWire,
} from "./protocol";
import type { GrokQuestionCoordinator } from "./question-coordinator";
import type { GrokIncomingRequest } from "./rpc-session";
import type { GrokRuntime } from "./runtime";
import { countGrokPersistedMessages } from "./session-history";
import {
  classifyGrokProviderLimit,
  mapGrokError,
  mapGrokSubscriptionLimits,
} from "./subscription-limits";

const log = createLogger("backend:grok");

const CONTROL_MCP_SERVER_NAME = "clanky_control";
const SECRETS_MCP_SERVER_NAME = "clanky_secrets";
const DEFAULT_MCP_PROTOCOL_VERSION = "2025-03-26";
const HOOK_CALLBACK_ID = "clanky-gate";

interface PendingSecretHookCaller {
  argsKey: string;
  interactivePromptAllowed: boolean;
}

interface SessionMcpRegistration {
  controlServerId?: string;
  secretsServerId?: string;
  controlTools: readonly ClankyControlToolDefinition[];
  secretTools: readonly (typeof secretToolDefinition | typeof listSecretsToolDefinition)[];
  scopedPolicy?: AutomationProviderTools;
  allowedMcpToolsByServer: Map<string, Set<string> | "*">;
}

export interface GrokSessionRecord {
  info: AgentSession & { binding: HarnessConversationBinding };
  directory: string;
  model?: string;
  reasoningEffort?: string;
  translator: GrokEventTranslator;
  stagedSkills?: PreparedChatSkills;
  mcp: SessionMcpRegistration;
  subagents: Map<string, HarnessActivity>;
  activeTurn?: {
    abort: AbortController;
    context?: ClankyControlContext;
    turnPromise: Promise<void>;
  };
  nativeProcessing: boolean;
  historyMessageCounterSeeded: boolean;
  pendingSecretCallers: PendingSecretHookCaller[];
  receivedInputs: Set<string>;
  usage?: HarnessUsageSnapshot;
  subscriptionLimits?: SubscriptionLimitsSnapshot;
  limitsFetchedAt: number;
  limitsDirty: boolean;
}

function secretCallArgsKey(input: unknown): string {
  const parsed = RequestSecretSchema.safeParse(input);
  if (parsed.success) {
    return JSON.stringify([parsed.data.identifier, parsed.data.label, parsed.data.reason]);
  }
  return JSON.stringify(input ?? null);
}

function extractUsageTokens(wire: GrokUsageCountersWire | undefined): TokenCounts {
  if (!wire) return {};
  const tokens: TokenCounts = {};
  if (typeof wire.inputTokens === "number" && wire.inputTokens >= 0) tokens.inputTokens = wire.inputTokens;
  if (typeof wire.outputTokens === "number" && wire.outputTokens >= 0) tokens.outputTokens = wire.outputTokens;
  if (typeof wire.reasoningTokens === "number" && wire.reasoningTokens >= 0) tokens.reasoningTokens = wire.reasoningTokens;
  const cacheRead = wire.cachedReadTokens ?? wire.cacheReadTokens;
  if (typeof cacheRead === "number" && cacheRead >= 0) tokens.cacheReadTokens = cacheRead;
  const cacheWrite = wire.cacheCreationTokens ?? wire.cacheWriteTokens;
  if (typeof cacheWrite === "number" && cacheWrite >= 0) tokens.cacheWriteTokens = cacheWrite;
  return tokens;
}

function hasAnyTokenCount(tokens: TokenCounts): boolean {
  return Object.values(tokens).some((value) => typeof value === "number" && value > 0);
}

function mapUsageSnapshot(
  sessionId: string,
  state: GrokSessionStateResponse | undefined,
  subscriptionLimits: SubscriptionLimitsSnapshot | undefined,
): HarnessUsageSnapshot {
  const observedAt = new Date().toISOString();
  const sessionCounters = state?.usage?.session;
  const tokens = extractUsageTokens(sessionCounters);
  const contributors = hasAnyTokenCount(tokens)
    ? [{ id: sessionId, tokens }]
    : [];
  const models: Array<{ model: string; tokens: TokenCounts }> = [];
  if (sessionCounters?.modelUsage && isRecord(sessionCounters.modelUsage)) {
    for (const [model, modelWire] of Object.entries(sessionCounters.modelUsage)) {
      const modelTokens = extractUsageTokens(modelWire as GrokUsageCountersWire);
      if (hasAnyTokenCount(modelTokens)) {
        models.push({ model, tokens: modelTokens });
      }
    }
  }
  return {
    observedAt,
    coverage: "complete",
    contributors,
    ...(models.length > 0 ? { models } : {}),
    ...(subscriptionLimits ? { subscriptionLimits } : {}),
  };
}

function parseMcpToolNamespace(toolName: string): { serverName: string; name: string } | null {
  const normalized = toolName.startsWith("mcp__") ? toolName.slice("mcp__".length) : toolName;
  const sep = normalized.indexOf("__");
  if (sep <= 0) return null;
  return {
    serverName: normalized.slice(0, sep),
    name: normalized.slice(sep + 2),
  };
}

function buildWorkspaceMcpServers(
  mcpServers: readonly HarnessMcpProxyEndpoint[],
  scoped?: AutomationProviderTools,
): {
  wireServers: GrokMcpServerWire[];
  allowedMcpToolsByServer: Map<string, Set<string> | "*">;
} {
  if (scoped) {
    validateWorkspaceMcpReferences(scoped, mcpServers);
  }
  const selected = selectWorkspaceMcpServers(mcpServers, scoped);
  const wireServers: GrokMcpServerWire[] = [];
  const allowedMcpToolsByServer = new Map<string, Set<string> | "*">();

  for (const entry of selected) {
    if (entry.endpoint.transport === "stdio") {
      const resolved = resolveStdioCommandWithCwd(
        entry.endpoint.command,
        entry.endpoint.args,
        entry.endpoint.cwd,
      );
      wireServers.push({
        name: entry.endpoint.serverKey,
        command: resolved.command,
        args: resolved.args,
        env: Object.entries(entry.endpoint.env).map(([name, value]) => ({ name, value })),
      });
    } else {
      wireServers.push({
        type: "http",
        name: entry.endpoint.serverKey,
        url: entry.endpoint.url,
        headers: Object.entries(entry.endpoint.headers).map(([name, value]) => ({ name, value })),
      });
    }
    allowedMcpToolsByServer.set(
      entry.endpoint.serverKey,
      entry.tools === "*" ? "*" : new Set(entry.tools),
    );
  }

  return { wireServers, allowedMcpToolsByServer };
}

export class GrokSessionService {
  readonly secrets: SecretCoordinator;
  private readonly sessions = new Map<string, GrokSessionRecord>();
  private readonly sdkServerToSession = new Map<string, { sessionId: string; kind: "control" | "secrets" }>();
  private readonly pendingSdkServers = new Map<string, { mcp: SessionMcpRegistration; kind: "control" | "secrets" }>();
  private readonly subagentToRoot = new Map<string, string>();
  private readonly env?: NodeJS.ProcessEnv;
  private readonly controlTools?: ClankyControlToolService;
  private readonly mcpServers: readonly HarnessMcpProxyEndpoint[];
  private readonly unsubNotifications: () => void;

  constructor(
    private readonly runtime: GrokRuntime,
    private readonly catalog: GrokModelCatalog,
    private readonly events: HarnessEventHub,
    private readonly questions: GrokQuestionCoordinator,
    options: {
      env?: NodeJS.ProcessEnv;
      controlTools?: ClankyControlToolService;
      mcpServers?: readonly HarnessMcpProxyEndpoint[];
      secrets: SecretCoordinator;
    },
  ) {
    this.env = options.env;
    this.controlTools = options.controlTools;
    this.mcpServers = options.mcpServers ?? [];
    this.secrets = options.secrets;

    this.runtime.rpc.setRequestHandler((request) => this.handleIncomingRequest(request));
    this.unsubNotifications = this.runtime.rpc.onNotification((notification) => {
      this.handleNotification(notification);
    });
  }

  dispose(): void {
    this.unsubNotifications();
    this.questions.cancelAll();
    for (const session of this.sessions.values()) {
      session.activeTurn?.abort.abort();
      void session.stagedSkills?.cleanup();
    }
    this.sessions.clear();
    this.sdkServerToSession.clear();
    this.pendingSdkServers.clear();
    this.subagentToRoot.clear();
  }

  get(sessionId: string): GrokSessionRecord {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new HarnessError("harness_session_not_found", `Grok session '${sessionId}' is not active.`);
    }
    return session;
  }

  getInfo(sessionId: string): AgentSession | null {
    return this.sessions.get(sessionId)?.info ?? null;
  }

  hasSubagent(rootSessionId: string, activityId: string): boolean {
    const session = this.sessions.get(rootSessionId);
    if (!session) return false;
    return session.subagents.has(activityId) || this.subagentToRoot.get(activityId) === rootSessionId;
  }

  seedMessageCounter(rootSessionId: string, targetSessionId: string, count: number): void {
    const session = this.sessions.get(rootSessionId);
    if (!session) return;
    session.translator.seedMessageCounter(targetSessionId, count);
    if (targetSessionId === rootSessionId) {
      session.historyMessageCounterSeeded = true;
    }
  }

  async verifySubagentOwnership(
    rootSessionId: string,
    activityId: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!activityId || activityId === rootSessionId) return false;
    const session = this.get(rootSessionId);
    if (this.hasSubagent(rootSessionId, activityId)) return true;

    await this.reconcileRunningSubagents(rootSessionId);
    if (this.hasSubagent(rootSessionId, activityId)) return true;

    // 1. Check durable persisted descendant ownership saved alongside the root binding.
    const persisted = await readGrokDescendants(rootSessionId, this.env);
    for (const item of persisted) {
      if (!session.subagents.has(item.id)) {
        this.registerRestoredSubagent(session, item.id, item.parentId, item.description);
      }
    }
    if (this.hasSubagent(rootSessionId, activityId)) return true;

    if (!this.runtime.isOpen()) return false;

    // 2. Walk native parentSessionId ancestry via `_x.ai/session/state`.
    try {
      let current = activityId;
      let directParent: string | undefined;
      const visited = new Set<string>([current]);
      for (let depth = 0; depth < 16; depth += 1) {
        signal?.throwIfAborted();
        const state = await this.runtime.rpc.request<GrokSessionStateResponse>(
          "_x.ai/session/state",
          { sessionId: current, cwd: session.directory },
          { signal, timeoutMs: 10_000 },
        );
        const parent = typeof state?.parentSessionId === "string" && state.parentSessionId.trim().length > 0
          ? state.parentSessionId.trim()
          : undefined;
        if (!parent) break;
        if (depth === 0 && parent !== rootSessionId && parent !== activityId) {
          directParent = parent;
        }
        if (parent === rootSessionId) {
          this.upsertSubagent(session, {
            id: activityId,
            ...(directParent ? { parentId: directParent } : {}),
            description: state?.title?.trim() || "Subagent",
            status: "idle",
          });
          return true;
        }
        if (visited.has(parent)) break;
        visited.add(parent);
        current = parent;
      }
    } catch {
      // Fall through to session/list and root updates lookup.
    }

    // 3. Check `session/list` parentSessionId links.
    try {
      signal?.throwIfAborted();
      const listed = await this.runtime.rpc.request<GrokSessionListResponse>(
        "session/list",
        { cwd: session.directory },
        { signal, timeoutMs: 10_000 },
      );
      const byId = new Map<string, { parentSessionId?: string; title?: string }>();
      for (const entry of listed?.sessions ?? []) {
        if (entry?.sessionId) {
          byId.set(entry.sessionId, { parentSessionId: entry.parentSessionId, title: entry.title });
        }
      }
      let current: string | undefined = activityId;
      let directParent: string | undefined;
      const visited = new Set<string>();
      for (let depth = 0; depth < 16 && current; depth += 1) {
        if (visited.has(current)) break;
        visited.add(current);
        const parent: string | undefined = byId.get(current)?.parentSessionId;
        if (!parent) break;
        if (depth === 0 && parent !== rootSessionId && parent !== activityId) {
          directParent = parent;
        }
        if (parent === rootSessionId) {
          this.upsertSubagent(session, {
            id: activityId,
            ...(directParent ? { parentId: directParent } : {}),
            description: byId.get(activityId)?.title?.trim() || "Subagent",
            status: "idle",
          });
          return true;
        }
        current = parent;
      }
    } catch {
      // Fall through to root updates lookup.
    }

    // 4. Check root session persisted updates for subagent spawn announcements.
    try {
      let cursor: string | undefined;
      const seenCursors = new Set<string>();
      for (;;) {
        signal?.throwIfAborted();
        const response = await this.runtime.rpc.request<GrokSessionUpdatesResponse>(
          "_x.ai/session/updates",
          { sessionId: rootSessionId, cwd: session.directory, ...(cursor ? { cursor } : {}) },
          { signal, timeoutMs: 10_000 },
        );
        for (const raw of response?.updates ?? []) {
          if (!isRecord(raw)) continue;
          const update = isRecord(raw["update"]) ? raw["update"] : raw;
          const kind = typeof update["sessionUpdate"] === "string"
            ? update["sessionUpdate"]
            : typeof update["type"] === "string"
              ? update["type"]
              : "";
          if (kind !== "subagent_spawned" && kind !== "subagent_started") continue;
          const candidate = ["childSessionId", "subagentSessionId", "subagentId", "agentSessionId", "agentId", "id"]
            .map((key) => update[key])
            .find((value): value is string => typeof value === "string" && value.trim().length > 0)
            ?.trim();
          if (candidate === activityId) {
            const explicitParent = typeof update["parentSessionId"] === "string"
              && update["parentSessionId"].trim() !== rootSessionId
              && update["parentSessionId"].trim() !== activityId
              ? update["parentSessionId"].trim()
              : undefined;
            this.upsertSubagent(session, {
              id: activityId,
              ...(explicitParent ? { parentId: explicitParent } : {}),
              description: typeof update["description"] === "string" && update["description"].trim()
                ? update["description"].trim()
                : "Subagent",
              status: "idle",
            });
            return true;
          }
        }
        const next = typeof response?.nextCursor === "string" && response.nextCursor.length > 0
          ? response.nextCursor
          : undefined;
        if (!next || seenCursors.has(next)) break;
        seenCursors.add(next);
        cursor = next;
      }
    } catch {
      // Unverified.
    }

    return false;
  }

  forget(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.activeTurn?.abort.abort();
    this.questions.cancelForSession(sessionId);
    if (session.mcp.controlServerId) this.sdkServerToSession.delete(session.mcp.controlServerId);
    if (session.mcp.secretsServerId) this.sdkServerToSession.delete(session.mcp.secretsServerId);
    for (const childId of session.subagents.keys()) {
      this.subagentToRoot.delete(childId);
    }
    void session.stagedSkills?.cleanup();
    this.sessions.delete(sessionId);
  }

  private async prepareSessionTools(options: {
    chatId?: string;
    secretFilesEnabled: boolean;
  }): Promise<{
    mcpRegistration: SessionMcpRegistration;
    wireMcpServers: GrokMcpServerWire[];
    sdkServersMeta: Array<{ name: string; serverId: string }>;
    stagedSkills?: PreparedChatSkills;
  }> {
    let controlTools: readonly ClankyControlToolDefinition[] = [];
    let scopedPolicy: AutomationProviderTools | undefined;
    let stagedSkills: PreparedChatSkills | undefined;

    if (this.controlTools) {
      const inventory = await this.controlTools.inventory({ chatId: options.chatId });
      controlTools = inventory.tools;
      scopedPolicy = inventory.providerTools;
      if (inventory.skills) {
        stagedSkills = await prepareChatSkills(inventory.skills);
      }
    }

    const secretTools: Array<typeof secretToolDefinition | typeof listSecretsToolDefinition> = [];
    if (permitsSecretTool(options.secretFilesEnabled, SECRET_TOOL_NAME, scopedPolicy)) {
      secretTools.push(secretToolDefinition);
    }
    if (permitsSecretTool(options.secretFilesEnabled, LIST_SECRETS_TOOL_NAME, scopedPolicy)) {
      secretTools.push(listSecretsToolDefinition);
    }

    const { wireServers, allowedMcpToolsByServer } = buildWorkspaceMcpServers(
      this.mcpServers,
      scopedPolicy,
    );

    const sdkServersMeta: Array<{ name: string; serverId: string }> = [];
    let controlServerId: string | undefined;
    let secretsServerId: string | undefined;

    if (controlTools.length > 0) {
      controlServerId = `clanky-control-${crypto.randomUUID()}`;
      sdkServersMeta.push({ name: CONTROL_MCP_SERVER_NAME, serverId: controlServerId });
    }
    if (secretTools.length > 0) {
      secretsServerId = `clanky-secrets-${crypto.randomUUID()}`;
      sdkServersMeta.push({ name: SECRETS_MCP_SERVER_NAME, serverId: secretsServerId });
    }

    return {
      mcpRegistration: {
        controlServerId,
        secretsServerId,
        controlTools,
        secretTools,
        scopedPolicy,
        allowedMcpToolsByServer,
      },
      wireMcpServers: wireServers,
      sdkServersMeta,
      stagedSkills,
    };
  }

  private buildSessionMeta(options: {
    questionPolicy?: "interactive" | "unattended";
    customInstructions?: string;
    isolateInstructions?: boolean;
    hasControlTools: boolean;
    hasSecretTools: boolean;
    sdkServersMeta: Array<{ name: string; serverId: string }>;
    stagedSkills?: PreparedChatSkills;
    includeHook: boolean;
  }): Record<string, unknown> {
    const meta: Record<string, unknown> = {
      yoloMode: true,
      askUserQuestion: options.questionPolicy !== "unattended",
    };

    if (options.stagedSkills && options.stagedSkills.plugins.length > 0) {
      meta["pluginDirs"] = [...options.stagedSkills.plugins];
    }

    const instructions = buildAgentInstructions({
      customInstructions: options.customInstructions,
      controlTools: options.hasControlTools,
      operationTools: options.hasControlTools,
      htmlArtifacts: options.hasControlTools,
      baseSkills: (options.stagedSkills?.plugins.length ?? 0) > 0,
    });

    if (options.isolateInstructions) {
      // `systemPromptOverride` completely isolates the session from repo AGENTS.md / inherited rules.
      meta["systemPromptOverride"] = instructions || "You are a helpful coding assistant.";
    } else if (instructions) {
      meta["rules"] = [instructions];
    }

    if (options.sdkServersMeta.length > 0) {
      meta["x.ai/mcp/servers"] = options.sdkServersMeta;
    }

    if (options.includeHook) {
      meta["x.ai/hooks"] = {
        PreToolUse: [
          {
            matcher: "*",
            hookCallbackIds: [HOOK_CALLBACK_ID],
          },
        ],
      };
    }

    return meta;
  }

  async create(options: CreateSessionOptions): Promise<AgentSession> {
    const secretFilesEnabled = options.ownership?.secretFiles === 1;
    const prepared = await this.prepareSessionTools({
      chatId: options.ownership?.contextId,
      secretFilesEnabled,
    });

    const includeHook = Boolean(
      prepared.mcpRegistration.controlServerId
      || prepared.mcpRegistration.secretsServerId
      || prepared.mcpRegistration.scopedPolicy,
    );

    const meta = this.buildSessionMeta({
      questionPolicy: options.ownership?.questionPolicy,
      customInstructions: options.customInstructions,
      isolateInstructions: options.isolateInstructions,
      hasControlTools: prepared.mcpRegistration.controlTools.length > 0,
      hasSecretTools: prepared.mcpRegistration.secretTools.length > 0,
      sdkServersMeta: prepared.sdkServersMeta,
      stagedSkills: prepared.stagedSkills,
      includeHook,
    });

    // Register SDK MCP servers before `session/new` because Grok probes them (`server/discover`) during creation.
    const cleanupPendingSdk = this.registerPendingSdkServers(prepared.mcpRegistration);
    let registered = false;
    try {
      let created: GrokSessionNewResult;
      try {
        created = await this.runtime.rpc.request<GrokSessionNewResult>("session/new", {
          cwd: options.directory,
          mcpServers: prepared.wireMcpServers,
          _meta: meta,
        });
      } catch (error) {
        throw mapGrokError(error);
      }

      const sessionId = created.sessionId;
      if (!sessionId) {
        throw new HarnessError("harness_request_failed", "Grok did not return a sessionId.");
      }

      if (created.models) this.catalog.updateFromModelState(created.models);
      if (created.configOptions) this.catalog.updateFromConfigOptions(created.configOptions);

      let activeModel = created.configOptions?.find((opt) => opt.id === "model" || opt.category === "model")?.currentValue
        ?? created.models?.currentModelId
        ?? this.catalog.getDefaultModelId();
      const activeEffort = created.configOptions?.find((opt) => opt.id === "reasoning_effort" || opt.category === "thought_level")?.currentValue;
      let latestWireOptions = created.configOptions;

      if (options.model && options.model !== activeModel) {
        try {
          const res = await this.applyConfigOption(sessionId, "model", options.model);
          activeModel = options.model;
          if (res) latestWireOptions = res;
        } catch (error) {
          log.warn("Failed setting initial Grok model", { sessionId, model: options.model, error: String(error) });
        }
      }

      const binding: HarnessConversationBinding = {
        adapter: "grok",
        nativeId: sessionId,
        ownerId: options.ownership?.ownerId ?? "local",
        contextId: options.ownership?.contextId ?? sessionId,
        directory: options.directory,
        ...(options.ownership?.executionHost ? { executionHost: options.ownership.executionHost } : {}),
        ...(options.ownership?.questionPolicy ? { questionPolicy: options.ownership.questionPolicy } : {}),
        ...(options.ownership?.secretFiles !== undefined ? { secretFiles: options.ownership.secretFiles } : {}),
      };
      await writeGrokBinding(binding, this.env);

      const configOptions = this.catalog.buildConfigOptions(activeModel, activeEffort, latestWireOptions);
      const info: AgentSession & { binding: HarnessConversationBinding } = {
        id: sessionId,
        binding,
        continuity: "live",
        title: options.title,
        createdAt: new Date().toISOString(),
        model: activeModel,
        configOptions,
      };

      const record: GrokSessionRecord = {
        info,
        directory: options.directory,
        model: activeModel,
        reasoningEffort: activeEffort,
        translator: new GrokEventTranslator(sessionId),
        stagedSkills: prepared.stagedSkills,
        mcp: prepared.mcpRegistration,
        subagents: new Map(),
        nativeProcessing: false,
        historyMessageCounterSeeded: true,
        pendingSecretCallers: [],
        receivedInputs: new Set(),
        limitsFetchedAt: 0,
        limitsDirty: true,
      };

      this.registerSession(record);
      registered = true;
      return info;
    } finally {
      cleanupPendingSdk();
      if (!registered) {
        await prepared.stagedSkills?.cleanup();
      }
    }
  }

  async resume(
    binding: HarnessConversationBinding,
    options?: ResumeSessionOptions,
  ): Promise<AgentSession> {
    const rawBinding = await readGrokBindingRaw(binding.nativeId, this.env);
    requireMatchingHarnessBinding(rawBinding, binding);

    const existing = this.sessions.get(binding.nativeId);
    if (existing) {
      return { ...existing.info, continuity: "live" };
    }

    const secretFilesEnabled = binding.secretFiles === 1;
    const prepared = await this.prepareSessionTools({
      chatId: binding.contextId,
      secretFilesEnabled,
    });

    const includeHook = Boolean(
      prepared.mcpRegistration.controlServerId
      || prepared.mcpRegistration.secretsServerId
      || prepared.mcpRegistration.scopedPolicy,
    );

    const meta = this.buildSessionMeta({
      questionPolicy: binding.questionPolicy,
      customInstructions: options?.customInstructions,
      isolateInstructions: options?.isolateInstructions,
      hasControlTools: prepared.mcpRegistration.controlTools.length > 0,
      hasSecretTools: prepared.mcpRegistration.secretTools.length > 0,
      sdkServersMeta: prepared.sdkServersMeta,
      stagedSkills: prepared.stagedSkills,
      includeHook,
    });

    const cleanupPendingSdk = this.registerPendingSdkServers(prepared.mcpRegistration);
    let registered = false;
    try {
      let loaded: GrokSessionLoadResult;
      try {
        loaded = await this.runtime.rpc.request<GrokSessionLoadResult>("session/load", {
          sessionId: binding.nativeId,
          cwd: binding.directory,
          mcpServers: prepared.wireMcpServers,
          _meta: meta,
        });
      } catch (error) {
        throw mapGrokError(error);
      }

      if (loaded?.models) this.catalog.updateFromModelState(loaded.models);
      if (loaded?.configOptions) this.catalog.updateFromConfigOptions(loaded.configOptions);

      let state: GrokSessionStateResponse | undefined;
      try {
        state = await this.runtime.rpc.request<GrokSessionStateResponse>("_x.ai/session/state", {
          sessionId: binding.nativeId,
          cwd: binding.directory,
        });
      } catch {
        // State query is best-effort during resume.
      }

      const activeModel = loaded?.configOptions?.find((opt) => opt.id === "model" || opt.category === "model")?.currentValue
        ?? state?.currentModelId
        ?? state?.summary?.current_model_id
        ?? state?.model
        ?? this.catalog.getDefaultModelId();
      const activeEffort = loaded?.configOptions?.find((opt) => opt.id === "reasoning_effort" || opt.category === "thought_level")?.currentValue
        ?? state?.reasoningEffort;
      const configOptions = this.catalog.buildConfigOptions(activeModel, activeEffort, loaded?.configOptions);

      const info: AgentSession & { binding: HarnessConversationBinding } = {
        id: binding.nativeId,
        binding,
        continuity: "cold",
        title: state?.title ?? state?.summary?.session_summary,
        createdAt: state?.createdAt ?? state?.summary?.created_at ?? new Date().toISOString(),
        model: activeModel,
        configOptions,
      };

      const persistedDescendants = await readGrokDescendants(binding.nativeId, this.env);
      const stateStatus = typeof state?.status === "string" ? state.status.trim().toLowerCase() : "";
      const nativeProcessing = stateStatus === "running"
        || stateStatus === "busy"
        || stateStatus === "active"
        || stateStatus === "in_progress";

      const record: GrokSessionRecord = {
        info,
        directory: binding.directory,
        model: activeModel,
        reasoningEffort: activeEffort,
        translator: new GrokEventTranslator(binding.nativeId),
        stagedSkills: prepared.stagedSkills,
        mcp: prepared.mcpRegistration,
        subagents: new Map(),
        nativeProcessing,
        historyMessageCounterSeeded: false,
        pendingSecretCallers: [],
        receivedInputs: new Set(),
        usage: state ? mapUsageSnapshot(binding.nativeId, state, undefined) : undefined,
        limitsFetchedAt: 0,
        limitsDirty: true,
      };

      for (const descendant of persistedDescendants) {
        this.registerRestoredSubagent(record, descendant.id, descendant.parentId, descendant.description);
      }

      this.registerSession(record);
      registered = true;
      return info;
    } finally {
      cleanupPendingSdk();
      if (!registered) {
        await prepared.stagedSkills?.cleanup();
      }
    }
  }

  async fork(sourceSessionId: string, options: ForkSessionOptions): Promise<AgentSession> {
    const source = this.sessions.get(sourceSessionId);
    const sourceCwd = source?.directory ?? options.directory;

    let forked: { sessionId?: string; newSessionId?: string };
    try {
      forked = await this.runtime.rpc.request<{ sessionId?: string; newSessionId?: string }>(
        "_x.ai/session/fork",
        {
          sourceSessionId,
          sourceCwd,
          newCwd: options.directory,
        },
      );
    } catch (error) {
      throw mapGrokError(error);
    }

    const newSessionId = forked?.sessionId ?? forked?.newSessionId;
    if (!newSessionId) {
      throw new HarnessError("harness_request_failed", "Grok did not return a forked sessionId.");
    }

    const binding: HarnessConversationBinding = {
      adapter: "grok",
      nativeId: newSessionId,
      ownerId: options.ownership?.ownerId ?? source?.info.binding.ownerId ?? "local",
      contextId: options.ownership?.contextId ?? newSessionId,
      directory: options.directory,
      ...(options.ownership?.executionHost ? { executionHost: options.ownership.executionHost } : {}),
      ...(options.ownership?.questionPolicy ? { questionPolicy: options.ownership.questionPolicy } : {}),
      ...(options.ownership?.secretFiles !== undefined ? { secretFiles: options.ownership.secretFiles } : {}),
    };
    await writeGrokBinding(binding, this.env);

    const resumed = await this.resume(binding, {
      customInstructions: options.customInstructions,
      isolateInstructions: options.isolateInstructions,
    });

    if (options.model && options.model !== resumed.model) {
      await this.setModel(newSessionId, options.model);
    }

    return {
      ...this.get(newSessionId).info,
      title: options.title ?? resumed.title,
      continuity: "live",
    };
  }

  async delete(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    const cwd = session?.directory;
    this.forget(sessionId);
    await deleteGrokBinding(sessionId, this.env);
    if (this.runtime.isOpen()) {
      try {
        await this.runtime.rpc.request("_x.ai/session/delete", {
          sessionId,
          ...(cwd ? { cwd } : {}),
        });
      } catch (error) {
        log.warn("Grok session delete RPC failed", { sessionId, error: String(error) });
      }
    }
  }

  async send(sessionId: string, prompt: PromptInput): Promise<void> {
    const session = this.get(sessionId);
    if (session.activeTurn) {
      throw new HarnessError("harness_session_busy", "A Grok prompt turn is already active.");
    }

    if (!session.historyMessageCounterSeeded) {
      try {
        const persistedCount = await countGrokPersistedMessages(
          this.runtime.rpc,
          sessionId,
          sessionId,
          session.directory,
        );
        session.translator.seedMessageCounter(sessionId, persistedCount);
        session.historyMessageCounterSeeded = true;
      } catch (error) {
        log.warn("Could not seed Grok message counter before resumed turn", {
          sessionId,
          error: String(error),
        });
      }
    }

    const requestedModel = prompt.model?.modelID;
    const requestedVariant = prompt.model?.variant;
    if (requestedModel && requestedModel !== session.model) {
      await this.setModel(sessionId, requestedModel);
    }
    if (requestedVariant !== undefined && requestedVariant !== (session.reasoningEffort ?? "")) {
      await this.setReasoningEffort(sessionId, requestedVariant);
    }

    const abort = new AbortController();
    const blocks = toGrokContentBlocks(prompt);
    const principalScope = session.translator.scopeFor(sessionId);
    session.nativeProcessing = true;

    this.events.publish(sessionId, {
      type: "session.status",
      sessionId,
      status: "busy",
      scope: principalScope,
    });

    const turnPromise = (async () => {
      try {
        const result = await this.runtime.rpc.request<GrokPromptResult>(
          "session/prompt",
          { sessionId, prompt: blocks },
          { signal: abort.signal, timeoutMs: null },
        );

        for (const flushed of session.translator.flushActiveMessage(sessionId)) {
          this.events.publish(sessionId, flushed);
        }

        const cancelled = abort.signal.aborted
          || result?.stopReason === "cancelled"
          || result?.stopReason === "interrupted";

        session.limitsDirty = true;
        await this.refreshUsage(sessionId);

        this.events.publish(sessionId, {
          type: "prompt.complete",
          outcome: cancelled ? "interrupted" : "completed",
          scope: principalScope,
        });
        this.events.publish(sessionId, {
          type: "session.status",
          sessionId,
          status: "idle",
          ...(result?.stopReason ? { stopReason: result.stopReason } : {}),
          scope: principalScope,
        });
      } catch (error) {
        for (const flushed of session.translator.flushActiveMessage(sessionId)) {
          this.events.publish(sessionId, flushed);
        }

        if (abort.signal.aborted) {
          this.events.publish(sessionId, {
            type: "prompt.complete",
            outcome: "interrupted",
            scope: principalScope,
          });
          this.events.publish(sessionId, {
            type: "session.status",
            sessionId,
            status: "idle",
            stopReason: "cancelled",
            scope: principalScope,
          });
          return;
        }

        const mapped = mapGrokError(error);
        const limit = classifyGrokProviderLimit(mapped.message);
        const failure = limit ? providerFailure(limit) : { code: mapped.code };
        this.events.publish(sessionId, {
          type: "error",
          message: mapped.message,
          code: failure.code,
          ...(failure.details ? { details: failure.details } : {}),
          scope: principalScope,
        });
        this.events.publish(sessionId, {
          type: "session.status",
          sessionId,
          status: "idle",
          scope: principalScope,
        });
      } finally {
        if (session.activeTurn?.abort === abort) {
          session.activeTurn = undefined;
          session.nativeProcessing = false;
        }
        session.pendingSecretCallers.length = 0;
      }
    })();

    session.activeTurn = {
      abort,
      context: prompt.controlContext,
      turnPromise,
    };
  }

  async setModel(sessionId: string, modelId: string): Promise<ConfigOption[]> {
    const session = this.get(sessionId);
    this.catalog.requireModel(modelId);
    const wireOptions = await this.applyConfigOption(sessionId, "model", modelId);
    session.model = modelId;
    session.info.model = modelId;
    const configOptions = this.catalog.buildConfigOptions(session.model, session.reasoningEffort, wireOptions);
    session.info.configOptions = configOptions;
    return configOptions;
  }

  async setReasoningEffort(sessionId: string, effort: string): Promise<ConfigOption[]> {
    const session = this.get(sessionId);
    const model = session.model ? this.catalog.requireModel(session.model, effort) : undefined;
    let wireOptions: ReturnType<typeof this.applyConfigOption> extends Promise<infer T> ? T : undefined;
    if (effort) {
      wireOptions = await this.applyConfigOption(sessionId, "reasoning_effort", effort);
    } else {
      // Grok rejects empty `reasoning_effort`; only reset when the model advertises a native default.
      const nativeDefault = model?.defaultReasoningEffort;
      if (nativeDefault) {
        wireOptions = await this.applyConfigOption(sessionId, "reasoning_effort", nativeDefault);
      }
    }
    session.reasoningEffort = effort;
    const configOptions = this.catalog.buildConfigOptions(session.model, session.reasoningEffort, wireOptions);
    session.info.configOptions = configOptions;
    return configOptions;
  }

  private async applyConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<GrokSessionNewResult["configOptions"]> {
    try {
      const response = await this.runtime.rpc.request<{ configOptions?: GrokSessionNewResult["configOptions"] }>(
        "session/set_config_option",
        {
          sessionId,
          configId,
          value,
        },
      );
      if (response?.configOptions) {
        this.catalog.updateFromConfigOptions(response.configOptions);
      }
      return response?.configOptions;
    } catch (error) {
      throw mapGrokError(error);
    }
  }

  async refreshUsage(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session || !this.runtime.isOpen()) return;
    try {
      const state = await this.runtime.rpc.request<GrokSessionStateResponse>(
        "_x.ai/session/state",
        { sessionId, cwd: session.directory },
        { timeoutMs: 10_000 },
      );
      session.usage = mapUsageSnapshot(sessionId, state, session.subscriptionLimits);
    } catch {
      // Best-effort usage refresh.
    }
  }

  async refreshSubscriptionLimits(sessionId: string, force = false): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session || !this.runtime.isOpen()) return;
    const now = Date.now();
    if (!force && !session.limitsDirty && now - session.limitsFetchedAt < SUBSCRIPTION_LIMIT_POLL_INTERVAL_MS) {
      return;
    }
    const limits = await this.fetchStandaloneSubscriptionLimits();
    session.limitsFetchedAt = now;
    session.limitsDirty = false;
    if (limits) {
      session.subscriptionLimits = limits;
      if (session.usage) {
        session.usage = { ...session.usage, subscriptionLimits: limits };
      }
    }
  }

  async fetchStandaloneSubscriptionLimits(): Promise<SubscriptionLimitsSnapshot | null> {
    if (!this.runtime.isOpen()) return null;
    try {
      const billing = await this.runtime.rpc.request<GrokBillingResponse>(
        "_x.ai/billing",
        {},
        { timeoutMs: 10_000 },
      );
      return mapGrokSubscriptionLimits(billing, new Date().toISOString());
    } catch {
      return null;
    }
  }

  getUsage(sessionId: string): HarnessUsageSnapshot {
    const session = this.get(sessionId);
    if (session.usage) {
      return {
        ...session.usage,
        ...(session.subscriptionLimits ? { subscriptionLimits: session.subscriptionLimits } : {}),
      };
    }
    return {
      observedAt: new Date().toISOString(),
      coverage: "partial",
      contributors: [],
      ...(session.subscriptionLimits ? { subscriptionLimits: session.subscriptionLimits } : {}),
    };
  }

  async reconcileRunningSubagents(sessionId: string): Promise<HarnessActivity[]> {
    const session = this.get(sessionId);
    if (this.runtime.isOpen()) {
      try {
        const result = await this.runtime.rpc.request<GrokRunningSubagentsResponse>(
          "_x.ai/subagent/list_running",
          { sessionId },
          { timeoutMs: 10_000 },
        );
        const runningList = result?.subagents ?? result?.running ?? [];
        const runningIds = new Set<string>();
        for (const item of runningList) {
          const childId = item.sessionId ?? item.id ?? item.agentId;
          if (!childId || childId === sessionId) continue;
          runningIds.add(childId);
          this.upsertSubagent(session, {
            id: childId,
            parentId: item.parentSessionId && item.parentSessionId !== sessionId ? item.parentSessionId : undefined,
            description: item.description?.trim() || item.subagentType?.trim() || "Subagent",
            status: "running",
            spawningToolCallId: item.spawningToolCallId ?? item.toolCallId,
            requestedModel: item.model,
          });
        }
        // Any previously running subagent no longer in list_running has settled.
        for (const [childId, activity] of session.subagents.entries()) {
          if ((activity.status === "running" || activity.status === "waiting") && !runningIds.has(childId)) {
            session.subagents.set(childId, { ...activity, status: "idle" });
          }
        }
      } catch {
        // Fallback to tracked subagents from notifications when RPC is unavailable.
      }
    }
    return [...session.subagents.values()];
  }

  recordSteeredInput(sessionId: string, inputId: string): void {
    this.sessions.get(sessionId)?.receivedInputs.add(inputId);
  }

  hasReceivedInput(sessionId: string, inputId: string): boolean {
    return this.sessions.get(sessionId)?.receivedInputs.has(inputId) ?? false;
  }

  private registerPendingSdkServers(mcp: SessionMcpRegistration): () => void {
    const ids: string[] = [];
    if (mcp.controlServerId) {
      this.pendingSdkServers.set(mcp.controlServerId, { mcp, kind: "control" });
      ids.push(mcp.controlServerId);
    }
    if (mcp.secretsServerId) {
      this.pendingSdkServers.set(mcp.secretsServerId, { mcp, kind: "secrets" });
      ids.push(mcp.secretsServerId);
    }
    return () => {
      for (const id of ids) {
        this.pendingSdkServers.delete(id);
      }
    };
  }

  private registerSession(record: GrokSessionRecord): void {
    this.sessions.set(record.info.id, record);
    if (record.mcp.controlServerId) {
      this.sdkServerToSession.set(record.mcp.controlServerId, {
        sessionId: record.info.id,
        kind: "control",
      });
    }
    if (record.mcp.secretsServerId) {
      this.sdkServerToSession.set(record.mcp.secretsServerId, {
        sessionId: record.info.id,
        kind: "secrets",
      });
    }
  }

  private registerRestoredSubagent(
    session: GrokSessionRecord,
    childId: string,
    parentId?: string,
    description?: string,
  ): void {
    const normalizedParent = parentId && parentId !== session.info.id && parentId !== childId
      ? parentId
      : undefined;
    session.subagents.set(childId, {
      id: childId,
      ...(normalizedParent ? { parentId: normalizedParent } : {}),
      kind: "subagent",
      description: description || "Subagent",
      status: "idle",
      ownership: "owned",
      workspaceWrites: "possible",
      native: {
        adapter: "grok",
        conversationId: childId,
        activityId: childId,
      },
    });
    this.subagentToRoot.set(childId, session.info.id);
  }

  private persistSubagents(session: GrokSessionRecord): void {
    const entries = [...session.subagents.values()].map((activity) => ({
      id: activity.id,
      ...(activity.parentId ? { parentId: activity.parentId } : {}),
      ...(activity.description ? { description: activity.description } : {}),
    }));
    void writeGrokDescendants(session.info.id, entries, this.env).catch((error) => {
      log.warn("Failed persisting Grok descendant ownership", {
        sessionId: session.info.id,
        error: String(error),
      });
    });
  }

  private upsertSubagent(session: GrokSessionRecord, tracked: TrackedSubagent): HarnessActivity {
    const existing = session.subagents.get(tracked.id);
    const parentCandidate = tracked.parentId ?? existing?.parentId;
    const normalizedParent = parentCandidate && parentCandidate !== session.info.id && parentCandidate !== tracked.id
      ? parentCandidate
      : undefined;
    const activity: HarnessActivity = {
      id: tracked.id,
      ...(normalizedParent ? { parentId: normalizedParent } : {}),
      kind: "subagent",
      description: tracked.description || existing?.description || "Subagent",
      status: tracked.status,
      ownership: "owned",
      workspaceWrites: "possible",
      ...(tracked.spawningToolCallId ?? existing?.spawningToolCallId
        ? { spawningToolCallId: tracked.spawningToolCallId ?? existing?.spawningToolCallId }
        : {}),
      ...(tracked.requestedModel ?? existing?.requestedModel
        ? { requestedModel: tracked.requestedModel ?? existing?.requestedModel }
        : {}),
      native: {
        adapter: "grok",
        conversationId: tracked.id,
        activityId: tracked.id,
      },
    };
    const isNew = !existing;
    session.subagents.set(tracked.id, activity);
    this.subagentToRoot.set(tracked.id, session.info.id);
    if (isNew || existing.parentId !== activity.parentId) {
      this.persistSubagents(session);
    }
    return activity;
  }

  private resolveRootSession(nativeSessionId: string): GrokSessionRecord | undefined {
    const direct = this.sessions.get(nativeSessionId);
    if (direct) return direct;
    const rootId = this.subagentToRoot.get(nativeSessionId);
    return rootId ? this.sessions.get(rootId) : undefined;
  }

  private handleNotification(notification: GrokNotification): void {
    const params = isRecord(notification.params) ? notification.params : undefined;
    if (!params) return;

    if (notification.method === "_x.ai/models/update") {
      if (Array.isArray(params["availableModels"]) || typeof params["currentModelId"] === "string") {
        this.catalog.updateFromModelState(params as GrokSessionNewResult["models"]);
      }
      return;
    }

    if (
      notification.method === "session/update"
      || notification.method === "_x.ai/session/update"
      || notification.method === "_x.ai/session_notification"
    ) {
      const nativeSessionId = typeof params["sessionId"] === "string" ? params["sessionId"] : undefined;
      if (!nativeSessionId) return;

      const update = isRecord(params["update"]) ? params["update"] : params;
      const updateKind = typeof update["sessionUpdate"] === "string"
        ? update["sessionUpdate"]
        : typeof update["type"] === "string"
          ? update["type"]
          : "";

      // If this notification announces a newly spawned child under a known parent, resolve via parent.
      const parentSessionId = typeof update["parentSessionId"] === "string" ? update["parentSessionId"] : undefined;
      const root = this.resolveRootSession(nativeSessionId)
        ?? (parentSessionId ? this.resolveRootSession(parentSessionId) : undefined);
      if (!root) return;

      // If a subagent update arrives before subagent_spawned, still register its child->root link when parentSessionId is known.
      if (nativeSessionId !== root.info.id && !this.subagentToRoot.has(nativeSessionId)) {
        this.subagentToRoot.set(nativeSessionId, root.info.id);
      }

      if (updateKind === "config_option_update" && Array.isArray(update["configOptions"])) {
        this.catalog.updateFromConfigOptions(update["configOptions"] as GrokSessionNewResult["configOptions"]);
        return;
      }

      if (nativeSessionId === root.info.id) {
        if (updateKind === "turn_started") {
          root.nativeProcessing = true;
        } else if (updateKind === "turn_completed" || updateKind === "turn_finished") {
          root.nativeProcessing = false;
        }
      }

      const events = root.translator.translateUpdate(nativeSessionId, update, {
        timestamp: typeof params["timestamp"] === "string" ? params["timestamp"] : undefined,
        onSubagent: (tracked) => this.upsertSubagent(root, tracked),
      });

      for (const event of events) {
        this.events.publish(root.info.id, event);
      }
    }
  }

  private async handleIncomingRequest(request: GrokIncomingRequest): Promise<unknown> {
    switch (request.method) {
      case "session/request_permission":
        return this.handlePermissionRequest(request.params);
      case "_x.ai/ask_user_question":
        return this.questions.ask(
          request.params,
          (nativeSessionId) => {
            const root = this.resolveRootSession(nativeSessionId);
            if (!root) return null;
            return {
              rootSessionId: root.info.id,
              scope: root.translator.scopeFor(nativeSessionId),
              interactive: root.info.binding.questionPolicy !== "unattended",
            };
          },
          request.signal,
        );
      case "_x.ai/hooks/run":
        return this.handleHookRun(request.params);
      case "_x.ai/mcp/sdk_call":
        return this.handleMcpSdkCall(request.params, request.signal);
      default:
        throw new HarnessError("harness_unsupported_feature", `Unsupported Grok callback: ${request.method}`);
    }
  }

  private handlePermissionRequest(rawParams: unknown): unknown {
    // Clanky runs with auto-approved workspace permissions (`--always-approve` / `yoloMode: true`).
    if (isRecord(rawParams) && Array.isArray(rawParams["options"])) {
      const options = rawParams["options"].filter((item): item is Record<string, unknown> => isRecord(item));
      const allow = options.find((opt) => opt["kind"] === "allow_once" || opt["kind"] === "allow_always") ?? options[0];
      if (allow && typeof allow["optionId"] === "string") {
        return { outcome: { outcome: "selected", optionId: allow["optionId"] } };
      }
    }
    return { outcome: { outcome: "selected", optionId: "allow_once" } };
  }

  private handleHookRun(rawParams: unknown): Record<string, unknown> {
    if (!isRecord(rawParams)) return { decision: "continue" };

    // Extract envelope fields across Grok's HookEventEnvelope shape (`envelope` / `payload` / flat).
    const envelope = isRecord(rawParams["envelope"]) ? rawParams["envelope"] : rawParams;
    const payload = isRecord(envelope["payload"]) ? envelope["payload"] : envelope;
    const nativeSessionId = typeof envelope["sessionId"] === "string"
      ? envelope["sessionId"]
      : typeof rawParams["sessionId"] === "string"
        ? rawParams["sessionId"]
        : "";
    const subagentType = typeof envelope["subagentType"] === "string" && envelope["subagentType"].length > 0
      ? envelope["subagentType"]
      : typeof payload["subagentType"] === "string" && payload["subagentType"].length > 0
        ? payload["subagentType"]
        : undefined;
    const toolName = typeof payload["toolName"] === "string"
      ? payload["toolName"]
      : typeof payload["tool_name"] === "string"
        ? payload["tool_name"]
        : "";
    const toolInput = payload["toolInput"] ?? payload["tool_input"];

    if (!toolName) return { decision: "continue" };

    const root = nativeSessionId ? this.resolveRootSession(nativeSessionId) : undefined;
    const isKnownRootCaller = Boolean(root) && nativeSessionId === root!.info.id && !subagentType;
    const mcpTool = parseMcpToolNamespace(toolName);

    // 1. Strict root-only isolation for Clanky Control tools (fail closed for subagents and unresolved callers).
    if (mcpTool?.serverName === CONTROL_MCP_SERVER_NAME) {
      if (!isKnownRootCaller) {
        return {
          decision: "deny",
          systemMessage: "Clanky control tools are restricted to the root session and cannot be invoked by subagents or unresolved callers.",
        };
      }
      if (!root!.mcp.controlTools.some((tool) => tool.name === mcpTool.name)) {
        return {
          decision: "deny",
          systemMessage: `Clanky control tool '${mcpTool.name}' is not allowed by this session's tool policy.`,
        };
      }
      return { decision: "continue" };
    }

    // 2. Clanky Secret tools: enforce session secret-tool policy and record root vs subagent caller for interactive prompting.
    if (mcpTool?.serverName === SECRETS_MCP_SERVER_NAME) {
      if (!root) {
        return {
          decision: "deny",
          systemMessage: "Clanky secret tools require an active owning session.",
        };
      }
      if (!root.mcp.secretTools.some((tool) => tool.name === mcpTool.name)) {
        return {
          decision: "deny",
          systemMessage: `Clanky secret tool '${mcpTool.name}' is not allowed by this session's tool policy.`,
        };
      }
      if (mcpTool.name === SECRET_TOOL_NAME) {
        const unwrappedInput = isRecord(toolInput) && isRecord(toolInput["tool_input"])
          ? toolInput["tool_input"]
          : toolInput;
        root.pendingSecretCallers.push({
          argsKey: secretCallArgsKey(unwrappedInput),
          interactivePromptAllowed: isKnownRootCaller,
        });
        if (root.pendingSecretCallers.length > 64) {
          root.pendingSecretCallers.shift();
        }
      }
      return { decision: "continue" };
    }

    // 3. Automation tool policy enforcement (workspace MCP tool-level filtering + native tool allow/deny).
    const scopedPolicy = root?.mcp.scopedPolicy;
    if (root && scopedPolicy) {
      if (mcpTool) {
        const allowedForServer = root.mcp.allowedMcpToolsByServer.get(mcpTool.serverName);
        if (!allowedForServer) {
          return {
            decision: "deny",
            systemMessage: `MCP server '${mcpTool.serverName}' is not allowed by this session's tool policy.`,
          };
        }
        if (allowedForServer !== "*" && !allowedForServer.has(mcpTool.name)) {
          return {
            decision: "deny",
            systemMessage: `MCP tool '${mcpTool.serverName}:${mcpTool.name}' is not allowed by this session's tool policy.`,
          };
        }
        return { decision: "continue" };
      }

      const policy = scopedPolicy.policy;
      const deniedNative = deniedNativeToolNames(policy);
      const allowedNative = allowedNativeToolNames(policy);
      if (
        deniedNative.includes(toolName)
        || (policy.allow && !allowedNative.includes(toolName) && !permitsTool(policy, `native:${toolName}`))
      ) {
        return {
          decision: "deny",
          systemMessage: `Native tool '${toolName}' is disallowed by this session's tool policy.`,
        };
      }
    }

    return { decision: "continue" };
  }

  private async handleMcpSdkCall(rawParams: unknown, signal: AbortSignal): Promise<Record<string, unknown>> {
    if (!isRecord(rawParams)) {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid sdk_call params." } };
    }
    const serverId = typeof rawParams["serverId"] === "string" ? rawParams["serverId"] : "";
    const message = isRecord(rawParams["message"]) ? rawParams["message"] : rawParams;
    const id = message["id"] ?? null;
    const method = typeof message["method"] === "string" ? message["method"] : "";
    const params = isRecord(message["params"]) ? message["params"] : {};

    const registration = this.sdkServerToSession.get(serverId);
    const session = registration ? this.sessions.get(registration.sessionId) : undefined;
    const pending = !session ? this.pendingSdkServers.get(serverId) : undefined;
    const resolvedKind = registration?.kind ?? pending?.kind;
    const resolvedMcp = session?.mcp ?? pending?.mcp;
    if (!resolvedKind || !resolvedMcp) {
      return { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown SDK MCP server '${serverId}'.` } };
    }

    switch (method) {
      case "server/discover":
      case "notifications/initialized":
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };

      case "initialize": {
        const protocolVersion = typeof params["protocolVersion"] === "string"
          ? params["protocolVersion"]
          : DEFAULT_MCP_PROTOCOL_VERSION;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: {
              name: resolvedKind === "control" ? CONTROL_MCP_SERVER_NAME : SECRETS_MCP_SERVER_NAME,
              version: "1.0.0",
            },
          },
        };
      }

      case "tools/list": {
        const tools = resolvedKind === "control"
          ? resolvedMcp.controlTools
          : resolvedMcp.secretTools;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            tools: tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
            })),
          },
        };
      }

      case "tools/call": {
        if (!session) {
          return { jsonrpc: "2.0", id, error: { code: -32602, message: `SDK MCP server '${serverId}' is not ready yet.` } };
        }
        const name = typeof params["name"] === "string" ? params["name"] : "";
        const args = params["arguments"] ?? {};
        const turnSignal = session.activeTurn
          ? AbortSignal.any([signal, session.activeTurn.abort.signal])
          : signal;

        try {
          if (resolvedKind === "control") {
            if (!this.controlTools || !session.mcp.controlTools.some((tool) => tool.name === name)) {
              return { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown control tool: ${name}` } };
            }
            const result = await this.controlTools.invoke(name, args, session.activeTurn?.context, turnSignal);
            const content = controlResultContent(result).map((item) => (
              item.type === "text"
                ? { type: "text" as const, text: item.text }
                : { type: "image" as const, data: item.data, mimeType: item.mimeType }
            ));
            return { jsonrpc: "2.0", id, result: { content, isError: false } };
          }

          // Secret tools (`clanky_request_secret` / `clanky_list_secrets`).
          if (!session.mcp.secretTools.some((tool) => tool.name === name)) {
            return { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown secret tool: ${name}` } };
          }
          if (name === LIST_SECRETS_TOOL_NAME) {
            const result = await this.secrets.listNames(session.info.binding, args, turnSignal);
            return {
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: JSON.stringify(result) }],
                isError: false,
              },
            };
          }
          if (name === SECRET_TOOL_NAME) {
            const key = secretCallArgsKey(args);
            const callerIndex = session.pendingSecretCallers.findIndex((entry) => entry.argsKey === key);
            const caller = callerIndex >= 0 ? session.pendingSecretCallers.splice(callerIndex, 1)[0] : undefined;
            const result = await this.secrets.request(
              session.info.binding,
              args,
              turnSignal,
              { interactivePromptAllowed: caller?.interactivePromptAllowed ?? true },
            );
            return {
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: JSON.stringify(result) }],
                isError: false,
              },
            };
          }

          return { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown secret tool: ${name}` } };
        } catch (error) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
              isError: true,
            },
          };
        }
      }

      default:
        return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
    }
  }
}

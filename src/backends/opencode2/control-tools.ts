/**
 * Owns the host-local tool bridge, root bindings and cancellable Control turns.
 */

import type { OpenCodeClient } from "@opencode/client";
import { createLogger, resolveAppDataDir } from "@pablozaiden/webapp/server";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { prepareChatSkills, type PreparedChatSkills } from "../../core/harness-skills";
import { z } from "zod";
import type { ClankyControlContext } from "@/shared/clanky-control";
import type { HarnessConversationBinding } from "@/shared/harness-control";
import { ClankyControlToolService, type ClankyControlToolDefinition } from "../clanky-control-tools";
import { HarnessError } from "../harness-errors";
import { OPENCODE_CONTROL_PLUGIN_ID, OPENCODE_CONTROL_PLUGIN_SOURCE } from "./control-plugin";
import type { ControlToolConnection } from "../../core/control-tool-transport";
import { listSecretsToolDefinition, SecretCoordinator, secretToolDefinition } from "../secret-coordinator";
import { LIST_SECRETS_TOOL_NAME, SECRET_TOOL_NAME } from "@/shared/harness-secrets";
import { resolveStdioCommandWithCwd, type HarnessMcpProxyEndpoint } from "@/shared/workspace-mcp";
import type { AutomationProviderTools } from "@/contracts/schemas/automation";
import { permitsTool } from "@/shared/automation-workflow";
import {
  allowedNativeToolNames,
  deniedNativeToolNames,
  permitsSecretTool,
  requiredPolicyTools,
  validateWorkspaceMcpReferences,
} from "../provider-tool-policy";

const log = createLogger("opencode2-control-tools");
const SessionInputSchema = z.object({ sessionId: z.string().min(1).max(500) }).strict();
const InvocationSchema = SessionInputSchema.extend({
  name: z.string().min(1).max(500),
  input: z.unknown(),
}).strict();
const ConfigSchema = z.object({
  skills: z.array(z.string()).optional(),
  plugins: z.array(z.union([
    z.string(),
    z.object({ package: z.string(), options: z.record(z.string(), z.unknown()).optional() }),
  ])).optional(),
}).passthrough();

interface OpenCodeToolFilter {
  mode: "allow" | "deny";
  nativeNames: string[];
  allowedMcpWireNames: string[];
  deniedMcpWireNames: string[];
  knownMcpWireNames: string[];
  mcpServerPrefixes: string[];
  requiredNative: string[];
  requiredMcp: Array<{ id: string; candidates: string[] }>;
  denyQuestion: boolean;
}

interface ControlConversation {
  binding: HarnessConversationBinding;
  definitions: readonly ClankyControlToolDefinition[];
  childDefinitions: readonly ClankyControlToolDefinition[];
  filter?: OpenCodeToolFilter;
  active?: { context?: ClankyControlContext; abort: AbortController };
  interrupting: boolean;
  generation: number;
}

function sanitizeOpenCodeIdentifier(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "_") || "_";
}

function mcpWireCandidates(serverKey: string, toolName: string): string[] {
  const raw = `${serverKey}_${toolName}`;
  const sanitized = sanitizeOpenCodeIdentifier(raw);
  return sanitized === raw ? [raw] : [raw, sanitized];
}

export function buildOpenCodeToolFilter(
  binding: HarnessConversationBinding,
  scoped: AutomationProviderTools,
  mcpServers: readonly HarnessMcpProxyEndpoint[],
  extraMcpServerKeys: readonly string[] = [],
): OpenCodeToolFilter {
  const { policy } = scoped;
  const denyQuestion = binding.questionPolicy !== "interactive";
  const requiredNative = requiredPolicyTools(policy, "native:").map((id) => id.slice("native:".length));
  const requiredMcp = requiredPolicyTools(policy, "mcp:").map((id) => {
    const [, serverKey, toolName] = id.split(":");
    return { id, candidates: mcpWireCandidates(serverKey!, toolName!) };
  });

  const mcpServerPrefixes = new Set<string>();
  for (const serverKey of [...mcpServers.map((endpoint) => endpoint.serverKey), ...extraMcpServerKeys]) {
    mcpServerPrefixes.add(`${serverKey}_`);
    mcpServerPrefixes.add(`${sanitizeOpenCodeIdentifier(serverKey)}_`);
  }

  const wireToCanonical = new Map<string, Set<string>>();
  const recordMcpTool = (serverKey: string, toolName: string) => {
    const canonicalId = `mcp:${serverKey}:${toolName}`;
    for (const candidate of mcpWireCandidates(serverKey, toolName)) {
      let ids = wireToCanonical.get(candidate);
      if (!ids) {
        ids = new Set();
        wireToCanonical.set(candidate, ids);
      }
      ids.add(canonicalId);
    }
  };
  for (const endpoint of mcpServers) {
    const tools = scoped.mcp.find((server) => server.serverId === endpoint.serverId)?.tools ?? [];
    for (const toolName of tools) {
      recordMcpTool(endpoint.serverKey, toolName);
    }
  }
  for (const id of [...(policy.allow ?? []), ...(policy.add ?? []), ...(policy.deny ?? [])]) {
    if (!id.startsWith("mcp:")) continue;
    const [, serverKey, toolName] = id.split(":");
    if (serverKey && toolName) recordMcpTool(serverKey, toolName);
  }

  const allowedMcpWireNames: string[] = [];
  const deniedMcpWireNames: string[] = [];
  for (const [wireName, canonicalIds] of wireToCanonical) {
    let permittedCount = 0;
    for (const id of canonicalIds) {
      if (permitsTool(policy, id)) permittedCount += 1;
    }
    if (permittedCount > 0 && permittedCount < canonicalIds.size) {
      throw new HarnessError(
        "harness_unsupported_feature",
        `OpenCode cannot enforce different tool policy rules for ${[...canonicalIds].join(" and ")} because they share the MCP wire tool name ${wireName}.`,
      );
    }
    if (permittedCount === canonicalIds.size) {
      allowedMcpWireNames.push(wireName);
    } else {
      deniedMcpWireNames.push(wireName);
    }
  }

  const knownMcpWireNames = [...wireToCanonical.keys()];
  if (policy.allow) {
    const nativeNames = allowedNativeToolNames(policy).filter((name) => !denyQuestion || name !== "question");
    return {
      mode: "allow",
      nativeNames,
      allowedMcpWireNames,
      deniedMcpWireNames,
      knownMcpWireNames,
      mcpServerPrefixes: [...mcpServerPrefixes],
      requiredNative,
      requiredMcp,
      denyQuestion,
    };
  }
  return {
    mode: "deny",
    nativeNames: deniedNativeToolNames(policy),
    allowedMcpWireNames,
    deniedMcpWireNames,
    knownMcpWireNames,
    mcpServerPrefixes: [...mcpServerPrefixes],
    requiredNative,
    requiredMcp,
    denyQuestion,
  };
}

export class OpenCodeControlTools {
  private readonly conversations = new Map<string, ControlConversation>();
  private readonly pending = new Set<Promise<Response>>();
  private extraMcpServerKeys: string[] = [];
  private server?: Bun.Server<undefined>;
  private toolService?: ClankyControlToolService;
  private pluginDirectory?: string;
  private stagedSkills?: PreparedChatSkills;
  private inheritBaseSkills = true;
  private closing?: Promise<void>;
  private definitions: readonly ClankyControlToolDefinition[] = [];
  private isSessionActive?: (id: string) => Promise<boolean>;
  private resolveRootSession?: (id: string) => Promise<string | undefined>;

  constructor(
    private readonly secrets: SecretCoordinator,
    private readonly control?: ControlToolConnection,
    private readonly mcpServers: readonly HarnessMcpProxyEndpoint[] = [],
  ) {}

  async open(environment: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<NodeJS.ProcessEnv> {
    const inventory = this.control ? await this.getToolService().inventory({ signal }) : undefined;
    const definitions = inventory?.tools ?? [];
    this.inheritBaseSkills = inventory?.skills?.inheritBase !== false;
    this.stagedSkills = this.control ? await prepareChatSkills(inventory?.skills) : undefined;
    this.definitions = [
      ...definitions,
      secretToolDefinition,
      listSecretsToolDefinition,
    ];
    const profile = join(resolveAppDataDir({ envPrefix: "CLANKY", appDirectoryName: ".clanky" }), "native", "opencode2");
    await mkdir(profile, { recursive: true, mode: 0o700 });
    await this.removeAbandonedPlugins(profile);
    this.pluginDirectory = await mkdtemp(join(profile, `control-${process.pid}-`));
    try {
      const rawConfig = environment["OPENCODE_CONFIG_CONTENT"] ?? process.env["OPENCODE_CONFIG_CONTENT"];
      const config = ConfigSchema.parse(rawConfig ? Bun.JSON5.parse(rawConfig) : {});
      await Promise.all([
        Bun.write(join(this.pluginDirectory, "package.json"), JSON.stringify({ type: "module", main: "index.js" })),
        Bun.write(join(this.pluginDirectory, "index.js"), OPENCODE_CONTROL_PLUGIN_SOURCE),
      ]);
      const token = crypto.randomUUID();
      this.server = Bun.serve<undefined>({
        hostname: "127.0.0.1",
        port: 0,
        maxRequestBodySize: 1024 * 1024,
        fetch: (request, server) => {
          if (request.headers.get("authorization") !== `Bearer ${token}`) {
            return new Response(null, { status: 401 });
          }
          if (this.closing) return new Response(null, { status: 503 });
          if (this.pending.size >= 128) return new Response(null, { status: 429 });
          const operation = this.handle(request, server).catch((error: unknown) => {
            if (error instanceof HarnessError && error.code === "harness_transport_closed") {
              return Response.json({ error: "native_tool_cancelled" }, { status: 409 });
            }
            log.error("Native Control bridge request failed", { error: String(error) });
            return Response.json({ error: "control_bridge_failed" }, { status: 500 });
          }).finally(() => { this.pending.delete(operation); });
          this.pending.add(operation);
          return operation;
        },
      });
      const existingMcp = (config["mcp"] && typeof config["mcp"] === "object" && !Array.isArray(config["mcp"]))
        ? (config["mcp"] as Record<string, unknown>)
        : {};
      this.extraMcpServerKeys = Object.keys(existingMcp);
      const workspaceMcpEntries = Object.fromEntries(
        this.mcpServers.map((endpoint) => {
          if (endpoint.transport === "stdio") {
            const launched = resolveStdioCommandWithCwd(endpoint.command, endpoint.args, endpoint.cwd);
            return [
              endpoint.serverKey,
              {
                type: "local",
                command: [launched.command, ...launched.args],
                ...(endpoint.env && Object.keys(endpoint.env).length > 0 ? { environment: endpoint.env } : {}),
                enabled: true,
              },
            ];
          }
          return [
            endpoint.serverKey,
            {
              type: "remote",
              url: endpoint.url,
              headers: endpoint.headers,
              enabled: true,
            },
          ];
        }),
      );
      const stagedDirs = this.stagedSkills?.directories ?? [];
      const skillsConfig = this.control
        ? (this.inheritBaseSkills
          ? (stagedDirs.length > 0 ? { skills: [...(config.skills ?? []), ...stagedDirs] } : {})
          : { skills: stagedDirs })
        : {};
      return {
        ...environment,
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          ...config,
          ...skillsConfig,
          plugins: [...(config.plugins ?? []), this.pluginDirectory],
          ...(this.mcpServers.length > 0 ? { mcp: { ...existingMcp, ...workspaceMcpEntries } } : {}),
        }),
        CLANKY_OPENCODE_CONTROL_URL: this.server.url.origin,
        CLANKY_OPENCODE_CONTROL_TOKEN: token,
      };
    } catch (error) {
      try { await this.close(); } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "OpenCode Control bridge startup and cleanup failed.");
      }
      throw new HarnessError("harness_runtime_unavailable", "OpenCode Control plugin configuration is unavailable.", { cause: error });
    }
  }

  async requireAvailable(
    client: OpenCodeClient,
    directory: string,
    ensureLocationReady: (signal?: AbortSignal) => Promise<void>,
  ): Promise<void> {
    if (this.closing || !this.server) throw new HarnessError("harness_transport_closed", "OpenCode Control is disconnected.");
    await ensureLocationReady();
    const plugins = await client.plugin.list({ location: { directory } });
    const plugin = plugins.data.find((entry) => entry.source.type === "local"
      && (entry.source.path === this.pluginDirectory || entry.source.path === join(this.pluginDirectory!, "index.js")));
    if (plugin?.id !== OPENCODE_CONTROL_PLUGIN_ID || plugin.state.status !== "active") {
      if (plugin?.state.status === "failed") {
        log.error("Managed native Control plugin activation failed", { error: plugin.state.error });
      }
      throw new HarnessError("harness_unsupported_feature", "The native OpenCode Clanky Control plugin is unavailable.");
    }
  }

  async register(binding: HarnessConversationBinding): Promise<void> {
    this.end(binding.nativeId);
    if (binding.controlTools || binding.secretFiles === 1) {
      if (!this.conversations.has(binding.nativeId) && this.conversations.size >= 128) {
        throw new HarnessError("harness_request_failed", "OpenCode Control conversation capacity reached.");
      }
      const inventory = binding.controlTools
        ? await this.getToolService().inventory({ chatId: binding.controlChatId })
        : undefined;
      const scoped = inventory?.providerTools;
      if (scoped) {
        validateWorkspaceMcpReferences(scoped, this.mcpServers);
        if (
          binding.questionPolicy !== "interactive"
          && requiredPolicyTools(scoped.policy, "native:").includes("native:question")
        ) {
          throw new HarnessError("harness_unsupported_feature", "Unavailable OpenCode tool: native:question");
        }
      }
      const secretTools = [
        ...(permitsSecretTool(binding.secretFiles === 1, secretToolDefinition.name, scoped) ? [secretToolDefinition] : []),
        ...(permitsSecretTool(binding.secretFiles === 1, listSecretsToolDefinition.name, scoped) ? [listSecretsToolDefinition] : []),
      ];
      const definitions = [
        ...(inventory?.tools ?? []),
        ...secretTools,
      ];
      const filter = scoped
        ? buildOpenCodeToolFilter(binding, scoped, this.mcpServers, this.extraMcpServerKeys)
        : undefined;
      this.conversations.set(binding.nativeId, {
        binding, definitions, childDefinitions: secretTools, filter, interrupting: false, generation: 0,
      });
    } else {
      this.conversations.delete(binding.nativeId);
    }
  }

  attachActiveCheck(check: (id: string) => Promise<boolean>): void {
    this.isSessionActive = check;
  }

  attachSessionResolver(resolver: (id: string) => Promise<string | undefined>): void {
    this.resolveRootSession = resolver;
  }

  begin(id: string, context: ClankyControlContext | undefined): void {
    const conversation = this.conversations.get(id);
    if (!conversation) {
      if (context) throw new HarnessError("harness_session_not_owned", "Clanky control context is not enabled for this conversation.");
      return;
    }
    if (context && (
      context.chatId !== conversation.binding.controlChatId
      || !context.workspaceId || !context.turnId
    )) throw new HarnessError("harness_session_not_owned", "The active Clanky control turn does not match its native conversation.");
    if (conversation.active) throw new HarnessError("harness_request_failed", "A Clanky control turn is already active in this conversation.");
    conversation.interrupting = false;
    conversation.generation++;
    conversation.active = { context, abort: new AbortController() };
  }

  beginContinuation(id: string): void {
    const conversation = this.conversations.get(id);
    if (!conversation || conversation.active || conversation.interrupting || this.closing) return;
    conversation.generation++;
    conversation.active = { context: undefined, abort: new AbortController() };
  }

  interrupt(id: string): number {
    const conversation = this.conversations.get(id);
    this.end(id);
    if (!conversation) return 0;
    conversation.interrupting = true;
    conversation.generation++;
    return conversation.generation;
  }

  clearInterrupting(id: string, generation: number): void {
    const conversation = this.conversations.get(id);
    if (!conversation || conversation.generation !== generation) return;
    conversation.interrupting = false;
    conversation.generation++;
  }

  hasHtmlTools(id: string): boolean {
    return this.conversations.get(id)?.definitions.some((tool) => tool.name === "clanky_html_render") === true;
  }

  hasOperationTools(id: string): boolean {
    return this.conversations.get(id)?.definitions.some((tool) => tool.name === "clanky_list_operations") === true;
  }

  inheritsBaseSkills(): boolean {
    return this.inheritBaseSkills;
  }

  prepareSteering(id: string, clientId: string | undefined): void {
    const active = this.conversations.get(id)?.active;
    if (active?.context?.clientId && active.context.clientId !== clientId) {
      active.context = { ...active.context, clientId: undefined };
    }
  }

  end(id: string): void {
    const conversation = this.conversations.get(id);
    conversation?.active?.abort.abort();
    if (conversation) {
      conversation.active = undefined;
      conversation.interrupting = false;
      conversation.generation++;
    }
    this.secrets.cancel(id);
  }

  forget(id: string): void {
    this.end(id);
    this.conversations.delete(id);
  }

  cancelAll(): void {
    for (const id of this.conversations.keys()) this.end(id);
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      const errors: unknown[] = [];
      this.cancelAll();
      this.toolService?.close();
      try { await this.server?.stop(true); } catch (error) { errors.push(error); }
      await Promise.allSettled(this.pending);
      this.conversations.clear();
      this.toolService = undefined;
      this.definitions = [];
      if (this.pluginDirectory) {
        try { await rm(this.pluginDirectory, { recursive: true, force: true }); } catch (error) { errors.push(error); }
      }
      if (this.stagedSkills) {
        try { await this.stagedSkills.cleanup(); } catch (error) { errors.push(error); }
        this.stagedSkills = undefined;
      }
      this.server = undefined;
      if (errors.length) throw new AggregateError(errors, "OpenCode Control bridge cleanup failed.");
    })();
    return this.closing;
  }

  private getToolService(): ClankyControlToolService {
    if (!this.toolService) {
      try {
        if (!this.control) throw new HarnessError("harness_runtime_unavailable", "Execution-owned Clanky control is unavailable.");
        this.toolService = new ClankyControlToolService(this.control);
      } catch (error) {
        throw new HarnessError("harness_runtime_unavailable", "Managed Clanky API credentials are unavailable for control tools.", { cause: error });
      }
    }
    return this.toolService;
  }

  private async removeAbandonedPlugins(profile: string): Promise<void> {
    // Abrupt server termination cannot run asynchronous connection cleanup.
    for (const entry of await readdir(profile, { withFileTypes: true })) {
      const match = /^control-([1-9][0-9]*)-[A-Za-z0-9]+$/.exec(entry.name);
      if (!entry.isDirectory() || !match) continue;
      const pid = Number(match[1]);
      if (!Number.isSafeInteger(pid) || pid > 2_147_483_647 || pid === process.pid) continue;
      try {
        process.kill(pid, 0);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "EPERM") continue;
        if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
        await rm(join(profile, entry.name), { recursive: true, force: true });
      }
    }
  }

  private async handle(request: Request, server: Bun.Server<undefined>): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/tools" && request.method === "GET") {
      return Response.json(this.definitions);
    }
    if ((path !== "/context" && path !== "/invoke") || request.method !== "POST") {
      return new Response(null, { status: 404 });
    }
    let input: unknown;
    try { input = await request.json(); } catch {
      return Response.json({ error: "invalid_bridge_input" }, { status: 400 });
    }
    const parsed = (path === "/invoke" ? InvocationSchema : SessionInputSchema).safeParse(input);
    if (!parsed.success) return Response.json({ error: "invalid_bridge_input" }, { status: 400 });
    const requestedSessionId = parsed.data.sessionId;
    let rootId: string | undefined;
    let isChild = false;
    if (this.conversations.has(requestedSessionId)) {
      rootId = requestedSessionId;
    } else if (this.resolveRootSession) {
      const resolved = await this.resolveRootSession(requestedSessionId);
      if (resolved && resolved !== requestedSessionId && this.conversations.has(resolved)) {
        rootId = resolved;
        isChild = true;
      }
    }
    const conversation = rootId ? this.conversations.get(rootId) : undefined;
    if (conversation && rootId && !conversation.active && !conversation.interrupting && !this.closing && this.isSessionActive) {
      const generation = conversation.generation;
      try {
        if (await this.isSessionActive(rootId)
          && this.conversations.get(rootId) === conversation
          && conversation.generation === generation) {
          this.beginContinuation(rootId);
        }
      } catch (error) {
        log.warn("OpenCode continuation activity check failed", {
          sessionId: rootId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const active = conversation?.active;
    const permittedTools = !conversation
      ? []
      : isChild
        ? conversation.childDefinitions
        : conversation.definitions;
    if (path === "/context") {
      return Response.json({
        tools: active ? permittedTools : [],
        filter: conversation?.filter
          ? (isChild
            ? { ...conversation.filter, requiredNative: [], requiredMcp: [] }
            : conversation.filter)
          : null,
      });
    }
    if (!active) return Response.json({
      ok: false,
      error: { code: "control_context_unavailable", message: "The control tool call is not correlated with an active owned turn." },
    });
    const invocation = InvocationSchema.parse(input);
    if (!permittedTools.some((definition) => definition.name === invocation.name)) {
      return Response.json({
        ok: false,
        error: { code: "unknown_control_tool", message: "The requested Clanky tool is not available for this session." },
      });
    }
    const signal = AbortSignal.any([request.signal, active.abort.signal]);
    if (invocation.name === SECRET_TOOL_NAME && !isChild) server.timeout(request, 0);
    const result = invocation.name === SECRET_TOOL_NAME
      ? await this.secrets.request(conversation!.binding, invocation.input, signal, {
        interactivePromptAllowed: !isChild,
      })
      : invocation.name === LIST_SECRETS_TOOL_NAME
        ? await this.secrets.listNames(conversation!.binding, invocation.input, signal)
        : await this.getToolService().invoke(invocation.name, invocation.input, active.context, signal);
    return Response.json(result);
  }
}

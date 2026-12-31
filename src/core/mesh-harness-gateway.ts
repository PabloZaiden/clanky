/**
 * Hosts own backends; conversations own lifetime subscriptions.
 * Retained hosts outlive attachment leases and prompt boundaries.
 */
import { createLogger } from "@pablozaiden/webapp/server";
import type { Backend, AgentSession } from "../backends/types";
import { createLocalHarnessBackend } from "../backends/harness-factory";
import { isHarnessActivitySettled, type HarnessActivitySnapshot, type HarnessConversationBinding } from "@/shared/harness-control";
import type { HarnessEvent } from "@/shared/harness-events";
import type { MeshHarnessOperation } from "@/contracts/schemas/mesh-harness";
import { MeshHarnessSessionHistorySchema, MeshHarnessSubagentHistorySchema } from "@/contracts/schemas/mesh-harness";
import { meshExecutionGateway, type MeshExecutionGateway } from "./mesh-execution-gateway";
import { DomainError } from "../domain/domain-error";
import { createHarnessObservationError, getHarnessObservationDetails } from "../backends/harness-observation-errors";
import { requireMatchingHarnessBinding } from "../backends/harness-binding";
import { saveMeshHarnessConversation, requireMeshHarnessConversation, deleteMeshHarnessConversation } from "../persistence/mesh-harness-conversations";
import type { EventStream } from "../utils/event-stream";
import { createEventStream } from "../utils/event-stream";
import { MeshControlToolChannel } from "./mesh-control-tool-transport";
import type { MeshHarnessControlEvent } from "@/contracts/schemas/mesh-harness";
import { MeshHarnessBacklog } from "./mesh-harness-backlog";
import { createHash } from "node:crypto";
import { z } from "zod";
import { withHarnessDiagnostic } from "../backends/harness-diagnostics";
import { toHarnessMcpStdioEndpoint, WorkerMcpProxy } from "./worker-mcp-proxy";
import {
  WorkerMcpProxyRefreshResultSchema,
  WorkerMcpProxyTargetSchema,
  WorkerMcpStdioTargetSchema,
} from "@/contracts/schemas/workspace-mcp";
import { computeWorkspaceMcpSignature, type HarnessMcpProxyEndpoint } from "@/shared/workspace-mcp";
import type { WorkspaceSecretResolver } from "@/shared/harness-secrets";

const log = createLogger("core:mesh-harness-gateway");
const MAX_SUBSCRIBERS = 8;

// Older controllers share the same protocol generation but validate smaller responses.
const LEGACY_ACTIVITY_LIMIT = 2_000;
const LEGACY_CHILD_LIMIT = 1_000;
const LEGACY_CONTRIBUTOR_LIMIT = 1_000;

function legacyActivity(snapshot: HarnessActivitySnapshot): HarnessActivitySnapshot {
  if (snapshot.observation !== "available" || snapshot.activities.length <= LEGACY_CHILD_LIMIT) return snapshot;
  const required: typeof snapshot.activities = [];
  const historical: typeof snapshot.activities = [];
  for (const entry of snapshot.activities) {
    if (entry.kind === "subagent" && entry.ownership === "owned"
      && ["idle", "completed", "failed", "stopped"].includes(entry.status)) historical.push(entry);
    else required.push(entry);
  }
  const children = required.filter((entry) => entry.kind === "subagent" && entry.ownership === "owned").length;
  const remaining = Math.min(LEGACY_ACTIVITY_LIMIT - required.length, LEGACY_CHILD_LIMIT - children);
  if (remaining < 0) return { observation: "unavailable", reason: "gap" };
  if (remaining >= historical.length) return snapshot;
  return { ...snapshot, coverage: "partial", activities: [...required, ...historical.slice(0, remaining)] };
}

interface Conversation {
  binding: HarnessConversationBinding;
  source: EventStream<HarnessEvent>;
  pump: Promise<void>;
  subscribers: Set<ReturnType<typeof createEventStream<HarnessEvent>>>;
  interactions: Map<string, HarnessEvent>;
  completedInteractions: Map<string, string>;
  resolvedQuestions: Map<string, "answered" | "cancelled" | "expired">;
  backlog?: MeshHarnessBacklog;
  observationFailed: boolean;
  closing: boolean;
}
interface Host {
  id: string;
  backend: Backend;
  mcpProxy?: WorkerMcpProxy;
  config: Awaited<ReturnType<MeshExecutionGateway["getHarnessSessionConfig"]>>;
  readonly launchControlTools: boolean;
  readonly launchWorkspaceMcp: boolean;
  readonly launchWorkspaceSecrets: boolean;
  readonly mcpSignature: string;
  mcpCheckedLeaseId: string;
  configStale: boolean;
  conversations: Map<string, Conversation>;
  controller: AbortController;
  inFlight: number;
  key: string;
  detached: boolean;
}

const WorkerMcpTargetsResponseSchema = z.object({
  targets: z.array(WorkerMcpProxyTargetSchema),
  stdioTargets: z.array(WorkerMcpStdioTargetSchema).optional(),
});
type WorkerMcpTargetsResponse = z.infer<typeof WorkerMcpTargetsResponseSchema>;

const WorkerWorkspaceSecretNamesResponseSchema = z.object({
  secrets: z.array(z.string()),
});

const WorkerWorkspaceSecretResolveResponseSchema = z.object({
  secret: z.object({
    name: z.string().min(1),
    value: z.string().min(1),
    updatedAt: z.string().min(1),
  }).nullable(),
});

export class MeshHarnessGateway {
  private readonly hosts = new Map<string, Host>();
  private readonly opening = new Map<string, { controller: AbortController; promise: Promise<Host> }>();
  private readonly stopping = new Map<string, Promise<void>>();
  private readonly controls = new Map<string, MeshControlToolChannel>();
  private readonly retained = new Map<string, Host>();
  private readonly leaseKeys = new Map<string, string>();
  private readonly retiring = new Map<string, Promise<void>>();
  private readonly released = new Set<string>();

  constructor(private readonly leases: MeshExecutionGateway = meshExecutionGateway) {
    leases.onSessionClosed((id) => {
      this.released.delete(id);
      void this.detach(id).catch((error: unknown) => {
        log.error("Native Mesh lease cleanup failed", { sessionId: id, code: error instanceof DomainError ? error.code : "harness_cleanup_failed" });
      });
    });
    leases.onCallerClosed(async (callerNodeId) => {
      const results = await Promise.allSettled([...new Set(this.hosts.values())]
        .filter((host) => host.config.callerNodeId === callerNodeId)
        .map((host) => this.close(host.id)));
      const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
      if (failures.length) throw new AggregateError(failures.map((result) => result.reason), "Revoked native runtimes could not be completely closed.");
    });
  }

  private key(config: Host["config"], id: string): string {
    return config.continuity
      ? JSON.stringify([config.callerNodeId, config.workspaceId, config.ownerId, config.adapter, config.continuity.contextId])
      : id;
  }

  private async attachRetained(id: string, token: string, config: Host["config"], signal?: AbortSignal): Promise<Host | undefined> {
    const key = this.key(config, id);
    const retained = this.retained.get(key);
    if (retained) {
      const binding = config.continuity?.binding;
      if (binding) {
        await requireMeshHarnessConversation(config, binding);
        this.leases.getSessionProtocolVersion(id, token);
        if (signal?.aborted) throw new DomainError("harness_connection_aborted", "The native host request was aborted.");
        if (this.retained.get(key) !== retained) {
          throw new DomainError("harness_session_not_found", "The retained native conversation is unavailable.");
        }
        const conversation = retained.conversations.get(binding.nativeId);
        if (!conversation) throw new DomainError("harness_session_not_owned", "The retained execution has a different native conversation.");
        requireMatchingHarnessBinding(JSON.stringify(conversation.binding), binding);
      } else if (retained.conversations.size) {
        throw new DomainError("harness_session_not_owned", "A live remote execution requires its original conversation binding.");
      }
      if (retained.id !== id) {
        const previous = retained.id;
        this.hosts.delete(previous);
        this.leaseKeys.delete(previous);
        this.leases.closeSession(previous);
      }
      retained.id = id;
      retained.config = config;
      retained.detached = false;
      this.hosts.set(id, retained);
      this.leaseKeys.set(id, key);
      return retained;
    }
  }

  private async isHostIdle(host: Host): Promise<boolean> {
    if (host.inFlight) return false;
    if (this.controls.get(host.key)?.hasPending) return false;
    for (const conversation of host.conversations.values()) {
      if (conversation.interactions.size || conversation.backlog?.hasPending) return false;
      try {
        const activity = await host.backend.harness.getActivity(conversation.binding.nativeId);
        if (activity.observation === "unavailable" || activity.principalProcessing
          || activity.activities.some((entry) => !isHarnessActivitySettled(entry))) {
          return false;
        }
      } catch (error) {
        log.warn("Retaining remote execution because activity could not be established", {
          conversationId: conversation.binding.nativeId, error: String(error),
        });
        return false;
      }
    }
    // Activity reads yield; new output or requests must prevent retirement.
    if (host.inFlight || this.controls.get(host.key)?.hasPending) return false;
    for (const conversation of host.conversations.values()) {
      if (conversation.interactions.size || conversation.backlog?.hasPending) return false;
    }
    return true;
  }

  private async maybeRetireStaleIdleHost(
    host: Host,
    id: string,
    config: Host["config"],
    signal?: AbortSignal,
  ): Promise<{ retired: boolean; prefetchedMcp?: WorkerMcpTargetsResponse }> {
    if (host.mcpCheckedLeaseId === id) {
      return { retired: false };
    }
    const desiredControlTools = Boolean(config.controlTools);
    const desiredWorkspaceMcp = config.workspaceMcp === 1;
    const desiredWorkspaceSecrets = config.workspaceSecrets === 1;
    let stale = host.launchControlTools !== desiredControlTools
      || host.launchWorkspaceMcp !== desiredWorkspaceMcp
      || host.launchWorkspaceSecrets !== desiredWorkspaceSecrets;
    let prefetchedMcp: WorkerMcpTargetsResponse | undefined;
    if (!stale && desiredWorkspaceMcp) {
      const controlChannel = this.controls.get(host.key)?.connection;
      if (controlChannel) {
        prefetchedMcp = WorkerMcpTargetsResponseSchema.parse(
          await controlChannel.request({ operation: "mcp.targets" }, signal ?? new AbortController().signal),
        );
        const nextSignature = computeWorkspaceMcpSignature(prefetchedMcp.targets, prefetchedMcp.stdioTargets ?? []);
        stale = nextSignature !== host.mcpSignature;
      }
    }
    if (!stale) {
      host.configStale = false;
      host.mcpCheckedLeaseId = id;
      return { retired: false };
    }
    if (this.hosts.get(id) !== host) {
      await this.retiring.get(host.key);
      return { retired: true };
    }
    if (!await this.isHostIdle(host)) {
      host.configStale = true;
      host.mcpCheckedLeaseId = id;
      return { retired: false };
    }
    if (this.hosts.get(id) !== host) {
      await this.retiring.get(host.key);
      return { retired: true };
    }
    await this.close(id, {
      preserveControl: desiredControlTools || desiredWorkspaceMcp || desiredWorkspaceSecrets,
    });
    return { retired: true, prefetchedMcp };
  }

  private async host(id: string, token: string, signal?: AbortSignal): Promise<Host> {
    const config = await this.leases.getHarnessSessionConfig(id, token);
    if (signal?.aborted) throw new DomainError("harness_connection_aborted", "The native host request was aborted.");
    const key = this.key(config, id);
    let prefetchedMcp: WorkerMcpTargetsResponse | undefined;
    const current = this.hosts.get(id);
    if (current) {
      if (current.mcpCheckedLeaseId === id) return current;
      const check = await this.maybeRetireStaleIdleHost(current, id, config, signal);
      if (!check.retired) return current;
      prefetchedMcp = check.prefetchedMcp;
    } else {
      await this.retiring.get(key);
      const retained = await this.attachRetained(id, token, config, signal);
      if (retained) {
        const check = await this.maybeRetireStaleIdleHost(retained, id, config, signal);
        if (!check.retired) return retained;
        prefetchedMcp = check.prefetchedMcp;
      }
    }
    this.leaseKeys.set(id, key);
    const pending = this.opening.get(id);
    if (pending) return await pending.promise;
    const controller = new AbortController();
    const abort = (): void => controller.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    const backend = createLocalHarnessBackend(config.adapter);
    let mcpProxy: WorkerMcpProxy | undefined;
    const promise = (async (): Promise<Host> => {
      try {
        const needsControlChannel = Boolean(config.controlTools || config.workspaceMcp === 1 || config.workspaceSecrets === 1);
        const controlChannel = needsControlChannel ? this.controls.get(key)?.connection : undefined;
        if (needsControlChannel && !controlChannel) {
          throw new DomainError("control_unavailable", "The execution control channel must be ready before provider connection.");
        }
        const control = config.controlTools ? controlChannel : undefined;
        const workspaceSecrets: WorkspaceSecretResolver | undefined = config.workspaceSecrets === 1 && controlChannel
          ? {
              listNames: async (reqSignal) => {
                const response = await controlChannel.request(
                  { operation: "secrets.list" },
                  reqSignal ? AbortSignal.any([controller.signal, reqSignal]) : controller.signal,
                );
                return WorkerWorkspaceSecretNamesResponseSchema.parse(response).secrets;
              },
              resolve: async (name, reqSignal) => {
                const response = await controlChannel.request(
                  { operation: "secrets.resolve", name },
                  reqSignal ? AbortSignal.any([controller.signal, reqSignal]) : controller.signal,
                );
                return WorkerWorkspaceSecretResolveResponseSchema.parse(response).secret;
              },
            }
          : undefined;
        let mcpServers: HarnessMcpProxyEndpoint[] | undefined = undefined;
        let mcpSignature = "";
        if (config.workspaceMcp === 1 && controlChannel) {
          const response = prefetchedMcp ?? WorkerMcpTargetsResponseSchema.parse(
            await controlChannel.request({ operation: "mcp.targets" }, controller.signal),
          );
          mcpSignature = computeWorkspaceMcpSignature(response.targets, response.stdioTargets ?? []);
          const endpoints: HarnessMcpProxyEndpoint[] = [];
          if (response.targets.length > 0) {
            mcpProxy = new WorkerMcpProxy(response.targets, {
              refreshTarget: async (serverId, expectedTokenVersion, forceRefresh) => {
                const refreshed = await controlChannel.request({
                  operation: "mcp.refresh",
                  serverId,
                  expectedTokenVersion,
                  forceRefresh,
                }, controller.signal);
                return WorkerMcpProxyRefreshResultSchema.parse(refreshed);
              },
            });
            await mcpProxy.start();
            endpoints.push(...mcpProxy.getEndpoints());
          }
          for (const target of response.stdioTargets ?? []) {
            endpoints.push(toHarnessMcpStdioEndpoint(target));
          }
          if (endpoints.length > 0) {
            mcpServers = endpoints;
          }
        }
        await backend.connect({
          directory: config.directory,
          env: config.environment, managedEnvironment: config.environment,
          control,
          mcpServers,
          workspaceSecrets,
        }, controller.signal);
        await this.leases.getHarnessSessionConfig(id, token);
        if (controller.signal.aborted) throw new DomainError("harness_connection_aborted", "The native host connection was aborted.");
        const host: Host = {
          id,
          key,
          backend,
          mcpProxy,
          config,
          launchControlTools: Boolean(config.controlTools),
          launchWorkspaceMcp: config.workspaceMcp === 1,
          launchWorkspaceSecrets: config.workspaceSecrets === 1,
          mcpSignature,
          mcpCheckedLeaseId: id,
          configStale: false,
          conversations: new Map(),
          controller,
          inFlight: 0,
          detached: false,
        };
        this.hosts.set(id, host);
        if (config.continuity) this.retained.set(key, host);
        return host;
      } catch (error) {
        const failure = withHarnessDiagnostic(error, {
          adapter: config.adapter, operation: "connect", leaseSessionId: id, executionNodeId: config.executionNodeId,
        });
        try { await mcpProxy?.stop(); } catch { /* ignore cleanup failure */ }
        try { await backend.disconnect(); } catch (cleanupError) {
          withHarnessDiagnostic(cleanupError, { adapter: config.adapter, operation: "disconnect" });
        }
        throw failure;
      } finally {
        signal?.removeEventListener("abort", abort);
        this.opening.delete(id);
      }
    })();
    this.opening.set(id, { controller, promise });
    return await promise;
  }

  private nativeBinding(host: Host, binding: HarnessConversationBinding): HarnessConversationBinding {
    if (
      binding.adapter !== host.config.adapter || binding.ownerId !== host.config.ownerId
      || binding.directory !== host.config.bindingDirectory
      || host.config.continuity && binding.contextId !== host.config.continuity.contextId
    ) throw new DomainError("harness_session_not_owned", "The native conversation does not match this Mesh lease.");
    if (binding.executionHost && (
      binding.executionHost.host.kind !== "mesh"
      || binding.executionHost.host.nodeId !== host.config.executionNodeId
      || ("scope" in binding.executionHost.host && binding.executionHost.host.scope === "workspace" && binding.executionHost.host.workspaceId !== host.config.workspaceId)
    )) throw new DomainError("harness_session_not_owned", "The native conversation execution host does not match the Mesh workspace.");
    if (binding.controlTools && (!host.config.controlTools || host.backend.harness.capabilities.clankyControlTools !== true)) {
      throw new DomainError("harness_unsupported_feature", "The native Mesh worker does not support Clanky control tools.");
    }
    if (binding.secretFiles === 1 && host.backend.harness.capabilities.secretFiles !== 1) {
      throw new DomainError("harness_unsupported_feature", "The native Mesh worker does not support private secret files.");
    }
    return {
      ...binding,
      directory: host.config.directory,
      ownerId: JSON.stringify([host.config.callerNodeId, binding.ownerId]),
      contextId: JSON.stringify([host.config.workspaceId, binding.contextId]),
    };
  }

  private async adopt(host: Host, session: AgentSession, expected: HarnessConversationBinding): Promise<AgentSession> {
    if (host.controller.signal.aborted) throw new DomainError("harness_transport_closed", "The native Mesh host closed during admission.");
    if (!session.binding || session.id !== expected.nativeId) throw new DomainError("harness_session_not_owned", "The native runtime did not preserve the conversation binding.");
    requireMatchingHarnessBinding(JSON.stringify(session.binding), this.nativeBinding(host, expected));
    if (host.conversations.has(session.id)) return { ...session, binding: expected };
    const source = await host.backend.subscribeToEvents(session.id);
    if (host.controller.signal.aborted) { source.close(); throw new DomainError("harness_transport_closed", "The native Mesh host closed during observation admission."); }
    const conversation: Conversation = {
      binding: expected, source, pump: Promise.resolve(), subscribers: new Set(),
      interactions: new Map(), completedInteractions: new Map(), resolvedQuestions: new Map(),
      ...(host.config.continuity ? { backlog: new MeshHarnessBacklog(host.config.executionNodeId) } : {}),
      observationFailed: false, closing: false,
    };
    host.conversations.set(session.id, conversation);
    conversation.pump = this.observe(host, conversation);
    return { ...session, binding: expected };
  }

  private async observe(host: Host, conversation: Conversation): Promise<void> {
    let stage: "source" | "encode" | "validate" | "forward" = "source";
    let lastEventType: HarnessEvent["type"] | undefined;
    try {
      while (true) {
        stage = "source";
        const event = await conversation.source.next();
        if (!event) break;
        lastEventType = event.type;
        stage = "encode";
        let eventForForwarding: HarnessEvent = event;
        if (event.type === "message.complete" && event.providerImageFile) {
          const { providerImageFile: _providerImageFile, ...eventWithoutFileReference } = event;
          eventForForwarding = eventWithoutFileReference;
        }
        stage = "validate";
        if (event.type === "permission.asked" || event.type === "question.asked") {
          if (conversation.interactions.size >= 512) throw new DomainError("harness_input_capacity", "The native interaction limit was reached.", {
            details: { reason: "interaction_capacity_exceeded", pendingOperations: conversation.interactions.size, limitOperations: 512 },
          });
          conversation.interactions.set(event.requestId, event);
        }
        if (event.type === "question.resolved") {
          conversation.interactions.delete(event.requestId);
          conversation.resolvedQuestions.set(event.requestId, event.outcome);
        }
        stage = "forward";
        if (conversation.backlog) conversation.backlog.append(eventForForwarding);
        for (const subscriber of conversation.subscribers) subscriber.push(eventForForwarding);
      }
      if (!host.controller.signal.aborted && !conversation.closing) throw new DomainError("harness_transport_closed", "The native event source closed.");
    } catch (error) {
      if (!host.controller.signal.aborted && !conversation.closing) {
        conversation.observationFailed = true;
        const failure = error instanceof DomainError ? error : createHarnessObservationError(
          stage === "source" ? "native_source_failed" : "unknown", {}, error,
        );
        conversation.backlog?.fail(failure);
        for (const subscriber of conversation.subscribers) subscriber.fail(failure);
        log[failure.code === "harness_transport_closed" ? "warn" : "error"]("Native Mesh observation ended", {
          adapter: host.config.adapter,
          leaseSessionId: host.id,
          conversationId: conversation.binding.nativeId,
          contextId: conversation.binding.contextId,
          stage,
          lastEventType,
          code: failure.code,
          ...getHarnessObservationDetails(failure),
        });
        void this.close(host.id).catch((cleanupError: unknown) => {
          log.error("Failed to close a failed retained native runtime", { code: cleanupError instanceof DomainError ? cleanupError.code : "harness_cleanup_failed" });
        });
        this.leases.closeSession(host.id);
      }
    } finally {
      for (const subscriber of conversation.subscribers) subscriber.end();
      conversation.subscribers.clear();
    }
  }

  async execute(id: string, token: string, operation: MeshHarnessOperation, signal?: AbortSignal): Promise<unknown> {
    if (operation.operation === "control.result" || operation.operation === "control.dispatch") {
      const config = await this.leases.getHarnessSessionConfig(id, token);
      if (!config.controlTools && config.workspaceMcp !== 1 && config.workspaceSecrets !== 1) throw new DomainError("control_scope_required", "This execution lease has no control channel.");
      const key = this.key(config, id);
      if (this.leaseKeys.get(id) !== key) throw new DomainError("control_unavailable", "The execution control channel has not been attached.");
      const control = this.controls.get(key);
      if (!control) throw new DomainError("control_unavailable", "The execution control channel is unavailable.");
      if (operation.operation === "control.dispatch") {
        if (!config.continuity) throw new DomainError("harness_unsupported_feature", "Retained control dispatch was not negotiated.");
        control.dispatch(operation.controlRequestId);
        return null;
      }
      return control.reply(operation.controlRequestId, operation.reply);
    }
    const host = await this.host(id, token, signal);
    if (host.inFlight >= 8) throw new DomainError("harness_input_capacity", "The native request capacity was reached.");
    host.inFlight++;
    try { return await this.executeHost(host, operation); } catch (error) {
      throw withHarnessDiagnostic(error, {
        adapter: host.config.adapter, operation: operation.operation,
        leaseSessionId: id, executionNodeId: host.config.executionNodeId,
        ...("sessionId" in operation ? { conversationId: operation.sessionId } : {}),
      });
    } finally {
      host.inFlight--;
      if (host.detached && !host.inFlight) {
        host.detached = false;
        await this.detach(host.id);
      }
    }
  }

  private async executeHost(host: Host, operation: Exclude<MeshHarnessOperation, { operation: "control.result" | "control.dispatch" }>): Promise<unknown> {
    const backend = host.backend;
    if (operation.operation === "release") {
      if (!host.config.continuity) throw new DomainError("harness_unsupported_feature", "Retained remote execution was not negotiated.");
      this.released.add(host.id);
      await this.close(host.id);
      return null;
    }
    if (operation.operation === "capabilities") return backend.harness.capabilities;
    if (operation.operation === "models" || operation.operation === "variants" || operation.operation === "subscription-limits") {
      if (operation.directory !== host.config.bindingDirectory) throw new DomainError("harness_session_not_owned", "The catalog directory does not match this lease.");
      if (operation.operation === "subscription-limits") {
        if (!backend.getSubscriptionLimits) {
          throw new DomainError("harness_unsupported_feature", "This provider does not support standalone subscription limit checks.");
        }
        return await backend.getSubscriptionLimits(host.config.directory);
      }
      return operation.operation === "models" ? await backend.getModels(host.config.directory)
        : await backend.getModelVariants?.(host.config.directory, operation.modelId) ?? [];
    }
    if (operation.operation === "create" || operation.operation === "fork") {
      if (operation.operation === "fork" && !backend.forkSession) {
        throw new DomainError("harness_unsupported_feature", "This provider does not support session forking.");
      }
      const canonical = { ...operation.options.ownership, directory: operation.options.directory, adapter: host.config.adapter, nativeId: "" };
      const native = this.nativeBinding(host, canonical);
      const sessionInput = {
        ...operation.options,
        directory: host.config.directory,
        ownership: {
          ownerId: native.ownerId,
          contextId: native.contextId,
          executionHost: native.executionHost,
          questionPolicy: native.questionPolicy,
          secretFiles: native.secretFiles,
          ...(native.controlTools ? {
            controlTools: true,
            controlChatId: native.controlChatId,
          } : {}),
        },
      };
      const session = operation.operation === "fork"
        ? await backend.forkSession!(operation.sourceSessionId, sessionInput)
        : await backend.createSession(sessionInput);
      const binding = {
        ...canonical, nativeId: session.id,
        ...(session.binding?.htmlArtifacts === 1 ? { htmlArtifacts: 1 as const } : {}),
      };
      try {
        const adopted = await this.adopt(host, session, binding);
        await saveMeshHarnessConversation(host.config, binding);
        return adopted;
      } catch (error) {
        if (!session.binding || host.controller.signal.aborted) {
          this.leases.closeSession(host.id); await this.close(host.id); throw error;
        }
        try { requireMatchingHarnessBinding(JSON.stringify(session.binding), this.nativeBinding(host, binding)); }
        catch {
          // Never delete a returned ID whose ownership could not be proved.
          this.leases.closeSession(host.id); await this.close(host.id); throw error;
        }
        const conversation = host.conversations.get(session.id);
        if (conversation) conversation.closing = true;
        try { await backend.deleteSession(session.id); }
        catch (cleanupError) {
          this.leases.closeSession(host.id); await this.close(host.id);
          throw new DomainError("harness_request_failed", "Native session admission cleanup failed.", { cause: cleanupError });
        }
        if (conversation) {
          conversation.source.close();
          await conversation.pump;
          host.conversations.delete(session.id);
        }
        throw error;
      }
    }
    if (operation.operation === "resume") {
      const native = this.nativeBinding(host, operation.binding);
      await requireMeshHarnessConversation(host.config, operation.binding);
      try {
        if (host.config.continuity && host.conversations.has(operation.binding.nativeId)) {
          const conversation = host.conversations.get(operation.binding.nativeId)!;
          requireMatchingHarnessBinding(JSON.stringify(conversation.binding), operation.binding);
          const session = await backend.getSession(operation.binding.nativeId);
          if (!session) throw new DomainError("harness_session_not_found", "The retained native conversation is unavailable.");
          return {
            ...session,
            binding: conversation.binding,
            continuity: "live",
            ...(host.configStale ? { configStale: true } : {}),
          };
        }
        const session = await backend.resumeSession(
          native,
          operation.customInstructions || operation.isolateInstructions
            ? {
                ...(operation.customInstructions ? { customInstructions: operation.customInstructions } : {}),
                ...(operation.isolateInstructions ? { isolateInstructions: true } : {}),
              }
            : undefined,
        );
        const adopted = await this.adopt(host, session, operation.binding);
        return host.config.continuity ? { ...adopted, continuity: "cold" } : adopted;
      } catch (error) {
        const code = error instanceof DomainError ? error.code : undefined;
        const context = {
          adapter: host.config.adapter,
          nativeId: operation.binding.nativeId,
          ...(code ? { code } : {}),
          errorType: error instanceof Error ? error.name : typeof error,
        };
        if (code === "harness_session_not_found") {
          log.warn("Native Mesh session could not be resumed", context);
        } else {
          log.error("Native Mesh session resume failed", context);
        }
        throw error;
      }
    }
    const conversation = host.conversations.get(operation.sessionId);
    if (!conversation) throw new DomainError("harness_session_not_owned", "The conversation is not owned by this native Mesh lease.");
    switch (operation.operation) {
      case "get": {
        const session = await backend.getSession(operation.sessionId);
        return session ? { ...session, binding: conversation.binding } : null;
      }
      case "delete": {
        conversation.closing = true;
        try { await backend.deleteSession(operation.sessionId); }
        catch (error) { conversation.closing = false; throw error; }
        await deleteMeshHarnessConversation(host.config, conversation.binding);
        conversation.source.close();
        conversation.backlog?.close();
        await conversation.pump;
        host.conversations.delete(operation.sessionId);
        return null;
      }
      case "prompt": return operation.synchronous
        ? await backend.sendPrompt(operation.sessionId, operation.prompt)
        : await backend.sendPromptAsync(operation.sessionId, operation.prompt) ?? null;
      case "abort": await backend.abortSession(operation.sessionId); return null;
      case "activity": {
        const snapshot = await this.activity(host, conversation, operation.sessionId, operation.principalOnly);
        return operation.expandedInventory ? snapshot : legacyActivity(snapshot);
      }
      case "ack":
        if (!conversation.backlog) throw new DomainError("harness_unsupported_feature", "Remote event acknowledgement was not negotiated.");
        conversation.backlog.acknowledge(operation.executionId, operation.sequence);
        return null;
      case "interactions":
        if (!conversation.backlog) throw new DomainError("harness_unsupported_feature", "Remote interaction recovery was not negotiated.");
        return {
          ...conversation.backlog.position,
          pending: [...conversation.interactions.values()],
          resolvedQuestions: Object.fromEntries(conversation.resolvedQuestions),
        };
      case "usage": {
        if (backend.harness.capabilities.usage !== "tokens" || !backend.harness.getUsage) {
          throw new DomainError("harness_unsupported_feature", "This native worker does not report token usage.");
        }
        const usage = await backend.harness.getUsage(
          operation.sessionId,
          operation.forceRefreshLimits ? { forceRefreshLimits: true } : undefined,
        );
        return !operation.expandedInventory && usage.contributors.length > LEGACY_CONTRIBUTOR_LIMIT
          ? { ...usage, coverage: "partial", contributors: usage.contributors.slice(0, LEGACY_CONTRIBUTOR_LIMIT) }
          : usage;
      }
      case "history": {
        if (!backend.readSessionHistory || backend.harness.capabilities.history !== "completed") {
          throw new DomainError("harness_unsupported_feature", "This native worker does not support completed history recovery.");
        }
        const history = MeshHarnessSessionHistorySchema.safeParse(await backend.readSessionHistory(operation.sessionId, operation.cursor));
        if (!history.success) throw new DomainError("harness_event_gap", "Native history is incomplete or exceeds the recovery limit.", { cause: history.error });
        return history.data;
      }
      case "subagent-checkpoints": {
        if (!backend.unchangedSubagents || backend.harness.capabilities.subagentCheckpoints !== 1) {
          throw new DomainError("harness_unsupported_feature", "This native worker cannot verify child history.");
        }
        return await backend.unchangedSubagents(operation.sessionId, operation.entries);
      }
      case "subagent-history": {
        if (!backend.readSubagentHistory || backend.harness.capabilities.subagentHistory !== "completed") {
          throw new DomainError("harness_unsupported_feature", "This native worker does not recover subagent history.");
        }
        const history = MeshHarnessSubagentHistorySchema.safeParse(
          await backend.readSubagentHistory(operation.sessionId, operation.activityId, operation.cursor),
        );
        if (!history.success) throw new DomainError("harness_event_gap", "Native child history is incomplete or exceeds the recovery limit.", { cause: history.error });
        if (history.data.events.some((event) => event.scope.kind !== "child" || event.scope.activityId !== operation.activityId)) {
          throw new DomainError("harness_event_gap", "Native child history does not match the requested activity.");
        }
        if (!operation.checkpoint) delete history.data.checkpoint;
        return history.data;
      }
      case "stop": return await backend.harness.stopActivity(operation.sessionId, operation.activityId);
      case "settle": {
        const cleanup = await backend.harness.settleOwnedWork(operation.sessionId);
        return !operation.expandedInventory && cleanup.status === "pending" && cleanup.activityIds.length > LEGACY_ACTIVITY_LIMIT
          ? { status: "unavailable", reason: "gap" } : cleanup;
      }
      case "steer": return await backend.harness.steer(operation.sessionId, operation.request);
      case "reconcile": return await backend.harness.reconcileInput(operation.sessionId, operation.request);
      case "config": return await backend.setConfigOption(operation.sessionId, operation.configId, operation.value);
      case "model": await backend.setSessionModel(operation.sessionId, operation.modelId); return null;
      case "permission":
      case "question":
      case "secret.reply":
        {
        const receipt = createHash("sha256").update(JSON.stringify(operation)).digest("hex");
        const completed = conversation.completedInteractions.get(operation.requestId);
        if (completed) {
          if (completed !== receipt) throw new DomainError("harness_request_failed", "The interaction already received a different response.");
          return null;
        }
        if (!conversation.interactions.has(operation.requestId)) throw new DomainError("harness_session_not_owned", "The interaction belongs to a different conversation.");
        if (operation.operation === "permission") await backend.replyToPermission(operation.requestId, operation.response);
        else if (operation.operation === "question") await backend.replyToQuestion(operation.requestId, operation.answers);
        else {
          if (!backend.replyToSecret || backend.harness.capabilities.secretFiles !== 1) {
            throw new DomainError("harness_unsupported_feature", "The native worker does not support private secret files.");
          }
          await backend.replyToSecret(operation.requestId, operation.value);
        }
        conversation.interactions.delete(operation.requestId);
        conversation.completedInteractions.set(operation.requestId, receipt);
        if (operation.operation !== "permission") conversation.resolvedQuestions.set(operation.requestId, "answered");
        return null;
        }
    }
  }

  private async activity(host: Host, conversation: Conversation, id: string, principalOnly?: boolean): Promise<HarnessActivitySnapshot> {
    if (conversation.observationFailed) return { observation: "unavailable", reason: "gap" };
    try { return await host.backend.harness.getActivity(id, { principalOnly }); }
    catch (error) {
      if (!(error instanceof DomainError) || !["harness_request_failed", "harness_transport_closed", "harness_session_not_found", "harness_event_gap"].includes(error.code)) throw error;
      log.warn("Native Mesh inventory is unavailable", { adapter: host.config.adapter, code: error.code });
      return { observation: "unavailable", reason: error.code === "harness_transport_closed" ? "disconnected" : "gap" };
    }
  }

  async subscribe(id: string, token: string, conversationId: string): Promise<EventStream<HarnessEvent>> {
    const host = await this.host(id, token);
    const conversation = host.conversations.get(conversationId);
    if (!conversation) throw new DomainError("harness_session_not_owned", "The conversation is not owned by this Mesh lease.");
    try {
      if (conversation.observationFailed) throw new DomainError("harness_event_gap", "Refresh the owned native conversation after an observation gap.");
      if (conversation.backlog) return conversation.backlog.subscribe();
      if (conversation.subscribers.size >= MAX_SUBSCRIBERS) throw new DomainError("harness_input_capacity", "The native observation subscriber limit was reached.");
      const producer = createEventStream<HarnessEvent>();
      conversation.subscribers.add(producer);
      return { next: () => producer.stream.next(), close: () => {
        producer.stream.close(); conversation.subscribers.delete(producer);
      } };
    } catch (error) {
      throw withHarnessDiagnostic(error, {
        adapter: host.config.adapter, operation: "observe", conversationId,
        leaseSessionId: id, executionNodeId: host.config.executionNodeId,
      });
    }
  }

  async subscribeControl(id: string, token: string): Promise<EventStream<MeshHarnessControlEvent>> {
    const config = await this.leases.getHarnessSessionConfig(id, token);
    if (!config.controlTools && config.workspaceMcp !== 1 && config.workspaceSecrets !== 1) throw new DomainError("control_scope_required", "This execution lease has no control channel.");
    this.leases.getSessionProtocolVersion(id, token);
    const key = this.key(config, id);
    await this.retiring.get(key);
    await this.attachRetained(id, token, config);
    this.leaseKeys.set(id, key);
    if (this.controls.has(key)) {
      if (!config.continuity) throw new DomainError("control_busy", "The execution control channel is already observed.");
      return this.controls.get(key)!.events;
    }
    const control = new MeshControlToolChannel(config.continuity !== undefined);
    this.controls.set(key, control);
    return control.events;
  }

  async close(id: string, options: { preserveControl?: boolean } = {}): Promise<void> {
    const stopping = this.stopping.get(id);
    if (stopping) return await stopping;
    const key = this.hosts.get(id)?.key ?? this.leaseKeys.get(id) ?? id;
    if (!options.preserveControl) {
      this.leaseKeys.delete(id);
      this.controls.get(key)?.close();
      this.controls.delete(key);
    }
    const opening = this.opening.get(id);
    opening?.controller.abort();
    const host = this.hosts.get(id);
    this.hosts.delete(id);
    if (host) this.retained.delete(host.key);
    const cleanup = (async (): Promise<void> => {
      if (opening) await opening.promise.catch(() => undefined);
      const owned = host ?? this.hosts.get(id);
      this.hosts.delete(id);
      if (!owned) return;
      this.retained.delete(owned.key);
      owned.controller.abort();
      const errors: unknown[] = [];
      for (const conversation of owned.conversations.values()) {
        conversation.source.close();
        try { conversation.backlog?.close(); } catch (error) { errors.push(error); }
        for (const subscriber of conversation.subscribers) subscriber.end();
      }
      try { await owned.backend.disconnect(); } catch (error) { errors.push(error); }
      try { await owned.mcpProxy?.stop(); } catch (error) { errors.push(error); }
      await Promise.all([...owned.conversations.values()].map((conversation) => conversation.pump));
      owned.conversations.clear();
      if (errors.length) throw new AggregateError(errors, "The native Mesh runtime could not be completely cleaned up.");
    })();
    this.stopping.set(id, cleanup);
    this.retiring.set(key, cleanup);
    try { await cleanup; } finally {
      this.stopping.delete(id);
      if (this.retiring.get(key) === cleanup) this.retiring.delete(key);
    }
  }

  async closeAll(): Promise<void> {
    const results = await Promise.allSettled([...new Set([...this.hosts.keys(), ...this.opening.keys(), ...this.stopping.keys()])].map((id) => this.close(id)));
    for (const control of this.controls.values()) control.close();
    this.controls.clear();
    this.released.clear();
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failures.length) throw new AggregateError(failures.map((result) => result.reason), "Native Mesh runtime shutdown was incomplete.");
  }

  /** Attachment cleanup must not select terminal cleanup for retained execution. */
  async detach(id: string): Promise<void> {
    const host = this.hosts.get(id);
    if (!host?.config.continuity) { await this.close(id); return; }
    if (host.detached) return;
    host.detached = true;
    this.controls.get(host.key)?.detach();
    try {
      for (const conversation of host.conversations.values()) conversation.backlog?.detach();
    } catch (error) {
      await this.close(id);
      throw error;
    }
    if (!await this.isHostIdle(host)) return;
    if (host.id === id && host.detached) await this.close(id);
  }

  observationTransportClosed(id: string, conversationId: string): void {
    const conversation = this.hosts.get(id)?.conversations.get(conversationId);
    if (conversation && !conversation.closing) this.leases.closeSession(id);
  }

  controlTransportClosed(id: string): void {
    if (!this.released.has(id)) this.leases.closeSession(id);
  }
}

export const meshHarnessGateway = new MeshHarnessGateway();

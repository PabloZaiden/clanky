/**
 * Provider-neutral Mesh host proxy.
 */
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { Backend, BackendConnectionConfig, AgentSession, AgentResponse, CreateSessionOptions, ForkSessionOptions, ResumeSessionOptions, ConfigOption, PromptInput } from "./types";
import type { HarnessAdapter } from "@/shared/settings";
import type { MeshPeerRoute } from "@/shared/mesh";
import type { HarnessControl, HarnessCapabilities, HarnessConversationBinding, HarnessActivitySnapshot, HarnessActivityStopResult, HarnessInputAdmission, HarnessSteerRequest, HarnessInputRecoveryRequest, HarnessCleanupResult } from "@/shared/harness-control";
import type { HarnessEvent, ProviderImageFileReference } from "@/shared/harness-events";
import type { HarnessSessionHistory } from "@/shared/harness-history";
import type { SubagentCheckpoint } from "@/shared/subagent";
import type { ModelInfo } from "@/contracts";
import { ModelInfoSchema } from "@/contracts/schemas/model";
import type { MeshHarnessOperation, MeshHarnessControlEvent } from "@/contracts/schemas/mesh-harness";
import { MeshHarnessEventSchema, MeshHarnessControlEventSchema, MeshHarnessSessionHistorySchema, MeshHarnessSubagentHistorySchema, MeshHarnessInteractionSnapshotSchema } from "@/contracts/schemas/mesh-harness";
import type { ControlToolReply } from "@/contracts/schemas/control-tool-transport";
import { requestControlTool, controlToolTransportFailure, type ControlToolConnection } from "../core/control-tool-transport";
import { workspaceMcpService } from "../core/workspace-mcp-service";
import { HarnessConversationBindingSchema, HarnessConversationStateSchema } from "@/contracts/schemas/harness";
import { HarnessUsageSnapshotSchema, SubscriptionLimitsSnapshotSchema } from "@/contracts/schemas/harness-usage";
import type { SubscriptionLimitsSnapshot } from "@/shared/harness-usage";
import {
  MESSAGE_IMAGE_ALLOWED_MIME_TYPES,
  type InlineMessageAttachment,
} from "@/shared/message-attachments";
import { MeshCommandExecutorClient } from "../core/mesh-command-executor-client";
import { requestMeshPeer } from "../core/mesh-peer-transport";
import { readMeshPayload, type MeshPayloadFields } from "../core/mesh-payload";
import { MESH_HARNESS_CHANNEL, MESH_CONTROL_MAX_IN_FLIGHT_REQUESTS } from "@/shared/mesh-execution";
import { HarnessEventHub } from "./harness-event-hub";
import { HarnessError } from "./harness-errors";
import { readHarnessDiagnostic, withHarnessDiagnostic } from "./harness-diagnostics";
import {
  createHarnessObservationError,
  getHarnessObservationDetails,
  getHarnessObservationFailure,
  readHarnessObservationDetails,
} from "./harness-observation-errors";
import { DomainError } from "../domain/domain-error";
import type { EventStream } from "../utils/event-stream";
import { requireExecutionOwnerUserId } from "../context/user-context";
import { readMeshControlResponseJson } from "../core/mesh-control-client";
import { requireMatchingHarnessBinding } from "./harness-binding";
import { createLogger } from "@pablozaiden/webapp/server";
import { detectBrowserImageMimeType } from "../utils/workspace-file-images";
import {
  isMeshRelayCapacityExceeded,
  isMeshRelayResponseInterrupted,
  MeshRelayStreamError,
} from "../core/mesh-relay-errors";

const log = createLogger("backend:mesh-harness");
const MAX_PENDING_RESTORED_IMAGE_WARNINGS = 128;
const ACK_CAPACITY_RETRY_DELAYS_MS = [50, 150, 450];
const Capabilities = HarnessConversationStateSchema.shape.capabilities.unwrap();
const Admission = HarnessConversationStateSchema.shape.inputs.unwrap().element.shape.admission;
const Cleanup = HarnessConversationStateSchema.shape.cleanup.unwrap();
const Stop = z.object({ status: z.enum(["stopped", "stopping", "unknown"]), activityId: z.string().min(1) });
const ControlReplyAdmission = z.object({ status: z.enum(["completed", "cancelled"]) }).strict();
const Models = z.array(ModelInfoSchema).max(10_000);
const Session = z.object({
  id: z.string().min(1), binding: HarnessConversationBindingSchema,
  continuity: z.enum(["live", "cold"]).optional(),
  configStale: z.boolean().optional(),
  title: z.string().optional(), createdAt: z.string(), model: z.string().optional(),
  configOptions: z.array(z.object({
    id: z.string(), name: z.string(), description: z.string().optional(), category: z.string().optional(),
    type: z.string(), currentValue: z.string(),
    options: z.array(z.object({ value: z.string(), name: z.string(), description: z.string().optional() })),
  })).optional(),
});
const OBSERVATION_PEER_PROBE_TIMEOUT_MS = 5_000;

interface ControlHandlers {
  connection?: ControlToolConnection;
  workspaceMcp?: BackendConnectionConfig["workspaceMcp"];
  workspaceSecrets?: BackendConnectionConfig["workspaceSecrets"];
}

interface Acknowledgements {
  executionId: string;
  sequence: number;
  pending: Map<number, number>;
  flushing?: Promise<void>;
}

export class MeshHarnessBackend implements Backend {
  readonly name: string;
  readonly harness: HarnessControl;
  private client: MeshCommandExecutorClient | null = null;
  private directory = "";
  private capabilities: HarnessCapabilities;
  private readonly hub = new HarnessEventHub();
  private readonly observers = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  private readonly requests = new Set<AbortController>();
  private readonly controlReplies = new Set<AbortController>();
  private readonly controlReplyWaiters = new Set<() => void>();
  private readonly controlCalls = new Set<string>();
  private readonly controlRequests = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  private controlObserver?: { controller: AbortController; promise: Promise<void> };
  private controlFailure?: Error;
  private releasing = false;
  private readonly interactions = new Map<string, string>();
  private readonly restoredProviderImageWarnings = new Map<string, Set<string>>();
  private readonly sessions = new Map<string, AgentSession>();
  private readonly observationFailures = new Map<string, Error>();
  private readonly deleting = new Set<string>();
  private readonly eventGates = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  private readonly recoveryWaiters = new Map<string, {
    executionId: string; sequence: number; completion: ReturnType<typeof Promise.withResolvers<void>>;
  }>();
  private readonly recoveredInteractions = new Map<string, HarnessEvent[]>();
  private readonly interactionFences = new Map<string, { executionId: string; sequence: number; pending: Set<string> }>();
  private readonly acknowledgements = new Map<string, Acknowledgements>();

  constructor(private readonly options: { adapter: HarnessAdapter; workspaceId: string; executionNodeId: string }) {
    this.name = `${options.adapter}-mesh`;
    this.capabilities = { adapter: options.adapter, experimental: false, steering: "unsupported", activity: "unavailable", stopScopes: [] };
    const owner = this;
    this.harness = {
      get capabilities(): HarnessCapabilities { return owner.capabilities; },
      getActivity: (id, options) => this.activity(id, options?.principalOnly),
      getUsage: async (id: string, options?: { forceRefreshLimits?: boolean }) => {
        if (owner.capabilities.usage !== "tokens") {
          throw new HarnessError("harness_unsupported_feature", "Update the Mesh worker to report native token usage.");
        }
        return HarnessUsageSnapshotSchema.parse(await owner.rpc({
          operation: "usage",
          expandedInventory: true,
          sessionId: id,
          ...(options?.forceRefreshLimits ? { forceRefreshLimits: true } : {}),
        }));
      },
      stopActivity: (id: string, activityId: string) => this.stop(id, activityId),
      steer: (id: string, request: HarnessSteerRequest) => this.inputAdmission({ operation: "steer", sessionId: id, request }),
      reconcileInput: (id: string, request: HarnessInputRecoveryRequest) => this.inputAdmission({ operation: "reconcile", sessionId: id, request }),
      settleOwnedWork: async (id: string): Promise<HarnessCleanupResult> => Cleanup.parse(await this.rpc({
        operation: "settle", sessionId: id, expandedInventory: true,
      })),
    };
  }

  async connect(config: BackendConnectionConfig, signal?: AbortSignal): Promise<void> {
    await this.disconnect();
    this.directory = config.directory;
    const client = new MeshCommandExecutorClient({
      ...this.options, directory: config.directory, provider: config.provider ?? "copilot",
      localUserId: requireExecutionOwnerUserId(), channel: MESH_HARNESS_CHANNEL,
      managedEnvironment: config.managedEnvironment,
      controlTools: config.control !== undefined,
      workspaceMcp: config.workspaceMcp !== undefined,
      workspaceSecrets: config.workspaceSecrets !== undefined,
      continuity: config.continuity,
    });
    this.client = client;
    try {
      await client.openSession(signal);
      client.startSessionRenewal();
      const workspaceSecrets = client.usesWorkspaceSecrets ? config.workspaceSecrets : undefined;
      if (config.control || config.workspaceMcp || workspaceSecrets) {
        await this.observeControl({
          connection: config.control,
          workspaceMcp: config.workspaceMcp,
          workspaceSecrets,
        }, signal);
      }
      this.capabilities = Capabilities.parse(await this.rpc({ operation: "capabilities" }, signal));
      if (client.usesContinuity) this.capabilities = { ...this.capabilities, remoteContinuity: 1 };
      if (this.capabilities.adapter !== this.options.adapter) throw new HarnessError("harness_runtime_unavailable", "The worker returned a different native adapter.");
      if (this.capabilities.clankyControlTools !== true
        || this.capabilities.questionPolicy !== "session"
        || this.capabilities.secretFiles !== 1
        || this.capabilities.history !== "completed"
        || this.capabilities.subagentHistory !== "completed") {
        throw new HarnessError("harness_unsupported_feature", "The native adapter is missing required Mesh v8 capabilities.");
      }
      if (this.controlFailure) throw this.controlFailure;
    } catch (error) {
      await this.disconnect();
      throw error;
    }
  }

  private connection(): ReturnType<MeshCommandExecutorClient["getSessionConnection"]> {
    if (!this.client) throw new HarnessError("harness_transport_closed", "The native Mesh host is disconnected.");
    return this.client.getSessionConnection();
  }

  private async rpc<T>(operation: MeshHarnessOperation, signal?: AbortSignal): Promise<T> {
    if (this.controlFailure) throw this.controlFailure;
    const connection = this.connection();
    const requestId = crypto.randomUUID();
    const pending = operation.operation === "control.result" ? this.controlReplies : this.requests;
    const limit = operation.operation === "control.result" ? MESH_CONTROL_MAX_IN_FLIGHT_REQUESTS : 8;
    if (pending.size >= limit) throw new HarnessError("harness_input_capacity", "The native Mesh request capacity was reached.");
    const controller = new AbortController();
    pending.add(controller);
    const abort = (): void => controller.abort(signal?.reason);
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => controller.abort(), operation.operation === "prompt" && operation.synchronous ? 30 * 60_000 : 60_000);
    try {
      const request = {
        method: "POST", signal: controller.signal,
        headers: {
          "content-type": "application/json",
          "x-clanky-mesh-protocol-version": String(connection.protocolVersion),
          "x-clanky-mesh-session-id": connection.sessionId,
          "x-clanky-mesh-session-token": connection.sessionToken,
          "x-clanky-mesh-request-id": requestId,
        },
        body: JSON.stringify({
          protocolVersion: connection.protocolVersion, sessionId: connection.sessionId, sessionToken: connection.sessionToken, requestId,
          payload: operation,
        }),
      };
      let response: Response;
      for (let attempt = 0; ; attempt++) {
        try {
          response = await requestMeshPeer(connection.route, "api/mesh/internal/harness/rpc", request);
          break;
        } catch (error) {
          const backoff = ACK_CAPACITY_RETRY_DELAYS_MS[attempt];
          if (operation.operation !== "ack" || backoff === undefined || !isMeshRelayCapacityExceeded(error)) throw error;
          // Only the cumulative ACK can be retried without replaying native work.
          await delay(backoff + Math.random() * backoff, undefined, { signal: controller.signal });
        }
      }
      await this.assertResponse(response);
      const body = await readMeshControlResponseJson(response, { signal: controller.signal, maxBytes: null }) as MeshPayloadFields & { protocolVersion: unknown; requestId: unknown };
      if (body.protocolVersion !== connection.protocolVersion || body.requestId !== requestId) throw new HarnessError("harness_request_failed", "The native Mesh response does not match its request.");
      return readMeshPayload(body) as T;
    } catch (error) {
      if (signal?.aborted && (operation.operation === "subagent-history" || operation.operation === "subagent-checkpoints")) throw signal.reason;
      const failure = error instanceof DomainError ? error
        : new HarnessError("harness_transport_closed", "The native Mesh request could not be completed.", { cause: error });
      throw withHarnessDiagnostic(failure, {
        adapter: this.options.adapter, operation: operation.operation, requestId,
        leaseSessionId: connection.sessionId,
        ...("sessionId" in operation ? { conversationId: operation.sessionId } : {}),
      });
    } finally {
      clearTimeout(timer); pending.delete(controller); signal?.removeEventListener("abort", abort);
      if (operation.operation === "control.result") {
        for (const wake of this.controlReplyWaiters) wake();
      }
    }
  }

  private async assertResponse(response: Response): Promise<void> {
    if (response.ok) return;
    const body = await readMeshControlResponseJson(response, { maxBytes: 16_384 }) as { error?: unknown; message?: unknown; diagnostic?: unknown };
    const error = typeof body.error === "string" ? body.error : "harness_request_failed";
    const message = typeof body.message === "string" && body.message.length <= 2_000
      ? body.message
      : "The native Mesh host rejected the request.";
    const diagnostic = readHarnessDiagnostic(body);
    throw new DomainError(error, message, { details: { status: response.status, ...(diagnostic ? { diagnostic } : {}) } });
  }

  async createSession(options: CreateSessionOptions): Promise<AgentSession> {
    if (!options.ownership) throw new HarnessError("harness_session_not_owned", "Native Mesh sessions require Clanky ownership.");
    this.requireQuestionPolicy(options.ownership.questionPolicy);
    this.requireCustomInstructions(options.customInstructions);
    const { customInstructions, isolateInstructions, ...rest } = options;
    const session = Session.parse(await this.rpc({
      operation: "create",
      options: {
        ...rest,
        ownership: options.ownership,
        ...(customInstructions ? { customInstructions } : {}),
        ...(isolateInstructions ? { isolateInstructions: true } : {}),
      },
    }));
    return await this.adopt(session);
  }
  async forkSession(sourceSessionId: string, options: ForkSessionOptions): Promise<AgentSession> {
    this.requireSessionFork();
    if (!options.ownership) throw new HarnessError("harness_session_not_owned", "Native Mesh sessions require Clanky ownership.");
    this.requireQuestionPolicy(options.ownership.questionPolicy);
    this.requireCustomInstructions(options.customInstructions);
    const { customInstructions, isolateInstructions, ...rest } = options;
    const session = Session.parse(await this.rpc({
      operation: "fork",
      sourceSessionId,
      options: {
        ...rest,
        ownership: options.ownership,
        ...(customInstructions ? { customInstructions } : {}),
        ...(isolateInstructions ? { isolateInstructions: true } : {}),
      },
    }));
    return await this.adopt(session);
  }
  async resumeSession(binding: HarnessConversationBinding, options?: ResumeSessionOptions): Promise<AgentSession> {
    this.requireQuestionPolicy(binding.questionPolicy);
    this.requireCustomInstructions(options?.customInstructions);
    const session = Session.parse(await this.rpc({
      operation: "resume",
      binding,
      ...(options?.customInstructions ? { customInstructions: options.customInstructions } : {}),
      ...(options?.isolateInstructions ? { isolateInstructions: true } : {}),
    }));
    requireMatchingHarnessBinding(JSON.stringify(session.binding), binding);
    return await this.adopt(session);
  }

  private requireQuestionPolicy(policy: HarnessConversationBinding["questionPolicy"]): void {
    if (policy && this.capabilities.questionPolicy !== "session") {
      throw new HarnessError("harness_unsupported_feature", "Update the Mesh worker to support interactive and unattended conversation question policies.");
    }
  }

  private requireCustomInstructions(customInstructions: string | undefined): void {
    if (customInstructions && this.capabilities.customInstructions !== 1) {
      throw new HarnessError("harness_unsupported_feature", "Update the Mesh worker to support custom agent instructions.");
    }
  }

  private requireSessionFork(): void {
    if (this.capabilities.sessionFork !== 1) {
      throw new HarnessError("harness_unsupported_feature", "Update the Mesh worker to support Side chat session forking.");
    }
  }

  async readSessionHistory(id: string, cursor?: string): Promise<HarnessSessionHistory> {
    if (!this.sessions.has(id)) throw new HarnessError("harness_session_not_owned", "The conversation is not owned by this native Mesh proxy.");
    if (this.capabilities.history !== "completed") {
      throw new HarnessError("harness_unsupported_feature", "Update the Mesh worker to support completed native history recovery.");
    }
    const result = await this.rpc({ operation: "history", sessionId: id, cursor });
    const parsed = MeshHarnessSessionHistorySchema.safeParse(result);
    if (!parsed.success) throw new HarnessError("harness_event_gap", "The native Mesh history is incomplete or invalid.", { cause: parsed.error });
    return parsed.data;
  }

  async readSubagentHistory(id: string, activityId: string, cursor?: string, signal?: AbortSignal) {
    if (!this.sessions.has(id)) throw new HarnessError("harness_session_not_owned", "The conversation is not owned by this native Mesh proxy.");
    if (this.capabilities.subagentHistory !== "completed") {
      throw new HarnessError("harness_unsupported_feature", "Update the Mesh worker to recover subagent transcripts.");
    }
    return MeshHarnessSubagentHistorySchema.parse(await this.rpc({
      operation: "subagent-history", sessionId: id, activityId, cursor,
      checkpoint: this.capabilities.subagentCheckpoints === 1 ? true : undefined,
    }, signal));
  }

  async unchangedSubagents(id: string, entries: SubagentCheckpoint[], signal?: AbortSignal) {
    if (!this.sessions.has(id)) throw new HarnessError("harness_session_not_owned", "The conversation is not owned by this native Mesh proxy.");
    return z.array(z.string()).max(entries.length).parse(await this.rpc({
      operation: "subagent-checkpoints", sessionId: id, entries,
    }, signal));
  }

  private async adopt(session: AgentSession): Promise<AgentSession> {
    this.sessions.set(session.id, session);
    if (this.observers.has(session.id)) return session;
    const usesContinuity = this.capabilities.remoteContinuity === 1;
    if (usesContinuity) {
      this.eventGates.set(session.id, Promise.withResolvers<void>());
    }
    const interactionsPromise = usesContinuity
      ? this.rpc({ operation: "interactions", sessionId: session.id })
      : Promise.resolve(undefined);
    const controller = new AbortController();
    let ready!: () => void;
    let reject!: (error: unknown) => void;
    const admitted = new Promise<void>((resolve, fail) => { ready = resolve; reject = fail; });
    const timer = setTimeout(() => {
      controller.abort();
      reject(new HarnessError("harness_transport_closed", "Native Mesh observation did not become ready before its deadline."));
    }, 15_000);
    const promise = this.observe(session.id, controller.signal, ready).catch((error: unknown) => {
      reject(error);
      if (!controller.signal.aborted && !this.deleting.has(session.id)) {
        this.observationFailed(error);
      }
    });
    this.observers.set(session.id, { controller, promise });
    try {
      const [rawSnapshot] = await Promise.all([interactionsPromise, admitted]);
      if (usesContinuity) {
        const snapshot = MeshHarnessInteractionSnapshotSchema.parse(rawSnapshot);
        this.acknowledgements.set(session.id, {
          executionId: snapshot.executionId, sequence: snapshot.acknowledgedSequence, pending: new Map(),
        });
        session.pendingInteractions = { questions: [], permissions: [], resolvedQuestions: snapshot.resolvedQuestions };
        for (const event of snapshot.pending) {
          if (event.type !== "question.asked" && event.type !== "permission.asked") {
            throw new HarnessError("harness_event_gap", "The remote pending interaction snapshot is invalid.");
          }
          this.interactions.set(event.requestId, session.id);
          session.pendingInteractions[event.type === "question.asked" ? "questions" : "permissions"].push(event.requestId);
        }
        this.interactionFences.set(session.id, {
          executionId: snapshot.executionId, sequence: snapshot.sequence,
          pending: new Set([...session.pendingInteractions.questions, ...session.pendingInteractions.permissions]),
        });
        this.recoveredInteractions.set(session.id, snapshot.pending);
      }
    } catch (error) {
      await this.disconnect();
      throw error;
    } finally {
      clearTimeout(timer);
    }
    return session;
  }

  private async observeControl(
    handlers: ControlHandlers,
    signal?: AbortSignal,
  ): Promise<void> {
    const controller = new AbortController();
    const admitted = Promise.withResolvers<void>();
    const abort = (): void => controller.abort(signal?.reason);
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => {
      admitted.reject(new HarnessError("harness_transport_closed", "The execution control channel did not become ready before its deadline."));
      controller.abort();
    }, 15_000);
    const promise = this.observe(undefined, controller.signal, admitted.resolve,
      (event) => this.controlEvent(handlers, controller.signal, event)).catch((error: unknown) => {
      admitted.reject(error);
      if (!controller.signal.aborted) this.observationFailed(error);
    });
    this.controlObserver = { controller, promise };
    try { await admitted.promise; }
    finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); }
  }

  private controlEvent(
    handlers: ControlHandlers,
    signal: AbortSignal,
    event: MeshHarnessControlEvent,
  ): void {
    if (event.type === "cancel") {
      this.controlCalls.delete(event.requestId);
      this.controlRequests.get(event.requestId)?.controller.abort();
      return;
    }
    if (this.controlRequests.has(event.requestId)) {
      throw createHarnessObservationError("control_request_duplicate");
    }
    if (this.controlCalls.size >= MESH_CONTROL_MAX_IN_FLIGHT_REQUESTS) {
      throw createHarnessObservationError("control_capacity_exceeded", {
        pendingOperations: this.controlCalls.size, limitOperations: MESH_CONTROL_MAX_IN_FLIGHT_REQUESTS,
      });
    }
    const controller = new AbortController();
    const requestSignal = AbortSignal.any([signal, controller.signal]);
    this.controlCalls.add(event.requestId);
    const promise = (async (): Promise<void> => {
      let reply: ControlToolReply;
      try {
        if (this.client?.usesContinuity) {
          if (event.dispatched) {
            throw new DomainError("control_outcome_unknown", "The controller restarted before an authoritative result was retained.");
          }
          await this.rpc({ operation: "control.dispatch", controlRequestId: event.requestId }, requestSignal);
        }
        if (event.request.operation === "mcp.targets") {
          if (!handlers.workspaceMcp) {
            throw new DomainError("control_scope_required", "This execution lease has no workspace MCP scope.");
          }
          const { targets, stdioTargets } = await workspaceMcpService.getRuntimeTargetsForWorkspace(
            handlers.workspaceMcp.workspaceId,
            handlers.workspaceMcp.ownerUserId,
          );
          reply = { ok: true, result: { targets, stdioTargets } };
        } else if (event.request.operation === "mcp.refresh") {
          if (!handlers.workspaceMcp) {
            throw new DomainError("control_scope_required", "This execution lease has no workspace MCP scope.");
          }
          const refreshed = await workspaceMcpService.refreshProxyTarget({
            workspaceId: handlers.workspaceMcp.workspaceId,
            ownerUserId: handlers.workspaceMcp.ownerUserId,
            serverId: event.request.serverId,
            expectedTokenVersion: event.request.expectedTokenVersion,
            forceRefresh: event.request.forceRefresh,
          });
          reply = { ok: true, result: refreshed };
        } else if (event.request.operation === "secrets.list") {
          if (!handlers.workspaceSecrets) {
            throw new DomainError("control_scope_required", "This execution lease has no workspace secret scope.");
          }
          const secrets = await handlers.workspaceSecrets.listNames(requestSignal);
          reply = { ok: true, result: { secrets } };
        } else if (event.request.operation === "secrets.resolve") {
          if (!handlers.workspaceSecrets) {
            throw new DomainError("control_scope_required", "This execution lease has no workspace secret scope.");
          }
          const secret = await handlers.workspaceSecrets.resolve(event.request.name, requestSignal);
          reply = { ok: true, result: { secret } };
        } else {
          if (!handlers.connection) {
            throw new DomainError("control_scope_required", "This execution lease has no control tools.");
          }
          reply = { ok: true, result: await requestControlTool(handlers.connection, event.request, requestSignal, this.options.executionNodeId) };
        }
      } catch (error) {
        reply = controlToolTransportFailure(error);
      }
      while (this.controlReplies.size >= MESH_CONTROL_MAX_IN_FLIGHT_REQUESTS && !requestSignal.aborted) {
        const available = Promise.withResolvers<void>();
        const wake = (): void => available.resolve();
        this.controlReplyWaiters.add(wake);
        requestSignal.addEventListener("abort", wake, { once: true });
        try { await available.promise; }
        finally {
          this.controlReplyWaiters.delete(wake);
          requestSignal.removeEventListener("abort", wake);
        }
      }
      if (requestSignal.aborted) return;
      // The worker can issue its next call before this RPC is acknowledged.
      this.controlCalls.delete(event.requestId);
      ControlReplyAdmission.parse(await this.rpc({
        operation: "control.result", controlRequestId: event.requestId, reply,
      }, signal));
    })().catch((error: unknown) => {
      if (!requestSignal.aborted) this.observationFailed(error);
    }).finally(() => {
      this.controlCalls.delete(event.requestId);
      this.controlRequests.delete(event.requestId);
    });
    this.controlRequests.set(event.requestId, { controller, promise });
  }

  private observationFailed(error: unknown): void {
    if (this.releasing || this.controlFailure) return;
    const failure = error instanceof Error ? error : new HarnessError("harness_event_gap", "Native observation was lost.");
    this.controlFailure = failure;
    for (const recovery of this.recoveryWaiters.values()) recovery.completion.reject(failure);
    log[failure instanceof DomainError && failure.code === "harness_transport_closed" ? "warn" : "error"]("Native Mesh execution observation failed", {
      adapter: this.options.adapter,
      workspaceId: this.options.workspaceId,
      executionNodeId: this.options.executionNodeId,
      ...getHarnessObservationDetails(failure),
    });
    for (const id of this.sessions.keys()) {
      this.observationFailures.set(id, failure);
      this.hub.failSession(id, failure);
    }
    for (const pending of this.requests) pending.abort();
    for (const pending of this.controlReplies) pending.abort();
    for (const request of this.controlRequests.values()) request.controller.abort();
    for (const observer of this.observers.values()) observer.controller.abort();
    this.controlObserver?.controller.abort();
    // Never replay an input or tool call after observation loss.
    void this.client?.releaseSession().catch((releaseError: unknown) => {
      log.warn("Native Mesh lease release was not acknowledged; the lease will expire", {
        ...getHarnessObservationDetails(releaseError),
      });
    });
  }

  private async observe(
    id: string | undefined, signal: AbortSignal, ready: () => void,
    control?: (event: MeshHarnessControlEvent) => void,
  ): Promise<void> {
    const connection = this.connection();
    const requestId = crypto.randomUUID();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const decoder = new TextDecoder();
    let frameParts: string[] = [];
    let frameBytes = 0;
    let sequence = 0;
    try {
      const response = await requestMeshPeer(connection.route, "api/mesh/internal/harness/events", {
        method: "POST", signal, headers: {
          "content-type": "application/json", "x-clanky-mesh-protocol-version": String(connection.protocolVersion), "x-clanky-mesh-session-id": connection.sessionId, "x-clanky-mesh-request-id": requestId,
        }, body: JSON.stringify({
          protocolVersion: connection.protocolVersion, sessionId: connection.sessionId, sessionToken: connection.sessionToken, requestId,
          ...(id === undefined ? { channel: "control" } : { conversationId: id }),
        }),
      }).catch(async (error: unknown) => { throw await this.observationTransportError(error, connection.route, signal); });
      await this.assertResponse(response);
      if (!response.body) throw createHarnessObservationError("event_frame_invalid");
      reader = response.body.getReader();
      while (true) {
        const chunk = await reader.read().catch(async (error: unknown) => { throw await this.observationTransportError(error, connection.route, signal); });
        if (chunk.done) {
          const tail = decoder.decode();
          if (tail) {
            frameParts.push(tail);
            frameBytes += Buffer.byteLength(tail);
          }
          if (frameParts.some((part) => part.trim())) throw createHarnessObservationError("event_frame_incomplete", { sequence, frameBytes });
          throw new HarnessError("harness_transport_closed", "The native event stream ended.");
        }
        const text = decoder.decode(chunk.value, { stream: true });
        let start = 0;
        let newline = text.indexOf("\n");
        while (newline >= 0) {
          frameParts.push(text.slice(start, newline));
          const frameText = frameParts.join("");
          frameParts = [];
          frameBytes = 0;
          start = newline + 1;
          newline = text.indexOf("\n", start);
          if (!frameText.trim()) {
            continue;
          }
          let frame: MeshPayloadFields & { protocolVersion: unknown; sequence: unknown };
          try {
            frame = JSON.parse(frameText) as typeof frame;
          } catch (error) {
            throw createHarnessObservationError("event_frame_invalid", { sequence }, error);
          }
          if (!frame || typeof frame !== "object" || Array.isArray(frame)) {
            throw createHarnessObservationError("event_frame_invalid", { sequence });
          }
          if (frame.protocolVersion !== connection.protocolVersion) throw createHarnessObservationError("event_frame_invalid", { sequence });
          if (frame.sequence !== sequence) throw createHarnessObservationError("event_sequence_gap", {
            expectedSequence: sequence,
            ...(typeof frame.sequence === "number" && Number.isSafeInteger(frame.sequence) && frame.sequence >= 0
              ? { actualSequence: frame.sequence } : {}),
          });
          sequence++;
          const payload = readMeshPayload(frame);
          if (!payload || typeof payload !== "object" || Array.isArray(payload) || !("type" in payload)) {
            throw createHarnessObservationError("event_frame_invalid", { sequence: sequence - 1 });
          }
          if (id === undefined && sequence === 1 && payload.type !== "ready") {
            throw createHarnessObservationError("event_frame_invalid", { sequence: sequence - 1 });
          }
          if (payload.type === "ready" && sequence === 1) {
            ready();
            if (id !== undefined) {
              const gate = this.eventGates.get(id);
              if (gate) {
                let abort!: () => void;
                try {
                  await Promise.race([
                    gate.promise,
                    new Promise<never>((_resolve, reject) => {
                      abort = () => reject(signal.reason);
                      if (signal.aborted) abort();
                      else signal.addEventListener("abort", abort, { once: true });
                    }),
                  ]);
                } finally { signal.removeEventListener("abort", abort); }
              }
            }
          }
          else if (payload.type === "heartbeat") { /* Lease-owned keepalive, not a retained event. */ }
          else if (payload.type === "control" && id === undefined && control) {
            const parsed = MeshHarnessControlEventSchema.safeParse("event" in payload ? payload.event : undefined);
            if (!parsed.success) throw createHarnessObservationError("event_schema_invalid", { sequence: sequence - 1 }, parsed.error);
            control(parsed.data);
          } else if (payload.type === "event" && id !== undefined) {
            const parsed = MeshHarnessEventSchema.safeParse("event" in payload ? payload.event : undefined);
            if (!parsed.success) throw createHarnessObservationError("event_schema_invalid", { sequence: sequence - 1 }, parsed.error);
            let event = parsed.data;
            if (event.delivery && !this.client?.usesContinuity) throw createHarnessObservationError("event_schema_invalid");
            if (event.type === "error" && event.scope.kind === "principal"
              && (event.code === "harness_event_gap" || event.code === "harness_transport_closed")) {
              const failure = getHarnessObservationFailure(new HarnessError(event.code, event.message, {
                details: readHarnessObservationDetails(event.details),
              }));
              throw new HarnessError(failure.code, failure.message, { details: failure.details });
            }
            if (event.type === "message.complete" && event.providerImageFile) {
              const { providerImageFile, ...message } = event;
              if (event.attachments?.length) {
                event = message;
              } else {
                const attachment = await this.restoreProviderImageAttachment(providerImageFile, signal);
                if (attachment) {
                  event = { ...message, attachments: [attachment] };
                  const pending = this.restoredProviderImageWarnings.get(id) ?? new Set<string>();
                  if (pending.size < MAX_PENDING_RESTORED_IMAGE_WARNINGS) {
                    pending.add(attachment.id);
                    this.restoredProviderImageWarnings.set(id, pending);
                  }
                } else {
                  event = message;
                  if (message.content.length === 0) {
                    await this.acknowledgeIgnoredEvent(id, event);
                    continue;
                  }
                }
              }
            }
            if (event.type === "request.error" && event.code === "mesh_image_omitted") {
              const attachmentId = event.details?.["attachmentId"];
              const pending = this.restoredProviderImageWarnings.get(id);
              if (typeof attachmentId === "string" && pending?.delete(attachmentId)) {
                if (pending.size === 0) this.restoredProviderImageWarnings.delete(id);
                await this.acknowledgeIgnoredEvent(id, event);
                continue;
              }
            }
            const fence = this.interactionFences.get(id);
            if (fence && event.delivery?.executionId === fence.executionId) {
              if (event.delivery.sequence > fence.sequence) this.interactionFences.delete(id);
              else if ((event.type === "permission.asked" || event.type === "question.asked") && !fence.pending.has(event.requestId)) {
                await this.acknowledgeIgnoredEvent(id, event);
                continue;
              }
            }
            if (event.type === "permission.asked" || event.type === "question.asked") {
              if (this.interactions.size >= 512) throw createHarnessObservationError("interaction_capacity_exceeded", {
                pendingOperations: this.interactions.size, limitOperations: 512,
              });
              this.interactions.set(event.requestId, id);
            }
            if (event.type === "question.resolved" && this.interactions.get(event.requestId) === id) {
              this.interactions.delete(event.requestId);
            }
            this.hub.publish(id, event);
          } else throw createHarnessObservationError("event_frame_invalid", { sequence: sequence - 1 });
        }
        if (start < text.length) {
          const remaining = text.slice(start);
          frameParts.push(remaining);
          frameBytes += Buffer.byteLength(remaining);
        }
      }
    } catch (error) {
      if (signal.aborted) throw error;
      const safe = getHarnessObservationFailure(error);
      const failure = error instanceof DomainError
        && error.code !== "harness_event_gap" && error.code !== "harness_transport_closed" ? error
        : new HarnessError(safe.code, safe.message, { details: safe.details, cause: error });
      log[failure.code === "harness_transport_closed" ? "warn" : "error"]("Native Mesh event stream failed", {
        adapter: this.options.adapter,
        workspaceId: this.options.workspaceId,
        executionNodeId: this.options.executionNodeId,
        leaseSessionId: connection.sessionId,
        requestId,
        conversationId: id,
        channel: id === undefined ? "control" : "conversation",
        lastSequence: sequence - 1,
        code: failure.code,
        ...getHarnessObservationDetails(failure),
      });
      throw failure;
    } finally {
      if (reader) {
        try {
          await reader.cancel();
        } catch (error) {
          log.warn("Unable to cancel the closed native Mesh event reader", {
            requestId, leaseSessionId: connection.sessionId,
            ...getHarnessObservationDetails(error),
          });
        } finally {
          reader.releaseLock();
        }
      }
    }
  }

  private async observationTransportError(error: unknown, route: MeshPeerRoute, signal: AbortSignal): Promise<Error> {
    const disconnected = error instanceof DomainError && [
      "mesh_relay_disconnected", "mesh_relay_unavailable",
    ].includes(error.code) || error instanceof MeshRelayStreamError && (
      ["mesh_relay_disconnected", "mesh_relay_stream_unavailable"].includes(error.code)
      || isMeshRelayCapacityExceeded(error)
      || error.code !== "mesh_relay_dispatch_failed" && isMeshRelayResponseInterrupted(error)
    );
    if (disconnected || route.kind === "direct" && error instanceof TypeError
      && !signal.aborted && await this.isObservationPeerUnavailable(route, signal)) {
      return new HarnessError("harness_transport_closed", "The native Mesh event connection was lost.", { cause: error });
    }
    // HTTP read failures can also be worker integrity failures; neither an
    // unclassified exception nor status 503 alone establishes transport loss.
    return error instanceof Error
      ? error
      : new HarnessError("harness_event_gap", "Native Mesh observation failed.", { cause: error });
  }

  private async isObservationPeerUnavailable(route: MeshPeerRoute, signal: AbortSignal): Promise<boolean> {
    let response: Response;
    try {
      response = await requestMeshPeer(route, "api/health", {
        signal: AbortSignal.any([signal, AbortSignal.timeout(OBSERVATION_PEER_PROBE_TIMEOUT_MS)]),
      });
    } catch (error) {
      if (signal.aborted) return false;
      if (error instanceof DOMException && error.name === "TimeoutError") return true;
      if (error instanceof TypeError && "code" in error && [
        "ConnectionRefused", "ConnectionClosed", "ECONNREFUSED", "ECONNRESET",
        "ETIMEDOUT", "ENOTFOUND", "ENETUNREACH", "EHOSTUNREACH",
      ].includes(String(error.code))) return true;
      if (route.kind === "direct" && route.tlsTrust === "pinned" && error instanceof TypeError && "code" in error
        && ["DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"].includes(String(error.code))) return true;
      log.warn("Unable to establish native Mesh peer reachability", getHarnessObservationDetails(error));
      return false;
    }
    try {
      await response.body?.cancel();
    } catch (error) {
      log.warn("Unable to cancel the native Mesh health response", { error: String(error) });
    }
    // Any HTTP response proves reachability, not that observation was valid.
    return false;
  }

  private async restoreProviderImageAttachment(
    reference: ProviderImageFileReference,
    signal: AbortSignal,
  ): Promise<InlineMessageAttachment | null> {
    const expected = reference.attachment;
    const client = this.client;
    if (
      !client
      || expected.size <= 0
      || !(MESSAGE_IMAGE_ALLOWED_MIME_TYPES as readonly string[]).includes(expected.mimeType)
    ) {
      return null;
    }

    try {
      const metadata = await client.getFileMetadata(reference.path, { signal });
      if (metadata?.kind !== "file" || metadata.size !== expected.size) return null;
      const stream = await client.streamFile(reference.path, signal);
      if (!stream) return null;

      const reader = stream.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      let streamEnded = false;
      try {
        for (;;) {
          const result = await reader.read();
          if (result.done) {
            streamEnded = true;
            break;
          }
          size += result.value.byteLength;
          if (size > expected.size) return null;
          chunks.push(result.value);
        }
      } finally {
        if (!streamEnded) await reader.cancel();
        reader.releaseLock();
      }
      if (size !== expected.size) return null;

      const bytes = Buffer.concat(chunks, size);
      const mimeType = detectBrowserImageMimeType(bytes);
      if (mimeType !== expected.mimeType) return null;
      return {
        id: expected.id,
        filename: expected.filename,
        mimeType: expected.mimeType,
        size: expected.size,
        data: bytes.toString("base64"),
      };
    } catch (error) {
      if (signal.aborted) throw error;
      log.warn("Could not restore a provider-generated Mesh image", {
        adapter: this.options.adapter,
        code: error instanceof DomainError ? error.code : "mesh_execution_unreachable",
      });
      return null;
    }
  }

  private async activity(id: string, principalOnly?: boolean): Promise<HarnessActivitySnapshot> {
    const failure = this.observationFailures.get(id);
    if (failure) return {
      observation: "unavailable",
      reason: failure instanceof DomainError && failure.code === "harness_transport_closed" ? "disconnected" : "gap",
    };
    if (!this.isConnected()) return { observation: "unavailable", reason: "disconnected" };
    return HarnessConversationStateSchema.shape.activity.unwrap().parse(await this.rpc({
      operation: "activity", sessionId: id, expandedInventory: true, principalOnly: principalOnly || undefined,
    }));
  }
  private async stop(id: string, activityId: string): Promise<HarnessActivityStopResult> {
    const result = Stop.parse(await this.rpc({ operation: "stop", sessionId: id, activityId }));
    if (result.activityId !== activityId) throw new HarnessError("harness_activity_not_owned", "The worker returned a different activity.");
    return result;
  }
  private async inputAdmission(operation: Extract<MeshHarnessOperation, { operation: "steer" | "reconcile" }>): Promise<HarnessInputAdmission> {
    const inputId = operation.request.inputId;
    try {
      const result = Admission.safeParse(await this.rpc(operation));
      if (!result.success || result.data.inputId !== inputId) {
        log.warn("Native Mesh input receipt is unavailable", { operation: operation.operation, code: "harness_input_unresolved" });
        return { status: "unknown", inputId };
      }
      return result.data;
    }
    catch (error) {
      if (error instanceof DomainError && (
        ["harness_transport_closed", "harness_request_failed", "mesh_execution_unreachable", "mesh_execution_session_invalid", "mesh_execution_context_changed"].includes(error.code)
        || (typeof error.details?.["status"] === "number" && error.details["status"] >= 500)
      )) {
        return { status: "unknown", inputId };
      }
      throw error;
    }
  }
  async sendPrompt(id: string, prompt: PromptInput): Promise<AgentResponse> { return await this.rpc({ operation: "prompt", sessionId: id, prompt, synchronous: true }); }
  async sendPromptAsync(id: string, prompt: PromptInput): Promise<void> { await this.rpc({ operation: "prompt", sessionId: id, prompt }); }
  async abortSession(id: string): Promise<void> { await this.rpc({ operation: "abort", sessionId: id }); }
  async subscribeToEvents(id: string): Promise<EventStream<HarnessEvent>> {
    const failure = this.observationFailures.get(id);
    if (failure) throw failure;
    if (!this.sessions.has(id)) throw new HarnessError("harness_event_gap", "Refresh or resume the owned conversation before observing it.");
    return this.hub.subscribe(id);
  }

  isObservationRecovering(id: string): boolean {
    return this.eventGates.has(id) || this.recoveryWaiters.has(id);
  }

  async startObservation(id: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const fence = this.interactionFences.get(id);
    const acknowledged = this.acknowledgements.get(id);
    if (fence && (!acknowledged || acknowledged.executionId !== fence.executionId)) {
      throw new HarnessError("harness_event_gap", "The remote recovery cursor does not match its execution.");
    }
    const recovery = this.recoveryWaiters.get(id) ?? (fence && acknowledged && acknowledged.sequence < fence.sequence
      ? { executionId: fence.executionId, sequence: fence.sequence, completion: Promise.withResolvers<void>() }
      : undefined);
    if (recovery) this.recoveryWaiters.set(id, recovery);
    const abort = (): void => recovery?.completion.reject(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      for (const event of this.recoveredInteractions.get(id) ?? []) this.hub.publish(id, event);
      this.recoveredInteractions.delete(id);
      this.eventGates.get(id)?.resolve();
      this.eventGates.delete(id);
      await recovery?.completion.promise;
    } finally {
      signal?.removeEventListener("abort", abort);
      if (this.recoveryWaiters.get(id) === recovery) this.recoveryWaiters.delete(id);
    }
  }

  async releaseRemoteExecution(signal?: AbortSignal): Promise<void> {
    if (this.capabilities.remoteContinuity !== 1) throw new HarnessError("harness_unsupported_feature", "Retained remote execution was not negotiated.");
    this.releasing = true;
    await this.rpc({ operation: "release" }, signal);
  }

  async acknowledgeEvent(id: string, event: HarnessEvent, consumer: "conversation" | "activity"): Promise<void> {
    if (!event.delivery) return;
    const failure = this.observationFailures.get(id);
    if (failure) throw failure;
    const state = this.acknowledgements.get(id);
    if (!state || state.executionId !== event.delivery.executionId) throw new HarnessError("harness_event_gap", "The remote execution event identity changed.");
    if (event.delivery.sequence <= state.sequence) return;
    state.pending.set(event.delivery.sequence, (state.pending.get(event.delivery.sequence) ?? 0)
      | (consumer === "conversation" ? 1 : 2));
    this.flushAcknowledgements(id, state);
  }

  private flushAcknowledgements(id: string, state: Acknowledgements): void {
    if (state.flushing) return;
    const required = this.capabilities.activity === "unavailable" ? 1 : 3;
    // Consumers record persistence without waiting for the cumulative network ACK.
    state.flushing = Promise.resolve().then(async () => {
      while (this.client && !this.controlFailure && this.acknowledgements.get(id) === state) {
        let acknowledged = state.sequence;
        while (((state.pending.get(acknowledged + 1) ?? 0) & required) === required) acknowledged++;
        if (acknowledged === state.sequence) return;
        await this.rpc({ operation: "ack", sessionId: id, executionId: state.executionId, sequence: acknowledged });
        for (let cursor = state.sequence + 1; cursor <= acknowledged; cursor++) state.pending.delete(cursor);
        state.sequence = acknowledged;
        const recovery = this.recoveryWaiters.get(id);
        if (recovery?.executionId === state.executionId && state.sequence >= recovery.sequence) {
          recovery.completion.resolve();
        }
      }
    }).catch((error: unknown) => {
      if (this.client && this.acknowledgements.get(id) === state) this.observationFailed(error);
    }).finally(() => {
      state.flushing = undefined;
      if (this.client && !this.controlFailure && this.acknowledgements.get(id) === state
        && ((state.pending.get(state.sequence + 1) ?? 0) & required) === required) {
        this.flushAcknowledgements(id, state);
      }
    });
  }

  private async acknowledgeIgnoredEvent(id: string, event: HarnessEvent): Promise<void> {
    await this.acknowledgeEvent(id, event, "conversation");
    await this.acknowledgeEvent(id, event, "activity");
  }

  async replyToPermission(requestId: string, response: string): Promise<void> {
    await this.rpc({ operation: "permission", sessionId: this.interaction(requestId), requestId, response }); this.interactions.delete(requestId);
  }
  async replyToQuestion(requestId: string, answers: string[][]): Promise<void> {
    await this.rpc({ operation: "question", sessionId: this.interaction(requestId), requestId, answers }); this.interactions.delete(requestId);
  }
  async replyToSecret(requestId: string, value: string | null): Promise<void> {
    if (this.capabilities.secretFiles !== 1) {
      throw new HarnessError("harness_unsupported_feature", "Update the Mesh worker to support private secret files.");
    }
    await this.rpc({ operation: "secret.reply", sessionId: this.interaction(requestId), requestId, value });
    this.interactions.delete(requestId);
  }
  private interaction(id: string): string {
    const session = this.interactions.get(id);
    if (!session) throw new HarnessError("harness_session_not_owned", "The interaction is not owned by this proxy.");
    return session;
  }
  async setConfigOption(id: string, configId: string, value: string): Promise<ConfigOption[]> { return Session.shape.configOptions.unwrap().parse(await this.rpc({ operation: "config", sessionId: id, configId, value })); }
  async setSessionModel(id: string, modelId: string): Promise<void> { await this.rpc({ operation: "model", sessionId: id, modelId }); }
  async getSession(id: string): Promise<AgentSession | null> { return Session.nullable().parse(await this.rpc({ operation: "get", sessionId: id })); }
  async deleteSession(id: string): Promise<void> {
    this.deleting.add(id);
    try { await this.rpc({ operation: "delete", sessionId: id }); }
    catch (error) { this.deleting.delete(id); throw error; }
    this.observers.get(id)?.controller.abort(); await this.observers.get(id)?.promise;
    this.observers.delete(id); this.sessions.delete(id); this.observationFailures.delete(id); this.deleting.delete(id); this.hub.closeSession(id);
    this.restoredProviderImageWarnings.delete(id);
  }
  async getModels(directory: string): Promise<ModelInfo[]> { return Models.parse(await this.rpc({ operation: "models", directory })); }
  async getModelVariants(directory: string, modelId: string): Promise<string[]> { return z.array(z.string()).max(1000).parse(await this.rpc({ operation: "variants", directory, modelId })); }
  async getSubscriptionLimits(directory: string): Promise<SubscriptionLimitsSnapshot | null> {
    if (this.capabilities.subscriptionLimits !== 1) {
      throw new HarnessError("harness_unsupported_feature", "Update the Mesh worker to check subscription limits without a session.");
    }
    return SubscriptionLimitsSnapshotSchema.nullable().parse(await this.rpc({ operation: "subscription-limits", directory }));
  }
  isConnected(): boolean { try { this.connection(); return !this.controlFailure && this.observationFailures.size === 0; } catch { return false; } }
  abortAllSubscriptions(reason?: Error): void {
    if (reason) this.observationFailed(reason);
    for (const recovery of this.recoveryWaiters.values()) {
      recovery.completion.reject(reason ?? new HarnessError("harness_transport_closed", "Native observation was closed during recovery."));
    }
    this.hub.closeAll(reason);
  }
  getDirectory(): string { return this.directory; }
  async disconnect(): Promise<void> {
    const client = this.client;
    this.client = null;
    this.abortAllSubscriptions();
    for (const controller of this.requests) controller.abort();
    for (const controller of this.controlReplies) controller.abort();
    for (const request of this.controlRequests.values()) request.controller.abort();
    this.controlObserver?.controller.abort();
    for (const observer of this.observers.values()) observer.controller.abort();
    await Promise.all([
      ...[...this.observers.values()].map((observer) => observer.promise),
      ...[...this.controlRequests.values()].map((request) => request.promise),
      ...[...this.acknowledgements.values()].flatMap((state) => state.flushing ? [state.flushing] : []),
      ...(this.controlObserver ? [this.controlObserver.promise] : []),
    ]);
    this.controlObserver = undefined;
    this.controlFailure = undefined;
    this.controlRequests.clear();
    this.controlCalls.clear();
    this.controlReplyWaiters.clear();
    this.observers.clear(); this.sessions.clear(); this.interactions.clear(); this.restoredProviderImageWarnings.clear(); this.observationFailures.clear(); this.deleting.clear();
    for (const gate of this.eventGates.values()) gate.resolve();
    this.eventGates.clear();
    this.recoveredInteractions.clear();
    this.interactionFences.clear();
    this.acknowledgements.clear();
    await client?.releaseSession();
    this.releasing = false;
  }
}

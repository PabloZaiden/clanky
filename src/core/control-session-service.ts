import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { createLogger } from "@pablozaiden/webapp/server";
import type { ClankyControlContext, ControlUiAction } from "@/shared/clanky-control";
import type { ControlRequestSnapshot, ControlRequestSummary } from "@/contracts/schemas/control";
import { requireCurrentUserId, runWithExecutionOwner } from "../context/user-context";
import { DomainError, isDomainError } from "../domain/domain-error";
import { isReadRecord } from "../client-sdk/collaboration/resource-read";
import { ControlActions, type ControlInteractionOutcome } from "./control-actions";
import type { ControlGrant, ControlOperationAuthority } from "./control-authority";
import type { ClankyOperationService, PreparedOperation } from "./clanky-operation-service";
import { controlRequestPrivate } from "./control-request-privacy";
import { preferencesManager } from "./preferences-manager";
import { controlToolDefinitions, controlToolSchemas, formatToolValidationError, isControlToolName } from "./control-tool-contracts";
import { controlUiToolDefinitions, isControlUiToolName } from "./control-ui-tools";
import { executeControlTool } from "./control-tools";
import { callAutomationTool, recordHomeDispatchMutation } from "./automation-agent-tools";
import { permitsTool, referencedTools } from "@/shared/automation-workflow";
import { LIST_SECRETS_TOOL_NAME, SECRET_TOOL_NAME } from "@/shared/harness-secrets";
import { requireControlChat, resolveControlOrigin } from "./control-origin";
import { controlUiActionService } from "./control-ui-action-service";
import { chatEventEmitter, resourcePrivacyEventEmitter } from "./event-emitter";
import { KeyedOperationQueue } from "../utils/keyed-operation-queue";
import { CONTROL_IMAGE_RESULT_MAX_BYTES, readControlImageResult } from "@/shared/control-tool-result";
import { isHtmlToolName } from "@/shared/html-render";
import {
  CONTROL_INLINE_RESULT_MAX_BYTES,
  ControlToolResultStore,
} from "./control-tool-result-store";
import {
  executeSideChatSendToParent,
  isSideChatId,
  SIDE_CHAT_PARENT_TOOL_DEFINITION,
  SIDE_CHAT_PARENT_TOOL_NAME,
} from "./side-chat-parent-tool";
import {
  AUTOMATION_RUN_INSPECT_TOOL_DEFINITION,
  AUTOMATION_RUN_INSPECT_TOOL_NAME,
  executeAutomationRunInspect,
  isAutomationRunFollowUpChatId,
} from "./automation-run-inspect-tool";

const log = createLogger("core:control-sessions");
const SESSION_TTL_MS = 10 * 60_000;
const CONFIRMATION_TTL_MS = 60 * 60_000;
const RESULT_TTL_MS = 60_000;
const MAX_SESSIONS = 128;
const MAX_REQUESTS = 256;
const MAX_IN_FLIGHT = 16;
const READ_TOOL_RESULT_NAME = "clanky_read_tool_result";
const GENERAL_TOOLS = new Set(["clanky_list_servers", "clanky_create_workspace", "clanky_exec_server"]);

export interface ControlAccess {
  readonly grant: ControlGrant;
  readonly revalidate: () => Promise<ControlGrant>;
}

interface ControlRun {
  controller: AbortController;
  browser?: ClankyControlContext;
  requests: Set<string>;
  work?: Promise<unknown>;
  detach: () => void;
}

interface ControlSession {
  access: ControlAccess;
  authority: ControlOperationAuthority;
  actions: ControlActions;
  artifacts: ControlToolResultStore;
  expiresAt: number;
  runs: Set<ControlRun>;
}

interface HumanRequest {
  session: ControlSession;
  snapshot: ControlRequestSnapshot;
  operation?: PreparedOperation;
  browser?: ClankyControlContext;
  removeAt: number;
  timer: ReturnType<typeof setTimeout>;
  privateState: boolean | undefined;
  pendingPublished: boolean;
}

const activeControlSessionServices = new Set<ControlSessionService>();

export function hasActiveControlConfirmationsForChat(chatId: string): boolean {
  for (const service of activeControlSessionServices) {
    if (service.hasActiveConfirmationsForChat(chatId)) return true;
  }
  return false;
}

export function onControlConfirmationsSettledForChat(chatId: string, callback: () => void): () => void {
  const activeWithPending = [...activeControlSessionServices].filter((service) =>
    service.hasActiveConfirmationsForChat(chatId),
  );
  if (activeWithPending.length === 0) {
    callback();
    return () => {};
  }
  let called = false;
  const check = () => {
    if (called) return;
    if (!hasActiveControlConfirmationsForChat(chatId)) {
      called = true;
      callback();
    }
  };
  const unsubscribes = activeWithPending.map((service) => service.onChatConfirmationsSettled(chatId, check));
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}

export class ControlSessionService {
  private readonly sessions = new Map<string, ControlSession>();
  private readonly requests = new Map<string, HumanRequest>();
  private readonly invocation = new AsyncLocalStorage<{ session: ControlSession; run: ControlRun }>();
  private readonly actor = new AsyncLocalStorage<string>();
  private readonly pruning: ReturnType<typeof setInterval>;
  private readonly privacyUpdates = new KeyedOperationQueue();
  private readonly chatConfirmationSettledListeners = new Map<string, Set<() => void>>();
  private readonly unsubscribePrivacy: Array<() => void>;
  private closed = false;

  constructor(private readonly options: {
    service: ClankyOperationService;
    createAuthority: (access: ControlAccess) => ControlOperationAuthority;
    approvalUrl: (requestId: string) => string;
    changed: (userId: string, requestId: string, pendingChanged: boolean) => void;
  }) {
    activeControlSessionServices.add(this);
    this.pruning = setInterval(() => this.prune(), 30_000);
    this.pruning.unref();
    this.unsubscribePrivacy = [
      resourcePrivacyEventEmitter.subscribe((_event, context) => this.refreshPrivacy(context.userId)),
      chatEventEmitter.subscribe((event, context) => {
        if (event.type === "chat.deleted" || event.type === "chat.trash.changed") this.refreshPrivacy(context.userId);
      }),
    ];
  }

  withGrant<T>(grantId: string, invoke: () => T): T {
    return this.actor.run(grantId, invoke);
  }

  requireGeneralExecution(): void {
    const session = this.invocation.getStore()?.session;
    if (!session?.authority.executionAccess || session.access.grant.user.id !== requireCurrentUserId()) {
      throw new DomainError("control_scope_required", "This operation requires an admitted general-access workspace execution.");
    }
  }

  async tools(access: ControlAccess, chatId?: string) {
    const session = await this.session(access);
    if (chatId) await requireControlChat(access.grant, chatId);
    const effectiveChatId = chatId ?? (
      access.grant.managedContext?.contextType === "chat" ? access.grant.managedContext.contextId : undefined
    );
    const [includeSendToParent, includeRunInspect] = await Promise.all([
      isSideChatId(effectiveChatId),
      isAutomationRunFollowUpChatId(effectiveChatId),
    ]);
    const agent = access.grant.automationAgent;
    const tools = [
      ...controlToolDefinitions.filter(({ name }) => (session.authority.general || !GENERAL_TOOLS.has(name))
        && (!isHtmlToolName(name) || !!chatId && access.grant.htmlArtifacts === 1)),
      ...(chatId ? controlUiToolDefinitions : []),
      ...(includeSendToParent ? [SIDE_CHAT_PARENT_TOOL_DEFINITION] : []),
      ...(includeRunInspect ? [AUTOMATION_RUN_INSPECT_TOOL_DEFINITION] : []),
    ];
    if (!agent) return tools;
    const { policy, custom, result } = agent;
    if (policy && chatId) {
      for (const id of referencedTools(policy)) {
        if (!id.startsWith("clanky:")) continue;
        const name = id.slice(7);
        if (name !== SECRET_TOOL_NAME && name !== LIST_SECRETS_TOOL_NAME && !tools.some(tool => tool.name === name)
          && (permitsTool(policy, id) || !isControlToolName(name))) {
          throw new DomainError("control_tool_unavailable", `Unavailable automation tool: ${id}`);
        }
      }
    }
    return [
      ...tools.filter(({ name }) =>
        name === SIDE_CHAT_PARENT_TOOL_NAME
        || name === AUTOMATION_RUN_INSPECT_TOOL_NAME
        || !policy
        || permitsTool(policy, `clanky:${name}`)),
      ...Array.from(custom, ([name, tool]) => ({ name, description: tool.description, inputSchema: tool.input })),
      ...(result ? [result] : []),
    ];
  }

  async call(access: ControlAccess, input: {
    name: string; input: unknown; browser?: ClankyControlContext; signal: AbortSignal;
  }): Promise<unknown> {
    const session = await this.session(access);
    const agent = access.grant.automationAgent;
    const isSendToParent = input.name === SIDE_CHAT_PARENT_TOOL_NAME;
    const isRunInspect = input.name === AUTOMATION_RUN_INSPECT_TOOL_NAME;
    const agentTool = agent?.result?.name === input.name || agent?.custom.has(input.name);
    const controlTool = (isControlToolName(input.name) || isControlUiToolName(input.name))
      && (!agent?.policy || permitsTool(agent.policy, `clanky:${input.name}`))
      && (!GENERAL_TOOLS.has(input.name) || session.authority.general);
    if (!agentTool && !controlTool && !isSendToParent && !isRunInspect) {
      throw new DomainError("control_tool_unavailable", "This tool is outside the authorized catalog.");
    }
    if (isSendToParent) {
      const origin = await resolveControlOrigin(access.grant, input.browser);
      return await this.start(session, input.name, input.signal, input.browser, async () =>
        await executeSideChatSendToParent(origin.current.chat, input.input),
      );
    }
    if (isRunInspect) {
      const origin = await resolveControlOrigin(access.grant, input.browser);
      return await this.start(session, input.name, input.signal, input.browser, async () =>
        await executeAutomationRunInspect(origin.current.chat, input.input),
      );
    }
    if (isControlUiToolName(input.name) && input.name !== "clanky_get_ui_state" && !input.browser?.clientId) {
      throw new DomainError("control_client_unavailable", "This operation needs the real originating browser tab.");
    }
    if (input.name === READ_TOOL_RESULT_NAME) {
      return await this.start(session, input.name, input.signal, input.browser, async () => {
        try {
          const parsed = controlToolSchemas.clanky_read_tool_result.parse(input.input);
          return await session.artifacts.read(parsed);
        } catch (error) {
          if (error instanceof z.ZodError) {
            return {
              ok: false,
              code: "invalid_arguments",
              message: formatToolValidationError(error, controlToolSchemas.clanky_read_tool_result),
              completion: "not_executed",
            };
          }
          if (isDomainError(error)) {
            return {
              ok: false,
              code: error.code,
              message: error.message,
              completion: "not_executed",
            };
          }
          throw error;
        }
      });
    }
    const origin = await resolveControlOrigin(access.grant, input.browser);
    if (agentTool) {
      return await this.start(session, input.name, input.signal, input.browser, async () => {
        const grant = await access.revalidate();
        session.actions.signal.throwIfAborted();
        return await callAutomationTool(grant, input.name, input.input, session.actions.signal);
      });
    }
    return await this.start(session, input.name, input.signal, input.browser, async () => await executeControlTool({
      service: this.options.service, actions: session.actions, requestId: crypto.randomUUID(),
      name: input.name, input: input.input, origin,
    }));
  }

  getRequest(id: string): ControlRequestSnapshot {
    const request = this.requireRequest(id);
    this.expire(request);
    return structuredClone(request.snapshot);
  }

  async listPendingRequests(): Promise<ControlRequestSummary[]> {
    this.prune();
    const userId = requireCurrentUserId();
    const requests = await Promise.all([...this.requests.values()]
      .filter(({ session, snapshot }) => session.access.grant.user.id === userId && snapshot.status === "pending")
      .map(async ({ snapshot, operation }) => {
        const isPrivate = await controlRequestPrivate(operation);
        const { id, kind, status, description, expiresAt } = snapshot;
        return { id, kind, status, description, expiresAt, isPrivate };
      }));
    return requests.filter(({ status, expiresAt }) => status === "pending" && expiresAt > Date.now())
      .sort((left, right) => left.expiresAt - right.expiresAt || left.id.localeCompare(right.id));
  }

  async decide(id: string, approved: boolean, signal: AbortSignal): Promise<unknown> {
    const request = this.requireRequest(id);
    this.requirePending(request, "confirmation");
    await request.session.access.revalidate();
    return await this.start(
      request.session,
      request.operation?.input.operationId ?? "control_confirmation",
      signal,
      request.browser,
      async () => await request.session.actions.confirm(id, approved),
      request,
    );
  }

  private async session(access: ControlAccess): Promise<ControlSession> {
    if (access.grant.user.id !== requireCurrentUserId()) {
      throw new DomainError("control_actor_mismatch", "The control actor does not match the authenticated user.");
    }
    this.prune();
    const id = access.grant.id;
    const authority = this.options.createAuthority(access);
    try {
      await authority.revalidate();
      if (this.closed) throw new DomainError("control_unavailable", "Application control has closed.");
    } catch (error) {
      authority.release();
      throw error;
    }
    let session = this.sessions.get(id);
    if (session) {
      session.authority.refresh(authority);
      session.access = access;
      session.expiresAt = Date.now() + SESSION_TTL_MS;
      return session;
    }
    if (this.sessions.size >= MAX_SESSIONS) {
      authority.release();
      throw new DomainError("control_busy", "Too many control sessions are active.");
    }
    const actions = new ControlActions({
      authority, service: this.options.service,
      confirmationTtlMs: CONFIRMATION_TTL_MS,
      requiresConfirmation: () => preferencesManager.getControlApprovalRequired(),
      notificationOrigin: access.grant.managedContext,
      onMutation: (event) => {
        if (access.grant.managedContext?.contextType === "chat") {
          recordHomeDispatchMutation(access.grant.managedContext.contextId, event);
        }
      },
      interact: async (action, _requestId, signal) => await this.interact(action, signal),
    });
    session = {
      access,
      authority,
      actions,
      artifacts: new ControlToolResultStore(),
      expiresAt: Date.now() + SESSION_TTL_MS,
      runs: new Set(),
    };
    this.sessions.set(id, session);
    return session;
  }

  private canSpillLargeResult(session: ControlSession, toolName: string): boolean {
    if (toolName === READ_TOOL_RESULT_NAME) return false;
    const grant = session.access.grant;
    // Programmatic automation code steps expect raw structured tool results directly over the stream.
    if (grant.managedContext?.contextType === "automation_run"
      && !grant.managedContext.automationChatId
      && !grant.automationAgent) {
      return false;
    }
    const policy = grant.automationAgent?.policy;
    if (policy && !permitsTool(policy, `clanky:${READ_TOOL_RESULT_NAME}`)) {
      return false;
    }
    return true;
  }

  private async finalizeResult(session: ControlSession, toolName: string, result: unknown): Promise<unknown> {
    if (!this.canSpillLargeResult(session, toolName)) return result;
    const serialized = JSON.stringify(result);
    if (serialized === undefined) return result;
    const totalBytes = Buffer.byteLength(serialized, "utf8");
    const inlineLimit = readControlImageResult(result)
      ? CONTROL_IMAGE_RESULT_MAX_BYTES
      : CONTROL_INLINE_RESULT_MAX_BYTES;
    if (totalBytes <= inlineLimit) return result;
    return await session.artifacts.spillSerialized(toolName, serialized, totalBytes);
  }

  private async start(
    session: ControlSession, toolName: string, callerSignal: AbortSignal, browser: ClankyControlContext | undefined,
    invoke: () => Promise<unknown>, parent?: HumanRequest,
  ): Promise<unknown> {
    if (callerSignal.aborted) throw new DomainError("control_cancelled", "The originating request was cancelled.");
    if (session.runs.size >= MAX_IN_FLIGHT) throw new DomainError("control_busy", "Too many control operations are running.");
    if (parent) {
      this.requirePending(parent, "confirmation");
      parent.snapshot.status = "running";
      parent.removeAt = Number.POSITIVE_INFINITY;
      clearTimeout(parent.timer);
      this.changed(parent);
    }
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    const run: ControlRun = {
      controller, browser, requests: new Set(parent ? [parent.snapshot.id] : []),
      detach: () => callerSignal.removeEventListener("abort", onAbort),
    };
    session.runs.add(run);
    callerSignal.addEventListener("abort", onAbort, { once: true });
    if (callerSignal.aborted) onAbort();
    const work = this.withGrant(session.access.grant.id, () => this.invocation.run({ session, run }, async () => await session.actions.withInvocation({
      signal: controller.signal, ...(browser?.clientId ? { clientId: browser.clientId } : {}),
    }, invoke)));
    run.work = work.then(
      async (result) => this.finish(session, run, await this.finalizeResult(session, toolName, result)),
    ).catch((error: unknown) => {
        log[isDomainError(error) ? "warn" : "error"]("Control execution failed", {
          toolName,
          code: isDomainError(error) ? error.code : "unexpected_error",
          error: error instanceof Error ? error.message : String(error),
        });
        return this.finish(session, run, {
          ok: false, code: isDomainError(error) ? error.code : "control_execution_failed",
          message: isDomainError(error) ? error.message : "The operation could not be completed. Inspect its target before retrying.",
          completion: "outcome_unknown",
        });
    });
    return await run.work;
  }

  private finish(session: ControlSession, run: ControlRun, result: unknown): unknown {
    run.detach();
    run.controller.abort();
    session.runs.delete(run);
    session.expiresAt = Date.now() + SESSION_TTL_MS;
    for (const id of run.requests) {
      const request = this.requests.get(id);
      if (!request) continue;
      if (request.snapshot.kind === "confirmation" && isReadRecord(result)
        && result["code"] === "confirmation_required" && result["requestId"] === id) continue;
      clearTimeout(request.timer);
      if (request.snapshot.status !== "expired") request.snapshot.status = "completed";
      request.snapshot.result = result;
      request.removeAt = Date.now() + RESULT_TTL_MS;
      this.changed(request);
    }
    return result;
  }

  private async interact(action: ControlUiAction, signal: AbortSignal): Promise<ControlInteractionOutcome> {
    if (this.closed) throw new DomainError("control_unavailable", "Control sessions are shutting down.");
    const invocation = this.invocation.getStore();
    if (!invocation) throw new DomainError("control_context_unavailable", "No active control invocation owns this interaction.");
    const { session, run } = invocation;
    if (action.type === "confirm_operation") {
      this.prune();
      if (this.requests.size >= MAX_REQUESTS) throw new DomainError("control_busy", "Too many human requests are awaiting review.");
      const id = action.confirmation.requestId;
      const confirmation = session.actions.getConfirmation(id);
      const operation = confirmation.operation;
      const snapshot: ControlRequestSnapshot = {
        id, kind: "confirmation", status: "pending", description: confirmation.description,
        expiresAt: confirmation.expiresAt, operation: structuredClone(operation.input),
      };
      await this.privacyUpdates.run(session.access.grant.user.id, async () => {
        const privateState = await controlRequestPrivate(operation);
        if (this.closed || signal.aborted) {
          throw new DomainError("control_cancelled", "The originating control operation has ended.");
        }
        if (snapshot.expiresAt <= Date.now()) {
          throw new DomainError("control_request_unavailable", "The control request expired before it could be presented.");
        }
        this.prune();
        if (this.requests.size >= MAX_REQUESTS) throw new DomainError("control_busy", "Too many human requests are awaiting review.");
        const request: HumanRequest = {
          session, snapshot, operation, browser: run.browser, privateState, pendingPublished: false,
          removeAt: snapshot.expiresAt + RESULT_TTL_MS,
          timer: setTimeout(() => this.expire(request), Math.max(0, snapshot.expiresAt - Date.now())),
        };
        this.requests.set(id, request);
        run.requests.add(id);
        this.changed(request);
      }).catch((error: unknown) => {
        session.actions.cancelRequest(id);
        throw error;
      });
      const url = this.options.approvalUrl(id);
      return { status: "pending", url };
    }
    const browser = run.browser;
    if (!browser?.clientId) {
      if (action.type === "get_context") {
        return {
          status: "unavailable",
          reason: "no_originating_client",
          message: "No originating browser tab is attached to this turn.",
        };
      }
      throw new DomainError("control_client_unavailable", "The originating browser tab is unavailable.");
    }
    await requireControlChat(await session.access.revalidate(), browser.chatId);
    return (await controlUiActionService.dispatch({
      ownerId: session.access.grant.user.id, clientId: browser.clientId,
      source: { kind: "chat_turn", chatId: browser.chatId, workspaceId: browser.workspaceId, turnId: browser.turnId }, action,
    }, signal)).outcome;
  }

  private requireRequest(id: string): HumanRequest {
    const request = this.requests.get(id);
    const grantId = this.actor.getStore();
    if (!request || request.session.access.grant.user.id !== requireCurrentUserId()
      || grantId && grantId !== request.session.access.grant.id
        && !this.invocation.getStore()?.session.authority.executionAccess) {
      throw new DomainError("control_request_unavailable", "The control request is unavailable.");
    }
    return request;
  }

  private requirePending(request: HumanRequest, kind: ControlRequestSnapshot["kind"]): void {
    this.expire(request);
    if (request.snapshot.kind !== kind || request.snapshot.status !== "pending") {
      throw new DomainError("control_request_unavailable", "This request expired or was already consumed.");
    }
  }

  private expire(request: HumanRequest): void {
    if (request.snapshot.status !== "pending" || request.snapshot.expiresAt > Date.now()) return;
    request.snapshot.status = "expired";
    request.session.actions.cancelRequest(request.snapshot.id);
    clearTimeout(request.timer);
    this.changed(request);
  }

  hasActiveConfirmationsForChat(chatId: string): boolean {
    for (const request of this.requests.values()) {
      const ctx = request.session.access.grant.managedContext;
      if (ctx?.contextType !== "chat" || ctx.contextId !== chatId) continue;
      if (request.snapshot.status === "pending") {
        this.expire(request);
      }
      if (request.snapshot.status === "pending" || request.snapshot.status === "running") {
        return true;
      }
    }
    return false;
  }

  onChatConfirmationsSettled(chatId: string, callback: () => void): () => void {
    if (!this.hasActiveConfirmationsForChat(chatId)) {
      callback();
      return () => {};
    }
    let listeners = this.chatConfirmationSettledListeners.get(chatId);
    if (!listeners) {
      listeners = new Set();
      this.chatConfirmationSettledListeners.set(chatId, listeners);
    }
    listeners.add(callback);
    return () => {
      listeners?.delete(callback);
      if (listeners && listeners.size === 0) {
        this.chatConfirmationSettledListeners.delete(chatId);
      }
    };
  }

  private notifyChatConfirmationsSettledIfDone(request: HumanRequest): void {
    const ctx = request.session.access.grant.managedContext;
    if (ctx?.contextType !== "chat") return;
    const chatId = ctx.contextId;
    const listeners = this.chatConfirmationSettledListeners.get(chatId);
    if (!listeners || listeners.size === 0) return;
    if (this.hasActiveConfirmationsForChat(chatId)) return;
    this.chatConfirmationSettledListeners.delete(chatId);
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        log.warn("Control confirmation settled listener failed", { chatId, error: String(error) });
      }
    }
  }

  private changed(request: HumanRequest): void {
    const pending = request.snapshot.status === "pending";
    const pendingChanged = pending !== request.pendingPublished;
    request.pendingPublished = pending;
    this.options.changed(request.session.access.grant.user.id, request.snapshot.id, pendingChanged);
    if (request.snapshot.status !== "pending" && request.snapshot.status !== "running") {
      this.notifyChatConfirmationsSettledIfDone(request);
    }
  }

  private refreshPrivacy(userId: string | undefined): void {
    if (this.closed) return;
    if (!userId) {
      log.warn("Skipping control privacy change without an owner.");
      return;
    }
    const owner = [...this.sessions.values()].find((session) => session.access.grant.user.id === userId)?.access.grant.user;
    if (!owner) return;
    void this.privacyUpdates.run(userId, () => runWithExecutionOwner(owner, async () => {
      for (const request of this.requests.values()) {
        if (this.closed) return;
        if (request.session.access.grant.user.id !== userId || request.snapshot.status !== "pending") continue;
        const isPrivate = await controlRequestPrivate(request.operation);
        if (this.closed) return;
        if (request.snapshot.status !== "pending" || isPrivate === request.privateState) continue;
        request.privateState = isPrivate;
        this.options.changed(userId, request.snapshot.id, true);
      }
    })).catch((error: unknown) => {
      if (this.closed) return;
      log.error("Could not refresh control request privacy", { userId, error: String(error) });
      for (const request of this.requests.values()) {
        if (request.session.access.grant.user.id !== userId || request.snapshot.status !== "pending") continue;
        request.privateState = undefined;
        // Make the authoritative read expose failures instead of leaving privacy stale.
        this.options.changed(userId, request.snapshot.id, true);
      }
    });
  }

  private prune(): void {
    const now = Date.now();
    const waitingSessions = new Set<ControlSession>();
    for (const [id, request] of this.requests) {
      this.expire(request);
      if (request.removeAt <= now) {
        clearTimeout(request.timer);
        this.requests.delete(id);
      } else if (request.snapshot.status === "pending" || request.snapshot.status === "running") {
        waitingSessions.add(request.session);
      }
    }
    for (const [id, session] of this.sessions) {
      if (session.expiresAt > now || session.runs.size > 0 || waitingSessions.has(session)) continue;
      for (const run of session.runs) { run.detach(); run.controller.abort(); }
      session.actions.dispose();
      session.authority.release();
      void session.artifacts.dispose();
      this.sessions.delete(id);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    activeControlSessionServices.delete(this);
    for (const unsubscribe of this.unsubscribePrivacy) unsubscribe();
    clearInterval(this.pruning);
    await this.privacyUpdates.drain();
    const pending: Promise<unknown>[] = [];
    const actions = [...this.sessions.values()].map((session) => session.actions);
    const artifactStores = [...this.sessions.values()].map((session) => session.artifacts);
    for (const request of this.requests.values()) clearTimeout(request.timer);
    for (const session of this.sessions.values()) {
      for (const run of session.runs) {
        run.detach(); run.controller.abort();
        if (run.work) pending.push(run.work);
      }
      session.actions.dispose();
      session.authority.release();
    }
    this.requests.clear();
    this.sessions.clear();
    this.chatConfirmationSettledListeners.clear();
    await Promise.all(pending);
    await Promise.all([
      ...actions.map((action) => action.drainFiles()),
      ...artifactStores.map((store) => store.dispose()),
    ]);
  }
}

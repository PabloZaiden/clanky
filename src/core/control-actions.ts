/**
 * Ordered control execution and frozen approvals.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createLogger } from "@pablozaiden/webapp/server";
import type { ControlUiAction, ControlUiActionOutcome } from "@/shared/clanky-control";
import type { ClientPerformanceDetail } from "@/shared/client-performance-stats";
import type { ExecuteOperationInput } from "@/contracts/schemas/control";
import { ControlConfirmationDescriptionSchema, type ControlClientContext } from "@/shared/control-interactions";
import { ExecutionHostRefSchema } from "@/contracts/schemas/execution-host";
import { getExecutionHostSourceId } from "@/shared/execution-host";
import {
  type ClankyOperationService, type OperationAuthority,
  type OperationResult, type PreparedOperation,
} from "./clanky-operation-service";
import { DomainError } from "../domain/domain-error";
import { agentNotificationService } from "./agent-notification-service";
import type { ManagedContextIdentity } from "@/shared/context-api-key";

const PENDING_TTL_MS = 60_000;
const MAX_PENDING = 16;
const log = createLogger("core:control-actions");

export type ConfirmedWriteExecutor = (input: ExecuteOperationInput, maxBytes?: number) => Promise<OperationResult>;
export type ConfirmationContinuation = (result: OperationResult, executeWrite: ConfirmedWriteExecutor) => Promise<OperationResult>;
export type ControlInteractionOutcome = ControlUiActionOutcome | { status: "pending"; url: string };

interface PendingConfirmation {
  operation: PreparedOperation;
  description: string;
  revision: string | null;
  expiresAt: number;
  afterConfirmed?: ConfirmationContinuation;
}
export class ControlActions {
  private readonly controller = new AbortController();
  private readonly invocation = new AsyncLocalStorage<{ signal: AbortSignal; clientId?: string }>();
  private mutationTail: Promise<unknown> = Promise.resolve();
  private readonly confirmations = new Map<string, PendingConfirmation>();
  private readonly fileCleanup = new Set<Promise<void>>();
  private context: ControlClientContext;

  constructor(private readonly options: {
    clientId?: string;
    context: ControlClientContext;
    authority: OperationAuthority;
    service: ClankyOperationService;
    confirmationTtlMs?: number;
    requiresConfirmation?: () => Promise<boolean>;
    notificationOrigin?: ManagedContextIdentity;
    notify?: (content: string) => void;
    remember?: (operation: PreparedOperation, result: OperationResult) => void;
    interact: (action: ControlUiAction, requestId: string, signal: AbortSignal) => Promise<ControlInteractionOutcome>;
  }) { this.context = options.context; }

  get signal(): AbortSignal { return this.invocation.getStore()?.signal ?? this.controller.signal; }
  private get clientId(): string | undefined { return this.invocation.getStore()?.clientId ?? this.options.clientId; }
  get authority(): OperationAuthority { return this.options.authority; }
  get uiContext(): ControlClientContext { return this.context; }

  async needsConfirmation(): Promise<boolean> {
    return this.options.requiresConfirmation ? await this.options.requiresConfirmation() : true;
  }

  async withInvocation<T>(
    context: { signal: AbortSignal; clientId?: string },
    invoke: () => Promise<T>,
  ): Promise<T> {
    return await this.invocation.run({
      ...context, signal: AbortSignal.any([this.controller.signal, context.signal]),
    }, invoke);
  }

  getConfirmation(requestId: string): {
    description: string; expiresAt: number; operation: PreparedOperation;
  } {
    this.prune();
    const pending = this.confirmations.get(requestId);
    if (!pending || this.controller.signal.aborted) {
      throw new DomainError("control_request_unavailable", "The confirmation expired or was already consumed.");
    }
    return {
      description: pending.description, expiresAt: pending.expiresAt,
      operation: pending.operation,
    };
  }

  updateContext(context: ControlClientContext): void {
    if (context.revision > this.context.revision) this.context = context;
  }

  private async dispatch(action: ControlUiAction, requestId: string): Promise<ControlInteractionOutcome> {
    return await this.options.interact(action, requestId, this.signal);
  }

  async getUiState(requestId: string) {
    const outcome = await this.dispatch({ type: "get_context" }, requestId);
    if (outcome.status === "context") this.updateContext(outcome.context);
    return outcome;
  }

  async getClientPerformanceStats(detail: ClientPerformanceDetail, requestId: string) {
    return await this.dispatch({ type: "get_performance_stats", detail }, requestId);
  }

  async uiAction(action: ControlUiAction, requestId: string) {
    await this.authorizeTarget(action);
    return await this.dispatch(action, requestId);
  }

  private async authorizeTarget(action: ControlUiAction): Promise<void> {
    let operationId: string | undefined;
    let id: string | undefined;
    switch (action.type) {
      case "open_workspace":
      case "open_workspace_file": operationId = "GET /api/workspaces/:id"; id = action.workspaceId; break;
      case "open_chat": operationId = "GET /api/chats/:id"; id = action.chatId; break;
      case "open_automation": operationId = "GET /api/automations/:id"; id = action.automationId; break;
      case "open_terminal": operationId = "GET /api/terminal-sessions/:id"; id = action.terminalSessionId; break;
      case "open_execution_host": {
        const read = this.options.service.prepare(this.authority, { operationId: "GET /api/execution-hosts", parameters: [], query: [], bodyJson: null });
        const result = await this.options.service.execute(this.authority, read, { signal: this.signal, clientId: this.clientId });
        const hosts = Array.isArray(result.data) ? result.data : [];
        if (!result.ok || !hosts.some((host: unknown) => {
          if (!host || typeof host !== "object" || !("ref" in host)) return false;
          const parsed = ExecutionHostRefSchema.safeParse(host.ref);
          return parsed.success && parsed.data.kind === action.kind && getExecutionHostSourceId(parsed.data) === action.id;
        })) throw new DomainError("voice_operation_target", "The execution host is unavailable.");
        return;
      }
      default: return;
    }
    const prepared = this.options.service.prepare(this.authority, {
      operationId, parameters: [{ name: "id", value: id! }], query: [], bodyJson: null,
    });
    const result = await this.options.service.execute(this.authority, prepared, { signal: this.signal, clientId: this.clientId });
    if (!result.ok) throw new DomainError("voice_operation_target", "The requested UI target is unavailable.");
  }

  async execute(input: ExecuteOperationInput, options: {
    requestId: string; confirmationDescription: string | null; maxBytes?: number;
    afterConfirmed?: ConfirmationContinuation;
  }): Promise<OperationResult | Record<string, unknown>> {
    const { requestId, confirmationDescription, maxBytes } = options;
    const prepared = await this.options.service.prepareWithFiles(this.authority, input, { signal: this.signal, bounded: true, maxBytes });
    let retained = false;
    try {
      await this.authority.validate?.(prepared, this.signal);
      if (prepared.metadata.automation!.policy === "read") return await this.perform(prepared);
      return await this.serial(async () => {
        if (prepared.metadata.automation!.policy !== "confirm") return await this.perform(prepared);
        if (!await this.needsConfirmation()) {
          return await this.performWithContinuation(prepared, options.afterConfirmed);
        }
        if (confirmationDescription === null) {
          throw new DomainError("voice_confirmation_description_required", "Supply a short description of this action, its named target and consequences in the user's language.");
        }
        const description = ControlConfirmationDescriptionSchema.parse(confirmationDescription);
        this.prune();
        if (this.confirmations.size >= MAX_PENDING) throw new DomainError("voice_live_busy", "Too many actions are awaiting confirmation.");
        const id = crypto.randomUUID();
        const revision = await this.options.service.targetRevision(this.authority, prepared, this.signal);
        const expiresAt = Date.now() + (this.options.confirmationTtlMs ?? PENDING_TTL_MS);
        const argumentsSize = JSON.stringify({ ...input, bodyJson: input.bodyFile ? null : prepared.body ?? null }, null, 2).length;
        if (argumentsSize > 40_000) throw new DomainError("voice_operation_invalid", "The arguments exceed the confirmation limit. Request a smaller operation.");
        const pending = {
          operation: prepared, description, revision, expiresAt,
          ...(options.afterConfirmed ? { afterConfirmed: options.afterConfirmed } : {}),
        };
        this.confirmations.set(id, pending);
        let outcome: ControlInteractionOutcome;
        try {
          outcome = await this.dispatch({
            type: "confirm_operation",
            confirmation: { requestId: id, description: pending.description, expiresAt },
          }, requestId);
        } catch (error) {
          this.confirmations.delete(id);
          throw error;
        }
        if (outcome.status !== "presented" && outcome.status !== "pending") {
          this.confirmations.delete(id);
          return { ok: false, completion: "not_executed", outcome };
        }
        retained = true;
        agentNotificationService.notify("approval", {
          kind: "Agent operation", operation: prepared, context: description, origin: this.options.notificationOrigin,
        });
        return {
          ok: true, completion: "not_executed", code: "confirmation_required", requestId: id, expiresAt,
          ...(outcome.status === "pending" ? { approvalUrl: outcome.url } : {}),
        };
      });
    } finally {
      if (!retained) await prepared.files?.release();
    }
  }

  async confirm(requestId: string, approved: boolean): Promise<OperationResult | Record<string, unknown>> {
    this.prune();
    const pending = this.confirmations.get(requestId);
    if (!pending || this.signal.aborted) throw new DomainError("voice_confirmation_not_found", "The confirmation expired or was already consumed.");
    this.confirmations.delete(requestId);
    try {
      if (!approved) {
        this.options.remember?.(pending.operation, {
          ok: true, operationId: pending.operation.id, code: "confirmation_rejected", completion: "not_executed",
        });
        this.options.notify?.("The user rejected the pending operation. No operation was executed.");
        return { ok: true, code: "confirmation_rejected", completion: "not_executed" };
      }
      const result = await this.serial<OperationResult>(async () => {
        await this.authority.validate?.(pending.operation, this.signal);
        const revision = await this.options.service.targetRevision(this.authority, pending.operation, this.signal);
        if (revision !== pending.revision) {
          this.options.remember?.(pending.operation, {
            ok: false, operationId: pending.operation.id, code: "confirmation_target_changed", completion: "not_executed",
          });
          return { ok: false, operationId: pending.operation.id, code: "confirmation_target_changed", completion: "not_executed",
            message: "The target changed since the dialog opened. Read it again and request a new confirmation." };
        }
        return await this.performWithContinuation(pending.operation, pending.afterConfirmed);
      });
      this.options.notify?.(`Visual confirmation result (authoritative data): ${JSON.stringify(result)}`);
      return result;
    } finally { await pending.operation.files?.release(); }
  }

  async read(input: ExecuteOperationInput): Promise<OperationResult> {
    const prepared = await this.options.service.prepareWithFiles(this.authority, input, { signal: this.signal });
    try {
      if (prepared.metadata.automation!.policy !== "read") {
        throw new DomainError("voice_operation_invalid", "Internal preparation may only read authorized data.");
      }
      return await this.perform(prepared);
    } finally { await prepared.files?.release(); }
  }

  private async performWithContinuation(
    operation: PreparedOperation, continuation?: ConfirmationContinuation,
  ): Promise<OperationResult> {
    const created = await this.perform(operation);
    if (!created.ok || !continuation) return created;
    return await continuation(created, async (input, maxBytes) => {
      const prepared = await this.options.service.prepareWithFiles(this.authority, input, { signal: this.signal, bounded: true, maxBytes });
      try {
        if (prepared.metadata.automation!.policy !== "write") {
          throw new DomainError("voice_operation_invalid", "Follow-on stages may only execute ordinary write operations.");
        }
        // The continuation owns this queue slot; re-entering execute() would deadlock.
        return await this.perform(prepared);
      } finally { await prepared.files?.release(); }
    });
  }

  private async perform(prepared: PreparedOperation): Promise<OperationResult> {
    if (this.signal.aborted) throw new DomainError("voice_live_not_found", "The call has ended.");
    await this.authority.validate?.(prepared, this.signal);
    const result = await this.options.service.execute(this.authority, prepared, {
      signal: this.signal, clientId: this.clientId,
    });
    this.options.remember?.(prepared, result);
    return result;
  }

  cancelRequest(requestId: string): void {
    const pending = this.confirmations.get(requestId);
    this.confirmations.delete(requestId);
    if (pending) this.releaseFiles(pending.operation);
  }

  private releaseFiles(operation: PreparedOperation): void {
    if (!operation.files) return;
    const cleanup = operation.files.release().catch((error: unknown) => {
      log.error("Private control files could not be cleaned up", { error: error instanceof Error ? error.name : "unexpected_error" });
      throw error;
    });
    this.fileCleanup.add(cleanup);
    void cleanup.then(
      () => this.fileCleanup.delete(cleanup),
      () => this.fileCleanup.delete(cleanup),
    );
  }

  async drainFiles(): Promise<void> { await Promise.all(this.fileCleanup); }

  private async serial<T>(operation: () => Promise<T>): Promise<T> {
    const predecessor = this.mutationTail;
    const ready = Promise.withResolvers<void>();
    this.mutationTail = ready.promise;
    try {
      await predecessor;
      if (this.signal.aborted) throw new DomainError("voice_live_not_found", "The call has ended.");
      return await operation();
    } finally { ready.resolve(); }
  }

  private prune(): void {
    for (const [id, pending] of this.confirmations) {
      if (pending.expiresAt <= Date.now()) this.cancelRequest(id);
    }
  }

  dispose(): void {
    this.controller.abort();
    for (const id of this.confirmations.keys()) this.cancelRequest(id);
  }
}

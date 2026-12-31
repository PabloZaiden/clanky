/**
 * Application grants and resource isolation, independent of credential transport.
 */
import type { CurrentUser } from "@/platform/contracts";
import type { ControlGrantSelection } from "@/contracts/schemas/control";
import { findRouteCatalogEntry, resolveRouteOperation, type RouteCatalogEntry, type EffectiveRouteAutomationMetadata } from "@/platform/server";
import { type HttpMethod } from "@pablozaiden/webapp/server";
import {
  CLANKY_CONTROL_SCOPE, CLANKY_CONTROL_GENERAL_SCOPE,
  controlWorkspaceScope,
} from "@/shared/context-api-key";
import { executionHostBindingsEqual, type ExecutionHostBinding } from "@/shared/execution-host";
import { readReferenceField, isReadRecord } from "@/shared/record";
import { requireCurrentUser } from "../context/user-context";
import { DomainError } from "../domain/domain-error";
import { getWorkspace } from "../persistence/workspaces";
import { getWorkerRegistration } from "../persistence/mesh";
import { managedContextIdentityResolver } from "./managed-context-identity";
import type { ExecutionControlIdentity } from "./control-tool-transport";
import {
  isHomeDispatchAgentChat,
  isLiveVoiceAgentChat,
  resolveChatAgentCatalog,
  type AgentCatalog,
} from "./automation-agent-tools";
import { collaborationService } from "./collaboration-service";
import { requireBoundWorkspaceResource } from "./workspace-operation-authority";
import { executionAutomationFor, type OperationAuthority, type OperationRequest, type OperationResult, type PreparedOperation } from "./clanky-operation-service";
import type { ExecuteOperationInput } from "@/contracts/schemas/control";
import { prepareControlOperationFiles } from "./control-operation-files";
import { getExecutionHostByRef } from "../persistence/execution-hosts";

export const CONTROL_INTERACTION_TAG = "clanky-control-interaction";
const WORKSPACE_RESOURCES = new Set(["chat", "retained-chat", "workspace"]);
const WORKSPACE_ACTIONS = new Set(["work", "scratchpad", "retained-chat-list", "retained-chat-search"]);
const EPHEMERAL_BLOCKED_TAGS = new Set(["files", "execution", "terminal"]);
const EPHEMERAL_BLOCKED_PATH_RE = /\/(?:files|filesystem|exec|terminal|diff|plan|status-file|attachments\/upload)(?:\/|$)/;
const LIVE_VOICE_BLOCKED_TAGS = new Set(["secrets"]);
const LIVE_VOICE_BLOCKED_PATH_RE = /\/(?:secrets|credentials|api-key|live-api-key|webhook-url)(?:\/|$)/;
const HOME_DISPATCH_BLOCKED_POST_PATHS = new Set([
  "/api/chats",
  "/api/chats/import-cli-session",
  "/api/chats/:id/new-here",
  "/api/chats/:id/continue-from-history",
  "/api/execution-hosts/:kind/:id/chats",
  "/api/chats/:id/messages",
]);

function isAllowedForEphemeralBase(entry: RouteCatalogEntry): boolean {
  if (entry.tags.some((tag) => EPHEMERAL_BLOCKED_TAGS.has(tag))) return false;
  if (EPHEMERAL_BLOCKED_PATH_RE.test(entry.path)) return false;
  return true;
}

function isAllowedForHomeDispatch(entry: RouteCatalogEntry, method: HttpMethod): boolean {
  if (!isAllowedForEphemeralBase(entry)) return false;
  if (method === "POST" && HOME_DISPATCH_BLOCKED_POST_PATHS.has(entry.path)) return false;
  return true;
}

function isAllowedForLiveVoice(entry: RouteCatalogEntry): boolean {
  if (!isAllowedForEphemeralBase(entry)) return false;
  if (entry.tags.some((tag) => LIVE_VOICE_BLOCKED_TAGS.has(tag))) return false;
  if (LIVE_VOICE_BLOCKED_PATH_RE.test(entry.path)) return false;
  return true;
}

export interface ControlGrant {
  readonly id: string;
  readonly user: CurrentUser;
  readonly general: boolean;
  readonly workspaceId?: string;
  readonly managedContext?: ExecutionControlIdentity;
  readonly automationAgent?: AgentCatalog;
  readonly executionHostBinding?: ExecutionHostBinding;
  readonly htmlArtifacts?: 1;
  readonly homeDispatch?: true;
  readonly liveVoice?: true;
}

export async function requireControlWorker(grant: ControlGrant, workerNodeId: string): Promise<void> {
  if (!grant.managedContext) {
    throw new DomainError("control_scope_required", "Mesh control requires an execution-owned grant.");
  }
  const workspace = await getWorkspace(grant.managedContext.workspaceId);
  const registration = await getWorkerRegistration(workerNodeId, grant.user.id);
  if (workspace?.executionHostBinding.host.kind !== "mesh"
    || workspace.executionHostBinding.host.nodeId !== workerNodeId
    || registration?.grantStatus !== "active") {
    throw new DomainError("control_context_unavailable", "The control execution no longer belongs to this Mesh worker.");
  }
}

export function controlGrantScopes(selection: ControlGrantSelection): string[] {
  return [CLANKY_CONTROL_SCOPE, selection.level === "general"
    ? CLANKY_CONTROL_GENERAL_SCOPE : controlWorkspaceScope(selection.workspaceId)];
}

export async function resolveControlGrant(input: {
  id: string;
  scopes: readonly string[];
}): Promise<ControlGrant> {
  const user = requireCurrentUser();
  const scopes = new Set(input.scopes);
  if (!scopes.has(CLANKY_CONTROL_SCOPE) || scopes.has("*")) {
    throw new DomainError("control_scope_required", "Use a scoped Clanky control credential.");
  }
  const workspaceScopes = [...scopes].filter((scope) => scope.startsWith(controlWorkspaceScope("")));
  const workspaceId = workspaceScopes[0]?.slice(controlWorkspaceScope("").length);
  const general = scopes.has(CLANKY_CONTROL_GENERAL_SCOPE);
  if (workspaceScopes.length > 1 || workspaceScopes.length > 0 && !workspaceId || !general && !workspaceId) {
    throw new DomainError("control_scope_invalid", "A control credential must name its exact authorized workspace or general grant.");
  }
  for (const scope of scopes) {
    if ([CLANKY_CONTROL_SCOPE, CLANKY_CONTROL_GENERAL_SCOPE].includes(scope)
      || scope === controlWorkspaceScope(workspaceId ?? "")) continue;
    throw new DomainError("control_scope_invalid", "Control credentials cannot include unrelated application scopes.");
  }
  const workspace = workspaceId ? await getWorkspace(workspaceId) : undefined;
  if (workspaceId && !workspace) {
    throw new DomainError("control_workspace_unavailable", "The authorized workspace is unavailable.");
  }
  return Object.freeze({
    id: input.id, user: Object.freeze({ ...user }),
    general,
    ...(workspaceId ? { workspaceId } : {}),
  });
}

export async function resolveExecutionControlGrant(
  identity: ExecutionControlIdentity, admitted?: ControlGrant,
): Promise<ControlGrant> {
  const user = requireCurrentUser();
  const pendingChatAllowed = identity.allowPendingChat === true && identity.contextType === "chat";
  if (identity.userId !== user.id || identity.contextType === "terminal_session"
    || (!pendingChatAllowed && !await managedContextIdentityResolver.isActive(identity, identity.automationChatId))) {
    throw new DomainError("control_context_unavailable", "The originating control execution is no longer available.");
  }
  const workspace = await getWorkspace(identity.workspaceId);
  if (!workspace) throw new DomainError("control_workspace_unavailable", "The execution workspace is unavailable.");
  if (admitted && (!admitted.executionHostBinding
    || !executionHostBindingsEqual(admitted.executionHostBinding, workspace.executionHostBinding))) {
    throw new DomainError("control_context_unavailable", "The originating execution host binding has changed.");
  }
  const isHomeDispatch = identity.contextType === "chat" && isHomeDispatchAgentChat(identity.contextId);
  const isLiveVoice = identity.contextType === "chat" && isLiveVoiceAgentChat(identity.contextId);
  const general = isHomeDispatch || isLiveVoice || workspace.allowClankyContext === true;
  const host = workspace.executionHostBinding.host;
  const htmlArtifacts = !isHomeDispatch && (host.kind === "local"
    || ((await getExecutionHostByRef(user.id, host))?.runtime.capabilities["htmlArtifacts"] ?? 0) >= 1);
  const automationAgent = await resolveChatAgentCatalog(identity);
  if (admitted && admitted.automationAgent?.id !== automationAgent?.id) {
    throw new DomainError("control_context_unavailable", "The agent binding has changed.");
  }
  // A transport reconnect must not replace domain ownership or broaden its ceiling.
  const id = admitted?.id ?? `execution:${JSON.stringify([
    identity.userId, identity.workspaceId, identity.contextType, identity.contextId,
    ...(identity.automationChatId ? [identity.automationChatId] : []),
    general, user.isAdmin, user.isOwner,
    workspace.executionHostBinding.targetKey, workspace.executionHostBinding.revision,
  ])}`;
  return Object.freeze({
    id, user: Object.freeze({ ...user }), general,
    workspaceId: identity.workspaceId, managedContext: Object.freeze({ ...identity }),
    ...(automationAgent ? { automationAgent } : {}),
    ...(htmlArtifacts ? { htmlArtifacts: 1 as const } : {}),
    ...(isHomeDispatch ? { homeDispatch: true as const } : {}),
    ...(isLiveVoice ? { liveVoice: true as const } : {}),
    executionHostBinding: Object.freeze({
      ...workspace.executionHostBinding, host: Object.freeze({ ...workspace.executionHostBinding.host }),
    }),
  });
}

export interface ControlAuthorizedOperation {
  entry: RouteCatalogEntry;
  method: HttpMethod;
  params: Readonly<Record<string, string>>;
}

type DispatchResult = Omit<OperationResult, "operationId" | "completion">;

export class ControlOperationAuthority implements OperationAuthority {
  private current: ControlGrant;
  private released = false;

  constructor(private readonly options: {
    grant: ControlGrant;
    catalog: readonly RouteCatalogEntry[];
    revalidate: () => Promise<ControlGrant>;
    dispatch: (request: OperationRequest, operation: ControlAuthorizedOperation) => Promise<DispatchResult>;
  }) {
    this.current = options.grant;
  }

  private get workspaceId(): string | undefined {
    return this.options.grant.general && this.current.general
      ? undefined : this.options.grant.workspaceId ?? this.current.workspaceId;
  }

  get general(): boolean { return this.options.grant.general && this.current.general; }

  private get isHomeDispatch(): boolean {
    return this.options.grant.homeDispatch === true || this.current.homeDispatch === true;
  }

  private get isLiveVoice(): boolean {
    return this.options.grant.liveVoice === true || this.current.liveVoice === true;
  }

  get executionAccess(): boolean {
    return this.general && !!this.options.grant.managedContext && !!this.current.managedContext;
  }

  private get fileTransportAccess(): boolean {
    return this.executionAccess && !this.isHomeDispatch && !this.isLiveVoice;
  }

  automationFor = (entry: RouteCatalogEntry, method: HttpMethod): EffectiveRouteAutomationMetadata => {
    if (this.executionAccess) return executionAutomationFor(entry, method);
    return { ...resolveRouteOperation(entry, method).automation, execution: undefined };
  };

  async prepareFiles(input: ExecuteOperationInput, automation: EffectiveRouteAutomationMetadata, signal: AbortSignal) {
    await this.revalidate();
    if (!this.fileTransportAccess || !this.options.grant.executionHostBinding) {
      throw new DomainError("control_files_unavailable", "File operations require an active general-access workspace execution.");
    }
    return await prepareControlOperationFiles(this.options.grant, input, automation, signal);
  }

  allows = (entry: RouteCatalogEntry, method: HttpMethod): boolean => {
    if (this.released || !entry.methods.includes(method)) return false;
    if (this.isHomeDispatch && !isAllowedForHomeDispatch(entry, method)) return false;
    if (this.isLiveVoice && !isAllowedForLiveVoice(entry)) return false;
    for (const { user } of [this.options.grant, this.current]) {
      if (entry.auth === "admin" && !user.isAdmin || entry.auth === "owner" && !user.isOwner) return false;
    }
    const metadata = resolveRouteOperation(entry, method);
    const automation = this.automationFor(entry, method);
    if (automation.policy === "excluded") return false;
    if (entry.tags.includes(CONTROL_INTERACTION_TAG)) return automation.policy === "read";
    if (!this.workspaceId) return this.options.grant.general && this.current.general;
    const delegation = metadata.delegation;
    if (delegation && delegation.action === "workspace-presentation") {
      return delegation.resource === "workspace"
        && this.options.grant.managedContext?.contextType === "chat"
        && this.current.managedContext?.contextType === "chat";
    }
    if (delegation && (delegation.resource === "automation" || delegation.resource === "automation-run")) {
      return delegation.action === "work" && this.options.grant.managedContext?.contextType === "chat"
        && this.current.managedContext?.contextType === "chat";
    }
    return !!delegation && WORKSPACE_RESOURCES.has(delegation.resource)
      && WORKSPACE_ACTIONS.has(delegation.action);
  };

  refresh(next: OperationAuthority): void {
    if (!(next instanceof ControlOperationAuthority) || this.released
      || next.current.id !== this.options.grant.id
      || next.current.user.id !== this.options.grant.user.id
      || next.options.grant.workspaceId !== this.options.grant.workspaceId) {
      next.release();
      throw new DomainError("control_authority_unavailable", "The original control authority cannot be replaced.");
    }
    this.current = next.current;
    this.options.revalidate = next.options.revalidate;
    this.options.dispatch = next.options.dispatch;
    next.release();
  }

  async validate(prepared: PreparedOperation, signal: AbortSignal): Promise<void> {
    await this.authorize({ method: prepared.method, path: prepared.path, body: prepared.body, files: prepared.files, signal });
  }

  async revalidate(): Promise<ControlGrant> {
    if (this.released) throw new DomainError("control_context_ended", "The control authority was released.");
    const current = await this.options.revalidate();
    if (current.id !== this.options.grant.id
      || current.user.id !== this.options.grant.user.id
      || current.workspaceId !== this.options.grant.workspaceId) {
      throw new DomainError("control_authority_unavailable", "The original control grant is no longer available.");
    }
    this.current = current;
    return current;
  }

  private async authorize(request: OperationRequest): Promise<{
    operation: ControlAuthorizedOperation; workspaceId?: string; readOnly: boolean;
  }> {
    if (this.released || request.signal.aborted) {
      throw new DomainError("control_context_ended", "The control execution was cancelled.");
    }
    const current = await this.revalidate();
    if (request.files && !this.fileTransportAccess) {
      throw new DomainError("control_files_unavailable", "Private file transport requires current general-access execution authority.");
    }
    const url = new URL(request.path, "http://clanky.invalid");
    const match = findRouteCatalogEntry(this.options.catalog, url.pathname);
    if (!match || !this.allows(match.entry, request.method)) {
      throw new DomainError("control_operation_unavailable", "The operation is outside this control grant.");
    }
    const operation = { entry: match.entry, method: request.method, params: match.params };
    const metadata = resolveRouteOperation(match.entry, request.method);
    const readOnly = this.automationFor(match.entry, request.method).policy === "read";
    const workspaceId = this.workspaceId;
    if (!workspaceId || match.entry.tags.includes(CONTROL_INTERACTION_TAG)) {
      return { operation, readOnly };
    }
    const delegation = metadata.delegation;
    if (!delegation) {
      throw new DomainError("control_operation_unavailable", "The operation has no workspace authority contract.");
    }
    if (delegation.action === "scratchpad" && (!isReadRecord(request.body)
      || Object.keys(request.body).length !== 1 || typeof request.body["scratchpad"] !== "string")) {
      throw new DomainError("control_workspace_administration_forbidden", "Workspace control can update the scratchpad, not execution or access settings.");
    }
    for (const binding of delegation.bindings ?? []) {
      const value = binding.source === "param" ? match.params[binding.name]
        : binding.source === "query" ? url.searchParams.get(binding.name)
          : readReferenceField(request.body, binding.name);
      if (value === undefined || value === null || value === "") continue;
      if (binding.resource === "workspace-controller") {
        throw new DomainError("control_workspace_administration_forbidden", "Workspace control cannot select another controller.");
      }
      for (const id of Array.isArray(value) ? value : [value]) {
        if (typeof id !== "string") {
          throw new DomainError("control_reference_invalid", "An operation resource reference is invalid.");
        }
        await requireBoundWorkspaceResource({
          ownerUserId: current.user.id, workspaceId, resource: binding.resource, id,
        });
      }
    }
    return { operation, workspaceId, readOnly };
  }

  async request(request: OperationRequest): Promise<DispatchResult> {
    const { operation, workspaceId, readOnly } = await this.authorize(request);
    if (request.signal.aborted) {
      throw new DomainError("control_context_ended", "The control execution was cancelled.");
    }
    if (!workspaceId) return await this.options.dispatch(request, operation);
    return await collaborationService.withWorkspaceAccess(workspaceId,
      async () => await this.options.dispatch(request, operation),
      readOnly ? "read" : "work");
  }

  release(): void {
    this.released = true;
  }
}

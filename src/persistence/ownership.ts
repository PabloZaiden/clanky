import {
  getCollaborationActor,
  getWorkspaceAccessAuthority,
  requireCurrentUserId,
  requireResourceOwnerUserId,
} from "../context/user-context";
import { DomainError } from "../domain/domain-error";
import { getSqlExecutor } from "./database";
import type { SqlExecutor } from "./sql-connection";

export type WorkspacePersistenceResource = "workspace" | "chat" | "retained-chat" | "automation" | "automation-run" | "terminal" | "preview" | "subagent";

const RESOURCE_BINDINGS: Record<WorkspacePersistenceResource, string> = {
  workspace: "SELECT user_id AS owner, id AS workspace FROM workspaces WHERE id = $1",
  chat: "SELECT user_id AS owner, workspace_id AS workspace FROM chats WHERE id = $1",
  "retained-chat": "SELECT user_id AS owner, workspace_id AS workspace FROM retained_chats WHERE chat_id = $1",
  automation: "SELECT user_id AS owner, workspace_id AS workspace FROM automations WHERE id = $1",
  "automation-run": "SELECT run.user_id AS owner, automation.workspace_id AS workspace FROM automation_runs run JOIN automations automation ON automation.id = run.automation_id AND automation.user_id = run.user_id WHERE run.id = $1",
  terminal: "SELECT user_id AS owner, workspace_id AS workspace FROM terminal_sessions WHERE id = $1",
  preview: "SELECT user_id AS owner, workspace_id AS workspace FROM preview_sessions WHERE id = $1",
  subagent: "SELECT child.user_id AS owner, chat.workspace_id AS workspace FROM harness_subagents child JOIN chats chat ON chat.id = child.chat_id AND chat.user_id = child.user_id WHERE child.id = $1",
};
const INTERACTIVE_PRINCIPAL =
  "SELECT membership_id FROM collaboration_interactive_resources WHERE resource_kind = $1 AND resource_id = $2";

export function requirePersistenceUserId(): string {
  return requireCurrentUserId();
}

export function requireWorkspacePersistenceUserId(workspaceId: string): string {
  return requireResourceOwnerUserId(workspaceId);
}

export function getPersistenceWorkspaceId(): string | undefined {
  return getWorkspaceAccessAuthority()?.workspaceId;
}

export function workspacePersistenceParameters(): [string | null, string | null] {
  const workspaceId = getPersistenceWorkspaceId() ?? null;
  return [workspaceId, workspaceId];
}

/**
 * Opt-in resource repositories only. Settings and global credentials continue
 * to use requirePersistenceUserId, which always identifies the actor.
 */
export async function requireResourcePersistenceUserId(
  resource: WorkspacePersistenceResource,
  id?: string,
  workspaceId?: string | null,
  executor?: SqlExecutor,
): Promise<string> {
  const scope = getWorkspaceAccessAuthority();
  if (!scope) {
    if (getCollaborationActor()?.kind === "guest") {
      throw new DomainError("collaboration_authority_required", "Workspace authority is required.");
    }
    return requireCurrentUserId();
  }
  if (workspaceId !== undefined && workspaceId !== scope.workspaceId) {
    throw new DomainError("collaboration_workspace_mismatch", "The resource is outside the authorized workspace.");
  }
  if (id) {
    const sql = executor ?? getSqlExecutor();
    const binding = await sql.get<{ owner: string; workspace: string | null }>(RESOURCE_BINDINGS[resource], [id]);
    if (binding && (binding.owner !== scope.ownerUserId || binding.workspace !== scope.workspaceId)) {
      throw new DomainError("collaboration_workspace_mismatch", "The resource is outside the authorized workspace.");
    }
    if (binding && scope.guestId && (resource === "terminal" || resource === "preview")) {
      const principal = await sql.get<{ membership_id: string | null }>(INTERACTIVE_PRINCIPAL, [resource, id]);
      if (principal?.membership_id !== scope.guestId) {
        throw new DomainError("collaboration_interactive_forbidden", "This interactive resource belongs to another participant.");
      }
    }
  }
  return scope.ownerUserId;
}

export async function assertResourcePersistenceUser(
  resource: WorkspacePersistenceResource,
  id: string,
  userId: string,
  executor?: SqlExecutor,
): Promise<void> {
  if (getWorkspaceAccessAuthority() && await requireResourcePersistenceUserId(resource, id, undefined, executor) !== userId) {
    throw new DomainError("collaboration_authority_mismatch", "The resource owner does not match workspace authority.");
  }
}

export async function requireWorkspaceUpdateUserId(workspaceId: string, updates: object, executor?: SqlExecutor): Promise<string> {
  const userId = await requireResourcePersistenceUserId("workspace", workspaceId, workspaceId, executor);
  if (getCollaborationActor()?.kind === "guest") {
    const keys = Reflect.ownKeys(updates);
    if (keys.length !== 1 || keys[0] !== "scratchpad"
      || typeof (updates as Record<string, unknown>)["scratchpad"] !== "string") {
      throw new DomainError("collaboration_admin_forbidden", "Collaborators can only update workspace scratchpad content.");
    }
  }
  return userId;
}

export async function filterWorkspacePersistenceRows<T extends Record<string, unknown>>(
  rows: T[],
  interactiveKind?: "terminal" | "preview",
  executor?: SqlExecutor,
): Promise<T[]> {
  const scope = getWorkspaceAccessAuthority();
  if (!scope) return rows;
  const visible = rows.filter((row) => row["workspace_id"] === scope.workspaceId);
  if (!interactiveKind || !scope.guestId || !visible.length) return visible;
  const principal = await (executor ?? getSqlExecutor()).all<{ resource_id: string }>(`
    SELECT resource_id FROM collaboration_interactive_resources
    WHERE resource_kind = $1 AND workspace_id = $2 AND owner_user_id = $3 AND membership_id = $4
  `, [interactiveKind, scope.workspaceId, scope.ownerUserId, scope.guestId]);
  const ids = new Set(principal.map((row) => row.resource_id));
  return visible.filter((row) => ids.has(String(row["id"])));
}

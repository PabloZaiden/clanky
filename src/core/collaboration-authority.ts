/**
 * Workspace-scoped authorization without changing the authenticated user.
 */

import type {
  WorkspaceAccessAuthority,
  WorkspaceAccessCapability,
  CollaborationGuestAccess,
  CollaborationControllerAccess,
} from "@/shared/collaboration";
import {
  requireCollaborationActor,
  requireCurrentUserId,
  runWithWorkspaceAccessAuthority,
} from "../context/user-context";
import { DomainError } from "../domain/domain-error";
import {
  collaborationWorkspaceExists,
  getCollaborationOwner,
  getCollaborationOwnerUser,
} from "../persistence/collaboration-storage";
import { getCollaborationGuestByNodeInternal } from "../persistence/collaboration-guests";
import { CollaborationIdSchema } from "@/contracts/schemas/collaboration";
import { parseCollaborationInput, validateCollaborationIdentity } from "./collaboration-identity";

export async function requireCollaborationLocalUserId(): Promise<string> {
  const actor = requireCollaborationActor();
  if (actor.kind !== "user") {
    throw new DomainError("collaboration_owner_required", "Only a local authenticated user can manage collaboration.");
  }
  const userId = requireCurrentUserId();
  if (actor.userId !== userId) {
    throw new DomainError("collaboration_owner_required", "Only a local authenticated user can manage collaboration.");
  }
  if (!await getCollaborationOwner(userId)) {
    throw new DomainError("collaboration_user_unavailable", "The authenticated user is unavailable.");
  }
  return userId;
}

export async function requireWorkspaceAccess(
  workspaceId: string,
  capability: WorkspaceAccessCapability = "work",
): Promise<WorkspaceAccessAuthority> {
  parseCollaborationInput(CollaborationIdSchema, workspaceId);
  const actor = requireCollaborationActor();
  if (actor.kind === "user") {
    const ownerUserId = await requireCollaborationLocalUserId();
    if (!await collaborationWorkspaceExists(ownerUserId, workspaceId)) {
      throw new DomainError("collaboration_workspace_unavailable", "Workspace not found.");
    }
    return { actor, ownerUserId, workspaceId, guestId: null, capabilities: ["read", "work", "admin"] };
  }
  const guest = await requireCollaborationGuest();
  if (!guest.workspaceIds.includes(workspaceId)) {
    throw new DomainError("collaboration_access_denied", "Workspace access is no longer available.");
  }
  if (capability === "admin") {
    throw new DomainError("collaboration_admin_forbidden", "Collaborators cannot administer workspaces.");
  }
  const permission = guest.workspacePermissions[workspaceId];
  if (capability === "work" && permission !== "work") {
    throw new DomainError("collaboration_read_only", "This workspace is read-only.");
  }
  return { actor, ownerUserId: guest.ownerUserId, workspaceId, guestId: guest.id,
    capabilities: permission === "work" ? ["read", "work"] : ["read"] };
}

async function requireCollaborationGuest(): Promise<CollaborationGuestAccess> {
  const actor = requireCollaborationActor();
  const guest = actor.kind === "guest" ? await getCollaborationGuestByNodeInternal(actor.nodeId) : undefined;
  if (!guest || actor.kind !== "guest" || guest.id !== actor.guestId || guest.revokedAt !== null) {
    throw new DomainError("collaboration_access_denied", "The collaborator grant is unavailable.");
  }
  validateCollaborationIdentity(guest.identity);
  return guest;
}

export async function getCollaborationControllerAccess(): Promise<CollaborationControllerAccess[]> {
  if (requireCollaborationActor().kind === "user") return [];
  const guest = await requireCollaborationGuest();
  return [{ id: guest.ownerUserId, name: guest.ownerUsername, allWorkspacesAdmin: guest.allWorkspacesAdmin,
    capabilities: Object.values(guest.workspacePermissions).includes("work") ? ["read", "work"] : ["read"] }];
}

export async function withWorkspaceAccess<T>(
  workspaceId: string,
  callback: (authority: WorkspaceAccessAuthority) => T,
  capability: WorkspaceAccessCapability = "work",
): Promise<Awaited<T>> {
  const authority = await requireWorkspaceAccess(workspaceId, capability);
  const owner = await getCollaborationOwnerUser(authority.ownerUserId);
  if (!owner) {
    throw new DomainError("collaboration_user_unavailable", "The workspace owner is unavailable.");
  }
  return await runWithWorkspaceAccessAuthority(authority, () => callback(authority), owner);
}

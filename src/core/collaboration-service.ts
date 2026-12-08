/**
 * Controller invitations, guest grants, scoped access, and local pairing APIs.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import type {
  CollaborationGuestGrant,
  CollaborationGuestAccess,
  CollaborationWorkspacePermission,
  CollaborationInvitation,
  CollaborationRelayRoute,
  CollaborationRoute,
  CollaborationRevocation,
  CreatedCollaborationInvitation,
} from "@/shared/collaboration";
import { COLLABORATION_PROTOCOL_VERSION } from "@/shared/collaboration";
import { normalizeMeshEnrollmentTarget } from "./mesh-target-discovery";
import type { MeshRelayPeerIdentity } from "@/shared/mesh-relay";
import {
  AcceptCollaborationInvitationSchema,
  CollaborationIdSchema,
  CreateCollaborationInvitationSchema,
  CollaborationWorkspacePermissionSchema,
  type AcceptCollaborationInvitation,
  type CreateCollaborationInvitation,
} from "@/contracts/schemas/collaboration";
import { DomainError } from "../domain/domain-error";
import { ensureLocalMeshNodeIdentity } from "../persistence/mesh-node-identity";
import {
  consumeCollaborationInvitation,
  listCollaborationInvitations,
  revokeCollaborationInvitation,
  saveCollaborationInvitation,
} from "../persistence/collaboration-invitations";
import {
  getCollaborationGuestByNodeInternal,
  listActiveCollaborationGuestsInternal,
  listCollaborationGuests,
  revokeCollaborationGuest,
  updateCollaborationWorkspacePermission,
} from "../persistence/collaboration-guests";
import { requireCollaborationWorkspaces } from "../persistence/collaboration-storage";
import { controllerRelayService } from "./controller-relay-service";
import {
  getCollaborationCreator,
  recordCollaborationCreator,
  requireCollaborationLocalUserId,
  requireWorkspaceAccess,
  withWorkspaceAccess,
  getCollaborationControllerAccess,
} from "./collaboration-authority";
import { CollaborationConnections } from "./collaboration-connections";
import { parseCollaborationInput, validateCollaborationIdentity } from "./collaboration-identity";
import { CollaborationSubscriptions } from "./collaboration-subscriptions";
import {
  authorizeInteractiveResource,
  claimInteractiveResource,
  getInteractiveResourceInternal,
  listGuestInteractiveResourcesInternal,
  listInteractiveResources,
} from "./collaboration-interactive";

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

class CollaborationService {
  private readonly revocations = new CollaborationSubscriptions<CollaborationRevocation>();
  private readonly connections = new CollaborationConnections();

  readonly requireWorkspaceAccess = requireWorkspaceAccess;
  readonly withWorkspaceAccess = withWorkspaceAccess;
  readonly getControllerAccess = getCollaborationControllerAccess;
  readonly recordCreator = recordCollaborationCreator;
  readonly getCreator = getCollaborationCreator;
  readonly claimInteractiveResource = claimInteractiveResource;
  readonly authorizeInteractiveResource = authorizeInteractiveResource;
  readonly listInteractiveResources = listInteractiveResources;
  readonly listGuestInteractiveResourcesInternal = listGuestInteractiveResourcesInternal;
  readonly getInteractiveResourceInternal = getInteractiveResourceInternal;
  readonly createPendingConnection = this.connections.createPendingConnection.bind(this.connections);
  readonly activateConnection = this.connections.activateConnection.bind(this.connections);
  readonly updateConnectionPeerIdentities = this.connections.updateConnectionPeerIdentities.bind(this.connections);
  readonly prepareConnectionIdentityMigrationInternal = this.connections.prepareConnectionIdentityMigrationInternal.bind(this.connections);
  readonly commitConnectionIdentityMigration = this.connections.commitConnectionIdentityMigration.bind(this.connections);
  readonly listConnections = this.connections.listConnections.bind(this.connections);
  readonly listActiveConnectionsInternal = this.connections.listActiveConnectionsInternal.bind(this.connections);
  readonly loadConnectionIdentity = this.connections.loadConnectionIdentity.bind(this.connections);
  readonly loadConnectionIdentityInternal = this.connections.loadConnectionIdentityInternal.bind(this.connections);
  readonly revokeConnection = this.connections.revokeConnection.bind(this.connections);
  readonly deleteConnection = this.connections.deleteConnection.bind(this.connections);
  readonly onConnectionChanged = this.connections.onConnectionChanged.bind(this.connections);

  async createInvitation(input: CreateCollaborationInvitation): Promise<CreatedCollaborationInvitation> {
    const ownerUserId = await requireCollaborationLocalUserId();
    const parsed = parseCollaborationInput(CreateCollaborationInvitationSchema, input);
    if (!parsed.allWorkspacesAdmin) await requireCollaborationWorkspaces(ownerUserId, parsed.workspaceIds);
    const identity = await ensureLocalMeshNodeIdentity();
    let route: CollaborationRoute;
    if (parsed.transport === "direct") {
      if (!identity.meshEndpoint) {
        throw new DomainError("collaboration_endpoint_required", "Configure this controller's advertised HTTPS endpoint before creating a direct invitation.");
      }
      route = { controllerUrl: normalizeMeshEnrollmentTarget(identity.meshEndpoint) };
    } else {
      const target = await controllerRelayService.resolveEnrollmentInvitationTarget("relay", "", parsed.relayName);
      if (!target.relay) {
        throw new DomainError("collaboration_relay_required", "Workspace collaboration requires a paired relay.");
      }
      await controllerRelayService.assertWorkspaceClientSupport(target.relay);
      route = target.relay;
    }
    const controller = validateCollaborationIdentity({
      nodeId: identity.nodeId, publicKey: identity.publicKey, fingerprint: identity.fingerprint,
    });
    const now = new Date();
    const token = randomBytes(32).toString("base64url");
    const invitation: CollaborationInvitation = {
      id: randomUUID(), name: parsed.name ?? null, workspaceIds: parsed.workspaceIds,
      allWorkspacesAdmin: parsed.allWorkspacesAdmin,
      workspacePermissions: Object.fromEntries(parsed.workspaceIds.map((id) => [id, parsed.workspacePermissions?.[id] ?? "work"])),
      protocolVersion: COLLABORATION_PROTOCOL_VERSION, controller,
      ...route, createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + parsed.ttlSeconds * 1_000).toISOString(),
      consumedAt: null, revokedAt: null,
    };
    await saveCollaborationInvitation(ownerUserId, hashToken(token), invitation);
    return { token, invitation, controller, ...route };
  }

  async listInvitations(): Promise<CollaborationInvitation[]> {
    return listCollaborationInvitations(await requireCollaborationLocalUserId());
  }

  async revokeInvitation(id: string): Promise<void> {
    parseCollaborationInput(CollaborationIdSchema, id);
    await revokeCollaborationInvitation(await requireCollaborationLocalUserId(), id, new Date().toISOString());
  }

  /**
   * The transport must verify possession of guest.publicKey before calling.
   * This boundary rechecks route trust, invitation state, and all memberships.
   */
  async acceptInvitation(input: AcceptCollaborationInvitation): Promise<CollaborationGuestGrant> {
    const parsed = parseCollaborationInput(AcceptCollaborationInvitationSchema, input);
    validateCollaborationIdentity(parsed.guest);
    if ("controllerUrl" in parsed) {
      const identity = await ensureLocalMeshNodeIdentity();
      if (!identity.meshEndpoint || normalizeMeshEnrollmentTarget(identity.meshEndpoint) !== parsed.controllerUrl) {
        throw new DomainError("collaboration_controller_mismatch", "The invitation controller endpoint does not match.");
      }
    } else await controllerRelayService.assertEnrollmentRelayRoute(parsed);
    return consumeCollaborationInvitation({
      ...parsed, tokenHash: hashToken(parsed.token), now: new Date().toISOString(),
    });
  }

  /** Internal lookup for a transport that has already verified node possession. */
  async getGrantByNodeId(nodeId: string): Promise<CollaborationGuestAccess | undefined> {
    parseCollaborationInput(CollaborationIdSchema, nodeId);
    const guest = await getCollaborationGuestByNodeInternal(nodeId);
    if (guest) validateCollaborationIdentity(guest.identity);
    return guest;
  }

  async getAuthenticatedGuest(nodeId: string): Promise<CollaborationGuestAccess | undefined> {
    const guest = await this.getGrantByNodeId(nodeId);
    return guest?.revokedAt === null ? guest : undefined;
  }

  async listActiveGuestsInternal(): Promise<CollaborationGuestAccess[]> {
    const guests = await listActiveCollaborationGuestsInternal();
    for (const guest of guests) validateCollaborationIdentity(guest.identity);
    return guests;
  }

  async listActiveRelayIdentities(route: CollaborationRelayRoute): Promise<MeshRelayPeerIdentity[]> {
    return (await this.listActiveGuestsInternal())
      .filter((guest) => guest.relayUrl === route.relayUrl && guest.relayFingerprint === route.relayFingerprint)
      .map((guest) => guest.identity);
  }

  async listGuests(): Promise<CollaborationGuestAccess[]> {
    return listCollaborationGuests(await requireCollaborationLocalUserId());
  }

  async updateWorkspacePermission(id: string, workspaceId: string, permission: CollaborationWorkspacePermission): Promise<void> {
    parseCollaborationInput(CollaborationIdSchema, id);
    parseCollaborationInput(CollaborationIdSchema, workspaceId);
    parseCollaborationInput(CollaborationWorkspacePermissionSchema, permission);
    await updateCollaborationWorkspacePermission({
      ownerUserId: await requireCollaborationLocalUserId(), guestId: id, workspaceId, permission,
    });
  }

  async revokeGuest(id: string): Promise<void> {
    parseCollaborationInput(CollaborationIdSchema, id);
    const event = await revokeCollaborationGuest({
      ownerUserId: await requireCollaborationLocalUserId(), guestId: id, now: new Date().toISOString(),
    });
    if (event) this.revocations.publish(event);
  }

  async revokeGuestWorkspace(id: string, workspaceId: string): Promise<void> {
    parseCollaborationInput(CollaborationIdSchema, id);
    parseCollaborationInput(CollaborationIdSchema, workspaceId);
    const event = await revokeCollaborationGuest({
      ownerUserId: await requireCollaborationLocalUserId(), guestId: id, workspaceId, now: new Date().toISOString(),
    });
    if (event) this.revocations.publish(event);
  }

  onRevoked(listener: (event: CollaborationRevocation) => void): () => void {
    return this.revocations.subscribe(listener);
  }
}

export const collaborationService = new CollaborationService();

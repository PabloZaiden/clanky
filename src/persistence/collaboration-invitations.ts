/**
 * Atomic one-use invitation redemption; only token hashes reach storage.
 */

import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { CollaborationGuestGrant, CollaborationInvitation } from "@/shared/collaboration";
import {
  COLLABORATION_MAX_GUESTS, COLLABORATION_MAX_INVITATIONS, collaborationRoute, sameCollaborationRoute,
} from "@/shared/collaboration";
import { CollaborationInvitationSchema, CollaborationWorkspacePermissionSchema } from "@/contracts/schemas/collaboration";
import type { AcceptCollaborationInvitation } from "@/contracts/schemas/collaboration";
import { DomainError } from "../domain/domain-error";
import { getSqlConnection } from "./database";
import type { SqlExecutor } from "./sql-connection";
import { getCollaborationGuestByNodeInternal } from "./collaboration-guests";
import { maybeDiscardLocalLegacyMeshSigningKey } from "./mesh-node-identity";
import {
  getCollaborationControllerIdentityInternal,
  parseCollaborationRecord,
  requireCollaborationWorkspaces,
} from "./collaboration-storage";

const InvitationRowSchema = z.object({
  id: z.string(),
  protocol_version: z.literal(1),
  controller_node_id: z.string(),
  controller_public_key: z.string(),
  controller_fingerprint: z.string(),
  owner_user_id: z.string(),
  name: z.string().nullable(),
  created_at: z.string(),
  expires_at: z.string(),
  consumed_at: z.string().nullable(),
  revoked_at: z.string().nullable(),
  workspace_count: z.number().int().nonnegative(),
  all_workspaces_admin: z.union([z.literal(0), z.literal(1)]),
}).and(z.union([
  z.object({ controller_url: z.string(), relay_url: z.null(), relay_fingerprint: z.null() }),
  z.object({ controller_url: z.null(), relay_url: z.string(), relay_fingerprint: z.string() }),
]));

async function decodeInvitation(value: unknown, db: SqlExecutor): Promise<CollaborationInvitation> {
  const row = parseCollaborationRecord(InvitationRowSchema, value);
  const relations = await db.all(`
    SELECT workspace_id AS id, permission FROM collaboration_invitation_workspaces
    WHERE invitation_id = $1 AND owner_user_id = $2 ORDER BY workspace_id
  `, [row.id, row.owner_user_id]);
  const workspaces = parseCollaborationRecord(z.array(z.object({
    id: z.string().min(1), permission: CollaborationWorkspacePermissionSchema,
  })), relations);
  const workspaceIds = workspaces.map((entry) => entry.id);
  return parseCollaborationRecord(CollaborationInvitationSchema, {
    protocolVersion: row.protocol_version,
    controller: { nodeId: row.controller_node_id, publicKey: row.controller_public_key,
      fingerprint: row.controller_fingerprint },
    id: row.id, name: row.name, workspaceIds, allWorkspacesAdmin: row.all_workspaces_admin === 1,
    workspacePermissions: Object.fromEntries(workspaces.map((entry) => [entry.id, entry.permission])),
    ...collaborationRoute(row.controller_url === null
      ? { relayUrl: row.relay_url, relayFingerprint: row.relay_fingerprint }
      : { controllerUrl: row.controller_url }),
    createdAt: row.created_at, expiresAt: row.expires_at,
    consumedAt: row.consumed_at, revokedAt: row.revoked_at,
  });
}

export async function saveCollaborationInvitation(
  ownerUserId: string,
  tokenHash: string,
  invitation: CollaborationInvitation,
): Promise<void> {
  const route = collaborationRoute(invitation);
  await getSqlConnection().transaction(async (db) => {
    if (!invitation.allWorkspacesAdmin) await requireCollaborationWorkspaces(ownerUserId, invitation.workspaceIds, db);
    await db.run("DELETE FROM collaboration_invitations WHERE owner_user_id = $1 AND expires_at <= $2",
      [ownerUserId, invitation.createdAt]);
    const count = parseCollaborationRecord(z.object({ count: z.number().int() }),
      await db.get("SELECT count(*) AS count FROM collaboration_invitations WHERE owner_user_id = $1", [ownerUserId]));
    if (count.count >= COLLABORATION_MAX_INVITATIONS) {
      throw new DomainError("collaboration_invitation_limit", "Too many unexpired collaboration invitations.");
    }
    await db.run(`
      INSERT INTO collaboration_invitations
        (id, owner_user_id, token_hash, protocol_version, controller_node_id, controller_public_key,
         controller_fingerprint, name, controller_url, relay_url, relay_fingerprint,
         created_at, expires_at, consumed_at, revoked_at, workspace_count, all_workspaces_admin)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NULL, NULL, $14, $15)
    `, [invitation.id, ownerUserId, tokenHash, invitation.protocolVersion,
      invitation.controller.nodeId, invitation.controller.publicKey,
      invitation.controller.fingerprint, invitation.name,
      route.controllerUrl ?? null, route.relayUrl ?? null, route.relayFingerprint ?? null, invitation.createdAt,
      invitation.expiresAt, invitation.workspaceIds.length, invitation.allWorkspacesAdmin ? 1 : 0]);
    const insert = `
      INSERT INTO collaboration_invitation_workspaces (invitation_id, owner_user_id, workspace_id, permission)
      VALUES ($1, $2, $3, $4)
    `;
    for (const workspaceId of invitation.workspaceIds) {
      await db.run(insert, [invitation.id, ownerUserId, workspaceId, invitation.workspacePermissions[workspaceId]!]);
    }
  });
}

export async function listCollaborationInvitations(ownerUserId: string): Promise<CollaborationInvitation[]> {
  const db = getSqlConnection();
  const rows = await db.all(`
    SELECT * FROM collaboration_invitations WHERE owner_user_id = $1 ORDER BY created_at, id
  `, [ownerUserId]);
  return Promise.all(rows.map((row) => decodeInvitation(row, db)));
}

export async function revokeCollaborationInvitation(ownerUserId: string, id: string, now: string): Promise<void> {
  const result = await getSqlConnection().run(`
    UPDATE collaboration_invitations SET revoked_at = COALESCE(revoked_at, $1)
    WHERE id = $2 AND owner_user_id = $3
  `, [now, id, ownerUserId]);
  if (result.changes === 0) {
    throw new DomainError("collaboration_invitation_not_found", "Invitation not found.");
  }
  await maybeDiscardLocalLegacyMeshSigningKey();
}

export async function consumeCollaborationInvitation(
  input: AcceptCollaborationInvitation & { tokenHash: string; now: string },
): Promise<CollaborationGuestGrant> {
  return getSqlConnection().transaction(async (db) => {
    const value = await db.get("SELECT * FROM collaboration_invitations WHERE token_hash = $1", [input.tokenHash]);
    if (!value) {
      throw new DomainError("collaboration_invitation_unavailable", "The invitation is unavailable or expired.");
    }
    const row = parseCollaborationRecord(InvitationRowSchema, value);
    const invitation = await decodeInvitation(value, db);
    if (invitation.revokedAt !== null || invitation.consumedAt !== null
      || invitation.expiresAt <= input.now) {
      throw new DomainError("collaboration_invitation_unavailable", "The invitation is unavailable or expired.");
    }
    if (!sameCollaborationRoute(input, invitation)) {
      throw new DomainError("collaboration_relay_mismatch", "The invitation route does not match.");
    }
    const controller = await getCollaborationControllerIdentityInternal(db);
    const matchesCurrent = controller !== undefined
      && controller.nodeId === invitation.controller.nodeId
      && controller.publicKey === invitation.controller.publicKey
      && controller.fingerprint === invitation.controller.fingerprint;
    const matchesLegacy = controller?.legacy !== undefined
      && controller.legacy.nodeId === invitation.controller.nodeId
      && controller.legacy.publicKey === invitation.controller.publicKey
      && controller.legacy.fingerprint === invitation.controller.fingerprint;
    if (!matchesCurrent && !matchesLegacy) {
      throw new DomainError("collaboration_controller_mismatch", "The invitation controller identity has changed.");
    }
    if (invitation.workspaceIds.length !== row.workspace_count) {
      throw new DomainError("collaboration_workspace_unavailable", "One or more selected workspaces are unavailable.");
    }
    if (!invitation.allWorkspacesAdmin) await requireCollaborationWorkspaces(row.owner_user_id, invitation.workspaceIds, db);
    if (await db.get("SELECT 1 FROM collaboration_guests WHERE node_id = $1 OR fingerprint = $2",
      [input.guest.nodeId, input.guest.fingerprint])) {
      throw new DomainError("collaboration_identity_already_paired", "Use a new identity for each collaboration pairing.");
    }
    const count = parseCollaborationRecord(z.object({ count: z.number().int() }),
      await db.get("SELECT count(*) AS count FROM collaboration_guests WHERE owner_user_id = $1", [row.owner_user_id]));
    if (count.count >= COLLABORATION_MAX_GUESTS) {
      throw new DomainError("collaboration_guest_limit", "The collaboration guest limit has been reached.");
    }
    const guestId = randomUUID();
    const route = collaborationRoute(invitation);
    await db.run(`
      INSERT INTO collaboration_guests
        (id, owner_user_id, node_id, public_key, fingerprint, name,
         controller_url, relay_url, relay_fingerprint, created_at, revoked_at, all_workspaces_admin,
         controller_key_confirmed_fingerprint)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL, $11, $12)
    `, [guestId, row.owner_user_id, input.guest.nodeId, input.guest.publicKey,
      input.guest.fingerprint, input.name ?? invitation.name,
      route.controllerUrl ?? null, route.relayUrl ?? null, route.relayFingerprint ?? null,
      input.now, invitation.allWorkspacesAdmin ? 1 : 0, invitation.controller.fingerprint]);
    const insert = `
      INSERT INTO collaboration_memberships (guest_id, owner_user_id, workspace_id, permission, revoked_at)
      VALUES ($1, $2, $3, $4, NULL)
    `;
    for (const workspaceId of invitation.workspaceIds) {
      await db.run(insert, [guestId, row.owner_user_id, workspaceId, invitation.workspacePermissions[workspaceId]!]);
    }
    const consumed = await db.run(`
      UPDATE collaboration_invitations SET consumed_at = $1
      WHERE id = $2 AND consumed_at IS NULL AND revoked_at IS NULL
    `, [input.now, invitation.id]);
    if (consumed.changes !== 1) {
      throw new DomainError("collaboration_invitation_unavailable", "The invitation is unavailable or expired.");
    }
    const grant = await getCollaborationGuestByNodeInternal(input.guest.nodeId, db);
    if (!grant) {
      throw new DomainError("collaboration_storage_invalid", "The accepted guest could not be loaded.");
    }
    return grant;
  });
}

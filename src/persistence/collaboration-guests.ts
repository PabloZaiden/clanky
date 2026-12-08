/**
 * Controller-owned guest identities and normalized workspace memberships.
 */

import { z } from "zod";
import type { CollaborationGuestAccess, CollaborationRevocation, CollaborationWorkspacePermission } from "@/shared/collaboration";
import { collaborationRoute } from "@/shared/collaboration";
import { CollaborationGuestGrantSchema, CollaborationWorkspacePermissionSchema } from "@/contracts/schemas/collaboration";
import { DomainError } from "../domain/domain-error";
import { getSqlConnection } from "./database";
import type { SqlExecutor } from "./sql-connection";
import { parseCollaborationRecord } from "./collaboration-storage";
import { maybeDiscardLocalLegacyMeshSigningKey } from "./mesh-node-identity";

const GuestRowSchema = z.object({
  id: z.string(),
  owner_user_id: z.string(),
  owner_username: z.string(),
  node_id: z.string(),
  public_key: z.string(),
  fingerprint: z.string(),
  name: z.string().nullable(),
  created_at: z.string(),
  revoked_at: z.string().nullable(),
  all_workspaces_admin: z.union([z.literal(0), z.literal(1)]),
}).and(z.union([
  z.object({ controller_url: z.string(), relay_url: z.null(), relay_fingerprint: z.null() }),
  z.object({ controller_url: z.null(), relay_url: z.string(), relay_fingerprint: z.string() }),
]));

async function decodeGuest(value: unknown, db: SqlExecutor): Promise<CollaborationGuestAccess> {
  const row = parseCollaborationRecord(GuestRowSchema, value);
  const memberships = row.revoked_at !== null ? [] : row.all_workspaces_admin === 1
    ? await db.all("SELECT id, 'work' AS permission FROM workspaces WHERE user_id = $1 ORDER BY id", [row.owner_user_id])
    : await db.all(`
    SELECT membership.workspace_id AS id, membership.permission FROM collaboration_memberships membership
    JOIN workspaces workspace ON workspace.id = membership.workspace_id
      AND workspace.user_id = membership.owner_user_id
    WHERE membership.guest_id = $1 AND membership.owner_user_id = $2
      AND membership.revoked_at IS NULL
    ORDER BY membership.workspace_id
  `, [row.id, row.owner_user_id]);
  const workspaces = row.revoked_at ? [] : parseCollaborationRecord(z.array(z.object({
    id: z.string().min(1), permission: CollaborationWorkspacePermissionSchema,
  })), memberships);
  const workspaceIds = workspaces.map((entry) => entry.id);
  const grant = parseCollaborationRecord(CollaborationGuestGrantSchema, {
    id: row.id,
    ownerUserId: row.owner_user_id,
    ownerUsername: row.owner_username,
    identity: { nodeId: row.node_id, publicKey: row.public_key, fingerprint: row.fingerprint },
    name: row.name,
    ...collaborationRoute(row.controller_url === null
      ? { relayUrl: row.relay_url, relayFingerprint: row.relay_fingerprint }
      : { controllerUrl: row.controller_url }),
    workspaceIds: row.revoked_at ? [] : workspaceIds,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
  });
  return { ...grant, allWorkspacesAdmin: row.all_workspaces_admin === 1,
    workspacePermissions: Object.fromEntries(workspaces.map((entry) => [entry.id, entry.permission])) };
}

export async function getCollaborationGuestByNodeInternal(
  nodeId: string, db?: SqlExecutor,
): Promise<CollaborationGuestAccess | undefined> {
  // Authority must see the guest and its workspace permissions in one snapshot.
  if (!db) return getSqlConnection().transaction((tx) => getCollaborationGuestByNodeInternal(nodeId, tx));
  const row = await db.get(`
    SELECT guest.*, owner.username AS owner_username FROM collaboration_guests guest
    JOIN webapp_users owner ON owner.id = guest.owner_user_id AND owner.disabled_at IS NULL
    WHERE guest.node_id = $1
  `, [nodeId]);
  return row ? decodeGuest(row, db) : undefined;
}

export async function listCollaborationGuests(ownerUserId: string): Promise<CollaborationGuestAccess[]> {
  const db = getSqlConnection();
  const rows = await db.all(`
    SELECT guest.*, owner.username AS owner_username FROM collaboration_guests guest
    JOIN webapp_users owner ON owner.id = guest.owner_user_id AND owner.disabled_at IS NULL
    WHERE guest.owner_user_id = $1 ORDER BY guest.created_at, guest.id
  `, [ownerUserId]);
  return Promise.all(rows.map((row) => decodeGuest(row, db)));
}

export async function listActiveCollaborationGuestsInternal(): Promise<CollaborationGuestAccess[]> {
  const db = getSqlConnection();
  const rows = await db.all(`
    SELECT guest.*, owner.username AS owner_username FROM collaboration_guests guest
    JOIN webapp_users owner ON owner.id = guest.owner_user_id AND owner.disabled_at IS NULL
    WHERE guest.revoked_at IS NULL ORDER BY guest.id
  `);
  const guests = await Promise.all(rows.map((row) => decodeGuest(row, db)));
  return guests.filter((guest) => guest.allWorkspacesAdmin || guest.workspaceIds.length > 0);
}

export async function updateCollaborationWorkspacePermission(input: {
  ownerUserId: string; guestId: string; workspaceId: string; permission: CollaborationWorkspacePermission;
}): Promise<void> {
  await getSqlConnection().transaction(async (db) => {
    await assertSelectiveGrant(input.ownerUserId, input.guestId, db);
    const result = await db.run(`
      UPDATE collaboration_memberships SET permission = $1
      WHERE guest_id = $2 AND owner_user_id = $3 AND workspace_id = $4 AND revoked_at IS NULL
        AND EXISTS (SELECT 1 FROM collaboration_guests
          WHERE id = $2 AND owner_user_id = $3 AND revoked_at IS NULL)
    `, [input.permission, input.guestId, input.ownerUserId, input.workspaceId]);
    if (result.changes === 0) {
      throw new DomainError("collaboration_workspace_unavailable", "The collaborator's workspace grant is unavailable.");
    }
  });
}

async function assertSelectiveGrant(ownerUserId: string, guestId: string, db: SqlExecutor): Promise<void> {
  if (await db.get(`
    SELECT 1 FROM collaboration_guests WHERE id = $1 AND owner_user_id = $2 AND all_workspaces_admin = 1
  `, [guestId, ownerUserId])) {
    throw new DomainError("collaboration_admin_forbidden",
      "This collaborator has Work access to all workspaces. Revoke the collaborator to remove this access.");
  }
}

export async function getCollaborationGuestControllerKeyConfirmedFingerprint(
  nodeId: string,
): Promise<string | null> {
  const row = await getSqlConnection().get(
    "SELECT controller_key_confirmed_fingerprint FROM collaboration_guests WHERE node_id = $1",
    [nodeId],
  ) as { controller_key_confirmed_fingerprint: string | null } | null;
  return row?.controller_key_confirmed_fingerprint ?? null;
}

export async function confirmCollaborationGuestControllerKey(
  nodeId: string,
  controllerFingerprint: string,
): Promise<void> {
  const result = await getSqlConnection().run(
    `UPDATE collaboration_guests
     SET controller_key_confirmed_fingerprint = $1
     WHERE node_id = $2
       AND revoked_at IS NULL
       AND (controller_key_confirmed_fingerprint IS NULL OR controller_key_confirmed_fingerprint != $1)`,
    [controllerFingerprint, nodeId],
  );
  if (result.changes > 0) {
    await maybeDiscardLocalLegacyMeshSigningKey();
  }
}

export async function migrateCollaborationGuestSigningKey(
  nodeId: string,
  input: {
    oldFingerprint: string;
    newPublicKey: string;
    newFingerprint: string;
    controllerKeyConfirmedFingerprint?: string;
  },
): Promise<CollaborationGuestAccess | undefined> {
  const updated = await getSqlConnection().transaction(async (db) => {
    const result = await db.run(
      `UPDATE collaboration_guests
       SET public_key = $1,
           fingerprint = $2,
           controller_key_confirmed_fingerprint = COALESCE($3, controller_key_confirmed_fingerprint)
       WHERE node_id = $4 AND fingerprint = $5 AND revoked_at IS NULL`,
      [
        input.newPublicKey,
        input.newFingerprint,
        input.controllerKeyConfirmedFingerprint ?? null,
        nodeId,
        input.oldFingerprint,
      ],
    );
    if (result.changes === 0) return undefined;
    return getCollaborationGuestByNodeInternal(nodeId, db);
  });
  if (updated && input.controllerKeyConfirmedFingerprint) {
    await maybeDiscardLocalLegacyMeshSigningKey();
  }
  return updated;
}

export async function revokeCollaborationGuest(
  input: { ownerUserId: string; guestId: string; workspaceId?: string; now: string },
): Promise<CollaborationRevocation | undefined> {
  const revocation = await getSqlConnection().transaction(async (db) => {
    const row = await db.get(`
      SELECT guest.*, owner.username AS owner_username FROM collaboration_guests guest
      JOIN webapp_users owner ON owner.id = guest.owner_user_id AND owner.disabled_at IS NULL
      WHERE guest.id = $1 AND guest.owner_user_id = $2
    `, [input.guestId, input.ownerUserId]);
    if (!row) {
      throw new DomainError("collaboration_guest_not_found", "Guest not found.");
    }
    const guest = await decodeGuest(row, db);
    if (guest.revokedAt !== null) return undefined;
    const wholeGuest = input.workspaceId === undefined;
    if (!wholeGuest) await assertSelectiveGrant(input.ownerUserId, input.guestId, db);
    const workspaceIds = wholeGuest
      ? guest.workspaceIds
      : guest.workspaceIds.filter((id) => id === input.workspaceId);
    if (!wholeGuest && workspaceIds.length === 0) return undefined;
    if (wholeGuest) {
      await db.run("UPDATE collaboration_guests SET revoked_at = $1 WHERE id = $2 AND owner_user_id = $3",
        [input.now, input.guestId, input.ownerUserId]);
      await db.run(`
        UPDATE collaboration_memberships SET revoked_at = $1
        WHERE guest_id = $2 AND owner_user_id = $3 AND revoked_at IS NULL
      `, [input.now, input.guestId, input.ownerUserId]);
    } else {
      await db.run(`
        UPDATE collaboration_memberships SET revoked_at = $1
        WHERE guest_id = $2 AND owner_user_id = $3 AND workspace_id = $4 AND revoked_at IS NULL
      `, [input.now, input.guestId, input.ownerUserId, input.workspaceId!]);
    }
    return { guestId: guest.id, nodeId: guest.identity.nodeId,
      ownerUserId: guest.ownerUserId, workspaceIds, wholeGuest };
  });
  if (revocation) {
    await maybeDiscardLocalLegacyMeshSigningKey();
  }
  return revocation;
}

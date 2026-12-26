/**
 * Validated collaboration storage primitives with explicit owner bindings.
 */

import { z } from "zod";
import { createLogger } from "@pablozaiden/webapp/server";
import type { CurrentUser } from "@/platform/contracts";
import { collaborationRoute } from "@/shared/collaboration";
import type { MeshRelayPeerIdentity } from "@/shared/mesh-relay";
import { MeshRelayPeerIdentitySchema } from "@/contracts/schemas/mesh-relay";
import { DomainError } from "../domain/domain-error";
import { getSqlConnection } from "./database";
import type { SqlExecutor } from "./sql-connection";

const log = createLogger("persistence:collaboration");

export const CollaborationRouteRowSchema = z.union([
  z.object({ controller_url: z.string(), relay_url: z.null(), relay_fingerprint: z.null() }),
  z.object({ controller_url: z.null(), relay_url: z.string(), relay_fingerprint: z.string() }),
]);

export function decodeCollaborationRoute(row: z.infer<typeof CollaborationRouteRowSchema>) {
  return collaborationRoute(row.controller_url === null
    ? { relayUrl: row.relay_url, relayFingerprint: row.relay_fingerprint }
    : { controllerUrl: row.controller_url });
}

export function parseCollaborationRecord<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    log.error("Invalid persisted collaboration metadata", {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join("."),
        code: issue.code,
      })),
    });
    throw new DomainError("collaboration_storage_invalid", "Stored collaboration metadata is invalid.");
  }
  return parsed.data;
}

export async function getCollaborationOwner(
  userId: string, db: SqlExecutor = getSqlConnection(),
): Promise<{ id: string; username: string } | undefined> {
  const row = await db.get(`
    SELECT id, username FROM webapp_users WHERE id = $1 AND disabled_at IS NULL
  `, [userId]);
  return row
    ? parseCollaborationRecord(z.object({ id: z.string().min(1), username: z.string().min(1) }), row)
    : undefined;
}

export async function getCollaborationOwnerUser(userId: string): Promise<CurrentUser | undefined> {
  const row = await getSqlConnection().get(`
    SELECT id, username, role FROM webapp_users WHERE id = $1 AND disabled_at IS NULL
  `, [userId]);
  if (!row) return undefined;
  const user = parseCollaborationRecord(z.object({
    id: z.string().min(1), username: z.string().min(1),
    role: z.enum(["owner", "admin", "user"]),
  }), row);
  return { ...user, isOwner: user.role === "owner", isAdmin: user.role !== "user" };
}

export async function getCollaborationControllerIdentityInternal(
  db: SqlExecutor = getSqlConnection(),
): Promise<(MeshRelayPeerIdentity & { legacy?: MeshRelayPeerIdentity }) | undefined> {
  const row = await db.get(`
    SELECT
      node_id AS "nodeId",
      public_key AS "publicKey",
      fingerprint,
      identity_document AS "identityDocument"
    FROM mesh_node_identity WHERE singleton = 1
  `);
  if (!row) return undefined;
  const parsed = parseCollaborationRecord(
    MeshRelayPeerIdentitySchema.extend({
      identityDocument: z.string().nullable().optional(),
    }),
    row,
  );
  let legacy: MeshRelayPeerIdentity | undefined;
  if (parsed.identityDocument) {
    try {
      const doc = JSON.parse(parsed.identityDocument) as {
        legacySigning?: { publicKey?: unknown; fingerprint?: unknown };
      };
      if (
        typeof doc?.legacySigning?.publicKey === "string"
        && typeof doc?.legacySigning?.fingerprint === "string"
      ) {
        legacy = parseCollaborationRecord(MeshRelayPeerIdentitySchema, {
          nodeId: parsed.nodeId,
          publicKey: doc.legacySigning.publicKey,
          fingerprint: doc.legacySigning.fingerprint,
        });
      }
    } catch {
      // Ignore malformed legacySigning metadata and return the primary identity only.
    }
  }
  return {
    nodeId: parsed.nodeId,
    publicKey: parsed.publicKey,
    fingerprint: parsed.fingerprint,
    ...(legacy ? { legacy } : {}),
  };
}

export async function collaborationWorkspaceExists(
  ownerUserId: string, workspaceId: string, db: SqlExecutor = getSqlConnection(),
): Promise<boolean> {
  return await db.get(`
    SELECT 1 FROM workspaces WHERE id = $1 AND user_id = $2
  `, [workspaceId, ownerUserId]) !== null;
}

export async function requireCollaborationWorkspaces(
  ownerUserId: string, workspaceIds: readonly string[], db: SqlExecutor = getSqlConnection(),
): Promise<void> {
  if (workspaceIds.length === 0 || !await getCollaborationOwner(ownerUserId, db)) {
    throw new DomainError(
      "collaboration_workspace_unavailable",
      "One or more selected workspaces are unavailable.",
    );
  }
  for (const id of workspaceIds) {
    if (!await collaborationWorkspaceExists(ownerUserId, id, db)) {
      throw new DomainError("collaboration_workspace_unavailable", "One or more selected workspaces are unavailable.");
    }
  }
}

export async function getCollaborationResourceBinding(
  _kind: "chat",
  resourceId: string,
  db: SqlExecutor = getSqlConnection(),
): Promise<{ ownerUserId: string; workspaceId: string | null } | undefined> {
  const row = await db.get(`SELECT user_id AS "ownerUserId", workspace_id AS "workspaceId" FROM chats WHERE id = $1`, [resourceId]);
  return row ? parseCollaborationRecord(z.object({
    ownerUserId: z.string().min(1),
    workspaceId: z.string().min(1).nullable(),
  }), row) : undefined;
}

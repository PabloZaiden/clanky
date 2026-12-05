/**
 * Interactive transport principals are immutable and independent of job data.
 */

import { z } from "zod";
import type { CollaborationInteractiveResource } from "@/shared/collaboration";
import { CollaborationInteractiveResourceSchema } from "@/contracts/schemas/collaboration";
import { DomainError } from "../domain/domain-error";
import { getSqlConnection } from "./database";
import type { SqlExecutor } from "./sql-connection";
import { parseCollaborationRecord } from "./collaboration-storage";

const InteractiveBindingSchema = z.object({
  id: z.string().min(1), ownerUserId: z.string().min(1), workspaceId: z.string().min(1).nullable(),
});

async function loadBinding(kind: "terminal" | "preview", id: string, db: SqlExecutor) {
  const row = kind === "terminal"
    ? await db.get(`SELECT id, user_id AS "ownerUserId", workspace_id AS "workspaceId" FROM terminal_sessions WHERE id = $1`, [id])
    : await db.get(`SELECT id, user_id AS "ownerUserId", workspace_id AS "workspaceId" FROM preview_sessions WHERE id = $1`, [id]);
  return row ? parseCollaborationRecord(InteractiveBindingSchema, row) : undefined;
}

function decodeInteractive(value: unknown): CollaborationInteractiveResource {
  const row = parseCollaborationRecord(z.object({
    resource_kind: z.enum(["terminal", "preview"]),
    resource_id: z.string(),
    owner_user_id: z.string(),
    workspace_id: z.string(),
    membership_id: z.string().nullable(),
  }), value);
  return parseCollaborationRecord(CollaborationInteractiveResourceSchema, {
    kind: row.resource_kind, id: row.resource_id, ownerUserId: row.owner_user_id,
    workspaceId: row.workspace_id, membershipId: row.membership_id,
  });
}

export async function getCollaborationInteractiveResource(
  kind: "terminal" | "preview",
  id: string,
  db: SqlExecutor = getSqlConnection(),
): Promise<CollaborationInteractiveResource | undefined> {
  const binding = await loadBinding(kind, id, db);
  if (!binding?.workspaceId) return undefined;
  const row = await db.get(`
    SELECT * FROM collaboration_interactive_resources WHERE resource_kind = $1 AND resource_id = $2
  `, [kind, id]);
  if (!row) {
    return { kind, id, ownerUserId: binding.ownerUserId, workspaceId: binding.workspaceId, membershipId: null };
  }
  const resource = decodeInteractive(row);
  if (resource.ownerUserId !== binding.ownerUserId || resource.workspaceId !== binding.workspaceId) {
    throw new DomainError("collaboration_storage_invalid", "Interactive resource ownership is inconsistent.");
  }
  return resource;
}

export async function claimCollaborationInteractiveResource(
  claim: CollaborationInteractiveResource,
  executor?: SqlExecutor,
): Promise<CollaborationInteractiveResource> {
  const validated = parseCollaborationRecord(CollaborationInteractiveResourceSchema, claim);
  const write = async (db: SqlExecutor) => {
    const binding = await loadBinding(validated.kind, validated.id, db);
    if (!binding || binding.ownerUserId !== validated.ownerUserId || binding.workspaceId !== validated.workspaceId) {
      throw new DomainError("collaboration_resource_unavailable", "The interactive resource is outside the authorized workspace.");
    }
    if (validated.membershipId !== null && !await db.get(`
      SELECT 1 FROM collaboration_guests guest
      JOIN workspaces workspace ON workspace.user_id = guest.owner_user_id AND workspace.id = $1
      WHERE guest.id = $2 AND guest.owner_user_id = $3 AND guest.revoked_at IS NULL
        AND (guest.all_workspaces_admin = 1 OR EXISTS (
          SELECT 1 FROM collaboration_memberships membership
          WHERE membership.guest_id = guest.id AND membership.owner_user_id = guest.owner_user_id
            AND membership.workspace_id = workspace.id AND membership.permission = 'work'
            AND membership.revoked_at IS NULL
        ))
    `, [validated.workspaceId, validated.membershipId, validated.ownerUserId])) {
      throw new DomainError("collaboration_access_denied", "Workspace access is no longer available.");
    }
    await db.run(`
      INSERT INTO collaboration_interactive_resources
        (resource_kind, resource_id, owner_user_id, workspace_id, membership_id)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT(resource_kind, resource_id) DO NOTHING
    `, [validated.kind, validated.id, validated.ownerUserId, validated.workspaceId, validated.membershipId]);
    const stored = await getCollaborationInteractiveResource(validated.kind, validated.id, db);
    if (!stored || stored.membershipId !== validated.membershipId) {
      throw new DomainError("collaboration_interactive_forbidden", "This interactive resource belongs to another participant.");
    }
    return stored;
  };
  return executor ? write(executor) : getSqlConnection().transaction(write);
}

export async function listCollaborationInteractiveResourcesForPrincipal(input: {
  ownerUserId: string; membershipId: string | null; workspaceId?: string; kind?: "terminal" | "preview";
}): Promise<CollaborationInteractiveResource[]> {
  const db = getSqlConnection();
  const rows = await db.all(`
    SELECT * FROM collaboration_interactive_resources
    WHERE owner_user_id = $1 AND membership_id IS NOT DISTINCT FROM $2
      AND (CAST($3 AS TEXT) IS NULL OR workspace_id = $3) AND (CAST($4 AS TEXT) IS NULL OR resource_kind = $4)
    ORDER BY resource_kind, resource_id
  `, [input.ownerUserId, input.membershipId, input.workspaceId ?? null, input.kind ?? null]);
  const resources: CollaborationInteractiveResource[] = [];
  for (const row of rows) {
    const resource = decodeInteractive(row);
    if (await getCollaborationInteractiveResource(resource.kind, resource.id, db)) resources.push(resource);
  }
  return resources;
}

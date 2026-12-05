/**
 * Immutable creator metadata, without activity timestamps or action history.
 */

import { z } from "zod";
import type { CollaborationAuthorship, CollaborationCreator } from "@/shared/collaboration";
import { CollaborationAuthorshipSchema } from "@/contracts/schemas/collaboration";
import { DomainError } from "../domain/domain-error";
import { getSqlConnection } from "./database";
import type { SqlExecutor } from "./sql-connection";
import {
  getCollaborationOwner,
  getCollaborationResourceBinding,
  parseCollaborationRecord,
} from "./collaboration-storage";

export function collaborationCreatorProjection(_kind: "chat", dialect: SqlExecutor["dialect"]): string {
  const table = "chats";
  const resourceKind = "'chat'";
  const jsonObject = (kind: string, id: string, name: string) => {
    const args = `'kind', ${kind}, 'id', ${id}, 'name', ${name}`;
    return dialect === "postgres" ? `CAST(json_build_object(${args}) AS TEXT)` : `json_object(${args})`;
  };
  return `COALESCE(
    (SELECT ${jsonObject("attribution.creator_kind", "attribution.creator_id", "attribution.creator_name")}
      FROM collaboration_authorship attribution
      WHERE attribution.resource_kind = ${resourceKind} AND attribution.resource_id = ${table}.id
        AND attribution.owner_user_id = ${table}.user_id AND attribution.workspace_id = ${table}.workspace_id),
    (SELECT ${jsonObject("'user'", "owner.id", "owner.username")}
      FROM webapp_users owner WHERE owner.id = ${table}.user_id AND owner.disabled_at IS NULL)
  ) AS collaboration_creator_json`;
}

export function collaborationCreatorFromRow(row: Record<string, unknown>): CollaborationCreator | undefined {
  const raw = row["collaboration_creator_json"];
  if (raw === null || raw === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(z.string().parse(raw)) as unknown;
  } catch (cause) {
    throw new DomainError("collaboration_storage_invalid", "Stored creator metadata is invalid.", { cause });
  }
  return parseCollaborationRecord(CollaborationAuthorshipSchema.shape.creator, value);
}

export async function getCollaborationAuthorship(
  kind: "chat",
  resourceId: string,
  ownerUserId: string,
  workspaceId: string,
  db: SqlExecutor = getSqlConnection(),
): Promise<CollaborationAuthorship | undefined> {
  const binding = await getCollaborationResourceBinding(kind, resourceId, db);
  if (!binding || binding.ownerUserId !== ownerUserId || binding.workspaceId !== workspaceId) {
    throw new DomainError("collaboration_resource_unavailable", "The resource is outside the authorized workspace.");
  }
  const value = await db.get(`
    SELECT resource_kind, resource_id, owner_user_id, workspace_id, creator_kind, creator_id, creator_name
    FROM collaboration_authorship
    WHERE resource_kind = $1 AND resource_id = $2 AND owner_user_id = $3 AND workspace_id = $4
  `, [kind, resourceId, ownerUserId, workspaceId]);
  if (value) {
    const row = parseCollaborationRecord(z.object({
      resource_kind: z.literal("chat"), resource_id: z.string(),
      owner_user_id: z.string(), workspace_id: z.string(),
      creator_kind: z.enum(["user", "guest"]), creator_id: z.string(), creator_name: z.string(),
    }), value);
    return parseCollaborationRecord(CollaborationAuthorshipSchema, {
      resourceKind: row.resource_kind, resourceId: row.resource_id,
      ownerUserId: row.owner_user_id, workspaceId: row.workspace_id,
      creator: { kind: row.creator_kind, id: row.creator_id, name: row.creator_name },
    });
  }
  const owner = await getCollaborationOwner(ownerUserId, db);
  return owner ? { resourceKind: kind, resourceId, ownerUserId, workspaceId,
    creator: { kind: "user", id: owner.id, name: owner.username } } : undefined;
}

export async function setCollaborationAuthorshipOnce(
  authorship: CollaborationAuthorship, executor?: SqlExecutor,
): Promise<CollaborationAuthorship> {
  const validated = parseCollaborationRecord(CollaborationAuthorshipSchema, authorship);
  const write = async (db: SqlExecutor) => {
    const binding = await getCollaborationResourceBinding(validated.resourceKind, validated.resourceId, db);
    if (!binding || binding.ownerUserId !== validated.ownerUserId || binding.workspaceId !== validated.workspaceId) {
      throw new DomainError("collaboration_resource_unavailable", "The resource is outside the authorized workspace.");
    }
    await db.run(`
      INSERT INTO collaboration_authorship
        (resource_kind, resource_id, owner_user_id, workspace_id, creator_kind, creator_id, creator_name)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT(resource_kind, resource_id) DO NOTHING
    `, [validated.resourceKind, validated.resourceId, validated.ownerUserId, validated.workspaceId,
      validated.creator.kind, validated.creator.id, validated.creator.name]);
    const stored = await getCollaborationAuthorship(validated.resourceKind, validated.resourceId,
      validated.ownerUserId, validated.workspaceId, db);
    if (!stored) {
      throw new DomainError("collaboration_storage_invalid", "Creator metadata could not be loaded.");
    }
    return stored;
  };
  return executor ? write(executor) : getSqlConnection().transaction(write);
}

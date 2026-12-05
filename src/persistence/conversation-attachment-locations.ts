/**
 * Durable execution-host locations; original attachment bytes stay in messages.
 */

import { createLogger } from "@pablozaiden/webapp/server";
import type { AttachmentContext } from "@/shared/message-attachments";
import type { ExecutionHostBinding } from "@/shared/execution-host";
import { ExecutionHostBindingSchema } from "@/contracts/schemas/execution-host";
import { DomainError } from "../domain/domain-error";
import { getSqlConnection } from "./database";
import type { SqlExecutor } from "./sql-connection";
import { requireResourcePersistenceUserId } from "./ownership";

const log = createLogger("persistence:attachment-locations");

export interface AttachmentLocation {
  id: string;
  executionHost: ExecutionHostBinding;
  directory: string;
}

export async function assertAttachmentContextActive(context: AttachmentContext, db: SqlExecutor = getSqlConnection()): Promise<void> {
  const userId = await requireResourcePersistenceUserId(context.kind, context.id, undefined, db);
  const row = await db.get("SELECT id FROM chats WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL", [context.id, userId]);
  if (!row) {
    throw new DomainError("attachment_context_unavailable", "The attachment conversation is no longer available.");
  }
}

export async function rememberAttachmentLocation(context: AttachmentContext, location: AttachmentLocation): Promise<void> {
  await getSqlConnection().transaction(async (db) => {
    await assertAttachmentContextActive(context, db);
    await db.run(`
      INSERT INTO conversation_attachment_locations
        (user_id, context_kind, context_id, location_id, execution_host_json, directory)
      VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (user_id, context_kind, context_id, location_id) DO NOTHING
    `, [await requireResourcePersistenceUserId(context.kind, context.id, undefined, db), context.kind, context.id, location.id,
      JSON.stringify(location.executionHost), location.directory]);
  });
}

export async function listAttachmentLocations(context: AttachmentContext): Promise<AttachmentLocation[]> {
  const rows = await getSqlConnection().all<{
    location_id: string;
    execution_host_json: string;
    directory: string;
  }>(`
    SELECT location_id, execution_host_json, directory FROM conversation_attachment_locations
    WHERE user_id = $1 AND context_kind = $2 AND context_id = $3
  `, [await requireResourcePersistenceUserId(context.kind, context.id), context.kind, context.id]);
  return rows.map((row) => {
    try {
      return {
        id: row.location_id,
        executionHost: ExecutionHostBindingSchema.parse(JSON.parse(row.execution_host_json)),
        directory: row.directory,
      };
    } catch (error) {
      log.warn("Stored attachment location is invalid", { contextId: context.id, locationId: row.location_id });
      throw new DomainError("attachment_location_invalid", "A saved attachment location is invalid.", { cause: error });
    }
  });
}

export async function forgetAttachmentLocation(context: AttachmentContext, locationId: string): Promise<void> {
  await getSqlConnection().run(`
    DELETE FROM conversation_attachment_locations
    WHERE user_id = $1 AND context_kind = $2 AND context_id = $3 AND location_id = $4
  `, [await requireResourcePersistenceUserId(context.kind, context.id), context.kind, context.id, locationId]);
}

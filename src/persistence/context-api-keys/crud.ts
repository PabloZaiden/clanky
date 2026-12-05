/**
 * Persistence operations for Clanky's managed context-key associations.
 *
 * Plaintext API-key tokens are deliberately not represented by this module.
 */

import type { ManagedContextType } from "@/shared/context-api-key";
import { getSqlExecutor } from "../database";
import { requirePersistenceUserId } from "../ownership";
import { rowToAssociation } from "./helpers";
import type { ContextApiKeyAssociation, NewContextApiKeyAssociation } from "./types";

const COLUMNS = "user_id, workspace_id, context_type, context_id, api_key_id, generation, created_at, revoked_at";

async function listAssociationsForUser(userId: string): Promise<ContextApiKeyAssociation[]> {
  const rows = await getSqlExecutor().all<Record<string, unknown>>(`
    SELECT ${COLUMNS} FROM clanky_context_api_keys
    WHERE user_id = $1
    ORDER BY created_at ASC, generation ASC
  `, [userId]);
  return rows.map(rowToAssociation);
}

export async function createContextApiKeyAssociation(
  association: NewContextApiKeyAssociation,
): Promise<ContextApiKeyAssociation> {
  return await createContextApiKeyAssociationForUser(requirePersistenceUserId(), association);
}

export async function createContextApiKeyAssociationForUser(
  userId: string,
  association: NewContextApiKeyAssociation,
): Promise<ContextApiKeyAssociation> {
  const createdAt = association.createdAt ?? new Date().toISOString();
  await getSqlExecutor().run(`
    INSERT INTO clanky_context_api_keys (${COLUMNS})
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
  `, [
    userId, association.workspaceId, association.contextType, association.contextId,
    association.apiKeyId, association.generation, createdAt, association.revokedAt ?? null,
  ]);
  return {
    userId,
    workspaceId: association.workspaceId,
    contextType: association.contextType,
    contextId: association.contextId,
    apiKeyId: association.apiKeyId,
    generation: association.generation,
    createdAt,
    ...(association.revokedAt !== undefined ? { revokedAt: association.revokedAt } : {}),
  };
}

export async function listContextApiKeyAssociations(): Promise<ContextApiKeyAssociation[]> {
  return listAssociationsForUser(requirePersistenceUserId());
}

export async function listContextApiKeyAssociationsForUser(userId: string): Promise<ContextApiKeyAssociation[]> {
  return listAssociationsForUser(userId);
}

export async function getContextApiKeyAssociationForUser(
  userId: string,
  apiKeyId: string,
): Promise<ContextApiKeyAssociation | undefined> {
  const row = await getSqlExecutor().get<Record<string, unknown>>(`
    SELECT ${COLUMNS} FROM clanky_context_api_keys
    WHERE user_id = $1 AND api_key_id = $2
  `, [userId, apiKeyId]);
  return row ? rowToAssociation(row) : undefined;
}

export async function listContextApiKeyAssociationsForContext(
  workspaceId: string,
  contextType: ManagedContextType,
  contextId: string,
): Promise<ContextApiKeyAssociation[]> {
  return await listContextApiKeyAssociationsForContextForUser(
    requirePersistenceUserId(),
    workspaceId,
    contextType,
    contextId,
  );
}

export async function listContextApiKeyAssociationsForContextForUser(
  userId: string,
  workspaceId: string,
  contextType: ManagedContextType,
  contextId: string,
): Promise<ContextApiKeyAssociation[]> {
  const rows = await getSqlExecutor().all<Record<string, unknown>>(`
    SELECT ${COLUMNS} FROM clanky_context_api_keys
    WHERE user_id = $1 AND workspace_id = $2 AND context_type = $3 AND context_id = $4
    ORDER BY generation ASC
  `, [userId, workspaceId, contextType, contextId]);
  return rows.map(rowToAssociation);
}

export async function getNextContextApiKeyGeneration(
  workspaceId: string,
  contextType: ManagedContextType,
  contextId: string,
): Promise<number> {
  return await getNextContextApiKeyGenerationForUser(
    requirePersistenceUserId(),
    workspaceId,
    contextType,
    contextId,
  );
}

export async function getNextContextApiKeyGenerationForUser(
  userId: string,
  workspaceId: string,
  contextType: ManagedContextType,
  contextId: string,
): Promise<number> {
  const row = await getSqlExecutor().get<{ generation: number }>(`
    SELECT COALESCE(MAX(generation), 0) AS generation
    FROM clanky_context_api_keys
    WHERE user_id = $1 AND workspace_id = $2 AND context_type = $3 AND context_id = $4
  `, [userId, workspaceId, contextType, contextId]);
  return (row?.generation ?? 0) + 1;
}

export async function revokeContextApiKeyAssociation(apiKeyId: string): Promise<boolean> {
  return await revokeContextApiKeyAssociationForUser(requirePersistenceUserId(), apiKeyId);
}

export async function revokeContextApiKeyAssociationForUser(
  userId: string,
  apiKeyId: string,
): Promise<boolean> {
  const result = await getSqlExecutor().run(`
    UPDATE clanky_context_api_keys
    SET revoked_at = COALESCE(revoked_at, $1)
    WHERE user_id = $2 AND api_key_id = $3
  `, [new Date().toISOString(), userId, apiKeyId]);
  return result.changes > 0;
}

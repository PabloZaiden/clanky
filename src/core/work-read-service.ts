/**
 * Source-paged work metadata using the same read envelope and cursor service.
 */
import { createLogger } from "@pablozaiden/webapp/server";
import type { ResourceReadOptions, Page } from "@/contracts/schemas/resource-read";
import type { ExecutionHostRef } from "@/shared";
import { requireExecutionOwnerUserId } from "../context/user-context";
import { listWorkReadIds, listWorkReadWindow, type WorkReadResource, type StoredWorkReadRow } from "../persistence/resource-reads";
import { collectionReadPage, decodeReadCursor, readRevision, resourceKey, fitCompactMetadata } from "../client-sdk/collaboration/resource-read";
import { loadChatMetadata } from "../persistence/chats";
import { loadAutomationRunSummary } from "../persistence/automations";
import { DomainError } from "../domain/domain-error";
import { getExecutionHostRefsByIds } from "../persistence/execution-hosts";
import { getSqlConnection } from "../persistence/database";
import type { SqlExecutor } from "../persistence/sql-connection";

const log = createLogger("core:work-reads");
export type { WorkReadResource } from "../persistence/resource-reads";

function workMetadata(row: StoredWorkReadRow, resource: WorkReadResource, hosts: ReadonlyMap<string, ExecutionHostRef>): Record<string, unknown> {
  if (!row.stateAvailable) log.warn("Compact work state is unavailable", { resource, id: row.id });
  return {
    id: row.id, name: row.name, workspaceId: row.workspaceId, directory: row.directory,
    ...(row.creator ? { creator: row.creator } : {}),
    status: row.status, createdAt: row.createdAt, updatedAt: row.updatedAt,
    lastActivityAt: row.lastActivityAt, lastUserMessageAt: row.lastUserMessageAt,
    model: row.providerID && row.modelID ? { providerID: row.providerID, modelID: row.modelID, variant: row.variant ?? "" } : null,
    source: row.sourceKind === "execution_host" ? {
      kind: "execution_host",
      host: row.executionHostId ? hosts.get(row.executionHostId) ?? null : null,
      directory: row.directory,
    } : { kind: "workspace", workspaceId: row.workspaceId },
    ...(row.automationId ? { automationId: row.automationId, chatId: row.chatId } : {}),
    ...(row.parentChatId ? { parentChatId: row.parentChatId } : {}),
    ...(row.liveVoiceGlobal ? { liveVoiceGlobal: true } : {}),
    ...(row.stateAvailable ? {
      needsInput: row.pendingQuestions + row.pendingPermissions > 0,
      interventionReasons: [
        ...(row.pendingQuestions ? ["question"] : []),
        ...(row.pendingPermissions ? ["permission"] : []),
      ],
      pendingQuestions: row.pendingQuestions, pendingPermissions: row.pendingPermissions,
      pendingInputs: row.pendingInputs,
    } : { stateUnavailable: true }),
    details: { section: "details", item: resourceKey({ id: row.id }) },
  };
}

async function workMetadataWindow(
  rows: StoredWorkReadRow[], resource: WorkReadResource, db: SqlExecutor,
): Promise<Record<string, unknown>[]> {
  const ids = [...new Set(rows.flatMap((row) => row.sourceKind === "execution_host" && row.executionHostId ? [row.executionHostId] : []))];
  const hosts = await getExecutionHostRefsByIds(requireExecutionOwnerUserId(), ids, db);
  return rows.map((row) => workMetadata(row, resource, hosts));
}

export async function readWorkMetadata(input: { resource: WorkReadResource; id: string; maxBytes: number }): Promise<Record<string, unknown> | null> {
  return getSqlConnection().transaction(async (db) => {
    const rows = await listWorkReadWindow({ ...input, userId: requireExecutionOwnerUserId() }, 0, 1, db);
    const metadata = (await workMetadataWindow(rows, input.resource, db))[0];
    return metadata ? fitCompactMetadata(metadata, input.maxBytes) : null;
  });
}

export async function readWorkCollectionItem(input: {
  resource: WorkReadResource; options: ResourceReadOptions; workspaceId?: string; automationId?: string;
}): Promise<unknown> {
  const id = (await listWorkReadIds({ ...input, userId: requireExecutionOwnerUserId() }))
    .find((candidate) => resourceKey({ id: candidate }) === input.options.item);
  if (!id) throw new DomainError("read_item_unavailable", "The selected item is unavailable.");
  return input.resource === "chat" ? await loadChatMetadata(id) : await loadAutomationRunSummary(id);
}

export async function readWorkCollection(input: {
  resource: WorkReadResource; scope: string; options: ResourceReadOptions;
  workspaceId?: string; automationId?: string; baseOffset?: number;
}): Promise<Page<unknown>> {
  const source = { ...input, userId: requireExecutionOwnerUserId() };
  return getSqlConnection().transaction(async (db) => {
    const baseOffset = input.baseOffset ?? 0;
    const ids = (await listWorkReadIds(source, db)).slice(baseOffset);
    const revision = readRevision(ids);
    const cursor = decodeReadCursor({ ...input.options, scope: input.scope, revision });
    const rows = await listWorkReadWindow(source, cursor.position + baseOffset, (input.options.limit ?? 20) + 1, db);
    const summaries = await workMetadataWindow(rows, input.resource, db);
    return collectionReadPage({
      source: summaries, options: input.options, scope: input.scope,
      revision, startPosition: cursor.position, totalCount: ids.length,
    });
  });
}

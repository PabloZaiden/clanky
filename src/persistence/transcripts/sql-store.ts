/**
 * Shared SQL implementation for conversation transcript stores.
 *
 * Resource-specific adapters live in separate modules; this file owns only
 * the parameterized persistence operations.
 */
import type { SqlExecutor } from "../sql-connection";
import {
  hasToolCallImagePreview,
  isCountedAssistantResponse,
  getMessageAttachmentKind,
  TRANSCRIPT_PAGE_SIZE,
} from "@/shared";
import type {
  ChatTranscriptStorageEntry,
  TranscriptChangeSet,
  PersistedMessage,
  ConversationLogEntry,
  ToolCallRecord,
  TranscriptSnapshotOptions,
} from "@/shared";
import { getSqlConnection } from "../database";
import { assertResourcePersistenceUser, requireResourcePersistenceUserId } from "../ownership";
import { invalidateChatMetadata } from "../chats/metadata-cache";
import {
  decodeTranscriptCursor,
  encodeTranscriptCursor,
  TranscriptCursorError,
} from "./cursor";
import {
  getToolPayload,
  isPersistedMessage,
  isConversationLogEntry,
  rowToStorageEntry,
  serializeJson,
} from "./codec";
import {
  getTranscriptEntryKey as getEntryKey,
  getTranscriptRevision as getRevision,
  getTranscriptStateEntries,
  sortTranscriptStateEntries as sortStateEntries,
} from "./projection";
import { getTranscriptTableConfig as getTableConfig } from "./table-config";
import type {
  TranscriptEntriesPage,
  TranscriptMeta,
  TranscriptResource,
  TranscriptResponseRow,
  TranscriptRow,
  TranscriptStorageCursor,
  TranscriptStoragePage,
  TranscriptStateEntry,
  TranscriptStateLike,
} from "./types";

let nextLiveTranscriptSequence = Math.floor(Date.now() * 1000);
const summaryToolInputSql = (db: SqlExecutor) => `CASE
  WHEN tool_name IN ('clanky_html_preview', 'clanky_html_render')
    OR substr(tool_name, length(tool_name) - length('clanky_html_preview')) IN ('_clanky_html_preview', '.clanky_html_preview')
    OR substr(tool_name, length(tool_name) - length('clanky_html_render')) IN ('_clanky_html_render', '.clanky_html_render')
  THEN ${db.dialect === "sqlite"
    ? "CASE WHEN json_type(tool_input) = 'object' THEN json_remove(tool_input, '$.html') ELSE NULL END"
    : `CASE WHEN pg_input_is_valid(tool_input, 'jsonb') THEN
        CASE WHEN jsonb_typeof(CAST(tool_input AS jsonb)) = 'object'
          THEN CAST(CAST(tool_input AS jsonb) - 'html' AS TEXT) END
      END`}
  ELSE tool_input END AS tool_input`;

const countedResponseSql = (db: SqlExecutor) => db.dialect === "sqlite"
  ? `CASE WHEN json_valid(payload) = 1 THEN
      json_extract(payload, '$.role') = 'assistant'
      AND json_type(payload, '$.content') = 'text'
      AND (json_extract(payload, '$.content') <> ''
        OR json_array_length(payload, '$.attachments') > 0)
    ELSE 0 END`
  : `CASE WHEN pg_input_is_valid(payload, 'jsonb') THEN
      CAST(payload AS jsonb)->>'role' = 'assistant'
      AND jsonb_typeof(CAST(payload AS jsonb)->'content') = 'string'
      AND (CAST(payload AS jsonb)->>'content' <> ''
        OR (jsonb_typeof(CAST(payload AS jsonb)->'attachments') = 'array'
          AND CAST(payload AS jsonb)->'attachments'->0 IS NOT NULL))
    ELSE FALSE END`;

function allocateLiveTranscriptSequence(): number {
  nextLiveTranscriptSequence += 1;
  return nextLiveTranscriptSequence;
}

async function upsertEntry(
  db: SqlExecutor,
  resource: TranscriptResource,
  resourceId: string,
  userId: string,
  entry: Pick<TranscriptStateEntry, "id" | "kind" | "timestamp" | "payload">,
  sequence: number,
  now: string,
): Promise<void> {
  const config = getTableConfig(resource);
  const tool = getToolPayload(entry);
  const payload = tool ? {} : entry.payload;
  const input = tool?.input === undefined ? null : serializeJson(tool.input);
  const output = tool?.output === undefined ? null : serializeJson(tool.output);
  const extras = tool?.extras === undefined ? null : serializeJson(tool.extras);
  const message = entry.kind === "message" && isPersistedMessage(entry.payload) ? entry.payload : null;

  await db.run(`
    INSERT INTO ${config.entriesTable} (
      ${config.resourceColumn}, user_id, entry_id, kind, timestamp, sequence,
      payload, message_role, tool_name, tool_status, tool_input, tool_output, tool_extras, tool_has_image_preview,
      message_has_files, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
    ON CONFLICT(${config.resourceColumn}, entry_id) DO UPDATE SET
      user_id = excluded.user_id,
      kind = excluded.kind,
      timestamp = excluded.timestamp,
      sequence = excluded.sequence,
      payload = excluded.payload,
      message_role = excluded.message_role,
      tool_name = excluded.tool_name,
      tool_status = excluded.tool_status,
      tool_input = excluded.tool_input,
      tool_output = excluded.tool_output,
      tool_extras = excluded.tool_extras,
      tool_has_image_preview = excluded.tool_has_image_preview,
      message_has_files = excluded.message_has_files,
      updated_at = excluded.updated_at
  `, [
    resourceId,
    userId,
    getEntryKey(entry.kind, entry.id),
    entry.kind,
    entry.timestamp,
    sequence,
    serializeJson(payload),
    message?.role ?? null,
    tool?.name ?? null,
    tool?.status ?? null,
    input,
    output,
    extras,
    tool && hasToolCallImagePreview(tool) ? 1 : 0,
    message?.attachments?.some((attachment) =>
      getMessageAttachmentKind(attachment) === "file" || message.question?.imageDelivery === "file") ? 1 : 0,
    now,
    now,
  ]);
}

async function updateMeta(
  db: SqlExecutor,
  resource: TranscriptResource,
  resourceId: string,
  userId: string,
  revision: string,
  entryCount: number,
  now: string,
): Promise<void> {
  const config = getTableConfig(resource);
  await db.run(`
    INSERT INTO ${config.metaTable} (${config.resourceColumn}, user_id, revision, entry_count, updated_at)
    VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT(${config.resourceColumn}) DO UPDATE SET
      user_id = excluded.user_id,
      revision = excluded.revision,
      entry_count = excluded.entry_count,
      updated_at = excluded.updated_at
  `, [resourceId, userId, revision, entryCount, now]);
}

export async function replaceTranscriptEntriesForUserInTransaction(
  db: SqlExecutor,
  resource: TranscriptResource,
  resourceId: string,
  userId: string,
  state: TranscriptStateLike,
  shouldIncludeLog: (entry: ConversationLogEntry) => boolean = () => true,
): Promise<void> {
  await assertResourcePersistenceUser(resource === "automation_run" ? "automation-run" : resource, resourceId, userId, db);
  const config = getTableConfig(resource);
  const entries = sortStateEntries(getTranscriptStateEntries(state, shouldIncludeLog));
  const now = new Date().toISOString();

  await db.run(`DELETE FROM ${config.entriesTable} WHERE ${config.resourceColumn} = $1 AND user_id = $2`, [resourceId, userId]);
  for (const [sequence, entry] of entries.entries()) {
    await upsertEntry(db, resource, resourceId, userId, entry, sequence, now);
  }
  await updateMeta(db, resource, resourceId, userId, getRevision(entries, now), entries.length, now);
}

export async function replaceTranscriptEntriesForUser(
  resource: TranscriptResource,
  resourceId: string,
  userId: string,
  state: TranscriptStateLike,
  shouldIncludeLog: (entry: ConversationLogEntry) => boolean = () => true,
): Promise<void> {
  const db = getSqlConnection();
  await db.transaction((tx) =>
    replaceTranscriptEntriesForUserInTransaction(
      tx,
      resource,
      resourceId,
      userId,
      state,
      shouldIncludeLog,
    ));
  if (resource === "chat") invalidateChatMetadata(db, userId, resourceId);
}

export async function replaceTranscriptEntries(
  resource: TranscriptResource,
  resourceId: string,
  state: TranscriptStateLike,
  shouldIncludeLog?: (entry: ConversationLogEntry) => boolean,
): Promise<void> {
  return replaceTranscriptEntriesForUser(
    resource,
    resourceId,
    await requireResourcePersistenceUserId(resource === "automation_run" ? "automation-run" : resource, resourceId),
    state,
    shouldIncludeLog,
  );
}

export async function syncTranscriptEntriesInTransaction(
  db: SqlExecutor,
  resource: TranscriptResource,
  resourceId: string,
  userId: string,
  previousState: TranscriptStateLike,
  nextState: TranscriptStateLike,
  shouldIncludeLog: (entry: ConversationLogEntry) => boolean = () => true,
): Promise<void> {
  await assertResourcePersistenceUser(resource === "automation_run" ? "automation-run" : resource, resourceId, userId, db);
  const config = getTableConfig(resource);
  const previousEntries = new Map(
    getTranscriptStateEntries(previousState, shouldIncludeLog)
      .map((entry) => [getEntryKey(entry.kind, entry.id), entry]),
  );
  const nextEntries = sortStateEntries(getTranscriptStateEntries(nextState, shouldIncludeLog));
  const nextEntryKeys = new Set(nextEntries.map((entry) => getEntryKey(entry.kind, entry.id)));
  const existingSequenceRows = await db.all<{ entry_id: string; sequence: number }>(`
    SELECT entry_id, sequence
    FROM ${config.entriesTable}
    WHERE ${config.resourceColumn} = $1 AND user_id = $2
  `, [resourceId, userId]);
  const existingSequences = new Map(
    existingSequenceRows.map((row) => [row.entry_id, row.sequence]),
  );
  const existingMeta = await db.get<{ revision: string }>(`
    SELECT revision
    FROM ${config.metaTable}
    WHERE ${config.resourceColumn} = $1 AND user_id = $2
  `, [resourceId, userId]);
  let transcriptChanged = existingMeta === null;
  const maxSequenceRow = await db.get<{ sequence: number }>(`
    SELECT COALESCE(MAX(sequence), -1) AS sequence
    FROM ${config.entriesTable}
    WHERE ${config.resourceColumn} = $1 AND user_id = $2
  `, [resourceId, userId]);
  let nextSequence = (maxSequenceRow?.sequence ?? -1) + 1;
  const now = new Date().toISOString();

  for (const entry of nextEntries) {
    const entryKey = getEntryKey(entry.kind, entry.id);
    const previous = previousEntries.get(entryKey);
    if (
      previous
      && existingSequences.has(entryKey)
      && previous.timestamp === entry.timestamp
      && serializeJson(previous.payload) === serializeJson(entry.payload)
    ) {
      continue;
    }

    const sequence = existingSequences.get(entryKey) ?? nextSequence++;
    await upsertEntry(db, resource, resourceId, userId, entry, sequence, now);
    transcriptChanged = true;
  }

  for (const entryKey of existingSequences.keys()) {
    if (!nextEntryKeys.has(entryKey)) {
      await db.run(`
        DELETE FROM ${config.entriesTable}
        WHERE ${config.resourceColumn} = $1 AND user_id = $2 AND entry_id = $3
      `, [resourceId, userId, entryKey]);
      transcriptChanged = true;
    }
  }

  if (transcriptChanged) {
    await updateMeta(db, resource, resourceId, userId, getRevision(nextEntries, now), nextEntries.length, now);
  }
}

/**
 * Apply only the entries changed by an active stream.
 *
 * This path intentionally does not hydrate the transcript, enumerate existing
 * rows, calculate MAX(sequence), or serialize unchanged payloads. Each
 * resource owner supplies the current entry count from its in-memory state.
 */
export async function applyTranscriptChangeSetInTransaction(
  db: SqlExecutor,
  resource: TranscriptResource,
  resourceId: string,
  userId: string,
  changes: TranscriptChangeSet,
): Promise<void> {
  await assertResourcePersistenceUser(resource === "automation_run" ? "automation-run" : resource, resourceId, userId, db);
  if (changes.upserts.length === 0 && changes.deletes.length === 0) {
    if (changes.revision !== undefined) {
      const now = new Date().toISOString();
      await updateMeta(
        db,
        resource,
        resourceId,
        userId,
        changes.revision,
        changes.entryCount,
        now,
      );
    }
    return;
  }

  const config = getTableConfig(resource);
  const now = new Date().toISOString();
  const existingSequenceSql = `
    SELECT sequence
    FROM ${config.entriesTable}
    WHERE ${config.resourceColumn} = $1 AND user_id = $2 AND entry_id = $3
    LIMIT 1
  `;
  const deleteSql = `
    DELETE FROM ${config.entriesTable}
    WHERE ${config.resourceColumn} = $1 AND user_id = $2 AND entry_id = $3
  `;

  for (const entry of changes.deletes) {
    await db.run(deleteSql, [resourceId, userId, getEntryKey(entry.kind, entry.id)]);
  }

  for (const entry of changes.upserts) {
    const entryKey = getEntryKey(entry.kind, entry.id);
    const existing = entry.sequence === undefined
      ? await db.get<{ sequence: number }>(existingSequenceSql, [resourceId, userId, entryKey])
      : null;
    await upsertEntry(
      db,
      resource,
      resourceId,
      userId,
      entry,
      entry.sequence ?? existing?.sequence ?? allocateLiveTranscriptSequence(),
      now,
    );
  }

  await updateMeta(
    db,
    resource,
    resourceId,
    userId,
    changes.revision ?? `${now}:${changes.entryCount}:${crypto.randomUUID()}`,
    changes.entryCount,
    now,
  );
}

export async function syncTranscriptEntries(
  resource: TranscriptResource,
  resourceId: string,
  previousState: TranscriptStateLike,
  nextState: TranscriptStateLike,
  shouldIncludeLog?: (entry: ConversationLogEntry) => boolean,
): Promise<void> {
  const db = getSqlConnection();
  const userId = await requireResourcePersistenceUserId(resource === "automation_run" ? "automation-run" : resource, resourceId);
  await db.transaction((tx) =>
    syncTranscriptEntriesInTransaction(
      tx,
      resource,
      resourceId,
      userId,
      previousState,
      nextState,
      shouldIncludeLog,
    ));
  if (resource === "chat") invalidateChatMetadata(db, userId, resourceId);
}

export async function getTranscriptMetaForUser(
  resource: TranscriptResource,
  resourceId: string,
  userId: string,
  db: SqlExecutor = getSqlConnection(),
): Promise<TranscriptMeta | null> {
  await assertResourcePersistenceUser(resource === "automation_run" ? "automation-run" : resource, resourceId, userId, db);
  const config = getTableConfig(resource);
  const row = await db.get<{ revision: string; entry_count: number }>(`
    SELECT revision, entry_count
    FROM ${config.metaTable}
    WHERE ${config.resourceColumn} = $1 AND user_id = $2
  `, [resourceId, userId]);
  return row ? { revision: row.revision, entryCount: row.entry_count } : null;
}

export async function getTranscriptMeta(resource: TranscriptResource, resourceId: string): Promise<TranscriptMeta | null> {
  return getTranscriptMetaForUser(resource, resourceId, await requireResourcePersistenceUserId(resource === "automation_run" ? "automation-run" : resource, resourceId));
}

export async function getConversationMessageIdsForUser(
  resource: TranscriptResource,
  resourceId: string,
  userId: string,
  db: SqlExecutor = getSqlConnection(),
): Promise<string[]> {
  await assertResourcePersistenceUser(resource === "automation_run" ? "automation-run" : resource, resourceId, userId, db);
  const config = getTableConfig(resource);
  const rows = await db.all<{ entry_id: string }>(`
    SELECT entry_id FROM ${config.entriesTable}
    WHERE ${config.resourceColumn} = $1 AND user_id = $2 AND kind = 'message'
    ORDER BY timestamp ASC, sequence ASC, entry_id ASC
  `, [resourceId, userId]);
  return rows.map((row) => row.entry_id);
}

export async function getConversationMessageWindowForUser(input: {
  resource: TranscriptResource; resourceId: string; userId: string; position: number; limit: number;
}, db: SqlExecutor = getSqlConnection()): Promise<PersistedMessage[]> {
  await assertResourcePersistenceUser(input.resource === "automation_run" ? "automation-run" : input.resource, input.resourceId, input.userId, db);
  const config = getTableConfig(input.resource);
  const rows = await db.all<TranscriptRow>(`
    SELECT entry_id, kind, timestamp, sequence, payload, updated_at,
      NULL AS tool_name, NULL AS tool_status, NULL AS tool_input,
      NULL AS tool_output, NULL AS tool_extras, 0 AS tool_has_output
    FROM ${config.entriesTable}
    WHERE ${config.resourceColumn} = $1 AND user_id = $2 AND kind = 'message'
    ORDER BY timestamp ASC, sequence ASC, entry_id ASC
    LIMIT $3 OFFSET $4
  `, [input.resourceId, input.userId, input.limit, input.position]);
  return rows.map((row) => {
    const entry = rowToStorageEntry(row, false, input.resource);
    if (!entry || !isPersistedMessage(entry.payload)) {
      throw new Error("Conversation contains an unreadable persisted message.");
    }
    return entry.payload;
  });
}

export async function getConversationAdmissionsForUser(
  resource: TranscriptResource,
  resourceId: string,
  userId: string,
  db: SqlExecutor = getSqlConnection(),
): Promise<Array<{ inputId: string; nativeMessageId: string | null; status: string }>> {
  await assertResourcePersistenceUser(resource === "automation_run" ? "automation-run" : resource, resourceId, userId, db);
  if (resource === "subagent") return [];
  const target = resource === "automation_run"
    ? await db.get<{ chat_id: string | null }>("SELECT chat_id FROM automation_runs WHERE id = $1 AND user_id = $2", [resourceId, userId]) : null;
  const id = resource === "automation_run" ? target?.chat_id : resourceId;
  if (!id) return [];
  const postgresInputs = "(CASE WHEN pg_input_is_valid(harness_state_json, 'jsonb') THEN CAST(harness_state_json AS jsonb) END)->'inputs'";
  return db.all(db.dialect === "sqlite" ? `
    SELECT
      json_extract(value, '$.admission.inputId') AS "inputId",
      json_extract(value, '$.admission.nativeMessageId') AS "nativeMessageId",
      json_extract(value, '$.admission.status') AS status
    FROM chats, json_each(
      CASE WHEN json_valid(harness_state_json) THEN harness_state_json ELSE '{}' END, '$.inputs'
    )
    WHERE chats.id = $1 AND user_id = $2 AND json_valid(value)
  ` : `
    SELECT value #>> '{admission,inputId}' AS "inputId",
      value #>> '{admission,nativeMessageId}' AS "nativeMessageId",
      value #>> '{admission,status}' AS status
    FROM chats, jsonb_array_elements(CASE WHEN jsonb_typeof(${postgresInputs}) = 'array'
      THEN ${postgresInputs} ELSE '[]'::jsonb END)
    WHERE chats.id = $1 AND user_id = $2
  `, [id, userId]);
}

export async function listTranscriptEntriesForUser(
  resource: TranscriptResource,
  resourceId: string,
  userId: string,
  includeToolPayload = false,
  db: SqlExecutor = getSqlConnection(),
): Promise<ChatTranscriptStorageEntry[]> {
  await assertResourcePersistenceUser(resource === "automation_run" ? "automation-run" : resource, resourceId, userId, db);
  const config = getTableConfig(resource);

  const rows = await db.all<TranscriptRow>(`
    SELECT entry_id, kind, timestamp, sequence, payload,
      updated_at,
      tool_name, tool_status, ${includeToolPayload ? "tool_input, tool_output, tool_extras" : `${summaryToolInputSql(db)}, NULL AS tool_output, NULL AS tool_extras`},
      CASE WHEN tool_output IS NOT NULL THEN 1 ELSE 0 END AS tool_has_output,
      tool_has_image_preview
    FROM ${config.entriesTable}
    WHERE ${config.resourceColumn} = $1 AND user_id = $2
    ORDER BY timestamp DESC, sequence DESC, kind DESC, entry_id DESC
  `, [resourceId, userId]);

  return rows
    .map((row) => rowToStorageEntry(row, includeToolPayload, resource))
    .filter((entry): entry is ChatTranscriptStorageEntry => entry !== null);
}

export async function listTranscriptEntriesAfterForUser(
  resource: TranscriptResource,
  resourceId: string,
  userId: string,
  options: {
    after?: TranscriptStorageCursor;
    limit: number;
    includeToolPayload?: boolean;
    fileAttachmentsOnly?: boolean;
  },
): Promise<TranscriptStoragePage> {
  const db = getSqlConnection();
  await assertResourcePersistenceUser(resource === "automation_run" ? "automation-run" : resource, resourceId, userId, db);
  const MAX_TRANSCRIPT_STORAGE_PAGE_SIZE = 256;
  if (
    !Number.isInteger(options.limit)
    || options.limit < 1
    || options.limit > MAX_TRANSCRIPT_STORAGE_PAGE_SIZE
  ) {
    throw new RangeError(
      `Transcript storage page limit must be between 1 and ${MAX_TRANSCRIPT_STORAGE_PAGE_SIZE}.`,
    );
  }

  const config = getTableConfig(resource);
  const cursor = options.after;
  const afterClause = cursor
    ? "AND (timestamp, sequence, kind, entry_id) > ($3, $4, $5, $6)"
    : "";
  const cursorParameters = cursor
    ? [cursor.timestamp, cursor.sequence, cursor.kind, cursor.entryId]
    : [];
  const includeToolPayload = options.includeToolPayload ?? false;
  const rows = await db.all<TranscriptRow>(`
    SELECT entry_id, kind, timestamp, sequence, payload,
      updated_at,
      tool_name, tool_status,
      ${includeToolPayload ? "tool_input, tool_output, tool_extras" : `${summaryToolInputSql(db)}, NULL AS tool_output, NULL AS tool_extras`},
      CASE WHEN tool_output IS NOT NULL THEN 1 ELSE 0 END AS tool_has_output,
      tool_has_image_preview
    FROM ${config.entriesTable}
    WHERE ${config.resourceColumn} = $1 AND user_id = $2
      ${options.fileAttachmentsOnly ? "AND message_has_files = 1" : ""}
      ${afterClause}
    ORDER BY timestamp ASC, sequence ASC, kind ASC, entry_id ASC
    LIMIT $${3 + cursorParameters.length}
  `, [
    resourceId,
    userId,
    ...cursorParameters,
    options.limit,
  ]);
  const decoded = rows.map((row) => rowToStorageEntry(row, includeToolPayload, resource));
  const entries = decoded.filter(
    (entry): entry is ChatTranscriptStorageEntry => entry !== null,
  );
  const last = rows.at(-1);

  return {
    entries,
    rowCount: rows.length,
    invalidEntryCount: rows.length - entries.length,
    ...(rows.length === options.limit && last
      ? {
          nextCursor: {
            entryId: last.entry_id,
            timestamp: last.timestamp,
            sequence: last.sequence,
            kind: last.kind,
          },
        }
      : {}),
  };
}

async function getTranscriptResponseCount(
  db: SqlExecutor,
  resource: TranscriptResource,
  resourceId: string,
  userId: string,
): Promise<number> {
  const config = getTableConfig(resource);
  const row = await db.get<{ count: number }>(`
    SELECT COUNT(*) AS count
    FROM ${config.entriesTable}
    WHERE ${config.resourceColumn} = $1
      AND user_id = $2
      AND kind = 'message'
      AND message_role = 'assistant'
      AND ${countedResponseSql(db)}
  `, [resourceId, userId]);
  return row?.count ?? 0;
}

async function getEntriesBetween(
  db: SqlExecutor,
  resource: TranscriptResource,
  resourceId: string,
  userId: string,
  lower: TranscriptResponseRow,
  upper: TranscriptResponseRow | null,
): Promise<ChatTranscriptStorageEntry[]> {
  const config = getTableConfig(resource);
  const rows = await db.all<TranscriptRow>(`
    SELECT entry_id, kind, timestamp, sequence, payload,
      updated_at,
      tool_name, tool_status, ${summaryToolInputSql(db)}, NULL AS tool_output, NULL AS tool_extras,
      CASE WHEN tool_output IS NOT NULL THEN 1 ELSE 0 END AS tool_has_output,
      tool_has_image_preview
    FROM ${config.entriesTable}
    WHERE ${config.resourceColumn} = $1 AND user_id = $2
      AND (timestamp, sequence, entry_id) >= ($3, $4, $5)
      ${upper ? "AND (timestamp, sequence, entry_id) < ($6, $7, $8)" : ""}
    ORDER BY timestamp ASC, sequence ASC, kind ASC, entry_id ASC
  `, [
    resourceId, userId, lower.timestamp, lower.sequence, lower.entry_id,
    ...(upper ? [upper.timestamp, upper.sequence, upper.entry_id] : []),
  ]);

  return rows
    .map((row) => rowToStorageEntry(row, false, resource))
    .filter((entry): entry is ChatTranscriptStorageEntry => entry !== null);
}

async function hasOlderTranscriptResponses(
  db: SqlExecutor,
  resource: TranscriptResource,
  resourceId: string,
  userId: string,
  oldest: TranscriptResponseRow,
): Promise<boolean> {
  const config = getTableConfig(resource);
  const row = await db.get(`
    SELECT 1 AS present
    FROM ${config.entriesTable}
    WHERE ${config.resourceColumn} = $1 AND user_id = $2
      AND kind = 'message'
      AND message_role = 'assistant'
      AND ${countedResponseSql(db)}
      AND (timestamp, sequence, entry_id) < ($3, $4, $5)
    LIMIT 1
  `, [resourceId, userId, oldest.timestamp, oldest.sequence, oldest.entry_id]);
  return row !== null;
}

async function getResponseWindowStart(db: SqlExecutor, { resource, resourceId, userId, oldest }: {
  resource: TranscriptResource;
  resourceId: string;
  userId: string;
  oldest: TranscriptResponseRow;
}): Promise<TranscriptResponseRow> {
  const config = getTableConfig(resource);
  return await db.get<TranscriptResponseRow>(`
    SELECT entry_id, timestamp, sequence
    FROM ${config.entriesTable}
    WHERE ${config.resourceColumn} = $1 AND user_id = $2
      AND kind = 'message'
      AND message_role = 'user'
      AND (timestamp, sequence, entry_id) < ($3, $4, $5)
    ORDER BY timestamp DESC, sequence DESC, entry_id DESC
    LIMIT 1
  `, [resourceId, userId, oldest.timestamp, oldest.sequence, oldest.entry_id]) ?? oldest;
}

export async function listTranscriptEntriesPageForUser(
  resource: TranscriptResource,
  resourceId: string,
  userId: string,
  options: TranscriptSnapshotOptions = {},
): Promise<TranscriptEntriesPage> {
  const db = getSqlConnection();
  return db.transaction((tx) => readTranscriptEntriesPage(tx, resource, resourceId, userId, options));
}

async function readTranscriptEntriesPage(
  db: SqlExecutor,
  resource: TranscriptResource,
  resourceId: string,
  userId: string,
  options: TranscriptSnapshotOptions,
): Promise<TranscriptEntriesPage> {
  await assertResourcePersistenceUser(resource === "automation_run" ? "automation-run" : resource, resourceId, userId, db);
  if ([options.full, options.before, options.since].filter(Boolean).length > 1) {
    throw new TranscriptCursorError("Transcript window options cannot be combined");
  }

  const totalResponses = await getTranscriptResponseCount(db, resource, resourceId, userId);
  if (options.since) {
    const cursor = decodeTranscriptCursor(resource, resourceId, userId, options.since);
    const oldest = { entry_id: cursor.entryId, timestamp: cursor.timestamp, sequence: cursor.sequence };
    const entries = await getEntriesBetween(
      db, resource, resourceId, userId, await getResponseWindowStart(db, { resource, resourceId, userId, oldest }), null,
    );
    const hasOlder = await hasOlderTranscriptResponses(db, resource, resourceId, userId, oldest);
    return {
      entries,
      totalResponses,
      loadedResponses: entries.filter((entry) => (
        entry.kind === "message" && isPersistedMessage(entry.payload) && isCountedAssistantResponse(entry.payload)
      )).length,
      hasOlder,
      ...(hasOlder ? { nextCursor: options.since } : {}),
    };
  }
  if (options.full || (!options.before && totalResponses <= TRANSCRIPT_PAGE_SIZE)) {
    return {
      entries: await listTranscriptEntriesForUser(resource, resourceId, userId, false, db),
      totalResponses,
      loadedResponses: totalResponses,
      hasOlder: false,
    };
  }

  const config = getTableConfig(resource);
  const cursor = options.before
    ? decodeTranscriptCursor(resource, resourceId, userId, options.before)
    : null;
  const responseRows = await db.all<TranscriptResponseRow>(`
    SELECT entry_id, timestamp, sequence
    FROM ${config.entriesTable}
    WHERE ${config.resourceColumn} = $1 AND user_id = $2
      AND kind = 'message'
      AND message_role = 'assistant'
      AND ${countedResponseSql(db)}
      ${cursor ? "AND (timestamp, sequence, entry_id) < ($3, $4, $5)" : ""}
    ORDER BY timestamp DESC, sequence DESC, entry_id DESC
    LIMIT $${cursor ? 6 : 3}
  `, [
    resourceId,
    userId,
    ...(cursor ? [cursor.timestamp, cursor.sequence, cursor.entryId] : []),
    TRANSCRIPT_PAGE_SIZE,
  ]);

  if (responseRows.length === 0) {
    return {
      entries: [],
      totalResponses,
      loadedResponses: 0,
      hasOlder: false,
    };
  }

  const oldest = responseRows[responseRows.length - 1]!;
  const lower = await getResponseWindowStart(db, { resource, resourceId, userId, oldest });
  const hasOlder = await hasOlderTranscriptResponses(db, resource, resourceId, userId, oldest);
  const upper = cursor
    ? {
        entry_id: cursor.entryId,
        timestamp: cursor.timestamp,
        sequence: cursor.sequence,
      }
    : null;

  return {
    entries: await getEntriesBetween(db, resource, resourceId, userId, lower, upper),
    totalResponses,
    loadedResponses: responseRows.length,
    hasOlder,
    ...(hasOlder ? { nextCursor: encodeTranscriptCursor(resource, resourceId, userId, oldest) } : {}),
  };
}

export async function listTranscriptEntries(
  resource: TranscriptResource,
  resourceId: string,
  includeToolPayload = false,
): Promise<ChatTranscriptStorageEntry[]> {
  return listTranscriptEntriesForUser(
    resource,
    resourceId,
    await requireResourcePersistenceUserId(resource === "automation_run" ? "automation-run" : resource, resourceId),
    includeToolPayload,
  );
}

export async function listTranscriptEntriesPage(
  resource: TranscriptResource,
  resourceId: string,
  options: TranscriptSnapshotOptions = {},
): Promise<TranscriptEntriesPage> {
  return listTranscriptEntriesPageForUser(
    resource,
    resourceId,
    await requireResourcePersistenceUserId(resource === "automation_run" ? "automation-run" : resource, resourceId),
    options,
  );
}

export async function getTranscriptSnapshot(
  resource: TranscriptResource,
  resourceId: string,
  options: TranscriptSnapshotOptions,
): Promise<{ meta: TranscriptMeta; page: TranscriptEntriesPage } | null> {
  return getSqlConnection().transaction(async (tx) => {
    const userId = await requireResourcePersistenceUserId(
      resource === "automation_run" ? "automation-run" : resource, resourceId, undefined, tx);
    const meta = await getTranscriptMetaForUser(resource, resourceId, userId, tx);
    return meta ? { meta, page: await readTranscriptEntriesPage(tx, resource, resourceId, userId, options) } : null;
  });
}

export async function getTranscriptToolCallForUser(
  resource: TranscriptResource,
  resourceId: string,
  userId: string,
  toolCallId: string,
): Promise<ToolCallRecord | null> {
  const db = getSqlConnection();
  await assertResourcePersistenceUser(resource === "automation_run" ? "automation-run" : resource, resourceId, userId, db);
  const config = getTableConfig(resource);
  const row = await db.get<TranscriptRow>(`
    SELECT entry_id, kind, timestamp, sequence, payload,
      updated_at,
      tool_name, tool_status, tool_input, tool_output, tool_extras
    FROM ${config.entriesTable}
    WHERE ${config.resourceColumn} = $1 AND user_id = $2 AND entry_id = $3
    LIMIT 1
  `, [resourceId, userId, getEntryKey("tool", toolCallId)]);
  if (!row || row.kind !== "tool") {
    return null;
  }

  return rowToStorageEntry(row, true, resource)?.tool ?? null;
}

export async function getTranscriptMessageForUser(
  resource: TranscriptResource,
  resourceId: string,
  userId: string,
  messageId: string,
): Promise<PersistedMessage | null> {
  const db = getSqlConnection();
  await assertResourcePersistenceUser(resource === "automation_run" ? "automation-run" : resource, resourceId, userId, db);
  const config = getTableConfig(resource);
  const row = await db.get<TranscriptRow>(`
    SELECT entry_id, kind, timestamp, sequence, payload,
      updated_at,
      tool_name, tool_status, tool_input, tool_output, tool_extras
    FROM ${config.entriesTable}
    WHERE ${config.resourceColumn} = $1 AND user_id = $2 AND entry_id = $3
    LIMIT 1
  `, [resourceId, userId, getEntryKey("message", messageId)]);
  if (!row || row.kind !== "message") {
    return null;
  }

  const entry = rowToStorageEntry(row, false, resource);
  return entry?.kind === "message" && isPersistedMessage(entry.payload)
    ? entry.payload
    : null;
}

export async function getTranscriptToolCall(
  resource: TranscriptResource,
  resourceId: string,
  toolCallId: string,
): Promise<ToolCallRecord | null> {
  return getTranscriptToolCallForUser(resource, resourceId, await requireResourcePersistenceUserId(resource === "automation_run" ? "automation-run" : resource, resourceId), toolCallId);
}

export async function hydrateTranscriptStateForUser(
  resource: TranscriptResource,
  resourceId: string,
  userId: string,
  db: SqlExecutor = getSqlConnection(),
): Promise<TranscriptStateLike> {
  const entries = await listTranscriptEntriesForUser(
    resource,
    resourceId,
    userId,
    true,
    db,
  );
  const messages: PersistedMessage[] = [];
  const logs: ConversationLogEntry[] = [];
  const toolCalls: ToolCallRecord[] = [];

  for (const entry of [...entries].sort((left, right) => left.sequence - right.sequence)) {
    if (entry.kind === "message") {
      if (isPersistedMessage(entry.payload)) {
        messages.push(entry.payload);
      }
      continue;
    }
    if (entry.kind === "log") {
      if (isConversationLogEntry(entry.payload)) {
        logs.push(entry.payload);
      }
      continue;
    }

    const tool = entry.tool;
    if (tool) {
      const { detailRevision: _detailRevision, ...persistedTool } = tool;
      toolCalls.push(persistedTool);
    }
  }

  return { messages, logs, toolCalls };
}

export async function hydrateTranscriptState(
  resource: TranscriptResource,
  resourceId: string,
): Promise<TranscriptStateLike> {
  return hydrateTranscriptStateForUser(resource, resourceId, await requireResourcePersistenceUserId(resource === "automation_run" ? "automation-run" : resource, resourceId));
}

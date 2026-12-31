import {
  decodeRetainedChatEntriesCursor,
  decodeRetainedChatsCursor,
  decodeRetainedChatSearchCursor,
  decodeRetainedChatTurnsCursor,
  encodeRetainedChatEntriesCursor,
  encodeRetainedChatsCursor,
  encodeRetainedChatSearchCursor,
  encodeRetainedChatTurnsCursor,
  RetainedChatDetailSchema,
  RetainedChatEntriesPageSchema,
  RetainedChatSearchPageSchema,
  RetainedChatsPageSchema,
  RetainedChatTurnsPageSchema,
  type RetainedChatDetail,
  type RetainedChatDetailQuery,
  type RetainedChatEntriesPage,
  type RetainedChatEntriesQuery,
  type RetainedChatSearchPage,
  type RetainedChatSearchQuery,
  type RetainedChatsPage,
  type RetainedChatsQuery,
  type RetainedChatSubagentSummary,
  type RetainedChatSummary,
  type RetainedChatTurnsPage,
  type RetainedChatTurnsQuery,
} from "@/contracts/schemas/retained-chats";
import { DomainError } from "../domain/domain-error";
import { getSqlConnection } from "./database";
import { getPersistenceWorkspaceId, requireResourcePersistenceUserId } from "./ownership";
import type { SqlExecutor } from "./sql-connection";

// Carry privacy through child chats even when their workspace differs from the parent's.
const HIDDEN_CHATS_CTE = `
  WITH RECURSIVE hidden(id) AS (
    SELECT c.id FROM chats c
    LEFT JOIN workspaces w ON w.id = c.workspace_id AND w.user_id = c.user_id
    WHERE c.user_id = $1 AND (c.is_private <> 0 OR w.is_private <> 0)
    UNION
    SELECT r.chat_id FROM retained_chats r
    LEFT JOIN workspaces w ON w.id = r.workspace_id AND w.user_id = r.user_id
    WHERE r.user_id = $1 AND (r.is_private <> 0 OR w.is_private <> 0)
    UNION
    SELECT child.id FROM (
      SELECT id, parent_chat_id FROM chats WHERE user_id = $1 AND parent_chat_id IS NOT NULL
      UNION ALL
      SELECT chat_id, parent_chat_id FROM retained_chats WHERE user_id = $1 AND parent_chat_id IS NOT NULL
    ) child JOIN hidden h ON h.id = child.parent_chat_id
  )`;

function escapeLikePattern(term: string): string {
  return `%${term.replace(/[!%_]/g, "!$&")}%`;
}

function normalizeTimestampBound(value: string): string {
  const ms = Date.parse(value);
  const subMsMatch = /\.\d{3}(\d+)Z$/i.exec(value);
  const hasNonZeroSubMs = subMsMatch ? /[1-9]/.test(subMsMatch[1]!) : false;
  return new Date(ms + (hasNonZeroSubMs ? 1 : 0)).toISOString();
}

function decodedContentSql(db: SqlExecutor, column = "e.content_json"): string {
  return db.dialect === "sqlite"
    ? `CASE WHEN ${column} IS NOT NULL AND json_valid(${column}) = 1 AND json_type(${column}) = 'text' THEN json_extract(${column}, '$') ELSE NULL END`
    : `CASE WHEN ${column} IS NOT NULL AND pg_input_is_valid(${column}, 'jsonb') AND jsonb_typeof(CAST(${column} AS jsonb)) = 'string' THEN CAST(${column} AS jsonb) #>> '{}' ELSE NULL END`;
}

function parseJsonValue<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function parseRetainedContent(raw: string | null): string | null {
  if (raw === null) return null;
  const parsed = parseJsonValue<unknown>(raw);
  if (typeof parsed === "string") return parsed;
  if (parsed === null || parsed === undefined) return null;
  return raw;
}

function buildSnippet(text: string, query: string, maxLength = 240): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) return normalized;
  const needle = query.trim().toLowerCase();
  const matchIndex = needle ? normalized.toLowerCase().indexOf(needle) : -1;
  if (matchIndex < 0) return `${normalized.slice(0, maxLength - 1).trimEnd()}…`;
  const lead = Math.max(0, Math.floor((maxLength - needle.length) / 2));
  let start = Math.max(0, matchIndex - lead);
  let end = Math.min(normalized.length, start + maxLength);
  if (end - start < maxLength) {
    start = Math.max(0, end - maxLength);
  }
  const prefix = start > 0 ? "…" : "";
  const suffix = end < normalized.length ? "…" : "";
  const budget = maxLength - prefix.length - suffix.length;
  const slice = normalized.slice(start, start + budget).trim();
  return `${prefix}${slice}${suffix}`;
}

interface RetainedChatRow {
  id: string;
  name: string;
  parentChatId: string | null;
  workspaceId: string | null;
  workspaceName: string | null;
  executionHostId: string;
  sourceKind: string;
  scope: string;
  isPrivate: number;
  createdAt: string;
  deletedAt: string;
  lastStatusChangedAt: string | null;
  harnessAdapter: string | null;
  modelProviderId: string | null;
  modelModelId: string | null;
  modelVariant: string | null;
  usageJson: string | null;
}

interface RetainedChatCounts {
  messageCount: number;
  toolCount: number;
  subagentCount: number;
  childChatCount: number;
}

const RETAINED_CHAT_SELECT = `
  SELECT r.chat_id AS id, r.name, r.parent_chat_id AS "parentChatId",
    r.workspace_id AS "workspaceId", COALESCE(w.name, r.workspace_name) AS "workspaceName",
    r.execution_host_id AS "executionHostId", r.source_kind AS "sourceKind", r.scope,
    CASE WHEN r.chat_id IN (SELECT id FROM hidden) THEN 1 ELSE 0 END AS "isPrivate",
    r.created_at AS "createdAt", r.deleted_at AS "deletedAt",
    r.last_status_changed_at AS "lastStatusChangedAt",
    r.harness_adapter AS "harnessAdapter",
    r.model_provider_id AS "modelProviderId",
    r.model_model_id AS "modelModelId",
    r.model_variant AS "modelVariant",
    r.usage_json AS "usageJson"
  FROM retained_chats r
  LEFT JOIN workspaces w ON w.id = r.workspace_id AND w.user_id = r.user_id
`;

async function loadRetainedChatCounts(
  db: SqlExecutor,
  userId: string,
  chatIds: readonly string[],
  options: { includePrivate: boolean; scopeWorkspaceId?: string },
): Promise<Map<string, RetainedChatCounts>> {
  const result = new Map<string, RetainedChatCounts>();
  if (!chatIds.length) return result;
  for (const id of chatIds) {
    result.set(id, { messageCount: 0, toolCount: 0, subagentCount: 0, childChatCount: 0 });
  }
  const placeholders = chatIds.map((_, index) => `$${index + 2}`).join(", ");
  const entryRows = await db.all<{
    chatId: string;
    messageCount: number | string;
    toolCount: number | string;
    subagentCount: number | string;
  }>(`
    SELECT chat_id AS "chatId",
      SUM(CASE WHEN kind = 'message' THEN 1 ELSE 0 END) AS "messageCount",
      SUM(CASE WHEN kind = 'tool' THEN 1 ELSE 0 END) AS "toolCount",
      COUNT(DISTINCT CASE WHEN subagent_id <> '' THEN subagent_id END) AS "subagentCount"
    FROM retained_chat_entries
    WHERE user_id = $1 AND chat_id IN (${placeholders})
    GROUP BY chat_id
  `, [userId, ...chatIds]);
  for (const row of entryRows) {
    const counts = result.get(row.chatId);
    if (!counts) continue;
    counts.messageCount = Number(row.messageCount ?? 0);
    counts.toolCount = Number(row.toolCount ?? 0);
    counts.subagentCount = Number(row.subagentCount ?? 0);
  }

  const childValues: (string | number)[] = [userId, ...chatIds];
  const childConditions = [`user_id = $1`, `parent_chat_id IN (${placeholders})`];
  if (options.scopeWorkspaceId) {
    childConditions.push(`workspace_id = $${childValues.push(options.scopeWorkspaceId)}`);
  }
  if (!options.includePrivate) {
    childConditions.push(`chat_id NOT IN (SELECT id FROM hidden)`);
  }
  const childRows = await db.all<{ chatId: string; childChatCount: number | string }>(`
    ${options.includePrivate ? "" : HIDDEN_CHATS_CTE}
    SELECT parent_chat_id AS "chatId", COUNT(*) AS "childChatCount"
    FROM retained_chats
    WHERE ${childConditions.join(" AND ")}
    GROUP BY parent_chat_id
  `, childValues);
  for (const row of childRows) {
    const counts = result.get(row.chatId);
    if (counts) counts.childChatCount = Number(row.childChatCount ?? 0);
  }
  return result;
}

function toRetainedChatSummary(row: RetainedChatRow, counts: RetainedChatCounts | undefined): RetainedChatSummary {
  const hasModel = row.modelProviderId !== null || row.modelModelId !== null || row.modelVariant !== null;
  const parsedUsage = parseJsonValue<Record<string, unknown>>(row.usageJson);
  return {
    id: row.id,
    name: row.name,
    parentChatId: row.parentChatId,
    workspaceId: row.workspaceId,
    workspaceName: row.workspaceName,
    executionHostId: row.executionHostId,
    sourceKind: row.sourceKind,
    scope: row.scope,
    isPrivate: Boolean(row.isPrivate),
    createdAt: row.createdAt,
    deletedAt: row.deletedAt,
    lastStatusChangedAt: row.lastStatusChangedAt,
    harnessAdapter: row.harnessAdapter,
    model: hasModel ? {
      providerId: row.modelProviderId,
      modelId: row.modelModelId,
      variant: row.modelVariant,
    } : null,
    usage: parsedUsage as RetainedChatSummary["usage"],
    messageCount: counts?.messageCount ?? 0,
    toolCount: counts?.toolCount ?? 0,
    childChatCount: counts?.childChatCount ?? 0,
    subagentCount: counts?.subagentCount ?? 0,
  };
}

async function loadVisibleRetainedChatRow(
  db: SqlExecutor,
  chatId: string,
  includePrivate: boolean,
): Promise<{ userId: string; scopeWorkspaceId?: string; row: RetainedChatRow } | null> {
  const userId = await requireResourcePersistenceUserId("retained-chat", chatId);
  const scopeWorkspaceId = getPersistenceWorkspaceId();
  const values: (string | number)[] = [userId, chatId];
  const conditions = ["r.user_id = $1", "r.chat_id = $2"];
  if (scopeWorkspaceId) {
    conditions.push(`r.workspace_id = $${values.push(scopeWorkspaceId)}`);
  }
  if (!includePrivate) {
    conditions.push("r.chat_id NOT IN (SELECT id FROM hidden)");
  }
  const row = await db.get<RetainedChatRow>(`
    ${HIDDEN_CHATS_CTE}
    ${RETAINED_CHAT_SELECT}
    WHERE ${conditions.join(" AND ")}
  `, values);
  return row ? { userId, scopeWorkspaceId, row } : null;
}

export async function listRetainedChats(query: RetainedChatsQuery): Promise<RetainedChatsPage> {
  const db = getSqlConnection();
  const cursor = query.cursor ? decodeRetainedChatsCursor(query.cursor) : undefined;
  if (cursor && cursor.sort !== query.sort) {
    throw new DomainError("invalid_retained_chat_cursor", "Retained chats cursor sort does not match query.");
  }
  const userId = await requireResourcePersistenceUserId("retained-chat", undefined, query.workspaceId);
  const scopeWorkspaceId = getPersistenceWorkspaceId();
  const effectiveWorkspaceId = scopeWorkspaceId ?? query.workspaceId;
  const includePrivate = query.includePrivate === "true";
  const sortColumn = query.sort === "createdAt" ? "r.created_at" : "r.deleted_at";

  const values: (string | number)[] = [userId];
  const conditions = ["r.user_id = $1"];
  if (effectiveWorkspaceId) {
    conditions.push(`r.workspace_id = $${values.push(effectiveWorkspaceId)}`);
  }
  if (query.parentChatId) {
    conditions.push(`r.parent_chat_id = $${values.push(query.parentChatId)}`);
  }
  if (query.sourceKind) {
    conditions.push(`r.source_kind = $${values.push(query.sourceKind)}`);
  }
  const effectiveScope = query.scope ?? (query.parentChatId ? "all" : "workspace");
  if (effectiveScope !== "all") {
    conditions.push(`r.scope = $${values.push(effectiveScope)}`);
  }
  if (query.harnessAdapter) {
    conditions.push(`r.harness_adapter = $${values.push(query.harnessAdapter)}`);
  }
  if (query.model) {
    conditions.push(`r.model_model_id = $${values.push(query.model)}`);
  }
  if (query.from) {
    conditions.push(`${sortColumn} >= $${values.push(normalizeTimestampBound(query.from))}`);
  }
  if (query.until) {
    conditions.push(`${sortColumn} < $${values.push(normalizeTimestampBound(query.until))}`);
  }
  if (query.q) {
    conditions.push(`lower(r.name) LIKE lower($${values.push(escapeLikePattern(query.q))}) ESCAPE '!'`);
  }
  if (!includePrivate) {
    conditions.push("r.chat_id NOT IN (SELECT id FROM hidden)");
  }
  if (cursor) {
    if (cursor.timestampBoundary) {
      conditions.push(`${sortColumn} ${cursor.timestampBoundary === "inclusive" ? "<=" : "<"} $${values.push(cursor.timestamp)}`);
    } else {
      conditions.push(`(${sortColumn}, r.chat_id) < ($${values.push(cursor.timestamp)}, $${values.push(cursor.id)})`);
    }
  }
  values.push(query.limit + 1);
  const rows = await db.all<RetainedChatRow>(`
    ${HIDDEN_CHATS_CTE}
    ${RETAINED_CHAT_SELECT}
    WHERE ${conditions.join(" AND ")}
    ORDER BY ${sortColumn} DESC, r.chat_id DESC
    LIMIT $${values.length}
  `, values);

  const hasMore = rows.length > query.limit;
  const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
  const counts = await loadRetainedChatCounts(
    db,
    userId,
    pageRows.map((row) => row.id),
    { includePrivate, scopeWorkspaceId },
  );
  const items = pageRows.map((row) => toRetainedChatSummary(row, counts.get(row.id)));
  const last = items.at(-1);
  return RetainedChatsPageSchema.parse({
    items,
    nextCursor: hasMore && last
      ? encodeRetainedChatsCursor({
        sort: query.sort,
        timestamp: query.sort === "createdAt" ? last.createdAt : last.deletedAt,
        id: last.id,
      })
      : null,
  });
}

export async function getRetainedChatDetail(
  chatId: string,
  query: RetainedChatDetailQuery,
): Promise<RetainedChatDetail | null> {
  const db = getSqlConnection();
  const includePrivate = query.includePrivate === "true";
  const loaded = await loadVisibleRetainedChatRow(db, chatId, includePrivate);
  if (!loaded) return null;
  const { userId, scopeWorkspaceId, row } = loaded;

  const childValues: (string | number)[] = [userId, chatId];
  const childConditions = ["r.user_id = $1", "r.parent_chat_id = $2"];
  if (scopeWorkspaceId) {
    childConditions.push(`r.workspace_id = $${childValues.push(scopeWorkspaceId)}`);
  }
  if (!includePrivate) {
    childConditions.push("r.chat_id NOT IN (SELECT id FROM hidden)");
  }
  const childRows = await db.all<RetainedChatRow>(`
    ${HIDDEN_CHATS_CTE}
    ${RETAINED_CHAT_SELECT}
    WHERE ${childConditions.join(" AND ")}
    ORDER BY r.created_at ASC, r.chat_id ASC
  `, childValues);

  const allIds = [row.id, ...childRows.map((child) => child.id)];
  const counts = await loadRetainedChatCounts(db, userId, allIds, { includePrivate, scopeWorkspaceId });
  const subagentRows = await db.all<{
    id: string;
    entryCount: number | string;
    messageCount: number | string;
    toolCount: number | string;
    firstEntryAt: string;
    lastEntryAt: string;
  }>(`
    SELECT subagent_id AS id,
      COUNT(*) AS "entryCount",
      SUM(CASE WHEN kind = 'message' THEN 1 ELSE 0 END) AS "messageCount",
      SUM(CASE WHEN kind = 'tool' THEN 1 ELSE 0 END) AS "toolCount",
      MIN(timestamp) AS "firstEntryAt",
      MAX(timestamp) AS "lastEntryAt"
    FROM retained_chat_entries
    WHERE user_id = $1 AND chat_id = $2 AND subagent_id <> ''
    GROUP BY subagent_id
    ORDER BY MIN(timestamp) ASC, subagent_id ASC
  `, [userId, chatId]);

  const subagents: RetainedChatSubagentSummary[] = subagentRows.map((item) => ({
    id: item.id,
    entryCount: Number(item.entryCount ?? 0),
    messageCount: Number(item.messageCount ?? 0),
    toolCount: Number(item.toolCount ?? 0),
    firstEntryAt: item.firstEntryAt,
    lastEntryAt: item.lastEntryAt,
  }));

  return RetainedChatDetailSchema.parse({
    ...toRetainedChatSummary(row, counts.get(row.id)),
    childChats: childRows.map((child) => toRetainedChatSummary(child, counts.get(child.id))),
    subagents,
  });
}

export async function listRetainedChatEntries(
  chatId: string,
  query: RetainedChatEntriesQuery,
): Promise<RetainedChatEntriesPage | null> {
  const db = getSqlConnection();
  const cursor = query.cursor ? decodeRetainedChatEntriesCursor(query.cursor) : undefined;
  if (cursor && cursor.order !== query.order) {
    throw new DomainError("invalid_retained_chat_cursor", "Retained chat entries cursor order does not match query.");
  }
  const includePrivate = query.includePrivate === "true";
  const loaded = await loadVisibleRetainedChatRow(db, chatId, includePrivate);
  if (!loaded) return null;

  const subagentId = query.subagentId ?? "";
  const values: (string | number)[] = [loaded.userId, chatId, subagentId];
  const conditions = ["user_id = $1", "chat_id = $2", "subagent_id = $3"];
  if (query.kind) {
    conditions.push(`kind = $${values.push(query.kind)}`);
  }
  if (query.role) {
    conditions.push("kind = 'message'");
    conditions.push(`message_role = $${values.push(query.role)}`);
  }
  if (query.fromSequence !== undefined) {
    conditions.push(`sequence >= $${values.push(query.fromSequence)}`);
  }
  if (query.toSequence !== undefined) {
    conditions.push(`sequence <= $${values.push(query.toSequence)}`);
  }
  if (cursor) {
    const op = query.order === "desc" ? "<" : ">";
    conditions.push(
      `(timestamp, sequence, entry_id) ${op} ($${values.push(cursor.timestamp)}, $${values.push(cursor.sequence)}, $${values.push(cursor.entryId)})`,
    );
  }
  const direction = query.order === "desc" ? "DESC" : "ASC";
  values.push(query.limit + 1);
  const rows = await db.all<{
    id: string;
    subagentId: string;
    sequence: number | string;
    timestamp: string;
    kind: "message" | "tool";
    role: string | null;
    contentJson: string | null;
    toolName: string | null;
    toolCategory: string | null;
    toolStatus: string | null;
  }>(`
    SELECT entry_id AS id, subagent_id AS "subagentId", sequence, timestamp, kind,
      message_role AS role, content_json AS "contentJson",
      tool_name AS "toolName", tool_category AS "toolCategory", tool_status AS "toolStatus"
    FROM retained_chat_entries
    WHERE ${conditions.join(" AND ")}
    ORDER BY timestamp ${direction}, sequence ${direction}, entry_id ${direction}
    LIMIT $${values.length}
  `, values);

  const hasMore = rows.length > query.limit;
  const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
  const items = pageRows.map((row) => ({
    id: row.id,
    subagentId: row.subagentId ? row.subagentId : null,
    sequence: Number(row.sequence),
    timestamp: row.timestamp,
    kind: row.kind,
    role: row.role,
    content: row.kind === "message" ? parseRetainedContent(row.contentJson) : null,
    toolName: row.toolName,
    toolCategory: row.toolCategory,
    toolStatus: row.toolStatus,
  }));
  const last = items.at(-1);
  return RetainedChatEntriesPageSchema.parse({
    chatId,
    items,
    nextCursor: hasMore && last
      ? encodeRetainedChatEntriesCursor({
        order: query.order,
        timestamp: last.timestamp,
        sequence: last.sequence,
        entryId: last.id,
      })
      : null,
  });
}

export async function listRetainedChatTurns(
  chatId: string,
  query: RetainedChatTurnsQuery,
): Promise<RetainedChatTurnsPage | null> {
  const db = getSqlConnection();
  const cursor = query.cursor ? decodeRetainedChatTurnsCursor(query.cursor) : undefined;
  const includePrivate = query.includePrivate === "true";
  const loaded = await loadVisibleRetainedChatRow(db, chatId, includePrivate);
  if (!loaded) return null;

  const values: (string | number)[] = [loaded.userId, chatId];
  const conditions = ["user_id = $1", "chat_id = $2"];
  if (cursor) {
    conditions.push(`(started_at, turn_id) > ($${values.push(cursor.startedAt)}, $${values.push(cursor.turnId)})`);
  }
  values.push(query.limit + 1);
  const rows = await db.all<{
    turnId: string;
    agent: string;
    provider: string | null;
    model: string | null;
    variant: string | null;
    startedAt: string;
    finishedAt: string;
    firstResponseAt: string | null;
    questionWaitMs: number | string | null;
    permissionWaitMs: number | string | null;
    outcome: "completed" | "interrupted" | "failed";
    tools: string;
    usage: string | null;
  }>(`
    SELECT turn_id AS "turnId", harness_adapter AS agent,
      model_provider_id AS provider, model_model_id AS model, model_variant AS variant,
      started_at AS "startedAt", finished_at AS "finishedAt", first_response_at AS "firstResponseAt",
      question_wait_ms AS "questionWaitMs", permission_wait_ms AS "permissionWaitMs",
      outcome, tool_counts_json AS tools, usage_json AS usage
    FROM chat_turn_stats
    WHERE ${conditions.join(" AND ")}
    ORDER BY started_at ASC, turn_id ASC
    LIMIT $${values.length}
  `, values);

  const hasMore = rows.length > query.limit;
  const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
  const items = pageRows.map((row) => ({
    turnId: row.turnId,
    agent: row.agent,
    provider: row.provider,
    model: row.model,
    variant: row.variant,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    firstResponseAt: row.firstResponseAt,
    questionWaitMs: row.questionWaitMs === null ? null : Number(row.questionWaitMs),
    permissionWaitMs: row.permissionWaitMs === null ? null : Number(row.permissionWaitMs),
    outcome: row.outcome,
    tools: parseJsonValue<Record<string, number>>(row.tools) ?? {},
    usage: parseJsonValue<Record<string, unknown>>(row.usage),
  }));
  const last = items.at(-1);
  return RetainedChatTurnsPageSchema.parse({
    chatId,
    items,
    nextCursor: hasMore && last
      ? encodeRetainedChatTurnsCursor({ startedAt: last.startedAt, turnId: last.turnId })
      : null,
  });
}

export async function searchRetainedChats(query: RetainedChatSearchQuery): Promise<RetainedChatSearchPage> {
  const db = getSqlConnection();
  const cursor = query.cursor ? decodeRetainedChatSearchCursor(query.cursor) : undefined;
  const userId = await requireResourcePersistenceUserId("retained-chat", undefined, query.workspaceId);
  const scopeWorkspaceId = getPersistenceWorkspaceId();
  const effectiveWorkspaceId = scopeWorkspaceId ?? query.workspaceId;
  const includePrivate = query.includePrivate === "true";

  const includeTitles = query.in !== "messages" && !query.role;
  const includeMessages = query.in !== "title";
  if (!includeTitles && !includeMessages) {
    return { items: [], nextCursor: null };
  }

  const values: (string | number)[] = [userId];
  const patternParam = `$${values.push(escapeLikePattern(query.q))}`;
  const chatConditions = ["r.user_id = $1"];
  if (effectiveWorkspaceId) {
    chatConditions.push(`r.workspace_id = $${values.push(effectiveWorkspaceId)}`);
  }
  if (query.sourceKind) {
    chatConditions.push(`r.source_kind = $${values.push(query.sourceKind)}`);
  }
  if (query.scope !== "all") {
    chatConditions.push(`r.scope = $${values.push(query.scope)}`);
  }
  if (query.from) {
    chatConditions.push(`r.deleted_at >= $${values.push(normalizeTimestampBound(query.from))}`);
  }
  if (query.until) {
    chatConditions.push(`r.deleted_at < $${values.push(normalizeTimestampBound(query.until))}`);
  }
  if (!includePrivate) {
    chatConditions.push("r.chat_id NOT IN (SELECT id FROM hidden)");
  }
  const chatWhere = chatConditions.join(" AND ");
  const contentExpr = decodedContentSql(db, "e.content_json");

  const branches: string[] = [];
  if (includeTitles) {
    branches.push(`
      SELECT r.chat_id AS "chatId", r.name AS "chatName",
        r.workspace_id AS "workspaceId", COALESCE(w.name, r.workspace_name) AS "workspaceName",
        r.scope,
        CASE WHEN r.chat_id IN (SELECT id FROM hidden) THEN 1 ELSE 0 END AS "isPrivate",
        r.created_at AS "createdAt", r.deleted_at AS "deletedAt",
        'title' AS "matchKind", '' AS "entryId", '' AS "subagentId",
        CAST(NULL AS BIGINT) AS sequence, r.deleted_at AS timestamp,
        CAST(NULL AS TEXT) AS role, r.name AS "matchedText"
      FROM retained_chats r
      LEFT JOIN workspaces w ON w.id = r.workspace_id AND w.user_id = r.user_id
      WHERE ${chatWhere} AND lower(r.name) LIKE lower(${patternParam}) ESCAPE '!'
    `);
  }
  if (includeMessages) {
    const roleFilter = query.role ? ` AND e.message_role = $${values.push(query.role)}` : "";
    branches.push(`
      SELECT r.chat_id AS "chatId", r.name AS "chatName",
        r.workspace_id AS "workspaceId", COALESCE(w.name, r.workspace_name) AS "workspaceName",
        r.scope,
        CASE WHEN r.chat_id IN (SELECT id FROM hidden) THEN 1 ELSE 0 END AS "isPrivate",
        r.created_at AS "createdAt", r.deleted_at AS "deletedAt",
        'message' AS "matchKind", e.entry_id AS "entryId", e.subagent_id AS "subagentId",
        e.sequence, e.timestamp, e.message_role AS role, ${contentExpr} AS "matchedText"
      FROM retained_chat_entries e
      JOIN retained_chats r ON r.user_id = e.user_id AND r.chat_id = e.chat_id
      LEFT JOIN workspaces w ON w.id = r.workspace_id AND w.user_id = r.user_id
      WHERE ${chatWhere} AND e.kind = 'message'${roleFilter}
        AND ${contentExpr} IS NOT NULL
        AND lower(${contentExpr}) LIKE lower(${patternParam}) ESCAPE '!'
    `);
  }

  let cursorWhere = "";
  if (cursor) {
    if (cursor.timestampBoundary) {
      cursorWhere = `WHERE m.timestamp ${cursor.timestampBoundary === "inclusive" ? "<=" : "<"} $${values.push(cursor.timestamp)}`;
    } else {
      cursorWhere = `WHERE (m.timestamp, m."chatId", m."matchKind", m."subagentId", m."entryId") < ($${values.push(cursor.timestamp)}, $${values.push(cursor.chatId)}, $${values.push(cursor.matchKind)}, $${values.push(cursor.subagentId)}, $${values.push(cursor.entryId)})`;
    }
  }
  values.push(query.limit + 1);
  const rows = await db.all<{
    chatId: string;
    chatName: string;
    workspaceId: string | null;
    workspaceName: string | null;
    scope: string;
    isPrivate: number;
    createdAt: string;
    deletedAt: string;
    matchKind: "title" | "message";
    entryId: string;
    subagentId: string;
    sequence: number | string | null;
    timestamp: string;
    role: string | null;
    matchedText: string;
  }>(`
    ${HIDDEN_CHATS_CTE}
    SELECT * FROM (
      ${branches.join("\nUNION ALL\n")}
    ) m
    ${cursorWhere}
    ORDER BY m.timestamp DESC, m."chatId" DESC, m."matchKind" DESC, m."subagentId" DESC, m."entryId" DESC
    LIMIT $${values.length}
  `, values);

  const hasMore = rows.length > query.limit;
  const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
  const items = pageRows.map((row) => ({
    chatId: row.chatId,
    chatName: row.chatName,
    workspaceId: row.workspaceId,
    workspaceName: row.workspaceName,
    scope: row.scope,
    isPrivate: Boolean(row.isPrivate),
    createdAt: row.createdAt,
    deletedAt: row.deletedAt,
    matchKind: row.matchKind,
    entryId: row.matchKind === "message" ? row.entryId : null,
    subagentId: row.matchKind === "message" && row.subagentId ? row.subagentId : null,
    sequence: row.sequence === null ? null : Number(row.sequence),
    timestamp: row.timestamp,
    role: row.role,
    snippet: buildSnippet(row.matchedText, query.q),
  }));
  const last = items.at(-1);
  return RetainedChatSearchPageSchema.parse({
    items,
    nextCursor: hasMore && last
      ? encodeRetainedChatSearchCursor({
        timestamp: last.timestamp,
        chatId: last.chatId,
        matchKind: last.matchKind,
        subagentId: last.subagentId ?? "",
        entryId: last.entryId ?? "",
      })
      : null,
  });
}

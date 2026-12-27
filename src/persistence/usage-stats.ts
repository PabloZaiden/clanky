import { z } from "zod";
import {
  ChatTotalsPageSchema, StatsPageSchema,
  type ChatTotalsPage, type ChatTotalsQuery, type StatsPage, type StatsQuery, type StatsTurn,
} from "@/contracts/schemas/stats";
import { decodeUtf8Base64Url, encodeJsonBase64Url } from "@/shared/encoding";
import { DomainError } from "../domain/domain-error";
import { getSqlConnection } from "./database";
import { requirePersistenceUserId } from "./ownership";

const cursorSchema = z.tuple([z.iso.datetime(), z.string(), z.string()]);

function cursorValues(cursor: string): [string, string, string] {
  try {
    return cursorSchema.parse(JSON.parse(decodeUtf8Base64Url(cursor)));
  } catch (cause) {
    throw new DomainError("invalid_stats_cursor", "Invalid stats cursor", { cause });
  }
}

// Carry privacy through child chats even when their workspace differs from the parent's.
const hiddenChats = `
  WITH RECURSIVE hidden(id) AS (
    SELECT c.id FROM chats c
    LEFT JOIN workspaces w ON w.id = c.workspace_id AND w.user_id = c.user_id
    WHERE c.user_id = $1 AND (c.is_private <> 0 OR w.is_private <> 0 OR
      (c.scope = 'automation' AND NOT EXISTS (
        SELECT 1 FROM automation_run_chats b
        JOIN automation_runs r ON r.id = b.run_id AND r.user_id = b.user_id
        JOIN automations a ON a.id = r.automation_id AND a.user_id = r.user_id
        WHERE b.chat_id = c.id AND b.user_id = c.user_id AND a.is_private = 0
      )))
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

type TurnRow = Omit<StatsTurn, "tools" | "usage" | "removed"> & {
  turnId: string; tools: string; usage: string | null; removed: number;
};

export async function listUsageStats(query: StatsQuery): Promise<StatsPage> {
  const values: string[] = [requirePersistenceUserId()];
  let fromClause = "";
  if (query.from) {
    values.push(query.from);
    fromClause = ` AND t.started_at >= $${values.length}`;
  }
  values.push(query.until);
  const untilParam = `$${values.length}`;
  let cursorClause = "";
  if (query.cursor) {
    values.push(...cursorValues(query.cursor));
    cursorClause = ` AND (t.started_at, t.chat_id, t.turn_id) > ($${values.length - 2}, $${values.length - 1}, $${values.length})`;
  }
  const hide = query.includePrivate === "false";
  const rows = await getSqlConnection().all<TurnRow>(`
    ${hide ? hiddenChats : ""}
    SELECT t.chat_id AS "chatId", t.turn_id AS "turnId", t.workspace_id AS "workspaceId",
      COALESCE(c.name, r.name, '') AS name, COALESCE(w.name, r.workspace_name) AS workspace,
      CASE WHEN c.id IS NULL THEN 1 ELSE 0 END AS removed,
      t.harness_adapter AS agent, t.model_provider_id AS provider, t.model_model_id AS model,
      t.model_variant AS variant, t.started_at AS "startedAt", t.finished_at AS "finishedAt",
      t.first_response_at AS "firstResponseAt", t.question_wait_ms AS "questionWaitMs",
      t.permission_wait_ms AS "permissionWaitMs", t.outcome, t.tool_counts_json AS tools, t.usage_json AS usage
    FROM chat_turn_stats t
    LEFT JOIN chats c ON c.id = t.chat_id AND c.user_id = t.user_id
    LEFT JOIN retained_chats r ON r.chat_id = t.chat_id AND r.user_id = t.user_id
    LEFT JOIN workspaces w ON w.id = t.workspace_id AND w.user_id = t.user_id
    WHERE t.user_id = $1${fromClause} AND t.started_at < ${untilParam}
      ${hide ? "AND (c.id IS NOT NULL OR r.chat_id IS NOT NULL) AND t.chat_id NOT IN (SELECT id FROM hidden)" : ""}
      ${cursorClause}
    ORDER BY t.started_at, t.chat_id, t.turn_id LIMIT 501
  `, values);
  const more = rows.length > 500;
  if (more) rows.pop();
  const last = rows.at(-1);
  return StatsPageSchema.parse({
    items: rows.map((row) => ({
      ...row, removed: Boolean(row.removed),
      tools: JSON.parse(row.tools),
      usage: row.usage === null ? null : JSON.parse(row.usage),
    })),
    nextCursor: more && last ? encodeJsonBase64Url([last.startedAt, last.chatId, last.turnId]) : null,
  });
}

export async function listChatTotals(query: ChatTotalsQuery): Promise<ChatTotalsPage> {
  const hide = query.includePrivate === "false";
  const values = [requirePersistenceUserId()];
  if (query.cursor) {
    const [date, id] = cursorValues(query.cursor);
    values.push(date, id);
  }
  const rows = await getSqlConnection().all<{
    chatId: string; createdAt: string; removed: number; usage: string;
  }>(`
    ${hide ? hiddenChats : ""}
    SELECT c.id AS "chatId", c.name, c.workspace_id AS "workspaceId", COALESCE(w.name, c.workspace_name) AS workspace,
      c.created_at AS "createdAt", c.usage_json AS usage, c.removed
    FROM (
      SELECT id, name, workspace_id, NULL AS workspace_name, created_at, usage_json, 0 AS removed
      FROM chats WHERE user_id = $1 AND usage_json IS NOT NULL
      UNION ALL
      SELECT chat_id, name, workspace_id, workspace_name, created_at, usage_json, 1
      FROM retained_chats WHERE user_id = $1 AND usage_json IS NOT NULL
    ) c LEFT JOIN workspaces w ON w.id = c.workspace_id AND w.user_id = $1
    WHERE 1 = 1 ${hide ? "AND c.id NOT IN (SELECT id FROM hidden)" : ""}
      ${query.cursor ? "AND (c.created_at, c.id) < ($2, $3)" : ""}
    ORDER BY c.created_at DESC, c.id DESC LIMIT 31
  `, values);
  const more = rows.length > 30;
  if (more) rows.pop();
  const last = rows.at(-1);
  return ChatTotalsPageSchema.parse({
    items: rows.map((row) => ({ ...row, removed: Boolean(row.removed), usage: JSON.parse(row.usage) })),
    nextCursor: more && last ? encodeJsonBase64Url([last.createdAt, last.chatId, ""]) : null,
  });
}

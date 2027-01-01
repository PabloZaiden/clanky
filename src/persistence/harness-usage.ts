/**
 * Canonical session high-water marks and independently persisted entity totals.
 */

import { createLogger } from "@pablozaiden/webapp/server";
import { MAX_NATIVE_ACTIVITIES, type HarnessConversationBinding } from "@/shared/harness-control";
import {
  TOKEN_USAGE_FIELDS,
  type HarnessUsageSnapshot,
  type SubscriptionLimitsSnapshot,
  type TokenCounts,
  type TokenUsageSummary,
} from "@/shared/harness-usage";
import { HarnessUsageSnapshotSchema, TokenUsageSummarySchema } from "@/contracts/schemas/harness-usage";
import { HarnessError } from "../backends/harness-errors";
import { getSqlConnection } from "./database";
import type { SqlExecutor } from "./sql-connection";
import { requireResourcePersistenceUserId } from "./ownership";
import { parseStoredHarnessBinding } from "./harness-binding";
import { invalidateChatMetadata } from "./chats/metadata-cache";
import type { HarnessContext } from "./harness-state";
import { requireMatchingHarnessBindings } from "../backends/harness-binding";
import { isDeepStrictEqual } from "node:util";

const log = createLogger("persistence:harness-usage");

interface UsageRow {
  source_key: string;
  chat_id: string;
  snapshot_json: string;
  status: "current" | "stale";
}

export interface UsageChange {
  contexts: HarnessContext[];
  runs: Array<{ id: string; automationId: string }>;
}

export function parseStoredTokenUsage(raw: unknown, contextId: string): TokenUsageSummary | undefined {
  if (raw === null || raw === undefined) return undefined;
  try {
    if (typeof raw !== "string") throw new Error("Stored token usage must be JSON.");
    return TokenUsageSummarySchema.parse(JSON.parse(raw));
  } catch (error) {
    log.warn("Stored token usage is invalid", { contextId, error: String(error) });
    return undefined;
  }
}

function readSnapshot(raw: string): HarnessUsageSnapshot {
  try {
    return HarnessUsageSnapshotSchema.parse(JSON.parse(raw));
  } catch (error) {
    throw new HarnessError("harness_request_failed", "Persisted token accounting is invalid.", { cause: error });
  }
}

function mergeSnapshot(previous: HarnessUsageSnapshot | undefined, next: HarnessUsageSnapshot): HarnessUsageSnapshot {
  const contributors = new Map(previous?.contributors.map((entry) => [entry.id, { ...entry.tokens }]));
  for (const entry of next.contributors) {
    const tokens = contributors.get(entry.id) ?? {};
    for (const field of TOKEN_USAGE_FIELDS) {
      const value = entry.tokens[field];
      if (value !== undefined) tokens[field] = Math.max(tokens[field] ?? 0, value);
    }
    contributors.set(entry.id, tokens);
  }
  if (contributors.size > MAX_NATIVE_ACTIVITIES + 1) throw new HarnessError("harness_request_failed", "Token accounting exceeded its contributor limit.");
  return { ...next, contributors: [...contributors].map(([id, tokens]) => ({ id, tokens })) };
}

function summarize(rows: UsageRow[], currentSourceKey: string | undefined): TokenUsageSummary {
  const tokens: TokenCounts = {};
  let coverage: TokenUsageSummary["coverage"] = "complete";
  let status: TokenUsageSummary["status"] = "current";
  let observedAt = new Date(0).toISOString();
  let subscriptionLimits: SubscriptionLimitsSnapshot | undefined;
  for (const row of rows) {
    const snapshot = readSnapshot(row.snapshot_json);
    if (snapshot.coverage === "partial") coverage = "partial";
    if (row.status === "stale") status = "stale";
    if (snapshot.observedAt > observedAt) observedAt = snapshot.observedAt;
    if (currentSourceKey !== undefined && row.source_key === currentSourceKey) {
      subscriptionLimits = snapshot.subscriptionLimits?.items.length ? snapshot.subscriptionLimits : undefined;
    }
    for (const contributor of snapshot.contributors) {
      if (contributor.tokens.outputTokens === undefined) coverage = "partial";
      for (const field of TOKEN_USAGE_FIELDS) {
        const value = contributor.tokens[field];
        if (value !== undefined) tokens[field] = (tokens[field] ?? 0) + value;
      }
    }
  }
  return TokenUsageSummarySchema.parse({
    ...tokens,
    observedAt,
    coverage,
    status,
    ...(subscriptionLimits ? { subscriptionLimits } : {}),
  });
}

function sourceKey(binding: HarnessConversationBinding): string {
  return JSON.stringify([binding.adapter, binding.executionHost?.targetKey ?? "local", binding.nativeId]);
}

async function updateSummaries(
  db: SqlExecutor,
  context: HarnessContext,
  userId: string,
  currentSourceKey: string | undefined,
): Promise<UsageChange> {
  const contexts: HarnessContext[] = [context];
  const runs: UsageChange["runs"] = [];
  if (context.id) {
    const summary = summarize(
      await db.all<UsageRow>("SELECT * FROM harness_usage WHERE user_id = $1 AND chat_id = $2", [userId, context.id]),
      currentSourceKey,
    );
    const json = JSON.stringify(summary);
    await db.run("UPDATE chats SET usage_json = $1, state_revision = state_revision + 1 WHERE id = $2 AND user_id = $3",
      [json, context.id, userId]);
    const run = await db.get<{ id: string; automationId: string }>(`
      SELECT r.id, r.automation_id AS "automationId" FROM automation_run_chats b
      JOIN automation_runs r ON r.id = b.run_id AND r.user_id = b.user_id
      WHERE b.chat_id = $1 AND b.user_id = $2
    `, [context.id, userId]);
    if (run) {
      runs.push(run);
      const sources = await db.all<UsageRow>(`
        SELECT u.* FROM harness_usage u
        JOIN automation_run_chats b ON b.chat_id = u.chat_id AND b.user_id = u.user_id
        WHERE b.run_id = $1 AND b.user_id = $2
      `, [run.id, userId]);
      await db.run("UPDATE automation_runs SET usage_json = $1 WHERE id = $2 AND user_id = $3",
        [JSON.stringify(summarize(sources, currentSourceKey)), run.id, userId]);
    }
  }
  return { contexts, runs };
}

export async function saveHarnessUsage(
  context: HarnessContext,
  binding: HarnessConversationBinding,
  snapshot: HarnessUsageSnapshot,
): Promise<UsageChange | undefined> {
  const next = HarnessUsageSnapshotSchema.parse(snapshot);
  // Model breakdowns belong to final turn deltas, not periodic checkpoints.
  delete next.models;
  const db = getSqlConnection();
  const userId = await requireResourcePersistenceUserId(context.kind, context.id);
  const result = await db.transaction(async (tx) => {
    const owner = await tx.get<{ session_binding_json: string | null }>(
      "SELECT session_binding_json FROM chats WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL", [context.id, userId]);
    const current = owner ? parseStoredHarnessBinding(owner.session_binding_json, context.id) : undefined;
    if (!current || current.ownerId !== userId || current.contextId !== context.id
      || current.adapter !== binding.adapter || current.nativeId !== binding.nativeId) return undefined;
    requireMatchingHarnessBindings(current, binding);
    const key = sourceKey(binding);
    const previous = await tx.get<UsageRow>(
      "SELECT * FROM harness_usage WHERE user_id = $1 AND source_key = $2", [userId, key]);
    const chatId = context.id;
    if (previous && previous.chat_id !== chatId) {
      throw new HarnessError("harness_session_not_owned", "Token accounting belongs to another conversation.");
    }
    const previousSnapshot = previous ? readSnapshot(previous.snapshot_json) : undefined;
    const merged = mergeSnapshot(previousSnapshot, next);
    const mergedJson = JSON.stringify(merged);
    const normalizedMerged = JSON.parse(mergedJson) as HarnessUsageSnapshot;
    if (
      previous?.status === "current"
      && previousSnapshot
      // Ignore poll-only top-level observedAt; real changes (including refreshed subscriptionLimits.observedAt) still persist.
      && isDeepStrictEqual(
        JSON.parse(JSON.stringify({ ...previousSnapshot, observedAt: normalizedMerged.observedAt })),
        normalizedMerged,
      )
    ) {
      return { contexts: [], runs: [] };
    }
    await tx.run(`INSERT INTO harness_usage (user_id, source_key, chat_id, snapshot_json, status)
      VALUES ($1, $2, $3, $4, 'current')
      ON CONFLICT(user_id, source_key) DO UPDATE SET snapshot_json = excluded.snapshot_json, status = excluded.status`,
      [userId, key, chatId, mergedJson]);
    return updateSummaries(tx, context, userId, key);
  });
  if (result?.contexts.length) invalidateChatMetadata(db, userId, context.id);
  return result;
}

export async function markHarnessUsageStale(context: HarnessContext, binding: HarnessConversationBinding): Promise<UsageChange | undefined> {
  const db = getSqlConnection();
  const userId = await requireResourcePersistenceUserId(context.kind, context.id);
  const result = await db.transaction(async (tx) => {
    const key = sourceKey(binding);
    const row = await tx.get<UsageRow>(
      "SELECT * FROM harness_usage WHERE user_id = $1 AND source_key = $2", [userId, key]);
    if (!row || row.chat_id !== context.id) return undefined;
    if (row.status === "stale") return { contexts: [], runs: [] };
    await tx.run("UPDATE harness_usage SET status = 'stale' WHERE user_id = $1 AND source_key = $2",
      [userId, key]);
    const owner = await tx.get<{ session_binding_json: string | null }>(
      "SELECT session_binding_json FROM chats WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL", [context.id, userId]);
    const current = owner ? parseStoredHarnessBinding(owner.session_binding_json, context.id) : undefined;
    return updateSummaries(tx, context, userId, current ? sourceKey(current) : undefined);
  });
  if (result?.contexts.length) invalidateChatMetadata(db, userId, context.id);
  return result;
}

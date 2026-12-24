import type { Chat, ChatConfig } from "@/shared/chat";
import type { HarnessConversationBinding } from "@/shared/harness-control";
import { TOKEN_USAGE_FIELDS, type HarnessUsageSnapshot, type TokenCounts } from "@/shared/harness-usage";
import { getSqlConnection } from "./database";
import { requireResourcePersistenceUserId } from "./ownership";

export interface TurnMeasurement {
  id: string;
  model: ChatConfig["model"];
  startedAt: string;
  firstResponseAt?: string;
  tools: Map<string, number>;
  baseline?: HarnessUsageSnapshot;
  freshSession: boolean;
}

function tokenDelta(before: TokenCounts | undefined, after: TokenCounts, initial: boolean): TokenCounts {
  const result: TokenCounts = {};
  for (const key of TOKEN_USAGE_FIELDS) {
    const from = before?.[key] ?? (initial ? 0 : undefined);
    const to = after[key];
    if (from !== undefined && to !== undefined && to >= from) result[key] = to - from;
  }
  return result;
}

function turnUsage(turn: TurnMeasurement, final: HarnessUsageSnapshot) {
  const before = turn.baseline;
  if (!before && !turn.freshSession) return null;
  const previous = new Map(before?.contributors.map(({ id, tokens }) => [id, tokens]));
  const totals: TokenCounts = {};
  let partial = final.coverage === "partial" || (!turn.freshSession && before?.coverage === "partial");
  for (const { id, tokens } of final.contributors) {
    const prior = previous.get(id);
    const delta = tokenDelta(prior, tokens, turn.freshSession || (!prior && before?.coverage === "complete"));
    previous.delete(id);
    if (delta.inputTokens === undefined || delta.outputTokens === undefined) partial = true;
    for (const key of TOKEN_USAGE_FIELDS) {
      if (delta[key] !== undefined) totals[key] = (totals[key] ?? 0) + delta[key];
      else if (tokens[key] !== undefined || prior?.[key] !== undefined) partial = true;
    }
  }
  if (previous.size || !final.contributors.length) partial = true;
  const modelBaseline = new Map(before?.models?.map(({ model, tokens }) => [model, tokens]));
  const models = final.models && (turn.freshSession || before?.models && before.coverage === "complete")
    ? final.models.map(({ model, tokens }) => ({
        model, tokens: tokenDelta(modelBaseline.get(model), tokens, turn.freshSession || !modelBaseline.has(model)),
      })).filter(({ tokens }) => Object.values(tokens).some((value) => value > 0))
    : undefined;
  return { ...totals, models, coverage: partial ? "partial" : "complete" };
}

function waitTime(
  requests: readonly { createdAt: string; resolvedAt?: string }[] | undefined,
  startedAt: string,
  finishedAt: string,
): number | null {
  const waits = requests?.filter((q) => q.createdAt >= startedAt && q.createdAt <= finishedAt);
  if (!waits?.length) return null;
  let last = Date.parse(startedAt);
  let total = 0;
  for (const q of waits.sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    if (!q.resolvedAt || q.resolvedAt > finishedAt || q.resolvedAt < q.createdAt) return null;
    const end = Date.parse(q.resolvedAt);
    total += Math.max(0, end - Math.max(last, Date.parse(q.createdAt)));
    last = Math.max(last, end);
  }
  return total;
}

export async function saveChatTurnStats(
  chat: Chat,
  binding: HarnessConversationBinding,
  turn: TurnMeasurement,
  outcome: "completed" | "interrupted" | "failed",
  finishedAt: string,
  final?: HarnessUsageSnapshot,
): Promise<void> {
  const userId = await requireResourcePersistenceUserId("chat", chat.config.id);
  if (userId !== binding.ownerId || chat.config.id !== binding.contextId) {
    throw new Error("Turn accounting requires the owned chat binding.");
  }
  const usage = final && turnUsage(turn, final);
  const questions = chat.state.harness?.questions?.filter((q) =>
    q.blocking && q.scope.kind !== "child" && q.conversation.nativeId === binding.nativeId);
  await getSqlConnection().run(`
    INSERT INTO chat_turn_stats (
      user_id, chat_id, turn_id, workspace_id, source_kind, scope, harness_adapter,
      model_provider_id, model_model_id, model_variant, started_at, finished_at,
      first_response_at, question_wait_ms, permission_wait_ms, outcome, tool_counts_json, usage_json
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
    ON CONFLICT(user_id, chat_id, turn_id) DO NOTHING
  `, [
    userId, chat.config.id, turn.id, chat.config.workspaceId ?? null, chat.config.source?.kind ?? "workspace",
    chat.config.scope, binding.adapter,
    turn.model.providerID, turn.model.modelID, turn.model.variant, turn.startedAt, finishedAt,
    turn.firstResponseAt ?? null, waitTime(questions, turn.startedAt, finishedAt),
    waitTime(chat.state.pendingPermissionRequests, turn.startedAt, finishedAt), outcome,
    JSON.stringify(Object.fromEntries(turn.tools)), usage ? JSON.stringify(usage) : null,
  ]);
}

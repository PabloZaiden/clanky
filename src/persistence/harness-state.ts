/**
 * Atomic projection updates independent of transcript and input-ledger writes.
 */

import type { HarnessConversationBinding, HarnessConversationState } from "@/shared/harness-control";
import { getSqlConnection } from "./database";
import { requireResourcePersistenceUserId } from "./ownership";
import { parseStoredHarnessBinding, parseStoredHarnessState } from "./harness-binding";
import { HarnessConversationStateSchema } from "@/contracts/schemas/harness";
import { HarnessError } from "../backends/harness-errors";
import { invalidateChatMetadata } from "./chats/metadata-cache";
import { isDeepStrictEqual } from "node:util";

export interface HarnessContext {
  kind: "chat";
  id: string;
}

export type HarnessProjectionUpdate = "invalid" | "unchanged" | "changed";

export async function mergeHarnessProjection(
  context: HarnessContext,
  binding: HarnessConversationBinding,
  projection: Pick<HarnessConversationState, "activity" | "cleanup" | "gitSafety" | "gitOutcome" | "capabilities">,
): Promise<HarnessProjectionUpdate> {
  const parsed = HarnessConversationStateSchema.safeParse(projection);
  if (!parsed.success) {
    throw new HarnessError("harness_request_failed", "The native activity projection is invalid.", {
      details: { issues: parsed.error.issues.map((issue) => ({ path: issue.path.join("."), code: issue.code })) },
    });
  }
  const db = getSqlConnection();
  const userId = await requireResourcePersistenceUserId(context.kind, context.id);
  const result = await db.transaction(async (tx) => {
    const row = await tx.get<{ session_binding_json: string | null; harness_state_json: string | null }>(
      "SELECT session_binding_json, harness_state_json FROM chats WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL",
      [context.id, userId]);
    if (!row) return "invalid";
    const current = parseStoredHarnessBinding(row.session_binding_json, context.id);
    if (!current || current.nativeId !== binding.nativeId || current.adapter !== binding.adapter || current.ownerId !== binding.ownerId || current.contextId !== binding.contextId) return "invalid";
    const state = parseStoredHarnessState(row.harness_state_json, context.id);
    const nextJson = JSON.stringify({ ...state, ...projection });
    const next = JSON.parse(nextJson) as HarnessConversationState;
    const comparableState = state
      ? JSON.parse(JSON.stringify(
        state.activity?.observation === "available" && next.activity?.observation === "available"
          ? { ...state, activity: { ...state.activity, observedAt: next.activity.observedAt } }
          : state,
      ))
      : undefined;
    if (isDeepStrictEqual(comparableState, next)) return "unchanged";
    await tx.run("UPDATE chats SET harness_state_json = $1, state_revision = state_revision + 1 WHERE id = $2 AND user_id = $3",
      [nextJson, context.id, userId]);
    return "changed";
  });
  if (result === "changed") invalidateChatMetadata(db, userId, context.id);
  return result;
}

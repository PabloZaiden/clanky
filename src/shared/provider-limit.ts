import type { ChatStatus } from "./chat";
import type { CollaborationActor } from "./collaboration";
import type { HarnessConversationBinding } from "./harness-control";
import type { SubscriptionLimitItem, SubscriptionLimitsSnapshot } from "./harness-usage";
import type { ModelConfig } from "./model";
import { isReadRecord } from "./record";

export interface ProviderLimit {
  kind: "quota" | "rate_limit" | "billing";
  retryAt?: string;
}

export interface ProviderContinuation {
  status: "scheduled" | "attempting" | "paused";
  attempts: number;
  nextAttemptAt?: string;
  reason?: string;
  conversation: HarnessConversationBinding;
  model: ModelConfig;
  actor: CollaborationActor;
}

export interface ChatProviderLimit extends ProviderLimit {
  id: string;
  restoreStatus?: "done";
  continuation?: ProviderContinuation;
}

export type SubscriptionLimitRecovery =
  | { status: "unknown" }
  | { status: "available" }
  | { status: "exhausted"; retryAt?: string };

export const MAX_PROVIDER_CONTINUATION_ATTEMPTS = 12;
const QUOTA_CHECK_SOON_MS = 60_000;
const QUOTA_CHECK_INTERVAL_MS = 5 * 60_000;
const QUOTA_CHECK_RECENT_RESET_WINDOW_MS = 10 * 60_000;

export function providerLimitCode(kind: ProviderLimit["kind"]): string {
  return kind === "quota" ? "harness_quota_exceeded"
    : kind === "rate_limit" ? "harness_rate_limited" : "harness_billing_required";
}

export function readProviderLimit(code: string | undefined, details?: Readonly<Record<string, unknown>>): ProviderLimit | undefined {
  const kind = code === "harness_quota_exceeded" ? "quota"
    : code === "harness_rate_limited" ? "rate_limit"
      : code === "harness_billing_required" ? "billing" : undefined;
  if (!kind) return undefined;
  const value = details?.["providerLimit"];
  const retryAt = isReadRecord(value) ? value["retryAt"] : undefined;
  return {
    kind,
    ...(typeof retryAt === "string" && /^\d{4}-/.test(retryAt) && Number.isFinite(Date.parse(retryAt))
      ? { retryAt: new Date(retryAt).toISOString() } : {}),
  };
}

function tokenizeModelIdentifier(value: string): string[] {
  return value.toLowerCase().match(/[a-z]+|\d+/g) ?? [];
}

function subscriptionLimitAppliesToModel(item: SubscriptionLimitItem, modelId?: string): boolean {
  if (!modelId) return true;
  const modelTokens = tokenizeModelIdentifier(modelId);
  if (modelTokens.length === 0) return true;
  const modelTokenSet = new Set(modelTokens);

  if (item.id === "seven_day_sonnet") return modelTokenSet.has("sonnet");
  if (item.id === "seven_day_opus") return modelTokenSet.has("opus");
  if (item.id.startsWith("model:")) {
    const itemTokens = tokenizeModelIdentifier(item.id.slice("model:".length)).filter((token) => token !== "claude");
    if (itemTokens.length === 0) return true;
    const modelHasVersion = modelTokens.some((token) => /^\d+$/.test(token));
    const relevantTokens = modelHasVersion
      ? itemTokens
      : itemTokens.filter((token) => !/^\d+$/.test(token));
    return relevantTokens.length === 0 || relevantTokens.every((token) => modelTokenSet.has(token));
  }
  return true;
}

export function readSubscriptionLimitRecovery(
  limits: SubscriptionLimitsSnapshot | undefined,
  now = Date.now(),
  modelId?: string,
): SubscriptionLimitRecovery {
  if (!limits || limits.items.length === 0) return { status: "unknown" };
  const applicable = limits.items.filter((item) => subscriptionLimitAppliesToModel(item, modelId));
  if (applicable.length === 0) return { status: "unknown" };

  const observedMs = Date.parse(limits.observedAt);
  const reached: SubscriptionLimitItem[] = [];
  let hasExpiredReached = false;
  for (const item of applicable) {
    const isReached = item.status === "reached" || (typeof item.usedPercent === "number" && item.usedPercent >= 100);
    if (!isReached) continue;
    const resetsMs = item.resetsAt ? Date.parse(item.resetsAt) : NaN;
    if (Number.isFinite(resetsMs) && resetsMs <= now && Number.isFinite(observedMs) && observedMs < resetsMs) {
      hasExpiredReached = true;
      continue;
    }
    reached.push(item);
  }
  if (reached.length === 0) {
    return hasExpiredReached ? { status: "unknown" } : { status: "available" };
  }

  let latestFutureMs: number | undefined;
  let latestAnyMs: number | undefined;
  for (const item of reached) {
    if (!item.resetsAt) continue;
    const ms = Date.parse(item.resetsAt);
    if (!Number.isFinite(ms)) continue;
    if (latestAnyMs === undefined || ms > latestAnyMs) latestAnyMs = ms;
    if (ms > now && (latestFutureMs === undefined || ms > latestFutureMs)) latestFutureMs = ms;
  }
  const retryMs = latestFutureMs ?? latestAnyMs;
  return {
    status: "exhausted",
    ...(retryMs !== undefined ? { retryAt: new Date(retryMs).toISOString() } : {}),
  };
}

export function resolveProviderLimitRetryAt(
  limit: ProviderLimit,
  subscriptionLimits?: SubscriptionLimitsSnapshot,
  now = Date.now(),
  modelId?: string,
): string | undefined {
  const explicitMs = limit.retryAt ? Date.parse(limit.retryAt) : NaN;
  const hasExplicit = Number.isFinite(explicitMs);
  const recovery = readSubscriptionLimitRecovery(subscriptionLimits, now, modelId);
  const observedMs = recovery.status === "exhausted" && recovery.retryAt ? Date.parse(recovery.retryAt) : NaN;
  const hasObserved = Number.isFinite(observedMs);

  if (hasExplicit && explicitMs > now) {
    return new Date(explicitMs).toISOString();
  }
  if (hasObserved && observedMs > now) {
    return new Date(observedMs).toISOString();
  }
  if (hasExplicit) {
    return new Date(explicitMs).toISOString();
  }
  if (hasObserved) {
    return new Date(observedMs).toISOString();
  }
  return undefined;
}

export function canAutoContinueProviderLimit(
  limit: ProviderLimit,
  subscriptionLimits?: SubscriptionLimitsSnapshot,
  now = Date.now(),
  modelId?: string,
): boolean {
  if (limit.kind === "billing") return false;
  if (limit.retryAt && Number.isFinite(Date.parse(limit.retryAt))) return true;
  return readSubscriptionLimitRecovery(subscriptionLimits, now, modelId).status === "exhausted";
}

export function nextQuotaCheckAt(limit: ProviderLimit, now = Date.now()): string {
  const reset = limit.retryAt ? Date.parse(limit.retryAt) : NaN;
  const interval = Number.isFinite(reset) && now >= reset && now - reset < QUOTA_CHECK_RECENT_RESET_WINDOW_MS
    ? QUOTA_CHECK_SOON_MS
    : QUOTA_CHECK_INTERVAL_MS;
  return new Date(now + interval).toISOString();
}

export function nextProviderContinuationAt(
  limit: ProviderLimit,
  subscriptionLimits?: SubscriptionLimitsSnapshot,
  now = Date.now(),
  options?: { afterRejection?: boolean; modelId?: string },
): string | undefined {
  const recovery = readSubscriptionLimitRecovery(subscriptionLimits, now, options?.modelId);
  const retryAt = resolveProviderLimitRetryAt(limit, subscriptionLimits, now, options?.modelId);
  const retryMs = retryAt ? Date.parse(retryAt) : NaN;
  if (Number.isFinite(retryMs) && retryMs > now) {
    return new Date(retryMs).toISOString();
  }
  if (recovery.status === "exhausted") {
    return nextQuotaCheckAt({ ...limit, retryAt }, now);
  }
  if (options?.afterRejection) {
    return undefined;
  }
  if (Number.isFinite(retryMs)) {
    return new Date(now).toISOString();
  }
  return undefined;
}

export function isChatProviderLimitBlocked(
  state: { status: ChatStatus; harness?: { providerLimit?: ChatProviderLimit } },
): boolean {
  return (state.status === "blocked" || state.status === "done") && Boolean(state.harness?.providerLimit);
}

export function hasVisibleChatProviderLimit(
  state: { status: ChatStatus; harness?: { providerLimit?: ChatProviderLimit } },
): boolean {
  return isChatProviderLimitBlocked(state) || state.harness?.providerLimit?.continuation?.status === "paused";
}

export function providerLimitLabel(limit: ProviderLimit): string {
  return limit.kind === "quota" ? "Quota exhausted"
    : limit.kind === "rate_limit" ? "Rate limited" : "Billing action required";
}

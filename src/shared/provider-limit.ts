import type { CollaborationActor } from "./collaboration";
import type { HarnessConversationBinding } from "./harness-control";
import type { SubscriptionLimitsSnapshot } from "./harness-usage";
import type { MessageAttachment } from "./message-attachments";
import type { ModelConfig } from "./model";
import { isReadRecord } from "./record";

export interface ProviderLimit {
  kind: "quota" | "rate_limit" | "billing";
  retryAt?: string;
}

export interface ProviderLimitPendingInput {
  id: string;
  content: string;
  attachments?: MessageAttachment[];
  clientId?: string;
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
  pendingInput?: ProviderLimitPendingInput;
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

export function readSubscriptionLimitRecovery(
  limits: SubscriptionLimitsSnapshot | undefined,
  now = Date.now(),
): SubscriptionLimitRecovery {
  if (!limits || limits.items.length === 0) return { status: "unknown" };
  const reached = limits.items.filter(
    (item) => item.status === "reached" || (typeof item.usedPercent === "number" && item.usedPercent >= 100),
  );
  if (reached.length === 0) return { status: "available" };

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
): string | undefined {
  const explicitMs = limit.retryAt ? Date.parse(limit.retryAt) : NaN;
  const hasExplicit = Number.isFinite(explicitMs);
  const recovery = readSubscriptionLimitRecovery(subscriptionLimits, now);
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
): boolean {
  if (limit.kind === "billing") return false;
  if (limit.retryAt && Number.isFinite(Date.parse(limit.retryAt))) return true;
  return readSubscriptionLimitRecovery(subscriptionLimits, now).status === "exhausted";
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
  options?: { afterRejection?: boolean },
): string | undefined {
  const recovery = readSubscriptionLimitRecovery(subscriptionLimits, now);
  const retryAt = resolveProviderLimitRetryAt(limit, subscriptionLimits, now);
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

export function providerLimitLabel(limit: ProviderLimit): string {
  return limit.kind === "quota" ? "Quota exhausted"
    : limit.kind === "rate_limit" ? "Rate limited" : "Billing action required";
}

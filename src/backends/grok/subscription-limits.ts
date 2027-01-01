/**
 * Maps Grok Build `_x.ai/billing` responses into Clanky subscription limits and
 * classifies Grok auth/quota/rate-limit errors.
 */

import type {
  SubscriptionLimitItem,
  SubscriptionLimitsSnapshot,
} from "@/shared/harness-usage";
import type { ProviderLimit } from "@/shared/provider-limit";
import { HarnessError } from "../harness-errors";
import type { GrokBillingResponse } from "./protocol";

function formatTierName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return undefined;
  switch (normalized) {
    case "supergrok":
      return "SuperGrok";
    case "supergrok_heavy":
    case "supergrok-heavy":
      return "SuperGrok Heavy";
    case "grok_business":
    case "grok-business":
      return "Grok Business";
    case "grok_enterprise":
    case "grok-enterprise":
      return "Grok Enterprise";
    case "x_premium":
    case "x-premium":
      return "X Premium";
    case "x_premium_plus":
    case "x-premium-plus":
      return "X Premium+";
    case "free":
    case "free_tier":
      return "Free";
    case "api_key":
    case "api":
      return "xAI API";
    default:
      return raw.replace(/[_-]+/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase());
  }
}

function formatPeriodLabel(periodType: string | undefined): string {
  const normalized = periodType?.trim().toLowerCase();
  if (!normalized) return "Plan usage";
  if (normalized.includes("week")) return "Weekly usage";
  if (normalized.includes("month")) return "Monthly usage";
  if (normalized.includes("day") || normalized.includes("daily")) return "Daily usage";
  if (normalized.includes("hour")) return "Window usage";
  return "Plan usage";
}

function normalizeIsoTimestamp(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

function statusFromPercent(percent: number): "normal" | "warning" | "reached" {
  if (percent >= 100) return "reached";
  if (percent >= 80) return "warning";
  return "normal";
}

export function mapGrokSubscriptionLimits(
  billing: GrokBillingResponse | null | undefined,
  observedAt: string,
): SubscriptionLimitsSnapshot | null {
  if (!billing) return null;
  const config = billing.config ?? undefined;
  const plan = formatTierName(
    billing.subscription_tier ?? billing.subscriptionTier ?? billing.billing_type ?? billing.billingType,
  );
  const items: SubscriptionLimitItem[] = [];

  const rawPercent = typeof config?.creditUsagePercent === "number"
    ? config.creditUsagePercent
    : typeof billing.creditUsagePercent === "number"
      ? billing.creditUsagePercent
      : undefined;
  const period = config?.currentPeriod ?? billing.currentPeriod;
  const resetsAt = normalizeIsoTimestamp(period?.end);

  if (rawPercent !== undefined && Number.isFinite(rawPercent)) {
    const usedPercent = Math.max(0, Math.min(100, Math.round(rawPercent * 10) / 10));
    items.push({
      id: "plan-credits",
      label: formatPeriodLabel(period?.type),
      usedPercent,
      ...(resetsAt ? { resetsAt } : {}),
      status: statusFromPercent(usedPercent),
      detail: `${usedPercent}% of current period credits used`,
    });
  } else if (
    typeof config?.monthlyLimit === "number"
    && config.monthlyLimit > 0
    && typeof config.used === "number"
    && Number.isFinite(config.used)
  ) {
    const usedPercent = Math.max(0, Math.min(100, Math.round((config.used / config.monthlyLimit) * 1000) / 10));
    items.push({
      id: "plan-credits",
      label: formatPeriodLabel(period?.type),
      usedPercent,
      ...(resetsAt ? { resetsAt } : {}),
      status: statusFromPercent(usedPercent),
      detail: `${usedPercent}% of current period limit used`,
    });
  }

  const prepaid = config?.prepaidBalance ?? billing.prepaidBalance;
  const prepaidVal = prepaid?.val !== undefined && prepaid?.val !== null
    ? Number(prepaid.val)
    : undefined;
  if (prepaidVal !== undefined && Number.isFinite(prepaidVal) && prepaidVal > 0) {
    // xAI prepaid balances may be reported in cents or USD; display currency cleanly when present.
    const currency = prepaid?.currency?.toUpperCase() || "USD";
    const formatted = currency === "USD" ? `$${prepaidVal.toFixed(2)}` : `${prepaidVal} ${currency}`;
    items.push({
      id: "prepaid-balance",
      label: "Prepaid balance",
      valueText: formatted,
      status: "normal",
    });
  }

  if (items.length === 0 && !plan) return null;
  return {
    observedAt,
    ...(plan ? { plan } : {}),
    items,
  };
}

export function classifyGrokProviderLimit(message: string): ProviderLimit | undefined {
  const lower = message.toLowerCase();
  if (
    lower.includes("not authenticated")
    || lower.includes("unauthenticated")
    || lower.includes("invalid api key")
    || lower.includes("authentication required")
    || lower.includes("unauthorized")
    || lower.includes("please log in")
    || lower.includes("grok login")
  ) {
    return undefined;
  }
  if (
    lower.includes("billing")
    || lower.includes("payment required")
    || lower.includes("insufficient credits")
    || lower.includes("out of credits")
    || lower.includes("no active subscription")
  ) {
    return { kind: "billing" };
  }
  if (lower.includes("quota") || lower.includes("usage limit") || lower.includes("credit limit")) {
    return { kind: "quota" };
  }
  if (lower.includes("rate limit") || lower.includes("too many requests") || lower.includes("429")) {
    return { kind: "rate_limit" };
  }
  return undefined;
}

export function mapGrokError(error: unknown): HarnessError {
  if (error instanceof HarnessError) {
    const lower = error.message.toLowerCase();
    if (
      lower.includes("not authenticated")
      || lower.includes("unauthenticated")
      || lower.includes("invalid api key")
      || lower.includes("authentication required")
      || lower.includes("unauthorized")
      || lower.includes("grok login")
    ) {
      return new HarnessError("harness_authentication_required", error.message, { cause: error });
    }
    return error;
  }
  const message = error instanceof Error ? error.message : String(error);
  const lower = message.toLowerCase();
  if (
    lower.includes("not authenticated")
    || lower.includes("unauthenticated")
    || lower.includes("invalid api key")
    || lower.includes("authentication required")
    || lower.includes("unauthorized")
    || lower.includes("grok login")
  ) {
    return new HarnessError("harness_authentication_required", message, { cause: error });
  }
  return new HarnessError("harness_request_failed", message, { cause: error });
}

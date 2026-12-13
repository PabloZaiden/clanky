/**
 * Maps Claude Agent SDK usage and rate-limit events into normalized subscription limits.
 */

import type { SDKControlGetUsageResponse, SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import type { SubscriptionLimitItem, SubscriptionLimitsSnapshot } from "@/shared/harness-usage";
import {
  clampPercent,
  epochSecondsToIso,
  formatCurrencyAmount,
  isoTimestamp,
  limitStatusFromPercent,
} from "../subscription-limits";

const PLAN_LABELS: Record<string, string> = {
  pro: "Pro",
  max: "Max",
  team: "Team",
  enterprise: "Enterprise",
};

const RATE_LIMIT_LABELS: Record<string, string> = {
  five_hour: "5-hour",
  seven_day: "Weekly",
  seven_day_sonnet: "Weekly (Sonnet)",
  seven_day_opus: "Weekly (Opus)",
  seven_day_oauth_apps: "Weekly (OAuth)",
  seven_day_overage_included: "Weekly",
  overage: "Extra usage",
};

function addWindow(
  items: SubscriptionLimitItem[],
  id: string,
  label: string,
  window: { utilization: number | null; utilization_precise?: number | null; resets_at: string | null } | null | undefined,
): void {
  if (!window) return;
  const raw = window.utilization_precise ?? window.utilization;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return;
  const usedPercent = clampPercent(raw);
  items.push({
    id,
    label,
    usedPercent,
    resetsAt: isoTimestamp(window.resets_at),
    status: limitStatusFromPercent(usedPercent),
  });
}

export function mapClaudeUsageResponse(
  response: SDKControlGetUsageResponse,
  observedAt: string,
): SubscriptionLimitsSnapshot | undefined {
  if (!response.rate_limits_available || !response.rate_limits) return undefined;
  const limits = response.rate_limits;
  const items: SubscriptionLimitItem[] = [];

  addWindow(items, "five_hour", "5-hour", limits.five_hour);
  addWindow(items, "seven_day", "Weekly", limits.seven_day);
  addWindow(items, "seven_day_sonnet", "Weekly (Sonnet)", limits.seven_day_sonnet);
  addWindow(items, "seven_day_opus", "Weekly (Opus)", limits.seven_day_opus);
  addWindow(items, "seven_day_oauth_apps", "Weekly (OAuth)", limits.seven_day_oauth_apps);

  for (const entry of limits.model_scoped ?? []) {
    const id = `model:${entry.display_name}`;
    if (items.some((existing) => existing.id === id)) continue;
    addWindow(items, id, entry.display_name, entry);
  }

  const extra = limits.extra_usage;
  if (extra?.is_enabled) {
    // Claude's extra_usage amounts are reported in minor currency units (cents).
    const usedAmount = typeof extra.used_credits === "number" && Number.isFinite(extra.used_credits)
      ? extra.used_credits / 100
      : undefined;
    const limitAmount = typeof extra.monthly_limit === "number" && Number.isFinite(extra.monthly_limit)
      ? extra.monthly_limit / 100
      : undefined;
    const remainingDetail = usedAmount !== undefined && limitAmount !== undefined
      ? `${formatCurrencyAmount(Math.max(0, limitAmount - usedAmount), extra.currency)} of ${formatCurrencyAmount(limitAmount, extra.currency)} left`
      : usedAmount !== undefined
        ? `${formatCurrencyAmount(usedAmount, extra.currency)} spent`
        : undefined;
    const valueSummary = usedAmount !== undefined && limitAmount !== undefined
      ? `${formatCurrencyAmount(Math.max(0, limitAmount - usedAmount), extra.currency)} left`
      : remainingDetail;
    const usedPercent = typeof extra.utilization === "number" && Number.isFinite(extra.utilization)
      ? clampPercent(extra.utilization)
      : undefined;

    if (usedPercent !== undefined || valueSummary !== undefined) {
      items.push({
        id: "extra_usage",
        label: "Extra usage",
        ...(usedPercent !== undefined ? { usedPercent } : { valueText: valueSummary }),
        ...(remainingDetail && (usedPercent !== undefined || remainingDetail !== valueSummary) ? { detail: remainingDetail } : {}),
        status: usedPercent !== undefined ? limitStatusFromPercent(usedPercent) : "normal",
      });
    }
  }

  if (items.length === 0) return undefined;
  const plan = response.subscription_type ? PLAN_LABELS[response.subscription_type.toLowerCase()] : undefined;
  return { observedAt, ...(plan ? { plan } : {}), items };
}

export interface ClaudeObservedRateLimitEvent {
  info: SDKRateLimitInfo;
  observedAtMs: number;
  observedAt: string;
}

function mapRateLimitEventItem(key: string, info: SDKRateLimitInfo): SubscriptionLimitItem | undefined {
  const id = key === "overage" ? "extra_usage" : key;
  const label = RATE_LIMIT_LABELS[key] ?? "Plan limit";
  const resetsAt = epochSecondsToIso(info.resetsAt);
  const status: SubscriptionLimitItem["status"] = info.status === "rejected"
    ? "reached"
    : info.status === "allowed_warning"
      ? "warning"
      : "normal";

  if (typeof info.utilization === "number" && Number.isFinite(info.utilization)) {
    // Response-header utilization in rate_limit_event is fractional (0-1).
    const normalized = info.utilization <= 1 ? info.utilization * 100 : info.utilization;
    const usedPercent = clampPercent(normalized);
    return { id, label, usedPercent, resetsAt, status: status === "normal" ? limitStatusFromPercent(usedPercent) : status };
  }
  if (info.status === "rejected") {
    return { id, label, valueText: "Limit reached", resetsAt, status: "reached" };
  }
  return undefined;
}

export function mergeClaudeRateLimitEvents(
  base: SubscriptionLimitsSnapshot | undefined,
  baseObservedAtMs: number,
  events: ReadonlyMap<string, ClaudeObservedRateLimitEvent>,
  nowMs = Date.now(),
): SubscriptionLimitsSnapshot | undefined {
  const items = base ? base.items.map((item) => ({ ...item })) : [];
  let observedAt = base?.observedAt;

  for (const [key, entry] of events) {
    if (baseObservedAtMs > 0 && entry.observedAtMs <= baseObservedAtMs) continue;
    if (typeof entry.info.resetsAt === "number" && Number.isFinite(entry.info.resetsAt) && entry.info.resetsAt * 1000 <= nowMs) {
      continue;
    }
    const mapped = mapRateLimitEventItem(key, entry.info);
    if (!mapped) continue;

    const existingIndex = items.findIndex((item) => item.id === mapped.id);
    if (existingIndex >= 0) {
      const existing = items[existingIndex]!;
      items[existingIndex] = mapped.usedPercent !== undefined
        ? {
            ...existing,
            ...mapped,
            resetsAt: mapped.resetsAt ?? existing.resetsAt,
          }
        : {
            ...existing,
            status: mapped.status,
            resetsAt: mapped.resetsAt ?? existing.resetsAt,
            ...(existing.usedPercent === undefined ? { valueText: mapped.valueText } : {}),
          };
    } else {
      items.push(mapped);
    }

    if (!observedAt || entry.observedAt > observedAt) {
      observedAt = entry.observedAt;
    }
  }

  if (items.length === 0 || !observedAt) return undefined;
  return { observedAt, ...(base?.plan ? { plan: base.plan } : {}), items };
}

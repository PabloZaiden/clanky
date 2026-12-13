/**
 * Maps Codex account rate-limit snapshots into normalized subscription limit items.
 */

import type { SubscriptionLimitItem, SubscriptionLimitsSnapshot } from "@/shared/harness-usage";
import type { CodexAccountRateLimitsResponse, CodexRateLimitSnapshot, CodexRateLimitWindow } from "./protocol";
import {
  clampPercent,
  epochSecondsToIso,
  formatWindowDurationLabel,
  limitStatusFromPercent,
} from "../subscription-limits";

const PLAN_LABELS: Record<string, string> = {
  free: "Free",
  go: "Go",
  plus: "Plus",
  pro: "Pro",
  prolite: "Pro Lite",
  team: "Team",
  self_serve_business_usage_based: "Business",
  business: "Business",
  enterprise_cbp_usage_based: "Enterprise",
  enterprise: "Enterprise",
  edu: "Edu",
};

function normalizePlan(planType: string | null | undefined): string | undefined {
  if (!planType) return undefined;
  return PLAN_LABELS[planType.toLowerCase()];
}

function windowItem(
  id: string,
  label: string,
  window: CodexRateLimitWindow,
): SubscriptionLimitItem {
  const usedPercent = clampPercent(window.usedPercent);
  return {
    id,
    label,
    usedPercent,
    resetsAt: epochSecondsToIso(window.resetsAt),
    status: limitStatusFromPercent(usedPercent),
  };
}

export function collectCodexBuckets(
  response: CodexAccountRateLimitsResponse,
): Map<string, CodexRateLimitSnapshot> {
  const buckets = new Map<string, CodexRateLimitSnapshot>();
  if (response.rateLimitsByLimitId) {
    for (const [key, snapshot] of Object.entries(response.rateLimitsByLimitId)) {
      if (snapshot) buckets.set(key, snapshot);
    }
  }
  if (buckets.size === 0 && response.rateLimits) {
    buckets.set(response.rateLimits.limitId ?? "codex", response.rateLimits);
  }
  return buckets;
}

export function mapCodexSubscriptionLimits(
  buckets: ReadonlyMap<string, CodexRateLimitSnapshot>,
  observedAt: string,
): SubscriptionLimitsSnapshot | undefined {
  if (buckets.size === 0) return undefined;
  const ordered = [...buckets.entries()].sort(([keyA], [keyB]) => {
    if (keyA === "codex") return -1;
    if (keyB === "codex") return 1;
    return keyA.localeCompare(keyB);
  });

  const items: SubscriptionLimitItem[] = [];
  let plan: string | undefined;
  let credits: CodexRateLimitSnapshot["credits"] | undefined;

  for (let index = 0; index < ordered.length; index += 1) {
    const [key, snapshot] = ordered[index]!;
    if (!plan) plan = normalizePlan(snapshot.planType);
    if (!credits && snapshot.credits?.hasCredits) credits = snapshot.credits;
    const isPrimaryBucket = index === 0;
    const prefix = !isPrimaryBucket && snapshot.limitName ? `${snapshot.limitName} ` : "";

    if (snapshot.primary) {
      const base = formatWindowDurationLabel(snapshot.primary.windowDurationMins, "Primary");
      items.push(windowItem(`${key}:primary`, `${prefix}${base}`, snapshot.primary));
    }
    if (snapshot.secondary) {
      const base = formatWindowDurationLabel(snapshot.secondary.windowDurationMins, "Weekly");
      items.push(windowItem(`${key}:secondary`, `${prefix}${base}`, snapshot.secondary));
    }
  }

  if (credits?.hasCredits) {
    if (credits.unlimited) {
      items.push({ id: "credits", label: "Credits", valueText: "Unlimited", status: "normal" });
    } else if (credits.balance && credits.balance.trim().length > 0) {
      items.push({ id: "credits", label: "Credits", valueText: credits.balance.trim(), status: "normal" });
    }
  }

  if (items.length === 0) return undefined;
  return { observedAt, ...(plan ? { plan } : {}), items };
}

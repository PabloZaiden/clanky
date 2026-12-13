/**
 * Maps Copilot session quota projections into normalized subscription limits.
 */

import type { SubscriptionLimitItem, SubscriptionLimitsSnapshot } from "@/shared/harness-usage";
import type { CopilotSession } from "@microsoft/copilot-sdk";
import {
  clampPercent,
  epochMsToIso,
  humanizeQuotaId,
  isoTimestamp,
  limitStatusFromPercent,
} from "../subscription-limits";

type SessionQuotaProjection = Awaited<ReturnType<CopilotSession["rpc"]["quota"]["get"]>>;

const quantityFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });

const PLAN_LABELS: Record<string, string> = {
  free: "Free",
  edu: "Edu",
  pro: "Pro",
  pro_plus: "Pro+",
  business: "Business",
  enterprise: "Enterprise",
  access: "Access",
  max: "Max",
};

function formatQuantity(value: number): string {
  return quantityFormat.format(value);
}

function quotaUnitWord(unit: string | undefined): string {
  if (unit === "ai_credits") return "AI credits";
  if (unit === "requests") return "requests";
  if (unit === "tokens") return "tokens";
  return "units";
}

function providerQuotaLabel(quotaId: string, unit: string | undefined, tokenBasedBilling?: boolean): string {
  if (unit === "ai_credits" || (quotaId === "premium_interactions" && tokenBasedBilling)) return "AI credits";
  if (quotaId === "premium_interactions" || unit === "requests") return "Premium requests";
  return humanizeQuotaId(quotaId);
}

export function mapCopilotQuotaProjection(
  projection: SessionQuotaProjection | null | undefined,
  observedAt: string,
): SubscriptionLimitsSnapshot | undefined {
  if (!projection) return undefined;
  const items: SubscriptionLimitItem[] = [];
  const seen = new Set<string>();

  for (const quota of projection.providerQuotas ?? []) {
    if (quota.acquisitionStatus === "failed" || quota.acquisitionStatus === "unavailable") continue;
    if (quota.accessState === "unavailable" || quota.accessState === "not_required") continue;
    if (quota.capacityState === "not_required" || quota.capacityState === "not_applicable") continue;

    const id = `provider:${quota.quotaId}`;
    if (seen.has(id)) continue;
    const label = providerQuotaLabel(quota.quotaId, quota.unit, quota.budgetMetadata?.tokenBasedBilling ?? projection.isTbbUser);
    const exhausted = quota.capacityState === "exhausted" || quota.accessState === "denied";

    if (quota.quantityKind === "authoritative_budget" && quota.budgetMetadata) {
      const meta = quota.budgetMetadata;
      const resetsAt = epochMsToIso(meta.resetAtEpochMs);
      if (meta.unlimited || quota.capacityState === "unlimited") {
        items.push({ id, label, valueText: "Unlimited", resetsAt, status: "normal" });
        seen.add(id);
        continue;
      }
      const usedPercent = clampPercent(100 - meta.remainingPercentage);
      const unitWord = quotaUnitWord(quota.unit);
      const overage = meta.overage > 0 ? ` (+${formatQuantity(meta.overage)} overage)` : "";
      const detail = meta.entitlement > 0
        ? `${formatQuantity(meta.consumed)} of ${formatQuantity(meta.entitlement)} ${unitWord} used${overage}`
        : undefined;
      items.push({
        id,
        label,
        usedPercent,
        detail,
        resetsAt,
        status: limitStatusFromPercent(usedPercent, exhausted),
      });
      seen.add(id);
      continue;
    }

    // Never fabricate a percentage when the provider only exposes an advisory balance.
    if (quota.quantityKind === "advisory_balance") {
      const unitWord = quotaUnitWord(quota.unit);
      const resetsAt = isoTimestamp(quota.monthlyUsage?.resetOn);
      if (typeof quota.availableQuantity === "number" && Number.isFinite(quota.availableQuantity)) {
        items.push({
          id,
          label,
          valueText: `${formatQuantity(quota.availableQuantity)} left`,
          detail: `${formatQuantity(quota.availableQuantity)} ${unitWord} remaining`,
          resetsAt,
          status: exhausted ? "reached" : "normal",
        });
        seen.add(id);
      } else if (quota.monthlyUsage?.state === "available"
        && typeof quota.monthlyUsage.consumedQuantity === "number"
        && Number.isFinite(quota.monthlyUsage.consumedQuantity)) {
        items.push({
          id,
          label,
          valueText: `${formatQuantity(quota.monthlyUsage.consumedQuantity)} used`,
          detail: `${formatQuantity(quota.monthlyUsage.consumedQuantity)} ${unitWord} used this cycle`,
          resetsAt,
          status: exhausted ? "reached" : "normal",
        });
        seen.add(id);
      }
      continue;
    }

    if (exhausted) {
      items.push({ id, label, valueText: "Limit reached", status: "reached" });
      seen.add(id);
    }
  }

  if (items.length === 0) {
    const entries = Object.entries(projection.snapshots ?? {})
      .filter((entry): entry is [string, NonNullable<SessionQuotaProjection["snapshots"][string]>] => Boolean(entry[1]));
    const finite = entries.filter(([, snapshot]) => !snapshot.isUnlimitedEntitlement && snapshot.entitlementRequests > 0);
    const chosen = finite.length > 0
      ? finite
      : entries.filter(([key]) => key === "premium_interactions").slice(0, 1);

    for (const [key, snapshot] of chosen) {
      const isAiCredits = Boolean(snapshot.tokenBasedBilling || projection.isTbbUser);
      const label = key === "premium_interactions"
        ? (isAiCredits ? "AI credits" : "Premium requests")
        : humanizeQuotaId(key);
      const resetsAt = epochMsToIso(snapshot.resetDateEpochMs);
      if (snapshot.isUnlimitedEntitlement) {
        items.push({ id: key, label, valueText: "Unlimited", resetsAt, status: "normal" });
        continue;
      }
      const usedPercent = clampPercent(100 - snapshot.remainingPercentage);
      const unitWord = isAiCredits ? "AI credits" : "requests";
      const overage = snapshot.overage > 0 ? ` (+${formatQuantity(snapshot.overage)} overage)` : "";
      const detail = `${formatQuantity(snapshot.usedRequests)} of ${formatQuantity(snapshot.entitlementRequests)} ${unitWord} used${overage}`;
      items.push({
        id: key,
        label,
        usedPercent,
        detail,
        resetsAt,
        status: limitStatusFromPercent(usedPercent, snapshot.remainingPercentage <= 0),
      });
    }
  }

  if (items.length === 0) return undefined;
  const plan = projection.planTier ? PLAN_LABELS[projection.planTier] : undefined;
  return { observedAt, ...(plan ? { plan } : {}), items };
}

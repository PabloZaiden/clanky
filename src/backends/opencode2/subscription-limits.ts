/**
 * Maps OpenCode Console usage limits into normalized subscription limits.
 */

import type { UsageLimitsInfo } from "@opencode/client";
import type { SubscriptionLimitItem, SubscriptionLimitsSnapshot } from "@/shared/harness-usage";
import {
  clampPercent,
  epochMsToIso,
  formatCurrencyAmount,
  limitStatusFromPercent,
} from "../subscription-limits";

const GO_WINDOWS = [
  ["rolling", "5-hour"],
  ["weekly", "Weekly"],
  ["monthly", "Monthly"],
] as const;

export function mapOpenCodeUsageLimits(
  info: UsageLimitsInfo | null | undefined,
  observedAt: string,
): SubscriptionLimitsSnapshot | undefined {
  if (!info) return undefined;
  const items: SubscriptionLimitItem[] = [];

  if (info.go) {
    for (const [key, label] of GO_WINDOWS) {
      const meter = info.go[key];
      if (!meter || typeof meter.percent !== "number" || !Number.isFinite(meter.percent)) continue;
      const usedPercent = clampPercent(meter.percent);
      items.push({
        id: `go:${key}`,
        label,
        usedPercent,
        resetsAt: epochMsToIso(meter.resetsAt),
        status: limitStatusFromPercent(usedPercent, meter.limited),
      });
    }
  }

  const globalBudgets = (info.budgets ?? []).filter((budget) => budget.coverage === "all" && budget.limit > 0);
  for (let index = 0; index < globalBudgets.length; index += 1) {
    const budget = globalBudgets[index]!;
    const usedPercent = clampPercent((budget.spent / budget.limit) * 100);
    const label = globalBudgets.length === 1 ? "Workspace budget" : `Workspace budget ${index + 1}`;
    items.push({
      id: `budget:${budget.id}`,
      label,
      usedPercent,
      detail: `${formatCurrencyAmount(Math.max(0, budget.limit - budget.spent))} of ${formatCurrencyAmount(budget.limit)} left`,
      resetsAt: epochMsToIso(budget.resetsAt),
      status: limitStatusFromPercent(usedPercent, budget.spent >= budget.limit),
    });
  }

  if (items.length === 0) return undefined;
  return {
    observedAt,
    ...(info.go ? { plan: "Go" } : {}),
    items,
  };
}

/**
 * Cumulative consumption, never context-window occupancy or billing estimates.
 */

import type { HarnessAdapter } from "./settings";

export const TOKEN_USAGE_FIELDS = [
  "inputTokens", "outputTokens", "reasoningTokens", "cacheReadTokens", "cacheWriteTokens",
] as const;

export function supportsStandaloneSubscriptionLimits(adapter: HarnessAdapter): boolean {
  return adapter === "codex" || adapter === "copilot" || adapter === "opencode2" || adapter === "grok";
}

export type TokenCounts = Partial<Record<typeof TOKEN_USAGE_FIELDS[number], number>>;

export interface SubscriptionLimitItem {
  id: string;
  label: string;
  /** Percentage used (0-100) when the provider reports an authoritative budget or window percentage. */
  usedPercent?: number;
  /** Display value when no authoritative percentage applies (for example, "Unlimited" or a balance). */
  valueText?: string;
  /** Exact detail for tooltip and accessibility labels. */
  detail?: string;
  /** ISO 8601 reset timestamp when provided. */
  resetsAt?: string;
  status?: "normal" | "warning" | "reached";
}

export interface SubscriptionLimitsSnapshot {
  observedAt: string;
  plan?: string;
  items: SubscriptionLimitItem[];
}

export interface HarnessUsageSnapshot {
  observedAt: string;
  coverage: "complete" | "partial";
  /** Disjoint cumulative counters. A provider-wide total is one contributor. */
  contributors: Array<{ id: string; tokens: TokenCounts }>;
  /** Optional breakdown of the same consumption, not additional contributors. */
  models?: Array<{ model: string; tokens: TokenCounts }>;
  /** Latest account-scoped subscription limits or quota windows reported by the provider. */
  subscriptionLimits?: SubscriptionLimitsSnapshot;
}

export interface TokenUsageSummary extends TokenCounts {
  observedAt: string;
  coverage: "complete" | "partial";
  status: "current" | "stale";
  subscriptionLimits?: SubscriptionLimitsSnapshot;
}

/**
 * Shared normalization helpers for provider-reported subscription limits.
 */

import type { SubscriptionLimitItem } from "@/shared/harness-usage";

export const SUBSCRIPTION_LIMIT_POLL_INTERVAL_MS = 60_000;
export const SUBSCRIPTION_LIMIT_EVENT_COOLDOWN_MS = 15_000;

export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const clamped = Math.min(100, Math.max(0, value));
  return Math.round(clamped * 10) / 10;
}

export function limitStatusFromPercent(usedPercent: number, reached = false): SubscriptionLimitItem["status"] {
  if (reached || usedPercent >= 100) return "reached";
  if (usedPercent >= 80) return "warning";
  return "normal";
}

export function epochSecondsToIso(seconds: number | null | undefined): string | undefined {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return undefined;
  return epochMsToIso(seconds * 1000);
}

export function epochMsToIso(ms: number | null | undefined): string | undefined {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return undefined;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function isoTimestamp(raw: string | null | undefined): string | undefined {
  if (typeof raw !== "string" || raw.trim().length === 0) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

export function formatCurrencyAmount(amount: number, currency?: string | null): string {
  const code = typeof currency === "string" && /^[A-Z]{3}$/i.test(currency.trim())
    ? currency.trim().toUpperCase()
    : "USD";
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: code,
      minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `$${amount.toFixed(Number.isInteger(amount) ? 0 : 2)}`;
  }
}

export function formatWindowDurationLabel(minutes: number | null | undefined, fallback: string): string {
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) return fallback;
  const rounded = Math.round(minutes);
  if (rounded === 10_080) return "Weekly";
  if (rounded === 1_440) return "Daily";
  if (rounded % 1_440 === 0) return `${rounded / 1_440}-day`;
  if (rounded % 60 === 0) return `${rounded / 60}-hour`;
  return `${rounded}-min`;
}

export function humanizeQuotaId(quotaId: string): string {
  const normalized = quotaId.trim().toLowerCase();
  if (normalized === "premium_interactions") return "Premium requests";
  if (normalized === "ai_credits") return "AI credits";
  if (normalized === "chat") return "Chat";
  if (normalized === "completions") return "Completions";
  const words = quotaId.trim().split(/[_\-\s]+/).filter(Boolean);
  if (!words.length) return "Quota";
  return words.map((word, index) => index === 0
    ? `${word[0]!.toUpperCase()}${word.slice(1).toLowerCase()}`
    : word.toLowerCase()).join(" ");
}

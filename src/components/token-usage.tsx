import { memo, useEffect, useRef } from "react";
import type {
  SubscriptionLimitItem,
  SubscriptionLimitsSnapshot,
  TokenUsageSummary,
} from "@/shared/harness-usage";

const exactNumber = new Intl.NumberFormat("en-US");
const compactNumber = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
const percentage = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });
const limitPercent = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });

function formatTokens(value: number): string {
  const units = [
    { size: 1_000_000_000, suffix: "B" },
    { size: 1_000_000, suffix: "M" },
    { size: 1_000, suffix: "K" },
  ];
  const unit = units.find((entry) => value >= entry.size - entry.size / 20_000);
  return unit ? `${compactNumber.format(value / unit.size)}${unit.suffix}` : exactNumber.format(value);
}

function formatResetTime(iso: string | undefined, nowMs: number): string | undefined {
  if (!iso) return undefined;
  const resetMs = Date.parse(iso);
  if (!Number.isFinite(resetMs) || resetMs <= nowMs) return undefined;
  const reset = new Date(resetMs);
  const now = new Date(nowMs);
  const time = reset.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (reset.toDateString() === now.toDateString()) return time;
  const midnight = reset.getHours() === 0 && reset.getMinutes() === 0;
  const withinSixDays = resetMs - nowMs < 6 * 86_400_000;
  const day = withinSixDays
    ? reset.toLocaleDateString(undefined, { weekday: "short" })
    : reset.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return midnight ? day : `${day}, ${time}`;
}

function SubscriptionLimitRow({
  item,
  stale,
  windowExpired,
  nowMs,
}: {
  item: SubscriptionLimitItem;
  stale: boolean;
  windowExpired: boolean;
  nowMs: number;
}) {
  const remainingPercent = item.usedPercent !== undefined
    ? Math.round(Math.min(100, Math.max(0, 100 - item.usedPercent)) * 10) / 10
    : undefined;
  const value = remainingPercent !== undefined
    ? `${limitPercent.format(remainingPercent)}% left`
    : (item.valueText ?? "\u2014");
  const resetLabel = formatResetTime(item.resetsAt, nowMs);
  const valueTone = windowExpired
    ? "text-gray-500 dark:text-gray-400"
    : item.status === "reached"
      ? "text-red-600 dark:text-red-400"
      : item.status === "warning"
        ? "text-amber-600 dark:text-amber-400"
        : "text-gray-900 dark:text-gray-100";
  const barTone = windowExpired
    ? "bg-gray-400 dark:bg-gray-500"
    : item.status === "reached"
      ? "bg-red-500 dark:bg-red-400"
      : item.status === "warning"
        ? "bg-amber-500 dark:bg-amber-400"
        : "bg-blue-600 dark:bg-blue-400";
  const statusDescription = !windowExpired && item.status === "reached"
    ? "limit reached"
    : !windowExpired && item.status === "warning"
      ? "approaching limit"
      : undefined;
  const descriptionParts = [
    item.detail ? `${item.label}: ${item.detail}` : `${item.label}: ${value}`,
    statusDescription && item.valueText?.toLowerCase() !== statusDescription ? statusDescription : undefined,
    resetLabel ? `resets ${resetLabel}` : undefined,
    stale ? "last known" : undefined,
  ].filter(Boolean);
  const description = descriptionParts.join(", ");

  return (
    <div className="min-w-0 space-y-1" title={description}>
      <div className="flex items-baseline justify-between gap-3 text-sm">
        <span className="min-w-0 truncate text-gray-500 dark:text-gray-400">{item.label}</span>
        <span className="flex min-w-0 shrink-0 flex-wrap items-baseline justify-end gap-x-2">
          {stale && (
            <span className="text-xs text-gray-500 dark:text-gray-400">Last known</span>
          )}
          <span className={`font-medium tabular-nums ${valueTone}`} aria-label={description}>
            {value}
          </span>
        </span>
      </div>
      {remainingPercent !== undefined && (
        <div className="h-1 w-full overflow-hidden rounded-full bg-gray-200 dark:bg-gray-700" aria-hidden="true">
          <div
            className={`h-full rounded-full transition-[width] duration-300 ${barTone}`}
            style={{ width: `${remainingPercent}%` }}
          />
        </div>
      )}
      {resetLabel && (
        <div className="text-xs text-gray-500 dark:text-gray-400">
          Resets {resetLabel}
        </div>
      )}
    </div>
  );
}

export const SubscriptionLimitsList = memo(function SubscriptionLimitsList({
  limits,
  stale = false,
  nowMs = Date.now(),
  className = "space-y-2.5",
}: {
  limits: SubscriptionLimitsSnapshot;
  stale?: boolean;
  nowMs?: number;
  className?: string;
}) {
  if (limits.items.length === 0) return null;
  const observedMs = Date.parse(limits.observedAt);

  return (
    <div className={className}>
      {limits.items.map((item) => {
        const resetMs = item.resetsAt ? Date.parse(item.resetsAt) : NaN;
        const windowExpired = Number.isFinite(resetMs)
          && resetMs <= nowMs
          && Number.isFinite(observedMs)
          && observedMs < resetMs;
        return (
          <SubscriptionLimitRow
            key={item.id}
            item={item}
            stale={stale || windowExpired}
            windowExpired={windowExpired}
            nowMs={nowMs}
          />
        );
      })}
    </div>
  );
});

function UsageRow({
  label,
  text,
  description,
  usage,
}: {
  label: string;
  text: string;
  description: string;
  usage?: TokenUsageSummary | null;
}) {
  const numberRef = useRef<HTMLSpanElement>(null);
  const previousText = useRef<string | undefined>(undefined);
  const available = text !== "\u2014";

  useEffect(() => {
    const previous = previousText.current;
    previousText.current = text;
    if (previous === undefined || previous === text || !available
      || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const animation = numberRef.current?.animate([
      { opacity: 0.25, transform: "translateY(4px) scale(0.94)" },
      { opacity: 1, transform: "translateY(0) scale(1)" },
    ], { duration: 800, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" });
    return () => animation?.cancel();
  }, [text, available]);

  const partial = available && usage?.coverage === "partial";
  const stale = usage?.status === "stale";
  const detail = `${description}${partial ? ", partial coverage" : ""}${stale ? ", last known usage" : ""}`;

  return (
    <div className="flex items-center justify-between gap-3 text-sm">
      <span className="shrink-0 text-gray-500 dark:text-gray-400">{label}</span>
      <span className="flex min-w-0 flex-wrap items-baseline justify-end gap-x-2" title={detail}>
        {(partial || stale) && (
          <span className="text-xs text-gray-500 dark:text-gray-400">
            {partial ? "Partial" : ""}{partial && stale ? " \u00b7 " : ""}{stale ? "Last known" : ""}
          </span>
        )}
        <span
          ref={numberRef}
          className="inline-block origin-center font-medium tabular-nums text-gray-900 dark:text-gray-100"
          aria-label={detail}
        >
          {text}
        </span>
      </span>
    </div>
  );
}

export const TokenUsage = memo(function TokenUsage({
  usage,
}: {
  usage?: TokenUsageSummary | null;
}) {
  const input = usage?.inputTokens;
  const cached = usage?.cacheReadTokens;
  const cachedShare = input !== undefined && input > 0 && cached !== undefined
    ? cached / input
    : undefined;
  const subscriptionLimits = usage?.subscriptionLimits;
  const nowMs = Date.now();

  return (
    <div className="space-y-2">
      {[
        { label: "Input tokens", value: input },
        { label: "Output tokens", value: usage?.outputTokens },
      ].map(({ label, value }) => (
        <UsageRow
          key={label}
          label={label}
          text={value === undefined ? "\u2014" : formatTokens(value)}
          description={value === undefined
            ? `${label} unavailable`
            : `${exactNumber.format(value)} ${label.toLowerCase()}`}
          usage={usage}
        />
      ))}
      <UsageRow
        label="Cached"
        text={cachedShare === undefined ? "\u2014" : percentage.format(cachedShare)}
        description={cachedShare === undefined
          ? "Cached input percentage unavailable"
          : `${percentage.format(cachedShare)} cached input, ${exactNumber.format(cached!)} of ${exactNumber.format(input!)} input tokens read from cache`}
        usage={usage}
      />
      {subscriptionLimits && subscriptionLimits.items.length > 0 && (
        <SubscriptionLimitsList
          limits={subscriptionLimits}
          stale={usage?.status === "stale"}
          nowMs={nowMs}
          className="space-y-2.5 border-t border-gray-200 pt-2.5 dark:border-gray-700"
        />
      )}
    </div>
  );
});

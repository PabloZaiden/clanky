import type { StatsTurn } from "@/contracts/schemas/stats";
import { getAgentProviderLabel } from "@/constants/agent-providers";
import type { TokenCounts } from "@/shared/harness-usage";
import { createAgentSettings } from "@/shared/settings";
import { formatTokens } from "../token-usage";

export const metrics = ["Turns", "Tokens", "Duration", "Chats"] as const;
export type Metric = typeof metrics[number];
export const dimensions = ["Projects", "Agents", "Models", "Providers", "Chats"] as const;
export type Dimension = typeof dimensions[number];
export type Turn = StatsTurn & { day: number; hour: number; duration: number; latency?: number };
export type Selection = { dimension: Dimension; id: string };
export type Period = { start: number; end: number };
export const rangePresets = [1, 7, 30, 90, "all"] as const;
export type RangePreset = typeof rangePresets[number];
export const maxTrackBars = 120;
export const colors = ["var(--st-blue)", "var(--st-mint)", "var(--st-violet)", "var(--st-gold)", "var(--st-rose)"];
const dayMs = 86_400_000;

// Ordinals represent local calendar dates, not elapsed 24-hour intervals across DST.
export function dayNumber(date: Date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / dayMs;
}

export function localDate(day: number) {
  const d = new Date(day * dayMs);
  return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

export const dateInput = (day: number) => new Date(day * dayMs).toISOString().slice(0, 10);
const shortDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const fullDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
export const dateLabel = (day: number, includeYear = false) =>
  (includeYear ? fullDate : shortDate).format(localDate(day));
export function spansDifferentYears(period: Period, today = dayNumber(new Date())) {
  const startYear = localDate(period.start).getFullYear();
  const endYear = localDate(period.end).getFullYear();
  return startYear !== endYear || endYear !== localDate(today).getFullYear();
}
export function rangeLabel(period: Period, today = dayNumber(new Date())) {
  const includeYear = spansDifferentYears(period, today);
  return period.start === period.end
    ? dateLabel(period.end, includeYear)
    : `${dateLabel(period.start, includeYear)} \u2013 ${dateLabel(period.end, includeYear)}`;
}
export const hourLabel = (hour: number) => `${String(hour).padStart(2, "0")}:00`;
export const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max));
export const lengthOf = ({ start, end }: Period) => end - start + 1;

export function prepareTurn(turn: StatsTurn): Turn {
  const start = new Date(turn.startedAt);
  const elapsed = (value: string) => Math.max(0, Date.parse(value) - start.valueOf());
  return {
    ...turn, day: dayNumber(start), hour: start.getHours(),
    duration: elapsed(turn.finishedAt),
    latency: turn.firstResponseAt ? elapsed(turn.firstResponseAt) : undefined,
  };
}

export function tokenTotal(usage: TokenCounts | null) {
  if (usage?.inputTokens === undefined && usage?.outputTokens === undefined) return undefined;
  return (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
}

export function sumKnown(values: (number | undefined)[]) {
  let sum: number | undefined;
  for (const n of values) if (n !== undefined) sum = (sum ?? 0) + n;
  return sum;
}

export function percentile(values: (number | undefined)[], p: number) {
  const sorted = values.filter((n) => n !== undefined).sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * p) - 1];
}

export function measure(rows: Turn[], metric: Metric) {
  switch (metric) {
    case "Turns": return rows.length;
    case "Tokens": return sumKnown(rows.map((t) => tokenTotal(t.usage)));
    case "Duration": return rows.reduce((n, t) => n + t.duration, 0);
    case "Chats": return new Set(rows.map((t) => t.chatId)).size;
  }
}

export function duration(ms?: number) {
  if (ms === undefined) return "\u2014";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${+(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  return minutes < 60 ? `${minutes}m ${Math.floor(ms / 1000) % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function format(value: number | undefined, metric: Metric) {
  if (value === undefined) return "\u2014";
  if (metric === "Duration") return duration(value);
  return metric === "Tokens" ? formatTokens(value) : value.toLocaleString();
}

export function dimensionId(t: Turn, dimension: Dimension) {
  switch (dimension) {
    case "Projects": return t.workspaceId ?? "";
    case "Agents": return t.agent;
    case "Models": return t.model ?? "";
    case "Providers": return t.provider ?? "";
    case "Chats": return t.chatId;
  }
}

export function label(t: Turn, dimension: Dimension) {
  switch (dimension) {
    case "Projects": return t.workspace || (t.workspaceId ? "Removed project" : "Direct chats");
    case "Agents": return getAgentProviderLabel(createAgentSettings(t.agent).provider);
    case "Models": return t.model || "Unspecified model";
    case "Providers": return t.provider || "Unspecified provider";
    case "Chats": return t.name || "Removed chat";
  }
}

export function groups(rows: Turn[], dimension: Dimension, metric: Metric) {
  const buckets = new Map<string, Turn[]>();
  for (const row of rows) {
    const id = dimensionId(row, dimension);
    const bucket = buckets.get(id);
    if (bucket) bucket.push(row);
    else buckets.set(id, [row]);
  }
  return Array.from(buckets, ([id, items]) => ({
    id, label: label(items[0]!, dimension), dimension, items, value: measure(items, metric),
  })).sort((a, b) => (b.value ?? -1) - (a.value ?? -1) || a.label.localeCompare(b.label));
}

export function buckets(rows: Turn[], period: Period, hourly: boolean) {
  const result = Array.from({ length: hourly ? 24 : lengthOf(period) }, (): Turn[] => []);
  for (const t of rows) {
    if (t.day >= period.start && t.day <= period.end) result[hourly ? t.hour : t.day - period.start]!.push(t);
  }
  return result;
}

export type DisplayBin = Period & { items: Turn[] };

export function displayBuckets(rows: Turn[], period: Period, maxBars: number): DisplayBin[] {
  const totalDays = lengthOf(period);
  if (totalDays <= maxBars) {
    return buckets(rows, period, false).map((items, i) => ({
      start: period.start + i, end: period.start + i, items,
    }));
  }
  const bins: DisplayBin[] = Array.from({ length: maxBars }, (_, i) => ({
    start: period.start + Math.floor(i * totalDays / maxBars),
    end: period.start + Math.floor((i + 1) * totalDays / maxBars) - 1,
    items: [],
  }));
  for (const t of rows) {
    if (t.day < period.start || t.day > period.end) continue;
    const index = Math.min(maxBars - 1, Math.floor((t.day - period.start) * maxBars / totalDays));
    bins[index]!.items.push(t);
  }
  return bins;
}

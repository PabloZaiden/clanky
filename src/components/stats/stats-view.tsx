import { useCallback, useMemo, useState } from "react";
import { Button, EmptyState, ErrorState, LoadingState, Page, useLiveQuery, type WebAppRoute } from "@pablozaiden/webapp/web";
import type { StatsPage } from "@/contracts/schemas/stats";
import { apiRequest } from "../../lib/api-client";
import { useLocalDayKey } from "../log-viewer/use-local-day-key";
import { CloseIcon } from "../common";
import { Counters, Replay, Rhythm, Trends } from "./charts";
import { ChatTotals, Explore } from "./explore";
import {
  clamp, colors, dayNumber, dimensionId, label, lengthOf, localDate, metrics, prepareTurn,
  type Dimension, type Metric, type Period, type RangePreset, type Selection, type Turn,
} from "./metrics";
import { Timeline } from "./timeline";
import "./stats.css";

const tabs = ["Trends", "Explore", "Rhythm", "Replay"] as const;

type LoadedTurns = {
  turns: Turn[];
  earliestDay?: number;
};

async function loadTurns(range: RangePreset, anchor: number, showPrivate: boolean, signal: AbortSignal): Promise<LoadedTurns> {
  const params = new URLSearchParams({
    until: localDate(anchor + 1).toISOString(),
    includePrivate: String(showPrivate),
  });
  if (range !== "all") {
    params.set("from", localDate(anchor - range * 2 + 1).toISOString());
  }
  const turns: Turn[] = [];
  while (true) {
    const page = await apiRequest<StatsPage>(`/api/stats/turns?${params}`, { signal, action: "Load stats" });
    for (const item of page.items) turns.push(prepareTurn(item));
    if (!page.nextCursor) {
      let earliestDay: number | undefined;
      for (const turn of turns) {
        if (earliestDay === undefined || turn.day < earliestDay) earliestDay = turn.day;
      }
      return { turns, earliestDay };
    }
    params.set("cursor", page.nextCursor);
  }
}

type TimelineSelection = {
  range: RangePreset;
  anchor?: number;
  period?: Period;
};

function Dashboard({ showPrivate, openTotals }: { showPrivate: boolean; openTotals: () => void }) {
  useLocalDayKey();
  const today = dayNumber(new Date());
  const [selection, setSelection] = useState<TimelineSelection>({ range: 30 });
  const range = selection.range;
  const anchor = range === "all" ? today : (selection.anchor ?? today);
  const [restore, setRestore] = useState<Period>();
  const [tab, setTab] = useState<typeof tabs[number]>("Trends");
  const [metric, setMetric] = useState<Metric>("Turns");
  const [dimension, setDimension] = useState<Dimension>("Projects");
  const [filters, setFilters] = useState<Selection[]>([]);
  const query = useLiveQuery({
    load: (signal) => loadTurns(range, anchor, showPrivate, signal),
    deps: [range, anchor, showPrivate],
    realtime: { resources: ["stats", "trash", "workspaces", "automations"] },
  });
  const earliestDay = query.data?.earliestDay !== undefined ? Math.min(query.data.earliestDay, today) : today;
  const track: Period = range === "all"
    ? { start: earliestDay, end: today }
    : { start: anchor - range + 1, end: anchor };
  const period: Period = selection.period
    ? {
        start: clamp(selection.period.start, track.start, track.end),
        end: clamp(selection.period.end, clamp(selection.period.start, track.start, track.end), track.end),
      }
    : track;
  const filtered = useMemo(() => query.data?.turns.filter((row) => filters.every((f) =>
    dimensionId(row, f.dimension) === f.id)) ?? [], [query.data, filters]);
  const days = lengthOf(period);
  const rows = filtered.filter((t) => t.day >= period.start && t.day <= period.end);
  const previous = filtered.filter((t) => t.day >= period.start - days && t.day < period.start);
  const move = useCallback((next: Period, end = anchor) => {
    const nextAnchor = range === "all" ? today : end;
    const nextTrackStart = range === "all" ? earliestDay : nextAnchor - range + 1;
    const full = next.start === nextTrackStart && next.end === nextAnchor;
    setSelection({ range, anchor: nextAnchor, period: full ? undefined : next });
    setRestore(undefined);
  }, [anchor, earliestDay, range, today]);

  const selectRange = useCallback((nextRange: RangePreset) => {
    const nextAnchor = nextRange === "all" ? today : period.end;
    setSelection({ range: nextRange, anchor: nextAnchor, period: undefined });
    setRestore(undefined);
  }, [period.end, today]);

  function select({ dimension, id }: Selection) {
    const rest = filters.filter((f) => f.dimension !== dimension);
    const remove = filters.some((f) => f.dimension === dimension && f.id === id);
    setFilters(remove ? rest : [...rest, { dimension, id }]);
    if (!remove) {
      setDimension("Chats");
      setTab("Explore");
    }
  }

  function zoom(day: number) {
    if (days > 1) setRestore(period);
    setSelection({ range, anchor, period: { start: day, end: day } });
    setTab("Trends");
  }

  if (query.error) return <ErrorState title="Could not load stats" description={String(query.error)}
    action={<Button onClick={() => void query.refresh()}>Retry</Button>} />;
  if (!query.data) return <LoadingState title="Loading stats" />;
  const chart = { rows, period, metric, select, zoom };
  return <>
    <div className="st-row st-between st-top">
      <div className="st-segment" role="group" aria-label="Stats views">
        {tabs.map((t) => <button key={t} aria-pressed={tab === t} onClick={() => setTab(t)}>{t}</button>)}
      </div>
      <Button variant="ghost" size="sm" onClick={openTotals}>Lifetime chat totals</Button>
    </div>
    <div className="st-dashboard" style={{ "--st-accent": colors[metrics.indexOf(metric)] } as React.CSSProperties}>
      <Timeline range={range} track={track} period={period} today={today} rows={filtered} metric={metric}
        onChange={move} onSelectRange={selectRange} />
      {(restore || filters.length > 0) && <div className="st-row st-filters">
        {restore && <button onClick={() => move(restore)}>Back to {lengthOf(restore)} days</button>}
        {filters.map((f) => {
          const source = query.data?.turns.find((row) => dimensionId(row, f.dimension) === f.id);
          const name = source ? label(source, f.dimension) : f.dimension;
          return <button key={f.dimension} aria-label={`Remove ${name}`} onClick={() => select(f)}>
            <span>{name}</span><CloseIcon /></button>;
        })}
        {filters.length > 1 && <button onClick={() => setFilters([])}>Clear filters</button>}
      </div>}
      <Counters {...chart} previous={previous} change={setMetric} />
      {!rows.length ? <EmptyState title="No recorded turns in this period" /> :
        metric === "Tokens" && !rows.some((r) => r.usage?.inputTokens !== undefined || r.usage?.outputTokens !== undefined)
          && tab !== "Explore" ? <EmptyState title="No token counts for this period" /> :
        tab === "Trends" ? <Trends {...chart} previous={previous} dimension={dimension} setDimension={setDimension} /> :
        tab === "Rhythm" ? <Rhythm {...chart} /> :
        tab === "Replay" ? <Replay {...chart} /> :
        <Explore key={metric} rows={rows} metric={metric} select={select} dimension={dimension} change={setDimension}
          chatSelected={filters.some((f) => f.dimension === "Chats")} />}
    </div>
  </>;
}

export function StatsView({ showPrivate, totals, navigate }: {
  showPrivate: boolean; totals: boolean; navigate: (route: WebAppRoute) => void;
}) {
  return <Page>
    <div className="usage-stats">
      {totals ? <ChatTotals showPrivate={showPrivate} back={() => navigate({ view: "stats" })} />
        : <Dashboard showPrivate={showPrivate} openTotals={() => navigate({ view: "stats", tab: "totals" })} />}
    </div>
  </Page>;
}

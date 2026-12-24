import { useState, type ReactNode } from "react";
import { Button, EmptyState, ErrorState, LoadingState, useLiveQuery } from "@pablozaiden/webapp/web";
import type { ChatTotalsPage } from "@/contracts/schemas/stats";
import { apiRequest } from "../../lib/api-client";
import { DestinationIcon } from "../app-shell/destination-section";
import { DimensionPicker } from "./charts";
import {
  colors, duration, format, groups, label, measure, metrics, percentile, sumKnown, tokenTotal,
  type Dimension, type Metric, type Selection, type Turn,
} from "./metrics";

function line(title: string, value: ReactNode) {
  return <div key={title} className="st-line"><span>{title}</span><b>{value}</b></div>;
}

const exact = (n?: number) => n?.toLocaleString() ?? "\u2014";
const firstResponse = (items: Turn[]) => percentile(items.map((t) => t.latency), .5);
const turnTime = (items: Turn[], p: number) => percentile(items.map((t) => t.duration), p);

function Breakdown({ rows }: { rows: Turn[] }) {
  const tools = new Map<string, number>();
  const models = new Map<string, number>();
  for (const row of rows) {
    for (const [tool, n] of Object.entries(row.tools)) tools.set(tool, (tools.get(tool) ?? 0) + n);
    for (const { model, tokens } of row.usage?.models ?? []) {
      const count = tokenTotal(tokens);
      if (count !== undefined) models.set(model, (models.get(model) ?? 0) + count);
    }
  }
  const tokenRows = [
    ["Input", "inputTokens"], ["Output", "outputTokens"], ["Cache read", "cacheReadTokens"],
    ["Cache write", "cacheWriteTokens"], ["Reasoning", "reasoningTokens"],
  ] as const;
  const complete = rows.filter((t) => t.usage?.coverage === "complete").length;
  const ranked = (map: Map<string, number>) => [...map].sort((a, b) => b[1] - a[1])
    .map(([name, value]) => line(name, exact(value)));
  return <div className="st-breakdown">
    <div>
      <h3>Tokens</h3>
      {tokenRows.map(([name, key]) => line(name, exact(sumKnown(rows.map((t) => t.usage?.[key])))))}
      {complete !== rows.length && line("Complete turns", `${complete} / ${rows.length}`)}
    </div>
    <div>
      <h3>Timing</h3>
      {line("First response \u00b7 P50", duration(firstResponse(rows)))}
      {line("Duration \u00b7 P50", duration(turnTime(rows, .5)))}
      {line("Duration \u00b7 P95", duration(turnTime(rows, .95)))}
      {line("Question wait", duration(sumKnown(rows.map((t) => t.questionWaitMs ?? undefined))))}
      {line("Permission wait", duration(sumKnown(rows.map((t) => t.permissionWaitMs ?? undefined))))}
    </div>
    <div>
      <h3>Outcomes</h3>
      {(["completed", "interrupted", "failed"] as const).map((outcome) =>
        line(outcome, rows.filter((t) => t.outcome === outcome).length.toLocaleString()))}
    </div>
    <div>
      <h3>Tool calls</h3>
      {line("Total", exact([...tools.values()].reduce((a, b) => a + b, 0)))}
      {tools.size > 0 && <details><summary>By tool</summary>{ranked(tools)}</details>}
      {models.size > 0 && <details><summary>Reported tokens by model</summary>{ranked(models)}</details>}
    </div>
  </div>;
}

function TurnDetail({ rows }: { rows: Turn[] }) {
  const [offset, setOffset] = useState(0);
  const index = Math.max(0, rows.length - 1 - offset);
  const turn = rows[index]!;
  const start = Math.max(0, Math.min(index - 12, rows.length - 25));
  const slice = rows.slice(start, start + 25);
  const max = Math.max(1, ...slice.map((t) => tokenTotal(t.usage) ?? 0));
  const go = (i: number) => setOffset(rows.length - 1 - i);
  return <div className="st-detail">
    <div className="st-row st-between">
      <h2>{label(turn, "Chats")}</h2>
      <div className="st-row">
        <button disabled={index === 0} aria-label="Previous turn" onClick={() => go(index - 1)}><DestinationIcon name="back" /></button>
        <b>Turn {index + 1} of {rows.length}</b>
        <button disabled={index === rows.length - 1} aria-label="Next turn" onClick={() => go(index + 1)}><DestinationIcon name="next" /></button>
      </div>
    </div>
    <small>{new Date(turn.startedAt).toLocaleString()}{" \u00b7 "}{label(turn, "Agents")}{" \u00b7 "}{label(turn, "Providers")}
      {" \u00b7 "}{label(turn, "Models")} {turn.variant}</small>
    <div className="st-bars">{slice.map((t, i) => {
      const text = `Turn ${start + i + 1}: ${exact(tokenTotal(t.usage))} tokens`;
      return <button key={i} aria-label={text} title={text} aria-pressed={start + i === index} onClick={() => go(start + i)}>
        <i style={{ height: `${Math.max(4, (tokenTotal(t.usage) ?? 0) / max * 100)}%` }} /></button>;
    })}</div>
    <div className="st-row st-between"><b>{turn.outcome}</b><b>{exact(tokenTotal(turn.usage))} tokens</b><b>{duration(turn.duration)}</b></div>
    <Breakdown rows={[turn]} />
  </div>;
}

const sorts = [...metrics, "P50", "P95", "First response", "Calls"] as const;
type Sort = typeof sorts[number];
function sortValue(rows: Turn[], sort: Sort) {
  switch (sort) {
    case "P50": return turnTime(rows, .5);
    case "P95": return turnTime(rows, .95);
    case "First response": return firstResponse(rows);
    case "Calls": return sumKnown(rows.flatMap((r) => Object.values(r.tools))) ?? 0;
    default: return measure(rows, sort);
  }
}

export function Explore({ rows, metric, dimension, change, select, chatSelected }: {
  rows: Turn[]; metric: Metric; dimension: Dimension; change: (value: Dimension) => void;
  select: (filter: Selection) => void; chatSelected: boolean;
}) {
  const [sort, setSort] = useState<Sort>(metric);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const ranking = groups(rows, dimension, metric)
    .filter((g) => dimension !== "Chats" || g.label.toLowerCase().includes(search.trim().toLowerCase()))
    .map((group) => ({ ...group, score: sortValue(group.items, sort) }))
    .sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
  const size = 10;
  const current = Math.max(0, Math.min(page, Math.ceil(ranking.length / size) - 1));
  const columns = [sort, ...metrics.filter((m) => m !== sort)].slice(0, 3);
  return <section className="st-panel">
    {chatSelected && <TurnDetail rows={rows} />}
    <div className="st-row st-between">
      <DimensionPicker value={dimension} change={(value) => { setPage(0); change(value); }} />
      <label>Sort by <select value={sort} onChange={(e) => {
        const next = sorts.find((s) => s === e.target.value);
        if (next) { setSort(next); setPage(0); }
      }}>{sorts.map((s) => <option key={s}>{s}</option>)}</select></label>
    </div>
    {dimension === "Chats" && <input type="search" placeholder="Search chats" aria-label="Search chats"
      value={search} onChange={(e) => { setSearch(e.target.value); setPage(0); }} />}
    <div className="st-results">
      <div><span>{dimension === "Models" ? "Selected models" : dimension}</span>{columns.map((c) => <span key={c}>{c}</span>)}</div>
      {ranking.slice(current * size, (current + 1) * size).map((group, i) =>
        <button key={group.id} onClick={() => select(group)}>
          <span>{group.label}
            {dimension === "Chats" && <small>{label(group.items[0]!, "Projects")}{group.items[0]!.removed ? " \u00b7 Removed" : ""}</small>}
            <span className="st-meter"><i style={{ background: colors[i % colors.length],
              width: `${(group.score ?? 0) / (ranking[0]?.score || 1) * 100}%` }} /></span>
          </span>
          {columns.map((col) => {
            const v = sortValue(group.items, col);
            return <span key={col}>{col === "First response" || col === "P50" || col === "P95" ? duration(v)
              : format(v, col === "Calls" ? "Turns" : col)}</span>;
          })}
        </button>)}
    </div>
    {!ranking.length && <EmptyState title="No matching chats" />}
    {ranking.length > size && <div className="st-row st-between">
      <button disabled={!current} onClick={() => setPage(current - 1)}>Previous</button>
      <small>{current + 1} / {Math.ceil(ranking.length / size)}</small>
      <button disabled={(current + 1) * size >= ranking.length} onClick={() => setPage(current + 1)}>Next</button>
    </div>}
    {(!chatSelected || rows.length > 1) && <><h2>Period totals</h2><Breakdown rows={rows} /></>}
  </section>;
}

export function ChatTotals({ showPrivate, back }: { showPrivate: boolean; back: () => void }) {
  const [cursor, setCursor] = useState<string | null>(null);
  const params = new URLSearchParams({ includePrivate: String(showPrivate) });
  if (cursor) params.set("cursor", cursor);
  const url = `/api/stats/chats?${params}`;
  const { data, loading, error, refresh } = useLiveQuery({
    load: (signal) => apiRequest<ChatTotalsPage>(url, { signal, action: "Load lifetime totals" }),
    deps: [url], realtime: { resources: ["chats", "stats", "trash", "workspaces", "automations"] },
  });
  return <section className="st-panel">
    <div className="st-row st-between"><h2>Lifetime chat totals</h2>
      <Button variant="ghost" onClick={back}>Usage stats</Button></div>
    {error ? <ErrorState title="Could not load totals" description={String(error)} action={<Button onClick={() => void refresh()}>Retry</Button>} />
      : !data && loading ? <LoadingState title="Loading totals" /> : null}
    {data && <>
      <div className="st-results">
        <div><span>Chat</span><span>Input</span><span>Output</span><span>Tokens</span></div>
        {data.items.map((t) => <div key={t.chatId}>
          <span>{t.name || "Removed chat"}<small>{t.workspace || "Direct chats"}{t.removed && " \u00b7 Removed"}</small>
            <small>{new Date(t.usage.observedAt).toLocaleDateString()}{t.usage.coverage === "partial" && " \u00b7 Partial"}
              {t.usage.status === "stale" && " \u00b7 Last known"}</small></span>
          {[t.usage.inputTokens, t.usage.outputTokens, tokenTotal(t.usage)].map((v, i) =>
            <span title={exact(v)} key={i}>{format(v, "Tokens")}</span>)}
        </div>)}
      </div>
      {!data.items.length && <EmptyState title="No recorded usage" />}
      <div className="st-row st-between">
        {cursor && <Button disabled={loading} onClick={() => setCursor(null)}>Newest</Button>}
        {data.nextCursor && <Button disabled={loading} onClick={() => setCursor(data.nextCursor)}>Older chats</Button>}
      </div>
    </>}
  </section>;
}

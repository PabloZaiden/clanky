import { useMemo, useState } from "react";
import { DestinationIcon } from "../app-shell/destination-section";
import {
  buckets, clamp, colors, dateLabel, dimensions, displayBuckets, format, groups, hourLabel, lengthOf, localDate,
  maxTrackBars, measure, metrics, rangeLabel, spansDifferentYears,
  type Dimension, type Metric, type Period, type Selection, type Turn,
} from "./metrics";

export interface ChartProps {
  rows: Turn[];
  metric: Metric;
  period: Period;
  select: (filter: Selection) => void;
  zoom: (period: Period) => void;
}

export function DimensionPicker({ value, change }: { value: Dimension; change: (d: Dimension) => void }) {
  return <div className="st-segment st-dimensions" role="group" aria-label="Group by">
    {dimensions.map((d) => <button key={d} aria-pressed={value === d} onClick={() => change(d)}>{d}</button>)}
  </div>;
}

type Series = (number | undefined)[];

function maxKnown(values: Series) {
  return Math.max(...values.filter((v) => v !== undefined));
}

function paths(values: Series, max: number, baseline?: number[]) {
  const point = (x: number, v: number) => `${x / values.length * 1000},${200 - v / max * 190}`;
  let line = "";
  let area = "";
  // Close each measured run at its own bucket edges, including isolated samples.
  for (let i = 0; i < values.length;) {
    const first = values[i];
    if (first === undefined) { i++; continue; }
    const start = i;
    let segment = `M${point(start, first)}`;
    while (i < values.length && values[i] !== undefined) {
      segment += ` L${point(i + .5, values[i]!)}`;
      i++;
    }
    segment += ` L${point(i, values[i - 1]!)}`;
    line += segment;
    area += `${segment} L${point(i, baseline?.[i - 1] ?? 0)}`;
    if (baseline) {
      for (let j = i - 1; j >= start; j--) area += ` L${point(j + .5, baseline[j]!)}`;
    }
    area += ` L${point(start, baseline?.[start] ?? 0)} Z`;
  }
  return { line, area };
}

function Spark({ values }: { values: Series }) {
  const { line, area } = paths(values, Math.max(1, ...values.filter((v) => v !== undefined)));
  return <svg viewBox="0 0 1000 200" preserveAspectRatio="none" aria-hidden="true">
    <path fill="currentColor" opacity=".16" d={area} />
    <path d={line} stroke="currentColor" strokeWidth="1.6" vectorEffect="non-scaling-stroke" fill="none" />
  </svg>;
}

export function Counters({ rows, previous, period, metric, change }: {
  rows: Turn[]; previous: Turn[]; period: Period; metric: Metric; change: (m: Metric) => void;
}) {
  const series = buckets(rows, period, lengthOf(period) === 1);
  return <div className="st-counters">
    {metrics.map((m, i) => {
      const total = measure(rows, m);
      const before = measure(previous, m);
      const partial = m === "Tokens" && rows.some((r) => r.usage?.coverage !== "complete");
      const delta = before && total !== undefined && !partial
        && (m !== "Tokens" || previous.every((r) => r.usage?.coverage === "complete"))
        ? Math.round((total / before - 1) * 100) : null;
      return <button key={m} style={{ color: colors[i] }} aria-pressed={metric === m} onClick={() => change(m)}
        title={`${m}: ${m === "Tokens" ? total?.toLocaleString() ?? "\u2014" : format(total, m)} \u00b7 Previous: ${format(before, m)}`}>
        <span>{m}</span><strong key={total}>{format(total, m)}</strong>
        <small>{partial ? total === undefined ? "Unavailable" : "Partial"
          : delta === null ? `Prev. ${previous.length ? format(before, m) : "\u2014"}` : `${delta > 0 ? "+" : ""}${delta}%`}</small>
        <Spark values={series.map((items) => measure(items, m))} />
      </button>;
    })}
  </div>;
}

export function Trends({ rows, metric, period, previous, select, zoom, dimension, setDimension }: ChartProps & {
  previous: Turn[]; dimension: Dimension; setDimension: (d: Dimension) => void;
}) {
  const [compare, setCompare] = useState(false);
  const [focus, setFocus] = useState<number>();
  const days = lengthOf(period);
  const hourly = days === 1;
  const { series, prior, values, before, max, layers, leaders } = useMemo(() => {
    const series = buckets(rows, period, hourly);
    const prior = buckets(previous, { start: period.start - days, end: period.end - days }, hourly);
    const amounts = (bins: Turn[][]) => bins.map((items) => measure(items, metric));
    const values = amounts(series);
    const before = amounts(prior);
    const known = (compare ? values.concat(before) : values).filter((v) => v !== undefined);
    const max = Math.ceil(Math.max(1, ...known) / 2) * 2;
    const leaders = groups(rows, dimension, metric).slice(0, colors.length);
    // A chat can span multiple models or providers. Only stack additive metrics.
    let baseline = values.map(() => 0);
    const layers = metric === "Chats" ? [] : leaders.map((group, i) => {
      const heights = amounts(buckets(group.items, period, hourly));
      const top = baseline.map((v, j) => v + (heights[j] ?? 0));
      const { area } = paths(values.map((v, j) => v === undefined ? undefined : top[j]), max, baseline);
      baseline = top;
      return <path key={group.id} d={area} fill={colors[i]} opacity=".68" />;
    });
    return { series, prior, values, before, max, layers, leaders };
  }, [rows, metric, period, hourly, previous, days, compare, dimension]);
  const index = focus !== undefined && series[focus] ? focus : undefined;
  const active = index === undefined ? rows : series[index]!;
  const peak = values.indexOf(maxKnown(values));
  const includeYear = spansDifferentYears(period);
  const tick = (i: number) => hourly ? hourLabel(i) : dateLabel(period.start + i, includeYear);
  const ranked = index === undefined ? leaders : groups(active, dimension, metric).slice(0, colors.length);
  const { line, area } = paths(values, max);
  return <section className="st-panel">
    <div className="st-row st-between">
      <h2>{metric} by {hourly ? "hour" : "day"}</h2>
      <button className="st-compare" aria-pressed={compare} onClick={() => setCompare(!compare)}>Previous period</button>
    </div>
    <div className="st-plot">
      <div className="st-scale">{[max, max / 2, 0].map((v) =>
        <small key={v}>{format(Math.round(v), metric)}</small>)}</div>
      <div className="st-grid"
        onPointerLeave={(e) => {
          if (e.pointerType === "mouse" || e.pointerType === "pen") setFocus(undefined);
        }}
        onPointerMove={(e) => {
          if (e.pointerType !== "mouse" && !(e.pointerType === "pen" && e.buttons === 0)) return;
          const bounds = e.currentTarget.getBoundingClientRect();
          setFocus(clamp(Math.floor((e.clientX - bounds.left) / bounds.width * series.length), 0, series.length - 1));
        }}>
        <svg viewBox="0 0 1000 200" preserveAspectRatio="none" aria-hidden="true">
          <path d={area} fill={layers.length ? "var(--wapp-muted)" : "currentColor"} opacity=".22" />
          {layers}
          <path d={line} stroke="currentColor" strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke" fill="none" />
          {compare && measure(previous, metric) !== undefined && previous.length > 0 &&
            <path d={paths(before, max).line} stroke="var(--wapp-text)" strokeDasharray="4 4"
            strokeWidth="1.5" vectorEffect="non-scaling-stroke" fill="none" />}
        </svg>
        {series.map((items, i) => <button key={i} aria-label={`${tick(i)}: ${format(measure(items, metric), metric)} ${metric}`}
          data-point={i === (index ?? peak)}
          onFocus={(e) => { if (e.currentTarget.matches(":focus-visible")) setFocus(i); }}
          onBlur={() => setFocus(undefined)}
          onClick={() => hourly ? setFocus(i) : zoom({ start: period.start + i, end: period.start + i })}
          onKeyDown={(e) => { if (e.key === "Escape") setFocus(undefined); }}>
          {values[i] !== undefined && <i style={{ bottom: `${values[i] / max * 95}%` }} />}
        </button>)}
      </div>
      <div className="st-row st-between st-axis">{Array.from({ length: Math.min(4, values.length) }, (_, i) =>
        <small key={i}>{tick(Math.round(i * (values.length - 1) / Math.min(3, values.length - 1)))}</small>)}</div>
    </div>
    <div className="st-row st-between st-callout">
      <strong>{index === undefined ? "Peak \u00b7 " : ""}{tick(index ?? peak)}{" \u00b7 "}
        {format(measure(series[index ?? peak]!, metric), metric)}</strong>
      {compare && <small>Previous: {previous.length ? format(measure(prior[index ?? peak]!, metric), metric) : "\u2014"}</small>}
    </div>
    <DimensionPicker value={dimension} change={setDimension} />
    {dimension === "Models" && <small>Selected models</small>}
    <div className="st-ranks">
      {ranked.map((group) => <button key={group.id} onClick={() => select(group)}>
        <span>{group.label}</span>
        <span className="st-meter"><i style={{ background: colors[leaders.findIndex((g) => g.id === group.id)] ?? "var(--wapp-muted)",
          width: `${(group.value ?? 0) / (ranked[0]?.value || 1) * 100}%` }} /></span>
        <b>{format(group.value, metric)}</b>
      </button>)}
      {!ranked.length && <small>No activity</small>}
    </div>
  </section>;
}

const week = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export function Rhythm({ rows, period, metric, zoom, select }: ChartProps) {
  const [cell, setCell] = useState<number>();
  const bars = displayBuckets(rows, period, maxTrackBars);
  const daily = bars.map((bin) => measure(bin.items, metric) ?? 0);
  const max = Math.max(1, ...daily);
  const includeYear = spansDifferentYears(period);
  const slots = Array.from({ length: 84 }, (): Turn[] => []);
  for (const t of rows) slots[((localDate(t.day).getDay() + 6) % 7) * 12 + Math.floor(t.hour / 2)]!.push(t);
  const values = slots.map((items) => measure(items, metric));
  const high = maxKnown(values);
  const chosen = cell ?? values.indexOf(high);
  const slotName = (i: number) => `${week[Math.floor(i / 12)]} ${hourLabel(i % 12 * 2)}\u2013${hourLabel(i % 12 * 2 + 2)}`;
  const top = groups(slots[chosen]!, "Projects", metric)[0];
  return <section className="st-panel">
    <h2>Daily {metric.toLowerCase()}</h2>
    <div className="st-bars" data-dense={bars.length > 45}>{bars.map((bin, i) => {
      const text = `${rangeLabel(bin)}: ${format(measure(bin.items, metric), metric)}`;
      return <button key={i} title={text} aria-label={text} onClick={() => zoom({ start: bin.start, end: bin.end })}>
        <i style={{ height: `${daily[i]! / max * 100}%` }} /></button>;
    })}</div>
    <div className="st-row st-between"><small>{dateLabel(period.start, includeYear)}</small><small>{dateLabel(period.end, includeYear)}</small></div>
    <h2>Weekly rhythm</h2>
    <div className="st-heat">
      <span />{Array.from({ length: 12 }, (_, i) => <small key={i}>{i % 2 === 0 ? i * 2 : ""}</small>)}
      {week.map((day, d) => <div key={day} className="contents">
        <small>{day}</small>{slots.slice(d * 12, d * 12 + 12).map((items, h) => {
          const i = d * 12 + h;
          const text = `${slotName(i)}: ${format(measure(items, metric), metric)}`;
          return <button key={i} aria-label={text} title={text} aria-pressed={chosen === i}
            style={{ background: `color-mix(in srgb, var(--st-accent) ${Math.sqrt((values[i] ?? 0) / (high || 1)) * 100}%, var(--wapp-surface-pill))` }}
            onClick={() => setCell(i)} />;
        })}
      </div>)}
    </div>
    <div className="st-row st-between st-callout">
      <strong>{slotName(chosen)}{" \u00b7 "}{format(measure(slots[chosen]!, metric), metric)}</strong>
      {top && <button onClick={() => select(top)}>{top.label} <DestinationIcon name="next" /></button>}
    </div>
  </section>;
}

export function Replay({ rows, metric, period, select, zoom }: ChartProps) {
  const [slide, setSlide] = useState(0);
  const days = buckets(rows, period, false);
  const series = days.map((items) => measure(items, metric));
  const peak = series.indexOf(maxKnown(series));
  const dimension = dimensions[slide - 1];
  const winner = dimension && groups(rows, dimension, metric)[0];
  const value = winner ? winner.value : series[peak];
  const total = measure(rows, metric);
  const count = dimensions.length + 1;
  return <section className="st-panel st-replay" style={{ "--st-accent": colors[slide % colors.length] } as React.CSSProperties}>
    <div className="st-poster" key={slide}>
      <Spark values={winner ? buckets(winner.items, period, false).map((items) => measure(items, metric) ?? 0) : series} />
      <small>{winner ? `${dimension} \u00b7 #1` : "Peak day"}</small>
      <h2>{winner ? winner.label : dateLabel(period.start + peak, spansDifferentYears(period))}</h2>
      <strong>{format(value, metric)}</strong>
      <span>{metric}{total !== undefined && total > 0 && value !== undefined ? ` \u00b7 ${Math.round(value / total * 100)}% of period` : ""}</span>
      <button onClick={() => winner ? select(winner) : zoom({ start: period.start + peak, end: period.start + peak })}>Explore <DestinationIcon name="next" /></button>
    </div>
    <div className="st-row st-between">
      <button aria-label="Previous highlight" onClick={() => setSlide((slide + count - 1) % count)}><DestinationIcon name="back" /></button>
      <div className="st-row">{Array.from({ length: count }, (_, i) => <button key={i} aria-label={`Highlight ${i + 1}`}
        aria-pressed={slide === i} onClick={() => setSlide(i)} />)}</div>
      <button aria-label="Next highlight" onClick={() => setSlide((slide + 1) % count)}><DestinationIcon name="next" /></button>
    </div>
  </section>;
}

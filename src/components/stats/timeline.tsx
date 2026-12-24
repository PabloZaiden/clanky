import { useEffect, useRef, useState, type PointerEvent } from "react";
import { PauseIcon, PlayIcon } from "../common/Icons";
import { DestinationIcon } from "../app-shell/destination-section";
import {
  buckets, clamp, dateInput, dateLabel, dayNumber, format, lengthOf, maxDays, measure, trackDays,
  type Metric, type Period, type Turn,
} from "./metrics";

interface TimelineProps {
  period: Period;
  anchor: number;
  today: number;
  rows: Turn[];
  metric: Metric;
  onChange: (period: Period, anchor?: number) => void;
}

export function Timeline({ period, anchor, today, rows, metric, onChange }: TimelineProps) {
  const { start, end } = period;
  const first = anchor - trackDays + 1;
  const days = lengthOf(period);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const drag = useRef<{ edge: "start" | "end" | "move"; x: number; initial: Period } | null>(null);
  const values = buckets(rows, { start: first, end: anchor }, false).map((items) => measure(items, metric));
  const max = Math.max(1, ...values.map((v) => v ?? 0));

  function move(to: number, length = days, nextAnchor = anchor) {
    setPlaying(false);
    const last = clamp(to, nextAnchor - trackDays + length, nextAnchor);
    onChange({ start: last - length + 1, end: last }, nextAnchor);
  }

  useEffect(() => {
    if (!playing) return;
    if (end >= anchor) {
      setPlaying(false);
      return;
    }
    const timer = window.setTimeout(() => onChange({ start: start + 1, end: end + 1 }), 780 / speed);
    return () => window.clearTimeout(timer);
  }, [playing, start, end, anchor, speed, onChange]);

  function resize(edge: "start" | "end" | "move", initial: Period, delta: number) {
    if (edge === "move") move(initial.end + delta);
    else if (edge === "start") {
      onChange({ start: clamp(initial.start + delta, Math.max(first, initial.end - maxDays + 1), initial.end), end: initial.end });
    } else {
      onChange({ start: initial.start, end: clamp(initial.end + delta, initial.start, Math.min(anchor, initial.start + maxDays - 1)) });
    }
  }

  function begin(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || !(e.target instanceof Element)) return;
    setPlaying(false);
    const rect = e.currentTarget.getBoundingClientRect();
    const day = first + Math.floor((e.clientX - rect.left) / rect.width * trackDays);
    const handle = e.target.closest("[data-edge]")?.getAttribute("data-edge");
    const edge = handle === "start" || handle === "end" ? handle : "move";
    const next = edge === "move" && (day < start || day > end)
      ? clamp(day + Math.floor(days / 2), first + days - 1, anchor) : end;
    const initial = { start: next - days + 1, end: next };
    drag.current = { edge, x: e.clientX, initial };
    e.currentTarget.setPointerCapture(e.pointerId);
    onChange(initial);
  }

  return <section aria-label="Timeline" className="st-timeline">
    <div className="st-row st-between">
      <div className="st-row">
        <input aria-label="Timeline end date" type="date" max={dateInput(today)} value={dateInput(end)}
          onChange={(e) => {
            const date = e.currentTarget.value;
            if (!date || !e.currentTarget.validity.valid) return;
            const day = dayNumber(new Date(`${date}T00:00:00`));
            move(day, days, day < first + days - 1 || day > anchor ? day : anchor);
          }} />
        <button onClick={() => move(today, days, today)}>Today</button>
      </div>
      <div className="st-segment">
        {[1, 7, 30, 90].map((d) => <button key={d} aria-pressed={days === d} onClick={() => move(end, d)}>{d}D</button>)}
      </div>
    </div>
    <div className="st-track" onPointerDown={begin} onLostPointerCapture={() => { drag.current = null; }}
      onPointerMove={(e) => {
        const current = drag.current;
        if (!current || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
        resize(current.edge, current.initial, Math.round((e.clientX - current.x) / e.currentTarget.clientWidth * trackDays));
      }}>
      {values.map((v, i) => <i key={i} data-active={first + i >= start && first + i <= end}
        style={{ height: `${Math.max(4, (v ?? 0) / max * 92)}%` }} title={`${dateLabel(first + i)}: ${format(v, metric)}`} />)}
      <div className="st-window" style={{ left: `${(start - first) / trackDays * 100}%`, width: `${days / trackDays * 100}%` }}>
        {(["start", "end"] as const).map((edge) => <button key={edge} data-edge={edge}
          aria-label={`Adjust ${edge} date`} title={dateLabel(period[edge])}
          onKeyDown={(e) => {
            if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
            e.preventDefault();
            setPlaying(false);
            resize(edge, period, e.key === "ArrowRight" ? 1 : -1);
          }} />)}
      </div>
    </div>
    <div className="st-row st-between">
      <div className="st-row st-transport">
        <button className="st-play" aria-label={playing ? "Pause" : "Play"} onClick={() => {
          if (!playing && end === anchor) {
            const earliest = rows.find((t) => t.day >= first)?.day ?? first;
            const initial = clamp(earliest, first + days - 1, anchor - 1);
            onChange({ start: initial - days + 1, end: initial });
          }
          setPlaying(!playing);
        }}>{playing ? <PauseIcon /> : <PlayIcon />}</button>
        <button aria-label="Previous day" onClick={() => move(end - 1, days, start === first ? anchor - 30 : anchor)}>
          <DestinationIcon name="back" /></button>
        <button aria-label="Next day" disabled={end === today} onClick={() => move(end + 1, days, Math.min(today, end === anchor ? anchor + 30 : anchor))}>
          <DestinationIcon name="next" /></button>
        <button aria-label="Playback speed" onClick={() => setSpeed(speed === 4 ? 1 : speed * 2)}>{speed}{"\u00d7"}</button>
      </div>
      <strong>{start !== end && `${dateLabel(start)} \u2013 `}{dateLabel(end)}</strong>
    </div>
  </section>;
}

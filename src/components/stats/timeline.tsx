import { useEffect, useRef, useState, type PointerEvent } from "react";
import { PauseIcon, PlayIcon } from "../common/Icons";
import { DestinationIcon } from "../app-shell/destination-section";
import {
  buckets, clamp, dateInput, dateLabel, dayNumber, displayBuckets, format, hourLabel, lengthOf, maxTrackBars,
  measure, rangeLabel, rangePresets,
  type Metric, type Period, type RangePreset, type Turn,
} from "./metrics";

interface TimelineProps {
  range: RangePreset;
  track: Period;
  period: Period;
  today: number;
  rows: Turn[];
  metric: Metric;
  onChange: (period: Period, anchor?: number) => void;
  onSelectRange: (range: RangePreset) => void;
}

export function Timeline({ range, track, period, today, rows, metric, onChange, onSelectRange }: TimelineProps) {
  const { start, end } = period;
  const first = track.start;
  const anchor = track.end;
  const trackLength = lengthOf(track);
  const days = lengthOf(period);
  const fullTrack = start === first && end === anchor;
  const hourlyTrack = trackLength === 1;
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const drag = useRef<{ edge: "start" | "end" | "move"; x: number; initial: Period } | null>(null);
  const bars = hourlyTrack
    ? buckets(rows, track, true).map((items, hour) => ({
        label: hourLabel(hour), active: true, value: measure(items, metric),
      }))
    : displayBuckets(rows, track, maxTrackBars).map((bin) => ({
        label: rangeLabel(bin, today), active: bin.end >= start && bin.start <= end, value: measure(bin.items, metric),
      }));
  const max = Math.max(1, ...bars.map((bar) => bar.value ?? 0));

  function move(to: number, length = days, nextAnchor = anchor) {
    setPlaying(false);
    const nextFirst = range === "all" ? first : nextAnchor - range + 1;
    const clampedLength = Math.min(length, nextAnchor - nextFirst + 1);
    const last = clamp(to, nextFirst + clampedLength - 1, nextAnchor);
    onChange({ start: last - clampedLength + 1, end: last }, nextAnchor);
  }

  useEffect(() => {
    if (!playing) return;
    if (end >= anchor || trackLength <= 1) {
      setPlaying(false);
      return;
    }
    const timer = window.setTimeout(() => onChange({ start: start + 1, end: end + 1 }), 780 / speed);
    return () => window.clearTimeout(timer);
  }, [playing, start, end, anchor, trackLength, speed, onChange]);

  function resize(edge: "start" | "end" | "move", initial: Period, delta: number) {
    if (hourlyTrack) return;
    if (edge === "move") move(initial.end + delta);
    else if (edge === "start") {
      onChange({ start: clamp(initial.start + delta, first, initial.end), end: initial.end });
    } else {
      onChange({ start: initial.start, end: clamp(initial.end + delta, initial.start, anchor) });
    }
  }

  function begin(e: PointerEvent<HTMLDivElement>) {
    if (hourlyTrack || e.button !== 0 || !(e.target instanceof Element)) return;
    setPlaying(false);
    const rect = e.currentTarget.getBoundingClientRect();
    const day = first + Math.floor((e.clientX - rect.left) / rect.width * trackLength);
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
        <input aria-label="Timeline end date" type="date" min={range === "all" ? dateInput(first) : undefined}
          max={dateInput(today)} value={dateInput(end)}
          onChange={(e) => {
            const date = e.currentTarget.value;
            if (!date || !e.currentTarget.validity.valid) return;
            const day = Math.min(today, dayNumber(new Date(`${date}T00:00:00`)));
            if (range === "all") {
              setPlaying(false);
              const clampedEnd = clamp(day, first, today);
              onChange({ start: Math.max(first, clampedEnd - days + 1), end: clampedEnd }, today);
              return;
            }
            const nextAnchor = fullTrack || day < first + days - 1 || day > anchor ? day : anchor;
            move(day, days, nextAnchor);
          }} />
        <button onClick={() => {
          setPlaying(false);
          if (range === "all") onSelectRange("all");
          else move(today, days, today);
        }}>Today</button>
      </div>
      <div className="st-segment" role="group" aria-label="Date range">
        {rangePresets.map((preset) => <button key={preset} aria-pressed={range === preset && fullTrack}
          onClick={() => { setPlaying(false); onSelectRange(preset); }}>
          {preset === "all" ? "All" : `${preset}D`}
        </button>)}
      </div>
    </div>
    <div className="st-track" data-fixed={hourlyTrack} onPointerDown={begin} onLostPointerCapture={() => { drag.current = null; }}
      onPointerMove={(e) => {
        const current = drag.current;
        if (!current || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
        resize(current.edge, current.initial, Math.round((e.clientX - current.x) / e.currentTarget.clientWidth * trackLength));
      }}>
      {bars.map((bar, i) => <i key={i} data-active={bar.active}
        style={{ height: `${Math.max(4, (bar.value ?? 0) / max * 92)}%` }}
        title={`${bar.label}: ${format(bar.value, metric)}`} />)}
      <div className="st-window" data-fixed={hourlyTrack}
        style={{ left: `${(start - first) / trackLength * 100}%`, width: `${days / trackLength * 100}%` }}>
        {!hourlyTrack && (["start", "end"] as const).map((edge) => <button key={edge} data-edge={edge}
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
        <button className="st-play" aria-label={playing ? "Pause" : "Play"} disabled={hourlyTrack} onClick={() => {
          if (!playing && (fullTrack || end === anchor)) {
            const earliest = rows.find((t) => t.day >= first && t.day <= anchor)?.day ?? first;
            const stepDays = fullTrack ? 1 : days;
            const initial = clamp(earliest, first + stepDays - 1, anchor - 1);
            onChange({ start: initial - stepDays + 1, end: initial });
          }
          setPlaying(!playing);
        }}>{playing ? <PauseIcon /> : <PlayIcon />}</button>
        <button aria-label="Previous day" disabled={range === "all" && start <= first}
          onClick={() => move(end - 1, days, start === first ? anchor - 1 : anchor)}>
          <DestinationIcon name="back" /></button>
        <button aria-label="Next day" disabled={end >= today}
          onClick={() => move(end + 1, days, Math.min(today, end === anchor ? anchor + 1 : anchor))}>
          <DestinationIcon name="next" /></button>
        <button aria-label="Playback speed" onClick={() => setSpeed(speed === 4 ? 1 : speed * 2)}>{speed}{"\u00d7"}</button>
      </div>
      <strong>{rangeLabel(period, today)}</strong>
    </div>
  </section>;
}

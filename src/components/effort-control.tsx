import type { CSSProperties } from "react";
import "./effort-control.css";

export type EffortVisualTone = "default" | "low" | "mid" | "high" | "max";

export interface EffortVisualMeta {
  isDefault: boolean;
  step: number;
  total: number;
  ratio: number;
  tone: EffortVisualTone;
}

export function formatEffortLabel(effort: string): string {
  if (!effort) return "Default";
  if (/[A-Z]/.test(effort)) return effort;
  return `${effort.charAt(0).toUpperCase()}${effort.slice(1)}`;
}

/**
 * Derive visual intensity strictly from the selected value's dynamic position
 * within the provider/model's reported non-empty effort levels.
 */
export function getEffortVisualMeta(
  options: readonly string[],
  value: string,
): EffortVisualMeta {
  const nonDefault = options.filter((entry) => entry !== "");
  const total = Math.max(1, nonDefault.length);
  const idx = value ? nonDefault.indexOf(value) : -1;
  const isDefault = idx < 0;
  const step = isDefault ? 0 : idx + 1;
  const ratio = isDefault ? 0 : step / total;

  let tone: EffortVisualTone = "default";
  if (!isDefault) {
    if (step === total && total >= 3) {
      tone = "max";
    } else if (ratio <= 0.34) {
      tone = "low";
    } else if (ratio <= 0.67) {
      tone = "mid";
    } else {
      tone = "high";
    }
  }

  return { isDefault, step, total, ratio, tone };
}

function polarPoint(cx: number, cy: number, radius: number, deg: number): [number, number] {
  const rad = (deg * Math.PI) / 180;
  return [cx + radius * Math.cos(rad), cy + radius * Math.sin(rad)];
}

export interface EffortRingGaugeProps {
  options: readonly string[];
  value: string;
  size?: number;
}

/** Style C circular perimeter-ring + sweeping-needle effort gauge. */
export function EffortRingGauge({ options, value, size = 30 }: EffortRingGaugeProps) {
  const { isDefault, ratio } = getEffortVisualMeta(options, value);
  const cx = 15;
  const cy = 15;
  const radius = 12;
  const circumference = 2 * Math.PI * radius;
  const dashLength = isDefault ? 0 : Math.max(circumference * 0.14, ratio * circumference);
  const needleDeg = 135 + ratio * 270;
  const [nx, ny] = polarPoint(cx, cy, 6.2, needleDeg);

  return (
    <svg width={size} height={size} viewBox="0 0 30 30" fill="none" aria-hidden="true">
      <circle
        cx={cx}
        cy={cy}
        r={radius}
        stroke="currentColor"
        strokeOpacity={isDefault ? 0.32 : 0.22}
        strokeWidth="2.2"
        strokeDasharray={isDefault ? "3 3" : undefined}
      />
      {!isDefault && (
        <circle
          cx={cx}
          cy={cy}
          r={radius}
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeDasharray={`${dashLength.toFixed(2)} ${circumference.toFixed(2)}`}
          transform={`rotate(135 ${cx} ${cy})`}
        />
      )}
      {isDefault ? (
        <circle cx={cx} cy={cy} r="2.4" stroke="currentColor" strokeWidth="1.8" opacity="0.75" />
      ) : (
        <>
          <line
            x1={cx}
            y1={cy}
            x2={nx.toFixed(2)}
            y2={ny.toFixed(2)}
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
          />
          <circle cx={cx} cy={cy} r="2" fill="currentColor" />
        </>
      )}
    </svg>
  );
}

export interface EffortSliderProps {
  options: readonly string[];
  value: string;
  onChange: (effort: string) => void;
  disabled?: boolean;
  label?: string;
  id?: string;
  ariaLabel?: string;
  className?: string;
}

export function EffortSlider({
  options,
  value,
  onChange,
  disabled = false,
  label,
  id,
  ariaLabel = "Effort",
  className = "",
}: EffortSliderProps) {
  if (options.length < 2) {
    return null;
  }

  const rawIndex = options.indexOf(value);
  const currentIndex = rawIndex >= 0 ? rawIndex : 0;
  const currentValue = options[currentIndex] ?? "";
  const maxIndex = options.length - 1;
  const pct = maxIndex > 0 ? (currentIndex / maxIndex) * 100 : 0;
  const meta = getEffortVisualMeta(options, currentValue);
  const scrollable = options.length > 6;

  return (
    <div
      className={`clanky-effort-control ${className}`.trim()}
      data-tone={meta.tone}
    >
      {label ? (
        <label htmlFor={id} className="clanky-effort-label" data-tone={meta.tone}>
          <EffortRingGauge options={options} value={currentValue} size={18} />
          <span>{label}</span>
        </label>
      ) : null}
      <div className="clanky-effort-range-box">
        <input
          id={id}
          type="range"
          min={0}
          max={maxIndex}
          step={1}
          value={currentIndex}
          disabled={disabled}
          aria-label={label ? undefined : ariaLabel}
          aria-valuetext={formatEffortLabel(currentValue)}
          className="clanky-effort-range"
          style={{ "--effort-pct": `${pct}%` } as CSSProperties}
          onChange={(event) => {
            const next = options[Number(event.target.value)];
            if (next !== undefined && next !== currentValue) {
              onChange(next);
            }
          }}
        />
      </div>
      <div
        className="clanky-effort-ticks"
        data-scrollable={scrollable || undefined}
      >
        {options.map((option, index) => {
          const text = formatEffortLabel(option);
          const ratio = maxIndex > 0 ? index / maxIndex : 0;
          const isFirst = index === 0;
          const isLast = index === maxIndex;
          return (
            <button
              key={option || "__default__"}
              type="button"
              disabled={disabled}
              aria-pressed={option === currentValue}
              title={text}
              className={`clanky-effort-tick${isFirst ? " is-first" : ""}${isLast ? " is-last" : ""}`}
              style={
                scrollable
                  ? undefined
                  : ({ "--effort-tick-ratio": String(ratio) } as CSSProperties)
              }
              onClick={() => {
                if (option !== currentValue) {
                  onChange(option);
                }
              }}
            >
              {text}
            </button>
          );
        })}
      </div>
    </div>
  );
}

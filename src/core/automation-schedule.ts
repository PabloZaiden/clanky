import type { AutomationSchedule } from "@/shared/automation";
import { isValidIanaTimeZone } from "@/shared/preferences";

interface LocalDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const DAY_SCHEDULE_COARSE_LOOKBACK_INTERVALS = 8;
const DAY_SCHEDULE_FINAL_LOOP_GUARD = 1000;

function parseLocalDateTime(value: string): LocalDateParts {
  const match = value.trim().match(
    /^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2})(?::(\d{2}))?)?$/,
  );
  if (match) {
    return {
      year: Number(match[1]),
      month: Number(match[2]),
      day: Number(match[3]),
      hour: Number(match[4] ?? "0"),
      minute: Number(match[5] ?? "0"),
      second: Number(match[6] ?? "0"),
    };
  }

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid local date/time: ${value}`);
  }
  return {
    year: parsed.getUTCFullYear(),
    month: parsed.getUTCMonth() + 1,
    day: parsed.getUTCDate(),
    hour: parsed.getUTCHours(),
    minute: parsed.getUTCMinutes(),
    second: parsed.getUTCSeconds(),
  };
}

function getTimeZoneOffsetMs(utcDate: Date, timezone: string): number {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(utcDate);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const asUtc = Date.UTC(
    Number(values["year"]),
    Number(values["month"]) - 1,
    Number(values["day"]),
    Number(values["hour"]),
    Number(values["minute"]),
    Number(values["second"]),
  );
  return asUtc - utcDate.getTime();
}

export function localDateTimeToUtc(value: string, timezone: string, days = 0): Date {
  if (!isValidIanaTimeZone(timezone)) {
    throw new Error(`Invalid scheduler timezone: ${timezone}`);
  }
  const parts = parseLocalDateTime(value);
  const localAsUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day + days,
    parts.hour,
    parts.minute,
    parts.second,
  );
  let utcTime = localAsUtc - getTimeZoneOffsetMs(new Date(localAsUtc), timezone);
  utcTime = localAsUtc - getTimeZoneOffsetMs(new Date(utcTime), timezone);
  return new Date(utcTime);
}

function advanceDurationSchedule(start: Date, intervalMs: number, after: Date): Date {
  if (start.getTime() > after.getTime()) {
    return start;
  }
  const elapsedIntervals = Math.floor((after.getTime() - start.getTime()) / intervalMs) + 1;
  return new Date(start.getTime() + elapsedIntervals * intervalMs);
}

function advanceDaySchedule(start: Date, schedule: Omit<AutomationSchedule, "nextRunAt">, after: Date): Date {
  if (start.getTime() > after.getTime()) {
    return start;
  }

  const { startAtLocal, interval, timezone } = schedule;
  const intervalMs = interval.value * DAY_MS;
  let elapsed = Math.max(
    0,
    Math.floor((after.getTime() - start.getTime()) / intervalMs) - DAY_SCHEDULE_COARSE_LOOKBACK_INTERVALS,
  );

  // A DST adjustment belongs to that date, not to the next occurrence.
  for (let i = 0; i < DAY_SCHEDULE_FINAL_LOOP_GUARD; i++) {
    elapsed += 1;
    const next = localDateTimeToUtc(startAtLocal, timezone, elapsed * interval.value);
    if (next.getTime() > after.getTime()) return next;
  }
  throw new Error("Unable to calculate next automation run; day schedule did not converge");
}

export function calculateNextRunAt(
  schedule: Omit<AutomationSchedule, "nextRunAt"> | AutomationSchedule,
  after: Date = new Date(),
): string {
  const start = localDateTimeToUtc(schedule.startAtLocal, schedule.timezone);
  if (schedule.interval.unit === "minutes") {
    return advanceDurationSchedule(start, schedule.interval.value * MINUTE_MS, after).toISOString();
  }
  if (schedule.interval.unit === "hours") {
    return advanceDurationSchedule(start, schedule.interval.value * HOUR_MS, after).toISOString();
  }
  return advanceDaySchedule(start, schedule, after).toISOString();
}

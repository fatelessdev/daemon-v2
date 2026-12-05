import {
  CRON_FIELD_BOUNDS,
  parseCronParts,
  parseDayOfWeekField,
  parseField,
} from '@factory/common/api/v0/automations';
import { AutomationScheduleCadence } from '@factory/common/automations';

/** The crons the named cadences run as: 9:00 UTC daily, on Mondays, on the 1st. */
const NAMED_CADENCE_CRONS = new Map<string, string>([
  [AutomationScheduleCadence.Daily, '0 9 * * *'],
  [AutomationScheduleCadence.Weekly, '0 9 * * 1'],
  [AutomationScheduleCadence.Monthly, '0 9 1 * *'],
]);

/** The most days each month holds; February's 29th comes in leap years. */
const MONTH_LENGTHS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

// Spans the longest gap between consecutive occurrences of any cron: February
// holds a fifth Sunday only when the 29th is one, which around the skipped
// 2100 leap day waits forty years (2088-02-29 to 2128-02-29 is 14609 days),
// plus the start day and a day of slack.
const MAX_SCAN_DAYS = 40 * 365 + 9 + 2;

/** A schedule's cron fields, read once. */
type CronSchedule = {
  minutes: number[];
  hours: number[];
  /** Whether the schedule runs on `date`'s UTC day. */
  runsOn: (date: Date) => boolean;
  /** False when no month holds any of its days (`0 9 30 2 *`). */
  hasDays: boolean;
};

/**
 * `schedule`'s fields, or undefined when it is neither a named cadence nor a
 * parseable cron.
 */
function parseCronSchedule(schedule: string): CronSchedule | undefined {
  const parts = parseCronParts(NAMED_CADENCE_CRONS.get(schedule) ?? schedule);
  if (!parts) return undefined;

  const minutes = parseField(parts.minute, CRON_FIELD_BOUNDS.minute);
  const hours = parseField(parts.hour, CRON_FIELD_BOUNDS.hour);
  const months = parseField(parts.month, CRON_FIELD_BOUNDS.month);
  const daysOfMonth = parseField(
    parts.dayOfMonth,
    CRON_FIELD_BOUNDS.dayOfMonth
  );
  const dayOfWeek = parseDayOfWeekField(parts.dayOfWeek);
  // One malformed field invalidates the whole schedule, as it does at
  // admission; running the rest would fire on a schedule nobody wrote.
  if (!minutes || !hours || !months || !daysOfMonth || !dayOfWeek) {
    return undefined;
  }
  // Standard cron day semantics: when BOTH day-of-month and day-of-week are
  // restricted the day matches if EITHER does (union); otherwise both (each
  // unrestricted field always matches).
  const isDayUnion = parts.dayOfMonth !== '*' && parts.dayOfWeek !== '*';
  return {
    minutes,
    hours,
    runsOn: (date) => {
      const domMatch = daysOfMonth.includes(date.getUTCDate());
      const dowMatch =
        dayOfWeek.kind === 'weekdays'
          ? dayOfWeek.weekdays.includes(date.getUTCDay())
          : date.getUTCDay() === dayOfWeek.weekday &&
            Math.ceil(date.getUTCDate() / 7) === dayOfWeek.nth;
      return (
        months.includes(date.getUTCMonth() + 1) &&
        (isDayUnion ? domMatch || dowMatch : domMatch && dowMatch)
      );
    },
    hasDays:
      isDayUnion ||
      daysOfMonth.some((day) =>
        months.some((month) => day <= (MONTH_LENGTHS[month - 1] ?? 0))
      ),
  };
}

/**
 * Parse `schedule` once and return a reusable next-occurrence function:
 * `iterator(fromDate)` answers the same thing `computeNextRunMs` would, but
 * without re-parsing the cron on every call. The density walk (and the
 * steering alternatives search on top of it) probes one schedule thousands of
 * times in a row — parsing once keeps that walk cheap. Returns undefined when
 * the schedule is neither a named cadence nor a parseable cron.
 */
export function buildCronIterator(
  schedule: string
): ((fromDate: Date) => number) | undefined {
  const cron = parseCronSchedule(schedule);
  if (!cron) return undefined;
  const { minutes, hours, runsOn, hasDays } = cron;
  if (!hasDays) return () => 0;

  return (fromDate: Date) => {
    const current = new Date(fromDate);
    current.setUTCSeconds(0, 0);
    current.setUTCMinutes(current.getUTCMinutes() + 1);

    for (let i = 0; i < MAX_SCAN_DAYS; i++) {
      if (runsOn(current)) {
        const startHour = i === 0 ? current.getUTCHours() : 0;
        for (const hour of hours) {
          if (hour >= startHour) {
            const startMinute =
              i === 0 && hour === startHour ? current.getUTCMinutes() : 0;
            for (const minute of minutes) {
              if (minute >= startMinute) {
                const result = new Date(current);
                result.setUTCHours(hour, minute, 0, 0);
                return result.getTime() - fromDate.getTime();
              }
            }
          }
        }
      }

      current.setUTCDate(current.getUTCDate() + 1);
      current.setUTCHours(0, 0, 0, 0);
    }

    return 0;
  };
}

/**
 * Milliseconds from `fromDate` until the next scheduled run for `schedule`.
 *
 * Returns `0` when the schedule cannot be parsed (named cadence miss + invalid
 * cron). Shared by the durable Vercel Workflow scheduler, the missed-run
 * watchdog, and the backfill migration so schedule calculations stay
 * consistent everywhere the platform reasons about "the next slot". Callers
 * that probe one schedule repeatedly (the density walk) should hoist
 * {@link buildCronIterator} instead.
 */
export function computeNextRunMs(schedule: string, fromDate: Date): number {
  return buildCronIterator(schedule)?.(fromDate) ?? 0;
}

/**
 * The latest occurrence of `schedule` at or before `date`, or undefined when
 * none falls in the scan window (an unparseable schedule, or one no date
 * matches). The backward counterpart of {@link computeNextRunMs}.
 */
export function latestRunAtOrBefore(
  schedule: string,
  date: Date
): Date | undefined {
  const cron = parseCronSchedule(schedule);
  if (!cron?.hasDays) return undefined;
  const { minutes, hours, runsOn } = cron;
  const day = new Date(date);
  day.setUTCSeconds(0, 0);

  for (let i = 0; i < MAX_SCAN_DAYS; i++) {
    if (runsOn(day)) {
      const lastHour = i === 0 ? day.getUTCHours() : 23;
      for (const hour of hours.toReversed()) {
        if (hour > lastHour) continue;
        const lastMinute =
          i === 0 && hour === lastHour ? day.getUTCMinutes() : 59;
        const minute = minutes.findLast((value) => value <= lastMinute);
        if (minute !== undefined) {
          const result = new Date(day);
          result.setUTCHours(hour, minute, 0, 0);
          return result;
        }
      }
    }
    day.setUTCDate(day.getUTCDate() - 1);
  }

  return undefined;
}

/**
 * Whether `slotMs` falls in the minute of an occurrence of `schedule`.
 *
 * Lets a scheduler loop that armed a slot from one schedule refuse to fire it
 * once the schedule has been edited underneath it: the slot it slept toward
 * is not one the current schedule owes. Unparseable schedules have no
 * occurrences. The minute is matched against the fields directly, so the
 * check costs the same for every schedule, one that never runs included.
 */
export function isScheduleOccurrence(
  schedule: string,
  slotMs: number
): boolean {
  const cron = parseCronSchedule(schedule);
  const slot = new Date(slotMs);
  return (
    cron !== undefined &&
    cron.runsOn(slot) &&
    cron.hours.includes(slot.getUTCHours()) &&
    cron.minutes.includes(slot.getUTCMinutes())
  );
}

/**
 * Whether `slotMs` falls in the minute of `schedule`'s most recent due
 * occurrence as of `nowMs`.
 *
 * Drives the supersede path of the durable backend scheduler (AUT-1896): a
 * loop replaced mid-sleep by the release reconciler wakes on a slot the
 * unchanged schedule still owes and must fire it, while a loop replaced by a
 * schedule edit wakes on a slot the new schedule no longer contains and must
 * skip. A slot also stops being "current" once a later occurrence has come
 * due, because service for that newer slot belongs to the replacement loop.
 */
export function isCurrentDueSlot(
  schedule: string,
  slotMs: number,
  nowMs: number
): boolean {
  const slotStartMs = Math.floor(slotMs / 60_000) * 60_000;
  if (slotStartMs > nowMs) return false;
  if (!isScheduleOccurrence(schedule, slotStartMs)) return false;

  const nextDelayMs = computeNextRunMs(schedule, new Date(slotStartMs));
  return nextDelayMs <= 0 || slotStartMs + nextDelayMs > nowMs;
}

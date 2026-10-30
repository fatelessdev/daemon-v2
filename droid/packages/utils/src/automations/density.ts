import { buildCronIterator } from './nextRun';

import type { CronMinuteDensity } from './types';

/** Bucket length for density comparisons: schedules fire at minute granularity. */
const MINUTE_MS = 60_000;

/**
 * Default horizon for density checks. 62 days (two months) is the shortest
 * window that guarantees every supported schedule class has at least one
 * occurrence inside it from any anchor date: weekly cadences need 7 days,
 * monthly / day-of-month-constrained crons need up to 31 days between
 * firings — and day-31 crons bridging February (Jan 31 → Mar 31) need 59.
 * Only year-restricted crons (`0 9 1 1 *`) can still land entirely outside
 * the window; their once-a-year collision is rare and low-frequency enough
 * that the create/edit gate catching it only near the firing month is an
 * acceptable trade for not walking a full year per request.
 */
const CRON_DENSITY_HORIZON_MS = 62 * 24 * 60 * MINUTE_MS;

/**
 * How many of `schedules` fire in the same minute, and which minute that is.
 *
 * Each schedule is parsed once via `buildCronIterator` and its occurrences
 * over the horizon starting at `fromMs` are bucketed by minute (minute-aligned
 * UTC epoch ms); the fullest bucket wins. Unparseable schedules contribute
 * nothing, so one malformed entry can never fake a collision or hide one. The
 * walk is bounded by the horizon: an every-minute cron over the 62-day
 * default costs ~89k iterations per schedule — fine at create/edit time for
 * the handful of automations one computer can hold, because the cron is
 * parsed once rather than per occurrence.
 *
 * Shared by the backend create/edit gates and the frontend schedule
 * pre-check so both always agree on what "collides" means (AUT-2354).
 */
export function computeCronMinuteDensity(
  schedules: readonly string[],
  fromMs: number,
  horizonMs: number = CRON_DENSITY_HORIZON_MS
): CronMinuteDensity {
  const buckets = new Map<number, number>();
  const endMs = fromMs + horizonMs;

  for (const schedule of schedules) {
    const nextOccurrence = buildCronIterator(schedule);
    if (!nextOccurrence) continue;
    let slotMs = fromMs;
    // A per-schedule iteration cap backstops the horizon against pathological
    // schedules: every path here advances at least a minute, but the cap keeps
    // a future iterator change from turning this into a spin.
    for (let i = 0; i < 1_000_000; i++) {
      const deltaMs = nextOccurrence(new Date(slotMs));
      if (deltaMs <= 0) break;
      slotMs += deltaMs;
      if (slotMs > endMs) break;
      const minuteMs = Math.floor(slotMs / MINUTE_MS) * MINUTE_MS;
      buckets.set(minuteMs, (buckets.get(minuteMs) ?? 0) + 1);
    }
  }

  let peakCount = 0;
  let peakMinuteMs: number | undefined;
  // Map iteration is insertion order, so ties keep the earliest-discovered
  // minute — and the first schedule to reach a bucket is the earliest walking
  // schedule, which makes the tie-break deterministic for equal counts.
  for (const [minuteMs, count] of buckets) {
    if (count > peakCount) {
      peakCount = count;
      peakMinuteMs = minuteMs;
    }
  }
  return { peakCount, peakMinuteMs };
}

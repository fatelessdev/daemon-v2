const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

const CRON_MINUTE_STEPS = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30];
const CRON_HOUR_STEPS = [1, 2, 3, 4, 6, 8, 12, 24];

export function isCronRepresentableIntervalMs(intervalMs: number): boolean {
  if (!Number.isInteger(intervalMs) || intervalMs < MINUTE_MS) {
    return false;
  }

  if (intervalMs % MINUTE_MS !== 0) {
    return false;
  }

  const minutes = intervalMs / MINUTE_MS;
  if (minutes < 60) {
    return CRON_MINUTE_STEPS.includes(minutes);
  }

  if (intervalMs % HOUR_MS !== 0) {
    return false;
  }

  const hours = intervalMs / HOUR_MS;
  return CRON_HOUR_STEPS.includes(hours);
}

function parseCronValueList(field: string): number[] | null {
  if (!/^\d+(,\d+)*$/.test(field)) {
    return null;
  }
  return field
    .split(',')
    .map(Number)
    .sort((left, right) => left - right);
}

/**
 * The gap between consecutive values when they evenly cover the span (e.g.
 * [10,25,40,55] covers 60 with gap 15). A single value covers the whole span.
 */
function uniformGap(values: number[], span: number): number | null {
  const gap = span / values.length;
  const [first, ...rest] = values;
  if (first === undefined || !Number.isInteger(gap) || first >= gap) {
    return null;
  }
  let previous = first;
  for (const value of rest) {
    if (value - previous !== gap) {
      return null;
    }
    previous = value;
  }
  return gap;
}

export function cronExpressionToIntervalMs(expression: string): number | null {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5 || fields.slice(2).some((field) => field !== '*')) {
    return null;
  }
  const [minuteField, hourField] = fields;
  if (minuteField === undefined || hourField === undefined) return null;

  if (hourField === '*') {
    if (minuteField === '*') {
      return MINUTE_MS;
    }
    const minuteStep = /^\*\/(\d+)$/.exec(minuteField);
    if (minuteStep) {
      const intervalMs = Number(minuteStep[1]) * MINUTE_MS;
      return isCronRepresentableIntervalMs(intervalMs) ? intervalMs : null;
    }
    const minuteValues = parseCronValueList(minuteField);
    if (!minuteValues) {
      return null;
    }
    const gap = uniformGap(minuteValues, 60);
    return gap === null ? null : gap * MINUTE_MS;
  }

  // Hour-based cadences require a single anchored minute.
  const minuteValues = parseCronValueList(minuteField);
  if (!minuteValues || minuteValues.length !== 1) {
    return null;
  }

  const hourStep = /^\*\/(\d+)$/.exec(hourField);
  if (hourStep) {
    const intervalMs = Number(hourStep[1]) * HOUR_MS;
    return isCronRepresentableIntervalMs(intervalMs) ? intervalMs : null;
  }
  const hourValues = parseCronValueList(hourField);
  if (!hourValues) {
    return null;
  }
  const gap = uniformGap(hourValues, 24);
  return gap === null ? null : gap * HOUR_MS;
}

/**
 * Returns whether a cron expression is a pure relative step cadence.
 *
 * Use before re-anchoring model-provided cron syntax to loop creation.
 */
export function isRelativeCronStepExpression(expression: string): boolean {
  const normalized = expression.trim().replace(/\s+/g, ' ');
  return (
    normalized === '* * * * *' ||
    /^\*\/\d+ \* \* \* \*$/.test(normalized) ||
    /^0 \*\/\d+ \* \* \*$/.test(normalized)
  );
}

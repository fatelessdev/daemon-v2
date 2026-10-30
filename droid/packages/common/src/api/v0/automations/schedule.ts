import { CRON_DAY_OF_WEEK_ALIASES, CRON_MONTH_ALIASES } from './constants';

import type { CronParts } from './types';

const DEFAULT_NATURAL_SCHEDULE_HOUR = 9;
const DEFAULT_NATURAL_SCHEDULE_MINUTE = 0;

const DAY_OF_WEEK_ALIASES = new Map<string, number>([
  ['sun', 0],
  ['sunday', 0],
  ['sundays', 0],
  ['mon', 1],
  ['monday', 1],
  ['mondays', 1],
  ['tue', 2],
  ['tues', 2],
  ['tuesday', 2],
  ['tuesdays', 2],
  ['wed', 3],
  ['weds', 3],
  ['wednesday', 3],
  ['wednesdays', 3],
  ['thu', 4],
  ['thur', 4],
  ['thurs', 4],
  ['thursday', 4],
  ['thursdays', 4],
  ['fri', 5],
  ['friday', 5],
  ['fridays', 5],
  ['sat', 6],
  ['saturday', 6],
  ['saturdays', 6],
]);

const TIME_ZONE_OFFSETS_MINUTES = new Map<string, number>([
  ['utc', 0],
  ['gmt', 0],
  ['pst', -8 * 60],
  ['pacific standard time', -8 * 60],
  ['pdt', -7 * 60],
  ['pacific daylight time', -7 * 60],
  ['mst', -7 * 60],
  ['mountain standard time', -7 * 60],
  ['mdt', -6 * 60],
  ['mountain daylight time', -6 * 60],
  ['cst', -6 * 60],
  ['central standard time', -6 * 60],
  ['cdt', -5 * 60],
  ['central daylight time', -5 * 60],
  ['est', -5 * 60],
  ['eastern standard time', -5 * 60],
  ['edt', -4 * 60],
  ['eastern daylight time', -4 * 60],
]);

// Generic US timezone abbreviations (e.g. "PT") follow daylight saving, so we
// resolve their offset against the matching IANA zone at parse time rather than
// hard-coding a single standard/daylight offset.
const GENERIC_TIME_ZONE_IANA = new Map<string, string>([
  ['pt', 'America/Los_Angeles'],
  ['pacific time', 'America/Los_Angeles'],
  ['mt', 'America/Denver'],
  ['mountain time', 'America/Denver'],
  ['ct', 'America/Chicago'],
  ['central time', 'America/Chicago'],
  ['et', 'America/New_York'],
  ['eastern time', 'America/New_York'],
]);

function getIanaTimeZoneOffsetMinutes(timeZone: string, date: Date): number {
  const utcDate = new Date(date.toLocaleString('en-US', { timeZone: 'UTC' }));
  const zonedDate = new Date(date.toLocaleString('en-US', { timeZone }));
  return Math.round((zonedDate.getTime() - utcDate.getTime()) / 60000);
}

function resolveTimeZoneOffsetMinutes(name: string): number | null {
  const staticOffset = TIME_ZONE_OFFSETS_MINUTES.get(name);
  if (staticOffset !== undefined) {
    return staticOffset;
  }

  const ianaZone = GENERIC_TIME_ZONE_IANA.get(name);
  if (ianaZone !== undefined) {
    return getIanaTimeZoneOffsetMinutes(ianaZone, new Date());
  }

  return null;
}

const TIME_ZONE_NAMES_BY_LENGTH_DESC = [
  ...TIME_ZONE_OFFSETS_MINUTES.keys(),
  ...GENERIC_TIME_ZONE_IANA.keys(),
].sort((a, b) => b.length - a.length);

// eslint-disable-next-line no-restricted-syntax -- co-located with cron schema validation in @factory/common
export function parseCronParts(expression: string): CronParts | null {
  const [minute, hour, dayOfMonth, month, dayOfWeek, ...extraParts] = expression
    .trim()
    .split(/\s+/);
  if (
    extraParts.length !== 0 ||
    minute === undefined ||
    hour === undefined ||
    dayOfMonth === undefined ||
    month === undefined ||
    dayOfWeek === undefined
  ) {
    return null;
  }

  return { minute, hour, dayOfMonth, month, dayOfWeek };
}

function normalizeNaturalScheduleText(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[.,]/g, ' ')
    .replace(/\band\b/g, ' ')
    .replace(/\s+/g, ' ');
}

/**
 * Matches a single time of day, either "at"-prefixed with an optional
 * meridiem ("at 9", "at 9:30pm") or bare with a required meridiem ("9am").
 * Global so every time in phrases like "at 9am and 1pm" is collected.
 */
const SCHEDULE_TIME_PATTERN =
  /\bat\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b|\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/g;

const DAY_NAME_PATTERN = Array.from(DAY_OF_WEEK_ALIASES.keys())
  .sort((a, b) => b.length - a.length)
  .join('|');

const DAY_OF_WEEK_SCOPE_PATTERN = new RegExp(
  `\\b(?:on\\s+)?(?:weekdays?|business days?|weekends?|(?:${DAY_NAME_PATTERN}))\\b`,
  'g'
);

function positiveModulo(value: number, divisor: number): number {
  return ((value % divisor) + divisor) % divisor;
}

function parseTimeZone(input: string): {
  offsetMinutes: number;
  text: string;
} {
  for (const name of TIME_ZONE_NAMES_BY_LENGTH_DESC) {
    const regex = new RegExp(`\\b${name}\\b`, 'g');
    if (!regex.test(input)) {
      continue;
    }

    const offsetMinutes = resolveTimeZoneOffsetMinutes(name);
    if (offsetMinutes === null) {
      continue;
    }

    return {
      offsetMinutes,
      text: input.replace(regex, ' ').replace(/\s+/g, ' ').trim(),
    };
  }

  return { offsetMinutes: 0, text: input };
}

function toUtcTime(
  time: { hour: number; minute: number },
  offsetMinutes: number
): { hour: number; minute: number; dayShift: number } {
  const utcMinutes = time.hour * 60 + time.minute - offsetMinutes;
  const normalizedMinutes = positiveModulo(utcMinutes, 24 * 60);
  return {
    hour: Math.floor(normalizedMinutes / 60),
    minute: normalizedMinutes % 60,
    dayShift: Math.floor(utcMinutes / (24 * 60)),
  };
}

function formatDayOfWeekList(days: number[]): string {
  const normalizedDays = Array.from(
    new Set(days.map((day) => positiveModulo(day, 7)))
  ).sort((a, b) => a - b);

  if (normalizedDays.length === 7) return '*';
  if (normalizedDays.join(',') === '1,2,3,4,5') return '1-5';
  return normalizedDays.join(',');
}

function shiftDayOfWeekList(days: number[], dayShift: number): string {
  return formatDayOfWeekList(days.map((day) => day + dayShift));
}

/**
 * Every time of day mentioned in the input ("at 9am and 1pm" parses to both
 * 9:00 and 13:00), sorted and deduped. Returns null when a mentioned time is
 * invalid ("at 25:00", "13pm") so the whole schedule is rejected rather than
 * silently misparsed; an empty array means no time was mentioned at all.
 */
function parseScheduleTimes(
  input: string
): { hour: number; minute: number }[] | null {
  const times: { hour: number; minute: number }[] = [];

  for (const match of input.matchAll(SCHEDULE_TIME_PATTERN)) {
    let hour = Number(match[1] ?? match[4]);
    const minute = Number(match[2] ?? match[5] ?? '0');
    const meridiem = match[3] ?? match[6];

    if (
      !Number.isInteger(hour) ||
      !Number.isInteger(minute) ||
      minute < 0 ||
      minute > 59
    ) {
      return null;
    }

    if (meridiem) {
      if (hour < 1 || hour > 12) {
        return null;
      }
      if (meridiem === 'am') {
        hour = hour === 12 ? 0 : hour;
      } else {
        hour = hour === 12 ? 12 : hour + 12;
      }
    } else if (hour < 0 || hour > 23) {
      return null;
    }

    times.push({ hour, minute });
  }

  if (/\bnoon\b/.test(input)) {
    times.push({ hour: 12, minute: 0 });
  }

  if (/\bmidnight\b/.test(input)) {
    times.push({ hour: 0, minute: 0 });
  }

  const uniqueTimes = new Map<number, { hour: number; minute: number }>();
  for (const time of times) {
    uniqueTimes.set(time.hour * 60 + time.minute, time);
  }

  return Array.from(uniqueTimes.values()).sort(
    (a, b) => a.hour * 60 + a.minute - (b.hour * 60 + b.minute)
  );
}

/**
 * Cron minute/hour fields for a set of times of day. A single cron expression
 * can only run the cross product of its minute and hour lists, so times like
 * "9:30 and 1:45" (whose pairs are not the full 9:30/9:45/1:30/1:45 product)
 * are rejected rather than silently scheduling extra runs.
 */
function formatCronTimeFields(
  times: { hour: number; minute: number }[]
): { minute: string; hour: string } | null {
  const minutes = Array.from(new Set(times.map((time) => time.minute))).sort(
    (a, b) => a - b
  );
  const hours = Array.from(new Set(times.map((time) => time.hour))).sort(
    (a, b) => a - b
  );

  if (minutes.length * hours.length !== times.length) {
    return null;
  }

  return { minute: minutes.join(','), hour: hours.join(',') };
}

function hasExplicitScheduleTime(input: string): boolean {
  return (
    /\bat\s+\d{1,2}(?::\d{1,2})?\s*(?:am|pm)?\b/.test(input) ||
    /\b\d{1,2}(?::\d{1,2})?\s*(?:am|pm)\b/.test(input) ||
    /\b(?:noon|midnight)\b/.test(input)
  );
}

function parseDayOfWeekList(input: string): number[] {
  const days = new Set<number>();
  for (const token of input.split(/\s+/)) {
    const day = DAY_OF_WEEK_ALIASES.get(token);
    if (day !== undefined) {
      days.add(day);
    }
  }
  return Array.from(days).sort((a, b) => a - b);
}

/**
 * Day-of-week restriction on an interval schedule ("every 15min on weekdays"),
 * plus the input with that restriction removed so the interval phrase can be
 * matched on its own. Days are null when the schedule is not day-scoped.
 */
function extractDayOfWeekScope(input: string): {
  days: number[] | null;
  rest: string;
} {
  let days: number[] | null = null;
  if (/\b(?:weekdays?|business days?)\b/.test(input)) {
    days = [1, 2, 3, 4, 5];
  } else if (/\bweekends?\b/.test(input)) {
    days = [0, 6];
  } else {
    const listedDays = parseDayOfWeekList(input);
    if (listedDays.length > 0) {
      days = listedDays;
    }
  }

  if (!days) {
    return { days: null, rest: input };
  }

  return {
    days,
    rest: input
      .replace(DAY_OF_WEEK_SCOPE_PATTERN, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  };
}

function stripTimePhrase(input: string): string {
  return input
    .replace(/\bat\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?\b/g, ' ')
    .replace(/\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/g, ' ')
    .replace(/\b(?:noon|midnight)\b/g, ' ')
    .replace(/\s+/g, ' ');
}

function parseMonthDay(input: string): number | null {
  const withoutTime = stripTimePhrase(input);
  const match =
    /\b(?:on\s+)?(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)\b/.exec(withoutTime) ??
    /\b(?:on\s+)?(?:the\s+)?day\s+(\d{1,2})\b/.exec(withoutTime);
  if (!match) {
    return 1;
  }

  const day = Number(match[1]);
  return Number.isInteger(day) && day >= 1 && day <= 31 ? day : null;
}

const WINDOW_TIME_PATTERN = String.raw`\d{1,2}(?::\d{2})? ?(?:am|pm)|noon|midnight`;

/**
 * An interval confined to a window of hours, as the normalized text reads
 * once "and" is dropped: "every 30 minutes between 9am 5pm", "every 5 hours
 * from 8am to 6pm". Like a cron hour range, the window includes its last
 * hour, so "every 30 minutes between 9am and 5pm" also runs at 5:30pm.
 */
const INTERVAL_WINDOW_PATTERN = new RegExp(
  String.raw`^(every minute|every (\d+) ?(?:minutes?|mins?)|hourly|every hour|every (\d+) ?hours?) (?:between|from) (${WINDOW_TIME_PATTERN}) (?:to )?(${WINDOW_TIME_PATTERN})$`
);

/** Cron hour field for `hours`, writing runs of three or more as ranges. */
function formatCronHourField(hours: number[]): string {
  const sorted = Array.from(new Set(hours)).sort((a, b) => a - b);
  const parts: string[] = [];
  let runStart = 0;
  for (let i = 1; i <= sorted.length; i++) {
    const previous = sorted[i - 1];
    if (previous !== undefined && sorted[i] === previous + 1) {
      continue;
    }
    const run = sorted.slice(runStart, i);
    parts.push(
      run.length >= 3 ? `${run[0]}-${run[run.length - 1]}` : run.join(',')
    );
    runStart = i;
  }
  return parts.join(',');
}

/**
 * Cron for an {@link INTERVAL_WINDOW_PATTERN} schedule, converted to UTC.
 * Undefined when the text is not a windowed interval. Null when it is one no
 * single cron expression can express, so it is rejected instead of falling
 * through and being read as a list of its two end times.
 */
function parseIntervalWindowSchedule(
  intervalText: string,
  offsetMinutes: number,
  scopeDays: number[] | null
): string | null | undefined {
  const match = INTERVAL_WINDOW_PATTERN.exec(intervalText);
  if (!match) {
    return undefined;
  }

  const startText = match[4];
  const endText = match[5];
  if (startText === undefined || endText === undefined) {
    return null;
  }
  const start = parseScheduleTimes(startText)?.[0];
  const end = parseScheduleTimes(endText)?.[0];
  // Cron hour ranges cannot start or stop mid-hour, and an overnight window
  // would need a second range on the next day.
  if (!start || !end || start.minute !== end.minute || start.hour >= end.hour) {
    return null;
  }

  // Groups 2 and 3 hold the step of a minute or hour cadence; neither is set
  // for "every minute", "hourly", or "every hour".
  const isMinuteCadence = match[1] === 'every minute' || match[2] !== undefined;
  const step = Number(match[2] ?? match[3] ?? 1);
  if (
    !Number.isInteger(step) ||
    step < 1 ||
    step > (isMinuteCadence ? 59 : 23)
  ) {
    return null;
  }
  // Minute cadences restart at :00 every hour, so the window must too.
  if (isMinuteCadence && start.minute !== 0) {
    return null;
  }

  const utcTimes: { hour: number; minute: number; dayShift: number }[] = [];
  const hourStep = isMinuteCadence ? 1 : step;
  for (let hour = start.hour; hour <= end.hour; hour += hourStep) {
    utcTimes.push(toUtcTime({ hour, minute: start.minute }, offsetMinutes));
  }

  let dayOfWeek = '*';
  if (scopeDays) {
    const dayShift = utcTimes[0]?.dayShift ?? 0;
    if (utcTimes.some((time) => time.dayShift !== dayShift)) {
      return null;
    }
    dayOfWeek = shiftDayOfWeekList(scopeDays, dayShift);
  }

  const minuteField = isMinuteCadence
    ? step === 1
      ? '*'
      : `*/${step}`
    : String(utcTimes[0]?.minute ?? start.minute);
  const hourField = formatCronHourField(utcTimes.map((time) => time.hour));
  return `${minuteField} ${hourField} * * ${dayOfWeek}`;
}

function parseNaturalLanguageSchedule(input: string): string | null {
  const normalized = normalizeNaturalScheduleText(input);
  if (!normalized) {
    return null;
  }
  const { offsetMinutes, text: scheduleText } = parseTimeZone(normalized);

  // Interval schedules carry no timezone conversion, so a day restriction
  // ("every 15min on weekdays") maps straight onto the day-of-week field.
  const { days: scopeDays, rest: intervalText } =
    extractDayOfWeekScope(scheduleText);
  const scopeDayOfWeek = scopeDays ? formatDayOfWeekList(scopeDays) : '*';

  if (/^every minute$/.test(intervalText)) {
    return `* * * * ${scopeDayOfWeek}`;
  }

  const everyMinutes = /^every\s+(\d+)\s*(?:minutes?|mins?)$/.exec(
    intervalText
  );
  if (everyMinutes) {
    const minutes = Number(everyMinutes[1]);
    return Number.isInteger(minutes) && minutes >= 1 && minutes <= 59
      ? `*/${minutes} * * * ${scopeDayOfWeek}`
      : null;
  }

  if (/^(?:hourly|every hour)$/.test(intervalText)) {
    return `0 * * * ${scopeDayOfWeek}`;
  }

  const everyHours = /^every\s+(\d+)\s*hours?$/.exec(intervalText);
  if (everyHours) {
    const hours = Number(everyHours[1]);
    return Number.isInteger(hours) && hours >= 1 && hours <= 23
      ? `0 */${hours} * * ${scopeDayOfWeek}`
      : null;
  }

  const windowSchedule = parseIntervalWindowSchedule(
    intervalText,
    offsetMinutes,
    scopeDays
  );
  if (windowSchedule !== undefined) {
    return windowSchedule;
  }

  const parsedTimes = parseScheduleTimes(scheduleText);
  if (parsedTimes === null) {
    return null;
  }
  if (parsedTimes.length === 0 && hasExplicitScheduleTime(scheduleText)) {
    return null;
  }

  const utcTimes = (
    parsedTimes.length > 0
      ? parsedTimes
      : [
          {
            hour: DEFAULT_NATURAL_SCHEDULE_HOUR,
            minute: DEFAULT_NATURAL_SCHEDULE_MINUTE,
          },
        ]
  ).map((time) => toUtcTime(time, offsetMinutes));

  const cronTimeFields = formatCronTimeFields(utcTimes);
  if (!cronTimeFields) {
    return null;
  }
  const cronTime = `${cronTimeFields.minute} ${cronTimeFields.hour}`;

  // Day-scoped recurrences below shift their day list when the UTC time falls
  // on a different day. One cron expression cannot shift each listed time by
  // a different amount, so mixed shifts are rejected.
  const firstDayShift = utcTimes[0]?.dayShift ?? 0;
  const uniformDayShift = utcTimes.every(
    (time) => time.dayShift === firstDayShift
  )
    ? firstDayShift
    : null;

  if (/\b(?:monthly|every month|each month)\b/.test(scheduleText)) {
    const monthDay = parseMonthDay(scheduleText);
    if (!monthDay || uniformDayShift === null) {
      return null;
    }
    const shiftedMonthDay = monthDay + uniformDayShift;
    return shiftedMonthDay >= 1 && shiftedMonthDay <= 31
      ? `${cronTime} ${shiftedMonthDay} * *`
      : null;
  }

  if (/\b(?:weekdays?|business days?)\b/.test(scheduleText)) {
    if (uniformDayShift === null) {
      return null;
    }
    return `${cronTime} * * ${shiftDayOfWeekList([1, 2, 3, 4, 5], uniformDayShift)}`;
  }

  if (/\bweekends?\b/.test(scheduleText)) {
    if (uniformDayShift === null) {
      return null;
    }
    return `${cronTime} * * ${shiftDayOfWeekList([0, 6], uniformDayShift)}`;
  }

  const daysOfWeek = parseDayOfWeekList(scheduleText);
  if (daysOfWeek.length > 0) {
    if (uniformDayShift === null) {
      return null;
    }
    return `${cronTime} * * ${shiftDayOfWeekList(daysOfWeek, uniformDayShift)}`;
  }

  if (/\b(?:weekly|every week|each week)\b/.test(scheduleText)) {
    if (uniformDayShift === null) {
      return null;
    }
    return `${cronTime} * * ${shiftDayOfWeekList([1], uniformDayShift)}`;
  }

  if (
    /\b(?:daily|every day|each day)\b/.test(scheduleText) ||
    parsedTimes.length > 0
  ) {
    // Day shifts are irrelevant here: a daily schedule covers every UTC day.
    return `${cronTime} * * *`;
  }

  return null;
}

function resolveCronToken(
  token: string | undefined,
  aliases?: Record<string, number>
): number {
  if (token === undefined) {
    return Number.NaN;
  }
  const direct = parseInt(token, 10);
  if (!Number.isNaN(direct)) {
    return direct;
  }
  if (aliases) {
    const alias = aliases[token.toUpperCase()];
    if (alias !== undefined) {
      return alias;
    }
  }
  return Number.NaN;
}

function isValidCronFieldToken(
  field: string,
  min: number,
  max: number,
  aliases?: Record<string, number>
): boolean {
  if (field === '*') {
    return true;
  }

  if (field.includes('/')) {
    const [range, step] = field.split('/');
    const stepNum = parseInt(step ?? '', 10);
    if (Number.isNaN(stepNum) || stepNum <= 0) {
      return false;
    }
    return (
      range !== undefined && isValidCronFieldToken(range, min, max, aliases)
    );
  }

  if (field.includes('-')) {
    const [start, end] = field.split('-');
    const startNum = resolveCronToken(start, aliases);
    const endNum = resolveCronToken(end, aliases);
    if (Number.isNaN(startNum) || Number.isNaN(endNum)) {
      return false;
    }
    return (
      startNum >= min &&
      startNum <= max &&
      endNum >= min &&
      endNum <= max &&
      startNum <= endNum
    );
  }

  if (field.includes(',')) {
    return field
      .split(',')
      .every((part) => isValidCronFieldToken(part, min, max, aliases));
  }

  const num = resolveCronToken(field, aliases);
  if (!Number.isNaN(num)) {
    return num >= min && num <= max;
  }

  return false;
}

// eslint-disable-next-line no-restricted-syntax -- co-located with cron schema validation in @factory/common
export function parseField(
  field: string,
  min: number,
  max: number,
  aliases?: Record<string, number>
): number[] {
  if (field === '*') {
    return Array.from({ length: max - min + 1 }, (_, i) => i + min);
  }

  const values = new Set<number>();
  for (const part of field.split(',')) {
    if (part.includes('/')) {
      const [range, step] = part.split('/');
      const stepNum = parseInt(step ?? '', 10);
      if (range === undefined || Number.isNaN(stepNum) || stepNum <= 0) {
        continue;
      }

      const rangeStart =
        range === '*' ? min : resolveCronToken(range.split('-')[0], aliases);
      const rangeEnd =
        range === '*'
          ? max
          : resolveCronToken(range.split('-')[1] ?? String(max), aliases);
      if (Number.isNaN(rangeStart) || Number.isNaN(rangeEnd)) {
        continue;
      }

      for (let i = rangeStart; i <= rangeEnd; i += stepNum) {
        if (i >= min && i <= max) values.add(i);
      }
    } else if (part.includes('-')) {
      const [start, end] = part.split('-');
      const startNum = resolveCronToken(start, aliases);
      const endNum = resolveCronToken(end, aliases);
      if (Number.isNaN(startNum) || Number.isNaN(endNum)) {
        continue;
      }
      for (let i = startNum; i <= endNum; i++) {
        if (i >= min && i <= max) values.add(i);
      }
    } else {
      const num = resolveCronToken(part, aliases);
      if (!Number.isNaN(num) && num >= min && num <= max) {
        values.add(num);
      }
    }
  }

  return Array.from(values).sort((a, b) => a - b);
}

function fieldHasCronAliases(
  field: string,
  aliases: Record<string, number>
): boolean {
  const tokens = field.toUpperCase().split(/[,\-/]/);
  return tokens.some((token) => aliases[token] !== undefined);
}

function normalizeCronDayOfWeekField(field: string): string {
  if (
    field === '*' ||
    (!field.includes('7') &&
      !fieldHasCronAliases(field, CRON_DAY_OF_WEEK_ALIASES))
  ) {
    return field;
  }

  const days = parseField(field, 0, 7, CRON_DAY_OF_WEEK_ALIASES);
  if (days.length === 0) {
    return field;
  }

  const normalizedDays = Array.from(
    new Set(days.map((day) => (day === 7 ? 0 : day)))
  ).sort((a, b) => a - b);

  return normalizedDays.length === 7 ? '*' : normalizedDays.join(',');
}

function normalizeCronMonthField(field: string): string {
  if (field === '*' || !fieldHasCronAliases(field, CRON_MONTH_ALIASES)) {
    return field;
  }

  const months = parseField(field, 1, 12, CRON_MONTH_ALIASES);
  if (months.length === 0) {
    return field;
  }

  return months.length === 12 ? '*' : months.join(',');
}

function normalizeCronExpression(expression: string): string {
  const parts = parseCronParts(expression);
  if (!parts) {
    return expression;
  }

  return [
    parts.minute,
    parts.hour,
    parts.dayOfMonth,
    normalizeCronMonthField(parts.month),
    normalizeCronDayOfWeekField(parts.dayOfWeek),
  ].join(' ');
}

// eslint-disable-next-line no-restricted-syntax -- co-located with cron schema validation in @factory/common
export function isValidCronExpression(expression: string): boolean {
  const parts = parseCronParts(expression);
  if (!parts) {
    return false;
  }

  return (
    isValidCronFieldToken(parts.minute, 0, 59) &&
    isValidCronFieldToken(parts.hour, 0, 23) &&
    isValidCronFieldToken(parts.dayOfMonth, 1, 31) &&
    isValidCronFieldToken(parts.month, 1, 12, CRON_MONTH_ALIASES) &&
    isValidCronFieldToken(parts.dayOfWeek, 0, 7, CRON_DAY_OF_WEEK_ALIASES)
  );
}

function normalizeAutomationScheduleInput(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) {
    return null;
  }
  if (isValidCronExpression(trimmed)) {
    return normalizeCronExpression(trimmed);
  }
  return parseNaturalLanguageSchedule(trimmed);
}

function isValidAutomationScheduleInput(input: string): boolean {
  return normalizeAutomationScheduleInput(input) !== null;
}

export { isValidAutomationScheduleInput, normalizeAutomationScheduleInput };

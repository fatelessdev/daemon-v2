import { AutomationScheduleCadence } from '../../../automations/enums';
import { CRON_FIELD_BOUNDS } from './constants';

import type {
  CronDayOfWeek,
  CronDays,
  CronFieldBounds,
  CronParts,
  FixedTimeSchedule,
  ScheduleTime,
} from './types';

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

type ScheduleTimeZone = {
  /** The abbreviation: shown back to the user ("JST") and matched as typed. */
  label: string;
  /** Written-out names that also mean this zone ("japan time"). */
  names?: string[];
} & ({ offsetMinutes: number } | { ianaZone: string });

// Standard and daylight abbreviations ("PST", "CEST") are fixed offsets as
// written. Generic names ("PT", "Australian Eastern Time") follow daylight
// saving, so their offset is resolved against the IANA zone at parse time.
const SCHEDULE_TIME_ZONES: ScheduleTimeZone[] = [
  { label: 'UTC', offsetMinutes: 0 },
  { label: 'GMT', offsetMinutes: 0 },
  { label: 'PST', names: ['pacific standard time'], offsetMinutes: -8 * 60 },
  { label: 'PDT', names: ['pacific daylight time'], offsetMinutes: -7 * 60 },
  { label: 'MST', names: ['mountain standard time'], offsetMinutes: -7 * 60 },
  { label: 'MDT', names: ['mountain daylight time'], offsetMinutes: -6 * 60 },
  { label: 'CST', names: ['central standard time'], offsetMinutes: -6 * 60 },
  { label: 'CDT', names: ['central daylight time'], offsetMinutes: -5 * 60 },
  { label: 'EST', names: ['eastern standard time'], offsetMinutes: -5 * 60 },
  { label: 'EDT', names: ['eastern daylight time'], offsetMinutes: -4 * 60 },
  { label: 'PT', names: ['pacific time'], ianaZone: 'America/Los_Angeles' },
  { label: 'MT', names: ['mountain time'], ianaZone: 'America/Denver' },
  { label: 'CT', names: ['central time'], ianaZone: 'America/Chicago' },
  { label: 'ET', names: ['eastern time'], ianaZone: 'America/New_York' },
  { label: 'BST', names: ['british summer time'], offsetMinutes: 60 },
  { label: 'CET', names: ['central european time'], offsetMinutes: 60 },
  {
    label: 'CEST',
    names: ['central european summer time'],
    offsetMinutes: 2 * 60,
  },
  { label: 'EET', names: ['eastern european time'], offsetMinutes: 2 * 60 },
  {
    label: 'EEST',
    names: ['eastern european summer time'],
    offsetMinutes: 3 * 60,
  },
  { label: 'IST', names: ['india standard time'], offsetMinutes: 5 * 60 + 30 },
  { label: 'SGT', names: ['singapore time'], offsetMinutes: 8 * 60 },
  { label: 'HKT', names: ['hong kong time'], offsetMinutes: 8 * 60 },
  {
    label: 'JST',
    names: ['japan standard time', 'japan time'],
    offsetMinutes: 9 * 60,
  },
  {
    label: 'KST',
    names: ['korea standard time', 'korea time'],
    offsetMinutes: 9 * 60,
  },
  {
    label: 'AWST',
    names: ['australian western standard time', 'australian western time'],
    offsetMinutes: 8 * 60,
  },
  {
    label: 'ACST',
    names: ['australian central standard time'],
    offsetMinutes: 9 * 60 + 30,
  },
  {
    label: 'ACDT',
    names: ['australian central daylight time'],
    offsetMinutes: 10 * 60 + 30,
  },
  {
    label: 'ACT',
    names: ['australian central time'],
    ianaZone: 'Australia/Adelaide',
  },
  {
    label: 'AEST',
    names: ['australian eastern standard time'],
    offsetMinutes: 10 * 60,
  },
  {
    label: 'AEDT',
    names: ['australian eastern daylight time'],
    offsetMinutes: 11 * 60,
  },
  {
    label: 'AET',
    names: ['australian eastern time'],
    ianaZone: 'Australia/Sydney',
  },
  {
    label: 'NZST',
    names: ['new zealand standard time'],
    offsetMinutes: 12 * 60,
  },
  {
    label: 'NZDT',
    names: ['new zealand daylight time'],
    offsetMinutes: 13 * 60,
  },
];

// Longest name first, so "australian eastern standard time" wins over the
// "eastern standard time" it contains.
const SCHEDULE_TIME_ZONE_NAMES = SCHEDULE_TIME_ZONES.flatMap((zone) =>
  [zone.label.toLowerCase(), ...(zone.names ?? [])].map(
    (name) => [name, zone] as const
  )
).sort(([a], [b]) => b.length - a.length);

/** An IANA zone id as it reads in normalized text ("asia/tokyo"). */
const IANA_TIME_ZONE_PATTERN = /\b[a-z]+(?:\/[a-z0-9_+-]+)+/;

/** An offset from UTC written out: "utc+9", "gmt-05:00", "utc +5:30". */
const UTC_OFFSET_PATTERN = /\b(utc|gmt)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?\b/;

/**
 * A zone-like word where a zone is written: right after a time of day ("9am
 * awst", "at 9 pht", "noon akst") or closing the input. Nearly every zone
 * abbreviation ends in T; "msk" and "wib" are the rare exceptions.
 */
const TIME_ZONE_WORD_PATTERN =
  /(?:\b\d{1,2}(?::\d{2})?\s*(?:am|pm)?|\b(?:noon|midnight))\s+([a-z]{2,4}t)\b|\b([a-z]{2,4}t)$/g;

/** A "<place> time" phrase the table does not know ("tokyo time"). */
const TIME_ZONE_PHRASE_PATTERN =
  /\b[a-z]+ (?:standard |daylight |summer )?time\b/;

/** A signed number on its own ("+9", "-05:00") is an offset nothing consumed. */
const BARE_OFFSET_PATTERN = /(?:^|\s)[+-]\d/;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getIanaTimeZoneOffsetMinutes(timeZone: string, date: Date): number {
  const utcDate = new Date(date.toLocaleString('en-US', { timeZone: 'UTC' }));
  const zonedDate = new Date(date.toLocaleString('en-US', { timeZone }));
  return Math.round((zonedDate.getTime() - utcDate.getTime()) / 60000);
}

/** Canonical id for an IANA zone name in any case, or undefined if unknown. */
function resolveIanaTimeZone(name: string): string | undefined {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: name,
    }).resolvedOptions().timeZone;
  } catch (error) {
    // Intl signals an unknown zone id only by throwing RangeError.
    if (error instanceof RangeError) {
      return undefined;
    }
    throw error;
  }
}

type MatchedScheduleTimeZone = {
  /** The zone as written in the normalized input ("japan time", "utc+9"). */
  name: string;
  /** How the zone is shown back to the user ("JST", "UTC+9", "Asia/Tokyo"). */
  label: string;
  offsetMinutes: number;
};

/** Whether `char` may end a word, after `previous` ("9:" keeps its ":"). */
function isWordEnd(
  char: string | undefined,
  previous: string | undefined
): boolean {
  return char === ':'
    ? previous !== undefined && /\d/.test(previous)
    : char !== undefined && /[\p{L}\d\-\u2013\u2014~]/u.test(char);
}

/**
 * `token` without the punctuation around it ("(week)" is "week"), or itself
 * when it is only punctuation. Kept in place: a {@link RANGE_CONNECTOR}, so
 * the phrase parser sees every range asked for; a leading "+", the sign of an
 * offset ("utc +9"); and a ":" after a digit, an unfinished clock ("at 9:")
 * to be rejected as one.
 */
function stripWordPunctuation(token: string): string {
  const chars = Array.from(token.replace(/^[^\p{L}\d+\-\u2013\u2014~]+/u, ''));
  // Scanned back from the end rather than matched by an unanchored trailing
  // pattern, which retries a punctuation run from each of its positions and
  // takes time quadratic in its length.
  let end = chars.length;
  while (end > 0 && !isWordEnd(chars[end - 1], chars[end - 2])) {
    end -= 1;
  }
  return chars.slice(0, end).join('') || token;
}

/**
 * `input` lower-cased and trimmed, with "," read as "and" (a list
 * separator), "." turned into a space, and each word stripped of its
 * punctuation. The phrase helpers below read text in this form only; pass
 * raw input through it first.
 */
function normalizeNaturalScheduleText(input: string): string {
  return (
    input
      .toLowerCase()
      // A "." between digits is clock-internal ("9.30pm"), not punctuation.
      .replace(/,/g, ' and ')
      .replace(/(?<!\d)\.|\.(?!\d)/g, ' ')
      .trim()
      .split(/\s+/)
      .map(stripWordPunctuation)
      .join(' ')
      // "week day" and "week end" spell one word, not "every week" plus one.
      .replace(/\bweek (days?|ends?)\b/g, 'week$1')
      .replace(/\beveryday\b/g, 'every day')
  );
}

/**
 * The time zone a schedule input names ("every day at 9am JST" names JST),
 * or undefined when it names none the parser converts from. IANA ids are
 * matched first so "etc/gmt+9" is not read as the "gmt" it contains, then
 * written-out offsets ("utc+9") for the same reason, then the named zones.
 */
function findAutomationScheduleTimeZone(
  input: string
): MatchedScheduleTimeZone | undefined {
  const normalized = normalizeNaturalScheduleText(input);

  const ianaName = IANA_TIME_ZONE_PATTERN.exec(normalized)?.[0];
  const ianaZone =
    ianaName === undefined ? undefined : resolveIanaTimeZone(ianaName);
  if (ianaName !== undefined && ianaZone !== undefined) {
    return {
      name: ianaName,
      // Intl canonicalizes to legacy ids ("Asia/Calcutta" for Asia/Kolkata),
      // so the label is the id as the user typed it.
      label:
        new RegExp(escapeRegExp(ianaName), 'i').exec(input)?.[0] ?? ianaName,
      offsetMinutes: getIanaTimeZoneOffsetMinutes(ianaZone, new Date()),
    };
  }

  const offset = UTC_OFFSET_PATTERN.exec(normalized);
  const offsetHours = Number(offset?.[3]);
  const offsetMinutesPart = Number(offset?.[4] ?? '0');
  // An out-of-range offset falls through to the bare "utc"/"gmt" below and is
  // then rejected for the signed number it leaves behind.
  if (offset && offsetHours <= 14 && offsetMinutesPart <= 59) {
    const sign = offset[2] === '-' ? -1 : 1;
    const minutesLabel = offsetMinutesPart === 0 ? '' : `:${offset[4]}`;
    return {
      name: offset[0],
      label: `${(offset[1] ?? 'utc').toUpperCase()}${sign < 0 ? '-' : '+'}${offsetHours}${minutesLabel}`,
      offsetMinutes: sign * (offsetHours * 60 + offsetMinutesPart),
    };
  }

  for (const [name, zone] of SCHEDULE_TIME_ZONE_NAMES) {
    if (!new RegExp(`\\b${name}\\b`).test(normalized)) {
      continue;
    }
    return {
      name,
      label: zone.label,
      offsetMinutes:
        'offsetMinutes' in zone
          ? zone.offsetMinutes
          : getIanaTimeZoneOffsetMinutes(zone.ianaZone, new Date()),
    };
  }

  return undefined;
}

/**
 * Where a clock may not end or begin: it may not run into a digit, ":" or
 * ".", nor start right after a digit or a digit's ":" or ".". So "at 9:3pm"
 * and "at 9:pm" are not "at 9" plus a remainder, while "daily:9am" is still
 * a time.
 */
const CLOCK_END = String.raw`(?!\d|[:.])`;
const CLOCK_START = String.raw`(?<!\d|\d[:.])`;

/**
 * Matches a single complete time of day: "at"-prefixed with an optional
 * meridiem ("at 9", "at 9:30pm"), bare with a required meridiem ("9am"), or
 * named ("noon", "at midnight"). Global so every time in phrases like "at 9am
 * and 1pm" is collected.
 */
const SCHEDULE_TIME_PATTERN = new RegExp(
  String.raw`\bat\s+(\d{1,2})(?::(\d{2}))?(?:\s*(am|pm))?\b${CLOCK_END}|${CLOCK_START}\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b${CLOCK_END}|\b(?:at\s+)?(noon|midnight)\b`,
  'g'
);

/**
 * A dash (hyphen, en, em) or tilde asks for a range ("9am-5pm", "Monday -
 * Friday"), which no phrase grammar reads, so the phrase is rejected; the one
 * exception is a dash "and" follows ("9am - and 5pm"), a list separator.
 */
const RANGE_CONNECTOR = /[-\u2013\u2014~](?!\s*and\b)/;

/** Each day expression, singular or plural, with the days it names. */
const DAY_SCOPE_WORDS = new Map<string, number[]>([
  ...Array.from(DAY_OF_WEEK_ALIASES, ([name, day]): [string, number[]] => [
    name,
    [day],
  ]),
  ['weekday', [1, 2, 3, 4, 5]],
  ['business day', [1, 2, 3, 4, 5]],
  ['weekend', [0, 6]],
]);

const DAY_OF_WEEK_SCOPE_PATTERN = new RegExp(
  `\\b(?:on\\s+)?(${Array.from(DAY_SCOPE_WORDS.keys())
    .sort((a, b) => b.length - a.length)
    .join('|')})s?\\b`,
  'g'
);

function positiveModulo(value: number, divisor: number): number {
  return ((value % divisor) + divisor) % divisor;
}

function removeZoneName(text: string, name: string): string {
  return text
    .replace(new RegExp(`\\b${escapeRegExp(name)}\\b`, 'g'), ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The zone the normalized text names, and the text without it. Null when the
 * text names two different zones ("9am JST and 9am PST"), which one cron
 * expression cannot honor; repeating the same zone ("9am PST (Pacific
 * Standard Time)") is fine.
 */
function parseScheduleTimeZone(
  normalized: string
): { offsetMinutes: number; text: string } | null {
  const zone = findAutomationScheduleTimeZone(normalized);
  if (!zone) {
    return { offsetMinutes: 0, text: normalized };
  }

  let text = removeZoneName(normalized, zone.name);
  let other = findAutomationScheduleTimeZone(text);
  while (other) {
    const stripped = removeZoneName(text, other.name);
    if (other.label !== zone.label || stripped === text) {
      return null;
    }
    text = stripped;
    other = findAutomationScheduleTimeZone(text);
  }

  return { offsetMinutes: zone.offsetMinutes, text };
}

/**
 * Each part of the day a phrase may name beside its clocks ("every night at
 * 11pm", "Friday mornings"), as the local hours [from, to) it covers; night
 * wraps midnight, and "nightly" is "every night". It
 * constrains the clocks rather than naming a time, so a phrase with a clock
 * in none of its parts ("every night at 9"), a part with none of its clocks
 * ("every morning and evening at 9am"), or no clock ("every Monday morning")
 * is rejected. It is also a day mention: clocks between two of them in one
 * clause ("every morning at 9am and night") are rejected like clocks
 * between two weekdays.
 */
const NIGHT_HOURS = [18, 6] as const;
const DAY_PERIOD_HOURS = new Map<string, readonly [number, number]>([
  ['morning', [4, 12]],
  ['afternoon', [12, 18]],
  ['evening', [16, 24]],
  ['night', NIGHT_HOURS],
]);

/**
 * True when the text still names a time zone after the recognized one is
 * removed. Ignoring it would silently schedule the time in UTC.
 */
function hasUnrecognizedTimeZone(scheduleText: string): boolean {
  for (const match of scheduleText.matchAll(TIME_ZONE_WORD_PATTERN)) {
    const word = match[1] ?? match[2];
    // "9am sat" is Saturday and "11pm night" a part of the day, not zones.
    if (
      word !== undefined &&
      !DAY_OF_WEEK_ALIASES.has(word) &&
      !DAY_PERIOD_HOURS.has(word)
    ) {
      return true;
    }
  }
  return (
    IANA_TIME_ZONE_PATTERN.test(scheduleText) ||
    TIME_ZONE_PHRASE_PATTERN.test(scheduleText) ||
    BARE_OFFSET_PATTERN.test(scheduleText)
  );
}

function toUtcTime(
  time: ScheduleTime,
  offsetMinutes: number
): ScheduleTime & { dayShift: number } {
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

/** A clock's minutes past midnight, which name it. */
function minuteOfDay({ hour, minute }: ScheduleTime): number {
  return hour * 60 + minute;
}

/**
 * Every time of day the normalized `input` mentions ("at 9am and 1pm"
 * parses to both 9:00 and 13:00), sorted and deduped. Returns null when a
 * mentioned time is invalid ("at 25:00", "13pm") so the whole schedule is
 * rejected rather than silently misparsed; an empty array means no time was
 * mentioned at all.
 */
function parseScheduleTimes(input: string): ScheduleTime[] | null {
  const times: ScheduleTime[] = [];

  for (const match of input.matchAll(SCHEDULE_TIME_PATTERN)) {
    if (match[7] !== undefined) {
      times.push({ hour: match[7] === 'noon' ? 12 : 0, minute: 0 });
      continue;
    }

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

  const uniqueTimes = new Map<number, ScheduleTime>();
  for (const time of times) {
    uniqueTimes.set(minuteOfDay(time), time);
  }

  return Array.from(uniqueTimes.values()).sort(
    (a, b) => minuteOfDay(a) - minuteOfDay(b)
  );
}

/**
 * Cron minute/hour fields for a set of times of day. A single cron expression
 * can only run the cross product of its minute and hour lists, so times like
 * "9:30 and 1:45" (whose pairs are not the full 9:30/9:45/1:30/1:45 product)
 * are rejected rather than silently scheduling extra runs.
 */
function formatCronTimeFields(
  times: ScheduleTime[]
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

type DayOfWeekScope = { days: number[] | null; rest: string };

/**
 * Day-of-week restriction of the normalized `input`, as the union of every
 * day expression it names ("weekdays and Sundays" is 0-5), plus the input
 * with those expressions removed so an interval phrase can be matched on its
 * own. Days are null when the schedule is not day-scoped.
 */
function extractDayOfWeekScope(input: string): DayOfWeekScope {
  const days = Array.from(input.matchAll(DAY_OF_WEEK_SCOPE_PATTERN)).flatMap(
    (match) => DAY_SCOPE_WORDS.get(match[1] ?? '') ?? []
  );
  if (days.length === 0) {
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

/** A day of the month as an ordinal ("on the 15th", "1st"); it wins over a cardinal. */
const ORDINAL_MONTH_DAY_PATTERN =
  /\b(?:on\s+)?(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)\b/;
/** A day of the month as a cardinal ("day 15", "on day 15"). */
const CARDINAL_MONTH_DAY_PATTERN = /\b(?:on\s+)?(?:the\s+)?day\s+(\d{1,2})\b/;

/** A recurrence keyword of a fixed-time phrase, read whole: "week" alone is not one. */
const RECURRENCE_PATTERN =
  /\b(?:monthly|weekly|daily|(?:every|each) (?:month|week|day))\b/;

/**
 * Every word a fixed-time phrase reads, in order: a clock, days of the
 * week, a day of the month, a recurrence keyword, a part of the day, "every"
 * or "each", and a join ("and", "then"). A recurrence keyword is matched
 * before the "every" it may start, and a part of the day as a whole word so
 * "midnight" stays a clock.
 */
const SCHEDULE_MENTION_PATTERN = new RegExp(
  [
    `(?<clock>${SCHEDULE_TIME_PATTERN.source})`,
    `(?<weekdays>${DAY_OF_WEEK_SCOPE_PATTERN.source})`,
    `(?<monthDay>${ORDINAL_MONTH_DAY_PATTERN.source}|${CARDINAL_MONTH_DAY_PATTERN.source})`,
    `(?<recurrence>${RECURRENCE_PATTERN.source})`,
    `\\b(?:(?<period>${Array.from(DAY_PERIOD_HOURS.keys()).join('|')})s?|nightly|every|each|and|then)\\b`,
  ].join('|'),
  'g'
);

type DayPeriod = readonly [number, number];

/** A mention; a join also keeps where it sits in the text it was read from. */
type ScheduleMention =
  | { kind: 'clock' }
  | { kind: 'every' }
  | { kind: 'join'; start: number; end: number }
  | { kind: 'recurrence'; recurrence: AutomationScheduleCadence }
  | { kind: 'weekdays'; days: number[] }
  | { kind: 'monthDay'; day: number }
  | { kind: 'period'; hours: DayPeriod };

/** The mentions of the normalized `input`, in order; "nightly" is "every night". */
function readScheduleMentions(input: string): ScheduleMention[] {
  return Array.from(input.matchAll(SCHEDULE_MENTION_PATTERN)).flatMap(
    (match): ScheduleMention[] => {
      const [mention] = match;
      const groups = match.groups ?? {};
      if (groups.clock !== undefined) {
        return [{ kind: 'clock' }];
      }
      if (groups.weekdays !== undefined) {
        const days = extractDayOfWeekScope(mention).days ?? [];
        return [{ kind: 'weekdays', days }];
      }
      if (groups.monthDay !== undefined) {
        return [{ kind: 'monthDay', day: Number(/\d+/.exec(mention)?.[0]) }];
      }
      if (groups.recurrence !== undefined) {
        const recurrence = mention.includes('month')
          ? AutomationScheduleCadence.Monthly
          : mention.includes('week')
            ? AutomationScheduleCadence.Weekly
            : AutomationScheduleCadence.Daily;
        return [{ kind: 'recurrence', recurrence }];
      }
      const hours = DAY_PERIOD_HOURS.get(groups.period ?? '');
      if (hours) {
        return [{ kind: 'period', hours }];
      }
      if (mention === 'nightly') {
        return [{ kind: 'every' }, { kind: 'period', hours: NIGHT_HOURS }];
      }
      if (mention === 'every' || mention === 'each') {
        return [{ kind: 'every' }];
      }
      const start = match.index;
      return [{ kind: 'join', start, end: start + mention.length }];
    }
  );
}

/** What one clause of a fixed-time phrase names, from its mentions. */
type ScheduleClause = {
  weekdays: number[];
  monthDays: number[];
  /** The parts of the day that hold its clocks. */
  periods: DayPeriod[];
  recurrences: AutomationScheduleCadence[];
  /** "every" opens its parts of the day ("every night", "nightly"). */
  every: boolean;
};

/** The list a mention continues across a join, if any. */
function clauseList(
  mention: ScheduleMention | undefined
): 'clock' | 'day' | 'period' | undefined {
  switch (mention?.kind) {
    case 'clock':
      return 'clock';
    case 'weekdays':
    case 'monthDay':
      return 'day';
    case 'period':
      return 'period';
    default:
      return undefined;
  }
}

/**
 * The schedule one clause of a fixed-time phrase names (see
 * {@link splitScheduleClauses}), or null when its words would name more than
 * one. A clause names one list of days, one list of parts of the day, its
 * recurrence keywords, and one list of clocks, and every day takes each
 * clock its parts of the day hold. The parser therefore never decides which
 * day a part of the day or a clock belongs to; a clause that would need it
 * to is refused:
 *
 * - The clocks hold no day, part of the day or recurrence keyword between
 *   them ("9am weekly and 5pm on Friday"), and days and parts of the day sit
 *   on one side of them ("Monday at 9am and Friday").
 * - Between two of its other words, "and", "then" or a comma continues a
 *   list of days or of parts of the day; between two different lists it
 *   would start a second schedule ("Monday morning and Friday",
 *   "weekly and on Friday", "on the 15th of each month, morning"). Beside a
 *   clock or at either end of the phrase it only separates ("9am and 5pm",
 *   "every weekday, at 9am").
 * - The days are one list and so are the parts of the day: "Monday morning
 *   and evening on Friday" reads two ways.
 * - "every" before a day adds nothing ("morning every Friday"). Before the
 *   parts of the day it runs them on the days the phrase names, so it may
 *   open their list but not continue it ("evening and every night at 9pm").
 */
function readScheduleClause(
  mentions: ScheduleMention[]
): ScheduleClause | null {
  // "every" is read apart below, and a doubled join ("Monday, and Friday")
  // is one.
  const read: ScheduleMention[] = [];
  for (const mention of mentions) {
    if (
      mention.kind !== 'every' &&
      (mention.kind !== 'join' || read.at(-1)?.kind !== 'join')
    ) {
      read.push(mention);
    }
  }
  const isDayOrPeriod = ({ kind }: ScheduleMention) =>
    kind === 'weekdays' || kind === 'monthDay' || kind === 'period';
  const firstClock = read.findIndex(({ kind }) => kind === 'clock');
  const lastClock = read.findLastIndex(({ kind }) => kind === 'clock');
  if (
    firstClock !== -1 &&
    (read
      .slice(firstClock, lastClock + 1)
      .some(
        (mention) => isDayOrPeriod(mention) || mention.kind === 'recurrence'
      ) ||
      (read.slice(0, firstClock).some(isDayOrPeriod) &&
        read.slice(lastClock + 1).some(isDayOrPeriod)))
  ) {
    return null;
  }

  const isListWord = (mention: ScheduleMention | undefined) =>
    mention !== undefined &&
    mention.kind !== 'clock' &&
    mention.kind !== 'join';
  const joinsContinueLists = read.every((mention, index) => {
    const [before, after] = [read[index - 1], read[index + 1]];
    return (
      mention.kind !== 'join' ||
      !isListWord(before) ||
      !isListWord(after) ||
      (clauseList(before) !== undefined &&
        clauseList(before) === clauseList(after))
    );
  });
  const words = read.filter(({ kind }) => kind !== 'clock');
  const listsAreRuns = (['day', 'period'] as const).every((list) => {
    const first = words.findIndex((word) => clauseList(word) === list);
    const last = words.findLastIndex((word) => clauseList(word) === list);
    return (
      first === -1 ||
      words
        .slice(first, last + 1)
        .every((word) => word.kind === 'join' || clauseList(word) === list)
    );
  });
  const everyBeforePeriods = mentions.flatMap((mention, index) =>
    mention.kind === 'period' ? [mentions[index - 1]?.kind === 'every'] : []
  );
  if (
    !joinsContinueLists ||
    !listsAreRuns ||
    everyBeforePeriods.slice(1).some(Boolean)
  ) {
    return null;
  }

  return {
    weekdays: words.flatMap((word) =>
      word.kind === 'weekdays' ? word.days : []
    ),
    monthDays: words.flatMap((word) =>
      word.kind === 'monthDay' ? [word.day] : []
    ),
    periods: words.flatMap((word) =>
      word.kind === 'period' ? [word.hours] : []
    ),
    recurrences: words.flatMap((word) =>
      word.kind === 'recurrence' ? [word.recurrence] : []
    ),
    every: everyBeforePeriods[0] ?? false,
  };
}

/**
 * One clause of a fixed-time phrase: its text and the mentions read from
 * it. The mentions keep their offsets in the whole phrase, not in `text`.
 */
type ScheduleClauseText = { text: string; mentions: ScheduleMention[] };

/**
 * The clauses of a fixed-time phrase, in order. A join that continues no
 * list (of clocks, days or parts of the day) cuts the phrase where both
 * sides read as schedules of their own and a clock after the join runs the
 * side before it: each side names its own days or opens with "every", and
 * names its own clocks or parts of the day ("at 9am on Monday and at 9am on
 * Friday", "Monday morning and Friday morning at 9am", "every morning and
 * every evening at 9am and 5pm"). A side with neither may take the other
 * side's days ("on Friday afternoon at 5pm and evening at 5pm" reads as
 * Friday's evening or every evening), and so may a recurrence keyword
 * ("weekly at 9am and 5pm on Friday"), so neither starts a clause; nor does
 * a side after the last clock ("at 9am on Friday and every Monday morning"
 * runs Monday's morning at 9am). Anywhere else a join continues one clause,
 * which {@link readScheduleClause} reads or refuses.
 *
 * Beside days of the week a recurrence keyword runs on them ("daily on
 * weekdays"), which only a phrase of one clause may say: beside other
 * clauses, "every Monday night and at 11pm every day" may mean every day,
 * so a phrase whose clause would say it has no clauses.
 */
function splitScheduleClauses(
  text: string,
  mentions: ScheduleMention[]
): ScheduleClauseText[] {
  // A join may cut where it starts a run of joins (", and") between two
  // words that continue no list. Only that join is cut away, so whatever
  // else the run holds stays in a clause and is read there.
  const cuts = mentions.flatMap((mention, index) => {
    const before = mentions[index - 1];
    if (
      mention.kind !== 'join' ||
      before === undefined ||
      before.kind === 'join'
    ) {
      return [];
    }
    let next = index + 1;
    while (mentions[next]?.kind === 'join') {
      next += 1;
    }
    const after = mentions[next];
    return after !== undefined &&
      (clauseList(before) === undefined ||
        clauseList(before) !== clauseList(after))
      ? [index]
      : [];
  });

  // What each stretch between two of those joins names, and its first word.
  const bounds = [0, ...cuts, mentions.length];
  const stretches = cuts.concat(mentions.length).map((end, at) => {
    const words = mentions
      .slice(bounds[at], end)
      .filter(({ kind }) => kind !== 'join');
    return {
      kinds: new Set(words.map(({ kind }) => kind)),
      first: words[0]?.kind,
    };
  });
  const isSchedule = ({ kinds, first }: (typeof stretches)[number]) =>
    (kinds.has('weekdays') || kinds.has('monthDay') || first === 'every') &&
    (kinds.has('clock') || kinds.has('period'));

  const lastClock = mentions.findLastIndex(({ kind }) => kind === 'clock');
  const clauses: ScheduleClauseText[] = [];
  let from = 0;
  let fromMention = 0;
  let [clause] = stretches;
  cuts.forEach((cut, at) => {
    const [join, after] = [mentions[cut], stretches[at + 1]];
    if (!clause || join?.kind !== 'join' || !after) {
      return;
    }
    if (isSchedule(clause) && isSchedule(after) && cut < lastClock) {
      clauses.push({
        text: text.slice(from, join.start).trim(),
        mentions: mentions.slice(fromMention, cut),
      });
      from = join.end;
      fromMention = cut + 1;
      clause = after;
    } else {
      clause = {
        kinds: new Set([...clause.kinds, ...after.kinds]),
        first: clause.first,
      };
    }
  });
  clauses.push({
    text: text.slice(from).trim(),
    mentions: mentions.slice(fromMention),
  });
  const namesRecurrenceAndWeekdays = ({
    mentions: words,
  }: ScheduleClauseText) =>
    words.some(({ kind }) => kind === 'recurrence') &&
    words.some(({ kind }) => kind === 'weekdays');
  return clauses.some(namesRecurrenceAndWeekdays) ? [] : clauses;
}

/** Whether `hour` falls in a part of the day's local hours; night wraps midnight. */
function isHourInPeriod([from, to]: DayPeriod, hour: number): boolean {
  return from < to ? hour >= from && hour < to : hour >= from || hour < to;
}

/**
 * The days a clause of a fixed-time phrase runs on: its own, else a weekly
 * clause's Monday or a monthly one's 1st, else every day; "daily" or
 * "weekly" beside days of the week runs on those days ("weekly on Mondays
 * and Fridays"). Null when the clause names no one set: it names two
 * recurrence keywords, days of the month need a monthly clause, and with no
 * day of its own a weekly or monthly clause that "every" also opens ("every
 * night monthly") reads both ways.
 */
function readCronDays({
  weekdays,
  monthDays,
  recurrences,
  every,
}: ScheduleClause): CronDays | null {
  const [recurrence, ...others] = new Set(recurrences);
  if (others.length > 0) {
    return null;
  }
  if (monthDays.length > 0) {
    const days = Array.from(new Set(monthDays));
    return recurrence === AutomationScheduleCadence.Monthly &&
      weekdays.length === 0 &&
      days.every((day) => day >= 1 && day <= 31)
      ? { of: 'month', days }
      : null;
  }
  if (weekdays.length > 0) {
    return recurrence === AutomationScheduleCadence.Monthly
      ? null
      : { of: 'week', days: Array.from(new Set(weekdays)) };
  }
  if (
    recurrence === undefined ||
    recurrence === AutomationScheduleCadence.Daily
  ) {
    return { of: 'every' };
  }
  if (every) {
    return null;
  }
  return recurrence === AutomationScheduleCadence.Weekly
    ? { of: 'week', days: [1] }
    : { of: 'month', days: [1] };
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

/**
 * Filler a fixed-time phrase may carry ("runs every weekday at 9am"). Once
 * the zone and every {@link SCHEDULE_MENTION_PATTERN} mention are consumed,
 * any other word is a constraint the grammar would drop (a zone it does not
 * convert, "last", "other", "in January", a stray meridiem), so the phrase
 * is rejected rather than saved as a different schedule.
 */
const FIXED_TIME_WORDS = new Set('on the at of runs'.split(' '));

/**
 * Whether every word of `residue` is in {@link FIXED_TIME_WORDS}; digits and
 * wildcards never are. Words are stripped again because removing a time
 * leaves new edges ("daily:9am"); a token with no letter is punctuation
 * between words ("9am - every weekday"), not a word.
 */
function isFixedTimeResidueRead(residue: string): boolean {
  return (
    !/[\d*]/.test(residue) &&
    residue
      .split(/\s+/)
      .map(stripWordPunctuation)
      .every((word) => !/\p{L}/u.test(word) || FIXED_TIME_WORDS.has(word))
  );
}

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
  // Minute cadences restart at :00 every hour, so the window must too, both
  // as written and once the zone's offset is applied (IST is UTC+5:30).
  if (
    isMinuteCadence &&
    (start.minute !== 0 || positiveModulo(offsetMinutes, 60) !== 0)
  ) {
    return null;
  }

  const utcTimes: ReturnType<typeof toUtcTime>[] = [];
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

/**
 * Cron hour field for a cadence of every `step` hours counted from local
 * midnight, in UTC: a stepped wildcard when the zone lands on the same
 * hours, else the UTC hours listed (0,3,...,21 PST is 2,5,...,23 UTC).
 */
function formatUtcHourStep(step: number, offsetMinutes: number): string {
  const utcHours = Array.from(
    { length: Math.ceil(24 / step) },
    (_, i) => toUtcTime({ hour: i * step, minute: 0 }, offsetMinutes).hour
  );
  return utcHours.every((hour) => hour % step === 0)
    ? `*/${step}`
    : formatCronHourField(utcHours);
}

/**
 * Cron for an interval phrase ("every 15 minutes on weekdays", "hourly",
 * "every 2 hours between 9am and 5pm"). Undefined when the text is not an
 * interval phrase; null when it is one the grammar rejects.
 */
function parseIntervalSchedule(
  { days: scopeDays, rest }: DayOfWeekScope,
  offsetMinutes: number
): string | null | undefined {
  // The anchored interval grammar expects no conjunctions; the time list
  // keeps them, since "9am - and 5pm" is a list where "9am - 5pm" is a range.
  const intervalText = rest
    .replace(/\band\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // A whole-day cadence runs on the scoped days as the input names them. In
  // an offset zone those are not UTC days, and one day list cannot shift
  // part of a day, so only a zone-free scope maps onto the day-of-week field.
  const wholeDay = (timeFields: string): string | null => {
    if (!scopeDays) return `${timeFields} * * *`;
    if (offsetMinutes !== 0) return null;
    return `${timeFields} * * ${formatDayOfWeekList(scopeDays)}`;
  };
  // The UTC minute a local whole hour falls on: 30 in IST (UTC+5:30).
  const utcMinute = positiveModulo(-offsetMinutes, 60);

  if (/^every minute$/.test(intervalText)) {
    return wholeDay('* *');
  }

  const everyMinutes = /^every\s+(\d+)\s*(?:minutes?|mins?)$/.exec(
    intervalText
  );
  if (everyMinutes) {
    const minutes = Number(everyMinutes[1]);
    // "*/20" in UTC is :10, :30 and :50 in IST, not the local :00, :20, :40.
    const keepsLocalMinutes =
      utcMinute === 0 || (60 % minutes === 0 && utcMinute % minutes === 0);
    return Number.isInteger(minutes) &&
      minutes >= 1 &&
      minutes <= 59 &&
      keepsLocalMinutes
      ? wholeDay(`*/${minutes} *`)
      : null;
  }

  if (/^(?:hourly|every hour)$/.test(intervalText)) {
    return wholeDay(`${utcMinute} *`);
  }

  const everyHours = /^every\s+(\d+)\s*hours?$/.exec(intervalText);
  if (everyHours) {
    const hours = Number(everyHours[1]);
    return Number.isInteger(hours) && hours >= 1 && hours <= 23
      ? wholeDay(`${utcMinute} ${formatUtcHourStep(hours, offsetMinutes)}`)
      : null;
  }

  return parseIntervalWindowSchedule(intervalText, offsetMinutes, scopeDays);
}

/**
 * Whether the phrase parser reads raw `input` as an interval rather than a
 * list of times of day, so a caller describing it does not invent a clock
 * for it. A classifier, not a validator: true also for an interval the
 * grammar rejects ("every 0 minutes").
 */
function isIntervalScheduleInput(input: string): boolean {
  const timeZone = parseScheduleTimeZone(normalizeNaturalScheduleText(input));
  return (
    timeZone !== null &&
    parseIntervalSchedule(
      extractDayOfWeekScope(timeZone.text),
      timeZone.offsetMinutes
    ) !== undefined
  );
}

/**
 * One clause of a fixed-time phrase as read: the days it runs on, the parts
 * of the day that hold its clocks, and the clocks it names itself.
 */
type FixedTimeClause = {
  days: CronDays;
  periods: DayPeriod[];
  clocks: ScheduleTime[];
};

/**
 * How the grammar reads one clause of a fixed-time phrase in its zone (see
 * {@link splitScheduleClauses}): an interval as its cron, else as a
 * {@link FixedTimeClause}.
 */
function readClauseSchedule(
  { text, mentions }: ScheduleClauseText,
  offsetMinutes: number
): { cron: string } | FixedTimeClause | null {
  // Clocks are read apart from the days and crossed with them, so the
  // clause must name them as one list (an interval's window too: "every
  // hour from 9am on Monday to 5pm on Friday"). Removing the day words may
  // not leave a clock never read ("5 Friday pm").
  const scope = extractDayOfWeekScope(text);
  const clause = readScheduleClause(mentions);
  if (
    !clause ||
    String(scope.rest.match(SCHEDULE_TIME_PATTERN)) !==
      String(text.match(SCHEDULE_TIME_PATTERN))
  ) {
    return null;
  }

  const intervalSchedule = parseIntervalSchedule(scope, offsetMinutes);
  if (intervalSchedule !== undefined) {
    return intervalSchedule === null ? null : { cron: intervalSchedule };
  }

  const clocks = parseScheduleTimes(text);
  if (clocks === null) {
    return null;
  }

  // Every word left once the mentions are read must be filler: dropping any
  // other word would save a different schedule.
  const days = readCronDays(clause);
  const named = [
    clause.weekdays,
    clause.monthDays,
    clause.periods,
    clause.recurrences,
    clocks,
  ].some((mentioned) => mentioned.length > 0);
  if (
    !days ||
    !named ||
    !isFixedTimeResidueRead(text.replace(SCHEDULE_MENTION_PATTERN, ' '))
  ) {
    return null;
  }
  return { days, periods: clause.periods, clocks };
}

/** The days of both lists, when one list names them. */
function mergeCronDays(a: CronDays, b: CronDays): CronDays | null {
  if (a.of === 'month' || b.of === 'month') {
    return a.of === 'month' && b.of === 'month'
      ? { of: 'month', days: Array.from(new Set([...a.days, ...b.days])) }
      : null;
  }
  if (a.of === 'every' || b.of === 'every') {
    return { of: 'every' };
  }
  return { of: 'week', days: Array.from(new Set([...a.days, ...b.days])) };
}

/**
 * The one schedule that makes exactly the runs of `clauses`, the clauses of
 * one fixed-time phrase. A clause that names no clock runs those of the
 * next clause that names some ("Monday morning and Friday morning at 9am"),
 * each clause the ones its parts of the day hold, or all of them when it
 * names none, and every day any clause names takes every clock. Null when
 * that reads otherwise:
 *
 * - A part of the day holds none of its clocks, or a clock falls in no part
 *   of the day of the clauses running it ("every morning and evening at 9am"
 *   names an evening run it never makes, "every morning at 9am and 5pm" a
 *   5pm run no morning has).
 * - A day would take a clock no clause runs on it ("Monday at 9am and
 *   Friday at 5pm" would also run Monday at 5pm), or the days are not one
 *   list a cron runs (days of the week beside a day of the month).
 *
 * A phrase that names no clock runs at the default time ("every Monday").
 */
function mergeClauseSchedules(
  clauses: FixedTimeClause[],
  offsetMinutes: number
): FixedTimeSchedule | null {
  const [first, ...rest] = clauses;
  const days =
    first &&
    rest.reduce<CronDays | null>(
      (merged, next) => merged && mergeCronDays(merged, next.days),
      first.days
    );
  if (!first || !days) {
    return null;
  }
  if (clauses.every(({ clocks }) => clocks.length === 0)) {
    return first.periods.length === 0
      ? {
          days,
          times: [
            {
              hour: DEFAULT_NATURAL_SCHEDULE_HOUR,
              minute: DEFAULT_NATURAL_SCHEDULE_MINUTE,
            },
          ],
          offsetMinutes,
        }
      : null;
  }

  // A list of days as the days it runs on: of the week, or of the month.
  // The lists merged, so the clauses name days of one kind.
  const daysOf = (cronDays: CronDays): number[] =>
    cronDays.of === 'every' ? [0, 1, 2, 3, 4, 5, 6] : cronDays.days;
  // Each clock, and the days the clauses run it on.
  const runs = new Map<number, { time: ScheduleTime; days: Set<number> }>();
  // The first clause still waiting for the clocks of a later one.
  let waiting = 0;
  for (const [index, { clocks }] of clauses.entries()) {
    if (clocks.length === 0) {
      continue;
    }
    // The days each part of the day of the clauses sharing these clocks
    // runs them on; null stands for the clauses that name none.
    const periodDays = new Map<DayPeriod | null, Set<number>>();
    for (const clause of clauses.slice(waiting, index + 1)) {
      for (const period of clause.periods.length > 0
        ? clause.periods
        : [null]) {
        const runDays = periodDays.get(period) ?? new Set<number>();
        daysOf(clause.days).forEach((day) => runDays.add(day));
        periodDays.set(period, runDays);
      }
    }
    waiting = index + 1;
    const held = new Set<DayPeriod | null>();
    for (const time of clocks) {
      const runBy = Array.from(periodDays).filter(
        ([period]) => period === null || isHourInPeriod(period, time.hour)
      );
      if (runBy.length === 0) {
        return null;
      }
      const run = runs.get(minuteOfDay(time)) ?? { time, days: new Set() };
      for (const [period, runDays] of runBy) {
        held.add(period);
        runDays.forEach((day) => run.days.add(day));
      }
      runs.set(minuteOfDay(time), run);
    }
    if (held.size !== periodDays.size) {
      return null;
    }
  }
  const everyDay = daysOf(days);
  const clocks = Array.from(runs.values());
  return clocks.every((run) => everyDay.every((day) => run.days.has(day)))
    ? {
        days,
        times: clocks
          .map(({ time }) => time)
          .sort((a, b) => minuteOfDay(a) - minuteOfDay(b)),
        offsetMinutes,
      }
    : null;
}

/**
 * The one schedule of a phrase's clauses: an interval, which is a phrase of
 * one clause, as its cron, else the merge of their fixed-time schedules.
 */
function readClauses(
  clauses: ScheduleClauseText[],
  offsetMinutes: number
): { cron: string } | FixedTimeSchedule | null {
  const schedules = clauses.map((clause) =>
    readClauseSchedule(clause, offsetMinutes)
  );
  const fixedTime = schedules.flatMap((schedule) =>
    schedule && 'days' in schedule ? [schedule] : []
  );
  if (fixedTime.length === schedules.length) {
    return mergeClauseSchedules(fixedTime, offsetMinutes);
  }
  const [interval] = schedules;
  return schedules.length === 1 && interval && 'cron' in interval
    ? interval
    : null;
}

/**
 * How the grammar reads raw `input`: an interval phrase as its cron, a
 * fixed-time phrase as its {@link FixedTimeSchedule}, or null when it reads
 * as neither. A phrase read as one clause keeps that reading; only one it
 * refuses is read as clauses ({@link splitScheduleClauses}), so splitting
 * changes no phrase the one-clause reading saves.
 */
function readNaturalSchedule(
  input: string
): { cron: string } | FixedTimeSchedule | null {
  const normalized = normalizeNaturalScheduleText(input);
  if (!normalized) {
    return null;
  }
  const timeZone = parseScheduleTimeZone(normalized);
  if (!timeZone) {
    return null;
  }
  const { offsetMinutes, text: scheduleText } = timeZone;
  if (
    hasUnrecognizedTimeZone(scheduleText) ||
    RANGE_CONNECTOR.test(scheduleText)
  ) {
    return null;
  }

  const mentions = readScheduleMentions(scheduleText);
  const whole = readClauses(
    [{ text: scheduleText.trim(), mentions }],
    offsetMinutes
  );
  if (whole) {
    return whole;
  }
  const clauses = splitScheduleClauses(scheduleText, mentions);
  return clauses.length > 1 ? readClauses(clauses, offsetMinutes) : null;
}

/**
 * The UTC cron of a fixed-time phrase, or null when one cron cannot run its
 * clocks on its days once they are shifted out of the phrase's zone.
 */
function writeFixedTimeCron({
  days,
  times,
  offsetMinutes,
}: FixedTimeSchedule): string | null {
  const utcTimes = times.map((time) => toUtcTime(time, offsetMinutes));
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

  if (
    days.of === 'every' ||
    (days.of === 'week' && formatDayOfWeekList(days.days) === '*')
  ) {
    // Day shifts are irrelevant here: a schedule on every day of the week,
    // however it names them, covers every UTC day.
    return `${cronTime} * * *`;
  }
  if (uniformDayShift === null) {
    return null;
  }
  if (days.of === 'week') {
    return `${cronTime} * * ${shiftDayOfWeekList(days.days, uniformDayShift)}`;
  }

  // Shifted by the zone, the schedule means the same only when every named
  // day and its UTC day exist in every month; otherwise one side skips
  // months the other runs in.
  const lastDay = uniformDayShift === 0 ? 31 : 28;
  const shiftedMonthDays = days.days
    .map((day) => day + uniformDayShift)
    .sort((a, b) => a - b);
  return days.days.every((day) => day <= lastDay) &&
    shiftedMonthDays.every((day) => day >= 1 && day <= lastDay)
    ? `${cronTime} ${shiftedMonthDays.join(',')} * *`
    : null;
}

/**
 * The days and clocks raw `input` names in its own zone, as the grammar
 * reads it, so a caller describing a fixed-time phrase names the runs its
 * cron makes. Null for an interval or a phrase the grammar does not read.
 */
function readFixedTimeSchedule(input: string): FixedTimeSchedule | null {
  const schedule = readNaturalSchedule(input);
  return schedule && 'days' in schedule ? schedule : null;
}

function parseNaturalLanguageSchedule(input: string): string | null {
  const schedule = readNaturalSchedule(input);
  if (!schedule) {
    return null;
  }
  return 'cron' in schedule ? schedule.cron : writeFixedTimeCron(schedule);
}

/** A token's value: its digits read in full, else its alias, else NaN. */
function resolveCronToken(
  token: string,
  aliases?: Readonly<Record<string, number>>
): number {
  if (/^\d+$/.test(token)) {
    return Number(token);
  }
  return aliases?.[token.toUpperCase()] ?? Number.NaN;
}

/**
 * How readers on older versions read a token: its leading digits, else its
 * alias, else NaN. Only {@link isLegacyAdmittedField} models them with it;
 * the grammar reads every token in full.
 */
function readLeadingDigits(
  token: string,
  aliases?: Readonly<Record<string, number>>
): number {
  const direct = parseInt(token, 10);
  return Number.isNaN(direct) ? resolveCronToken(token, aliases) : direct;
}

/**
 * Every value a cron field matches, or null when it matches none. This is
 * the one cron field grammar: admission, both schedulers, and the humanizer
 * read fields through it, so a field is valid exactly when it expands.
 *
 * Lists bind loosest (`*,1-2` is the list [*, 1-2]). Each member is `*`, a
 * value, or a range, with an optional step, and is read in full: a member
 * with anything else (`1x`, `1-2-3`, `1/2/3`, `1#2`) is malformed and
 * invalidates the whole field, as does one reaching outside the field. The
 * `legacy` reading is the one stored schedules admitted by
 * {@link isLegacyAdmittedField} run under: a bare `*` member contributes
 * nothing, one reaching outside the field keeps its in-range values
 * (`0-40/10` in day-of-month is 10,20,30), and a field left with no values
 * reads as empty rather than null.
 */
// eslint-disable-next-line no-restricted-syntax -- co-located with cron schema validation in @factory/common
export function parseField(
  field: string,
  { min, max, aliases }: CronFieldBounds,
  { legacy = false }: { legacy?: boolean } = {}
): number[] | null {
  const values = new Set<number>();
  for (const member of field.split(',')) {
    const match = /^(?:(\*)|(\w+)(?:-(\w+))?)(?:\/(\d+))?$/.exec(member);
    if (!match) {
      return null;
    }
    const [, wildcard, startToken = '', endToken, stepToken] = match;
    const step = stepToken === undefined ? 1 : Number(stepToken);
    // A bare `*` is a whole field, never one member of a list; older readers
    // run such a member as nothing.
    if (wildcard && stepToken === undefined && field !== '*') {
      if (legacy) continue;
      return null;
    }
    const start = wildcard ? min : resolveCronToken(startToken, aliases);
    // A lone start with a step (`5/15`) runs to the end of the field.
    const end = wildcard
      ? max
      : endToken !== undefined
        ? resolveCronToken(endToken, aliases)
        : stepToken !== undefined
          ? max
          : start;
    if (step <= 0 || Number.isNaN(start) || Number.isNaN(end)) {
      return null;
    }
    if (!legacy && !(start >= min && start <= end && end <= max)) {
      return null;
    }
    for (let value = start; value <= Math.min(end, max); value += step) {
      if (value >= min) {
        values.add(value);
      }
    }
  }
  return legacy || values.size > 0
    ? Array.from(values).sort((a, b) => a - b)
    : null;
}

/**
 * The day-of-week field: the weekdays it matches (Sunday is 0, also written
 * 7), or the `nth` occurrence of one weekday in the month (`1#2` and
 * `MON#2` are the second Monday). Null when the field is malformed: `#`
 * takes a weekday and an occurrence from 1 to 5, alone in the field, never
 * in a list, range, or step. {@link parseField} refuses `#`, so a reader
 * that knows only weekday lists never reads `1#2` as every Monday.
 */
function parseDayOfWeekField(
  field: string,
  options: { legacy?: boolean } = {}
): CronDayOfWeek | null {
  const bounds = CRON_FIELD_BOUNDS.dayOfWeek;
  const nthMatch = /^(\w+)#(\d+)$/.exec(field);
  if (!nthMatch) {
    const days = parseField(field, bounds, options);
    return (
      days && {
        kind: 'weekdays',
        weekdays: Array.from(new Set(days.map((day) => day % 7))).sort(
          (a, b) => a - b
        ),
      }
    );
  }
  const [, dayToken = '', occurrence = ''] = nthMatch;
  const weekday = resolveCronToken(dayToken, bounds.aliases);
  const nth = Number(occurrence);
  return weekday >= bounds.min && weekday <= bounds.max && nth >= 1 && nth <= 5
    ? { kind: 'nth', weekday: weekday % 7, nth }
    : null;
}

/**
 * Whether readers on older versions admit `field`. They split on `/`, then
 * `-`, then `,`, reading each side by its leading digits, so `1-5,0` passes
 * as the range 1-5 and `15,1-7` fails as the range 15-7. Stored schedules
 * satisfy this predicate and writes stay within it; never widen it. An nth
 * weekday is written with its weekday as a number (`1#2`, never `MON#2`,
 * which older readers refuse): they admit `1#2` and run it as every Monday,
 * since no field they admit says the nth weekday.
 */
function isLegacyAdmittedField(
  field: string,
  bounds: CronFieldBounds
): boolean {
  const { min, max, aliases } = bounds;
  if (field === '*') {
    return true;
  }
  if (field.includes('/')) {
    const [range = '', step = ''] = field.split('/');
    return readLeadingDigits(step) > 0 && isLegacyAdmittedField(range, bounds);
  }
  if (field.includes('-')) {
    const [start = '', end = ''] = field.split('-');
    const startValue = readLeadingDigits(start, aliases);
    const endValue = readLeadingDigits(end, aliases);
    return startValue >= min && startValue <= endValue && endValue <= max;
  }
  if (field.includes(',')) {
    return field
      .split(',')
      .every((member) => isLegacyAdmittedField(member, bounds));
  }
  const value = readLeadingDigits(field, aliases);
  return value >= min && value <= max;
}

/**
 * `field` as every reader expands it. A field older readers admit keeps the
 * values they run: verbatim when the grammar reads it, else written as those
 * values (`1-5,0` is `1,2,3,4,5`, `*,1` is `1`), or null when they run it
 * with none (`*,*`). Any other field, and one with a member the grammar
 * cannot read in full (`1x`), is returned as is, so it stays invalid.
 */
function canonicalCronField(
  field: string,
  bounds: CronFieldBounds
): string | null {
  const values =
    parseField(field, bounds) === null && isLegacyAdmittedField(field, bounds)
      ? parseField(field, bounds, { legacy: true })
      : null;
  if (values === null) {
    return field;
  }
  return values.length > 0 ? values.join(',') : null;
}

/**
 * The five fields of a cron expression, each in its canonical form (see
 * {@link canonicalCronField}), or null when the expression does not have
 * exactly five fields. Every reader starts here, so a field means the same
 * thing at admission, in both schedulers, and in the humanizer.
 */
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

  const days = canonicalCronField(dayOfMonth, CRON_FIELD_BOUNDS.dayOfMonth);
  // An nth weekday (`1#2`) is not a list of values, so there is nothing to
  // canonicalize and it is kept as written.
  const weekday = parseDayOfWeekField(dayOfWeek);
  const weekdays =
    weekday?.kind === 'nth'
      ? dayOfWeek
      : canonicalCronField(dayOfWeek, CRON_FIELD_BOUNDS.dayOfWeek);
  const restricts = (day: string | null) => day !== null && day !== '*';
  // A day field older readers run with no values leaves the day union to a
  // restricted partner (`0 9 *,* * 1` runs Mondays); written `*`, the grammar
  // reads the same union. Any other field with no values is kept as written
  // and expands to none.
  return {
    minute: canonicalCronField(minute, CRON_FIELD_BOUNDS.minute) ?? minute,
    hour: canonicalCronField(hour, CRON_FIELD_BOUNDS.hour) ?? hour,
    dayOfMonth: days ?? (restricts(weekdays) ? '*' : dayOfMonth),
    month: canonicalCronField(month, CRON_FIELD_BOUNDS.month) ?? month,
    dayOfWeek: weekdays ?? (restricts(days) ? '*' : dayOfWeek),
  };
}

type CronFieldValues = Record<
  Exclude<keyof CronParts, 'dayOfWeek'>,
  number[]
> & { dayOfWeek: CronDayOfWeek };

/**
 * Every field of `parts` expanded, or null when a field is malformed. A field
 * older readers admit but run with no values (`*,*`) is empty, so the
 * schedule reads, saves, and never fires.
 */
function expandCronFields(parts: CronParts): CronFieldValues | null {
  const read = <T>(
    field: string,
    bounds: CronFieldBounds,
    parse: (value: string, options: { legacy: boolean }) => T | null
  ): T | null =>
    parse(field, { legacy: false }) ??
    (isLegacyAdmittedField(field, bounds)
      ? parse(field, { legacy: true })
      : null);
  const values = (field: string, bounds: CronFieldBounds) =>
    read(field, bounds, (value, options) => parseField(value, bounds, options));
  const minute = values(parts.minute, CRON_FIELD_BOUNDS.minute);
  const hour = values(parts.hour, CRON_FIELD_BOUNDS.hour);
  const dayOfMonth = values(parts.dayOfMonth, CRON_FIELD_BOUNDS.dayOfMonth);
  const month = values(parts.month, CRON_FIELD_BOUNDS.month);
  const dayOfWeek = read(
    parts.dayOfWeek,
    CRON_FIELD_BOUNDS.dayOfWeek,
    parseDayOfWeekField
  );
  return minute && hour && dayOfMonth && month && dayOfWeek
    ? { minute, hour, dayOfMonth, month, dayOfWeek }
    : null;
}

/**
 * `field` as it is written: verbatim when readers on older versions run it
 * as the grammar does, else as `values`, which every reader expands the same
 * way (`15,1-7` is `1,2,3,4,5,6,7,15`). Those readers reject a field the
 * compatibility predicate fails and run no step or alias in the month and
 * day-of-week fields. An nth weekday never comes here: no list of values
 * says it, so {@link normalizeCronExpression} writes it as `D#N` itself.
 */
function writableCronField(
  field: string,
  bounds: CronFieldBounds,
  values: number[]
): string {
  const runsAsWritten =
    isLegacyAdmittedField(field, bounds) &&
    (bounds.aliases === undefined || /^[\d,*-]+$/.test(field));
  return runsAsWritten ? field : values.join(',');
}

function normalizeCronExpression(
  parts: CronParts,
  fields: CronFieldValues
): string {
  const bounds = CRON_FIELD_BOUNDS;
  const days = fields.dayOfWeek;
  // Seven weekdays beside a restricted day-of-month match every day (either
  // field may match); older readers run the day-of-month alone there, so
  // both fields are written unrestricted.
  const everyDay =
    days.kind === 'weekdays' &&
    parts.dayOfWeek !== '*' &&
    days.weekdays.length === 7;
  // No list of weekdays says an nth weekday, so it is written as `D#N` with
  // the weekday as a number, the one spelling older readers admit. Day 7 is
  // Sunday's second name and is written as 0.
  const dayOfWeek =
    days.kind === 'nth'
      ? `${days.weekday}#${days.nth}`
      : parts.dayOfWeek.includes('7')
        ? days.weekdays.join(',')
        : writableCronField(parts.dayOfWeek, bounds.dayOfWeek, days.weekdays);
  return [
    writableCronField(parts.minute, bounds.minute, fields.minute),
    writableCronField(parts.hour, bounds.hour, fields.hour),
    everyDay
      ? '*'
      : writableCronField(
          parts.dayOfMonth,
          bounds.dayOfMonth,
          fields.dayOfMonth
        ),
    writableCronField(parts.month, bounds.month, fields.month),
    everyDay ? '*' : dayOfWeek,
  ].join(' ');
}

/**
 * Whether `expression` is five fields every reader can read. Reachability is
 * not part of validity: a schedule with no occurrence (`0 0 30 2 *`,
 * `*,* 9 * * *`) is valid and simply has no next run to arm.
 */
// eslint-disable-next-line no-restricted-syntax -- co-located with cron schema validation in @factory/common
export function isValidCronExpression(expression: string): boolean {
  const parts = parseCronParts(expression);
  return parts !== null && expandCronFields(parts) !== null;
}

/**
 * The cron that fires at the same instants as the UTC cron `expr` when read
 * on the clock of a zone `offsetMinutes` ahead of UTC (`-480` for PST,
 * `330` for IST), or undefined when no 5-field cron does. That happens when
 * the shifted times are not a minutes × hours grid, or when a day
 * restriction would have to move for only some of the times, or move at all
 * for days of the month, months, or an nth weekday (a shifted "1st" is the
 * last day of the previous month). For display only: schedules are stored
 * and run in UTC.
 */
function shiftCronByOffset(
  expr: string,
  offsetMinutes: number
): string | undefined {
  const parts = parseCronParts(expr);
  if (!parts) return undefined;
  const domField = parts.dayOfMonth === '?' ? '*' : parts.dayOfMonth;
  const dowField = parts.dayOfWeek === '?' ? '*' : parts.dayOfWeek;
  const minutes = parseField(parts.minute, CRON_FIELD_BOUNDS.minute);
  const hours = parseField(parts.hour, CRON_FIELD_BOUNDS.hour);
  const dayOfWeek = parseDayOfWeekField(dowField);
  if (!minutes || !hours || !dayOfWeek) return undefined;

  // A UTC time read `offsetMinutes` ahead is the inverse of reading a local
  // time in UTC.
  const localTimes = hours.flatMap((hour) =>
    minutes.map((minute) => toUtcTime({ hour, minute }, -offsetMinutes))
  );
  const fields = formatCronTimeFields(localTimes);
  if (!fields) return undefined;

  let localDowField = dowField;
  const isDayRestricted =
    domField !== '*' || dowField !== '*' || parts.month !== '*';
  if (isDayRestricted) {
    const dayShifts = new Set(localTimes.map((time) => time.dayShift));
    if (dayShifts.size !== 1) return undefined;
    const [dayShift = 0] = dayShifts;
    if (dayShift !== 0) {
      if (
        domField !== '*' ||
        parts.month !== '*' ||
        dayOfWeek.kind !== 'weekdays'
      ) {
        return undefined;
      }
      localDowField = shiftDayOfWeekList(dayOfWeek.weekdays, dayShift);
    }
  }
  return [
    fields.minute,
    fields.hour,
    domField,
    parts.month,
    localDowField,
  ].join(' ');
}

/**
 * The cron an automation schedule input saves as, or null when the input
 * is neither a cron every reader can read nor a phrase the grammar reads.
 * This is the one write boundary: request schemas, the daemon's edit
 * handlers, and the form all save through it. Every cron that reads saves
 * with the same occurrences, including none, because an edit that leaves a
 * stored schedule alone re-submits it here and must not fail on it.
 */
function normalizeAutomationScheduleInput(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) {
    return null;
  }
  const parts = parseCronParts(trimmed);
  const fields = parts && expandCronFields(parts);
  if (parts && fields) {
    return normalizeCronExpression(parts, fields);
  }
  return parseNaturalLanguageSchedule(trimmed);
}

function isValidAutomationScheduleInput(input: string): boolean {
  return normalizeAutomationScheduleInput(input) !== null;
}

export {
  findAutomationScheduleTimeZone,
  isIntervalScheduleInput,
  isValidAutomationScheduleInput,
  normalizeAutomationScheduleInput,
  normalizeNaturalScheduleText,
  parseDayOfWeekField,
  parseScheduleTimeZone,
  readFixedTimeSchedule,
  shiftCronByOffset,
};

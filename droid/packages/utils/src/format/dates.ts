import {
  getDateTimeFormat,
  getNumberFormat,
  getRelativeTimeFormat,
} from './intl';

import type {
  DateInput,
  FormatCompactElapsedOptions,
  FormatRelativeTimeOptions,
} from './types';

const INVALID_DATE_PLACEHOLDER = '-';

function toTimestamp(value: DateInput): number {
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

function formatDateParts(
  value: DateInput,
  locale: string,
  options: Intl.DateTimeFormatOptions
): string {
  const timestamp = toTimestamp(value);
  if (!Number.isFinite(timestamp)) return INVALID_DATE_PLACEHOLDER;
  return getDateTimeFormat(locale, options).format(timestamp);
}

/**
 * Formats a calendar date for `locale` (`en`: "Jan 15, 2024", `ja`: "2024/01/15").
 *
 * Defaults to `{ dateStyle: 'medium' }`; pass any `Intl.DateTimeFormatOptions`
 * (including `timeZone`) to override. Invalid dates render as `"-"`.
 */
export function formatDate(
  value: DateInput,
  locale: string,
  options: Intl.DateTimeFormatOptions = { dateStyle: 'medium' }
): string {
  return formatDateParts(value, locale, options);
}

/**
 * Formats a time of day for `locale` (`en`: "2:05 PM", `ja`: "14:05").
 *
 * Defaults to `{ timeStyle: 'short' }`. Invalid dates render as `"-"`.
 */
export function formatTime(
  value: DateInput,
  locale: string,
  options: Intl.DateTimeFormatOptions = { timeStyle: 'short' }
): string {
  return formatDateParts(value, locale, options);
}

/**
 * Formats a date and time for `locale` (`en`: "Jan 15, 2024, 2:05 PM",
 * `ja`: "2024/01/15 14:05").
 *
 * Defaults to `{ dateStyle: 'medium', timeStyle: 'short' }`. Invalid dates
 * render as `"-"`.
 */
export function formatDateTime(
  value: DateInput,
  locale: string,
  options: Intl.DateTimeFormatOptions = {
    dateStyle: 'medium',
    timeStyle: 'short',
  }
): string {
  return formatDateParts(value, locale, options);
}

/**
 * The wording depends on the language, not the region: en-GB and en-DE
 * narrow strings read "1 day ago" rather than "1d ago".
 */
function getWordingLocale(locale: string): string {
  const { language, script } = new Intl.Locale(locale);
  return script ? `${language}-${script}` : language;
}

const SECONDS_PER_UNIT: ReadonlyArray<
  readonly [Intl.RelativeTimeFormatUnit, number]
> = [
  ['year', 365 * 24 * 60 * 60],
  ['month', 30 * 24 * 60 * 60],
  ['week', 7 * 24 * 60 * 60],
  ['day', 24 * 60 * 60],
  ['hour', 60 * 60],
  ['minute', 60],
];

/**
 * Formats `value` relative to `options.now` (default `Date.now()`) in the
 * largest whole unit that fits, e.g. `en`: "5 minutes ago", "in 3 hours",
 * "yesterday"; `ja`: "5 分前", "3 時間後", "昨日".
 *
 * Differences under a minute render as the locale's "now" (`en`: "now",
 * `ja`: "今") so a live clock does not tick through seconds. Partial units are
 * truncated toward zero, matching elapsed-time displays ("90s" -> "1 minute
 * ago"). Use `style: 'narrow'` for compact labels (`en`: "5m ago", "1d ago",
 * `ja`: "5分前"); compact labels always use numbers, never "yesterday".
 * Invalid dates render as `"-"`.
 */
export function formatRelativeTime(
  value: DateInput,
  locale: string,
  { now = Date.now(), style = 'long' }: FormatRelativeTimeOptions = {}
): string {
  const timestamp = toTimestamp(value);
  const nowTimestamp = toTimestamp(now);
  if (!Number.isFinite(timestamp) || !Number.isFinite(nowTimestamp)) {
    return INVALID_DATE_PLACEHOLDER;
  }

  const wordingLocale = getWordingLocale(locale);
  const diffSeconds = (timestamp - nowTimestamp) / 1000;
  for (const [unit, secondsPerUnit] of SECONDS_PER_UNIT) {
    if (Math.abs(diffSeconds) >= secondsPerUnit) {
      return getRelativeTimeFormat(wordingLocale, {
        numeric: style === 'narrow' ? 'always' : 'auto',
        style,
      }).format(Math.trunc(diffSeconds / secondsPerUnit), unit);
    }
  }
  return getRelativeTimeFormat(wordingLocale, {
    numeric: 'auto',
    style,
  }).format(0, 'second');
}

// ICU's narrow Japanese units are the Latin "4m", "4h", "4d"; the short ones
// are the expected "4 分", "4 時間", "4 日".
const SHORT_UNIT_LANGUAGES: ReadonlySet<string> = new Set(['ja']);

/**
 * How wide a compact unit is written. The month rung uses the short display
 * because the narrow month is "m" in English, the same letter as minutes.
 */
function compactUnitDisplay(
  unit: Intl.RelativeTimeFormatUnit,
  language: string
): 'narrow' | 'short' {
  return SHORT_UNIT_LANGUAGES.has(language) || unit === 'month'
    ? 'short'
    : 'narrow';
}

/**
 * Formats how long ago `value` was as a number and a compact unit in `locale`
 * (`en`: "4m", "4h", "4d", "3w", "7 mths", "2y"; `ko`: "4분", "4시간", "4일";
 * `ja`: "4 分", "4 時間", "4 日"; `de`: "4 Min.", "4h", "4 T"), for dense lists
 * where "4 minutes ago" does not fit. Partial units are truncated toward zero.
 * Differences under a minute, and values after `options.now`, render as
 * `options.underMinuteLabel`. Invalid dates render as `"-"`.
 */
export function formatCompactElapsed(
  value: DateInput,
  locale: string,
  { now = Date.now(), underMinuteLabel }: FormatCompactElapsedOptions
): string {
  const timestamp = toTimestamp(value);
  const nowTimestamp = toTimestamp(now);
  if (!Number.isFinite(timestamp) || !Number.isFinite(nowTimestamp)) {
    return INVALID_DATE_PLACEHOLDER;
  }

  const wordingLocale = getWordingLocale(locale);
  const { language } = new Intl.Locale(wordingLocale);
  const elapsedSeconds = (nowTimestamp - timestamp) / 1000;
  for (const [unit, secondsPerUnit] of SECONDS_PER_UNIT) {
    if (elapsedSeconds >= secondsPerUnit) {
      return getNumberFormat(wordingLocale, {
        style: 'unit',
        unit,
        unitDisplay: compactUnitDisplay(unit, language),
      }).format(Math.trunc(elapsedSeconds / secondsPerUnit));
    }
  }
  return underMinuteLabel;
}

/**
 * Formats a duration in seconds as a clock reading: `m:ss`, or `h:mm:ss`
 * past an hour, such as a recording position or how long a job has run.
 * Partial seconds are dropped and negative durations read `0:00`. Digits
 * only, so it needs no locale.
 */
export function formatClockDuration(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const secondsPart = String(whole % 60).padStart(2, '0');
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${secondsPart}`
    : `${minutes}:${secondsPart}`;
}

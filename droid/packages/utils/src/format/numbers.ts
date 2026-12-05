import { getNumberFormat } from './intl';

import type { FormatCompactNumberOptions } from './types';

const MISSING_NUMBER_PLACEHOLDER = '-';

function isMissingNumber(
  value: number | null | undefined
): value is null | undefined {
  return value === null || value === undefined || Number.isNaN(value);
}

function formatWithPrecision(value: number): string {
  const formatted = value.toFixed(1);
  if (formatted.endsWith('.0')) {
    return formatted.slice(0, -2);
  }
  return formatted;
}

/**
 * Formats a number with K / M / B suffixes for compact display.
 *
 * - Trailing `.0` is stripped (`1.0K` -> `1K`).
 * - Negative values are supported (`-1500` -> `-1.5K`).
 * - Values below 1,000 are rendered via `Intl.NumberFormat`. Pass
 *   `options.locale` to control the locale; defaults to English to match the
 *   English suffixes.
 * - `null`, `undefined`, and `NaN` render as `"-"` so callers fed
 *   unvalidated API data degrade gracefully instead of throwing.
 *
 * Examples: `1500 -> "1.5K"`, `2_500_000 -> "2.5M"`, `1_000_000_000 -> "1B"`.
 */
export function formatCompactNumber(
  value: number | null | undefined,
  options: FormatCompactNumberOptions = {}
): string {
  if (isMissingNumber(value)) {
    return MISSING_NUMBER_PLACEHOLDER;
  }
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) {
    return `${formatWithPrecision(value / 1_000_000_000)}B`;
  }
  if (abs >= 1_000_000) {
    return `${formatWithPrecision(value / 1_000_000)}M`;
  }
  if (abs >= 1_000) {
    return `${formatWithPrecision(value / 1_000)}K`;
  }
  return getNumberFormat(options.locale ?? 'en', {}).format(value);
}

/**
 * Formats a number with `locale`'s grouping and decimal separators
 * (`en`: "1,234.5"). `null`, `undefined`, and `NaN` render as `"-"`.
 */
export function formatNumber(
  value: number | null | undefined,
  locale: string,
  options: Intl.NumberFormatOptions = {}
): string {
  if (isMissingNumber(value)) return MISSING_NUMBER_PLACEHOLDER;
  return getNumberFormat(locale, options).format(value);
}

/** A compaction notice's compacted count as its transcript line shows it, e.g. "120K". */
export function formatCompactedTokens(
  compactedTokens: number,
  locale: string
): string {
  return formatNumber(compactedTokens, locale, {
    notation: 'compact',
    maximumFractionDigits: 0,
  });
}

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'] as const;

/**
 * Formats a byte count in the largest binary unit that keeps it at or above one
 * (1 KB = 1024 B), with at most one decimal in `locale`'s format: `1.5 GB`,
 * `480 MB`, `512 B`. Negative counts read as `0 B`; `null`, `undefined`, and
 * `NaN` as `"-"`.
 */
export function formatBytes(
  value: number | null | undefined,
  locale: string
): string {
  if (isMissingNumber(value)) return MISSING_NUMBER_PLACEHOLDER;
  const magnitude = Math.max(0, value);
  const exponent = Math.min(
    BYTE_UNITS.length - 1,
    magnitude < 1024 ? 0 : Math.floor(Math.log2(magnitude) / 10)
  );
  const number = getNumberFormat(locale, {
    maximumFractionDigits: exponent === 0 ? 0 : 1,
    useGrouping: false,
  }).format(magnitude / 1024 ** exponent);
  return `${number} ${BYTE_UNITS[exponent]}`;
}

/** Formats safe integers in millions without rounding away their last units. */
export function formatNumberInMillions(
  value: number,
  locale: string,
  options: Pick<Intl.NumberFormatOptions, 'minimumFractionDigits'> = {}
): string {
  const fractionOptions = { ...options, maximumFractionDigits: 6 };
  if (!Number.isSafeInteger(value))
    return formatNumber(value / 1_000_000, locale, fractionOptions);
  const magnitude = BigInt(Math.abs(value));
  const million = BigInt(1_000_000);
  const integer = getNumberFormat(locale, { maximumFractionDigits: 0 }).format(
    magnitude / million
  );
  const fraction = Number(magnitude % million) / 1_000_000;
  return getNumberFormat(locale, fractionOptions)
    .formatToParts(value < 0 ? -fraction : fraction)
    .map((part) => (part.type === 'integer' ? integer : part.value))
    .join('');
}

/**
 * Formats an amount of `currency` (ISO 4217 code, default `USD`) for `locale`
 * (`en`: "$1,234.50"). `null`, `undefined`, and `NaN` render as `"-"`.
 */
export function formatCurrency(
  value: number | null | undefined,
  locale: string,
  currency = 'USD',
  options: Omit<Intl.NumberFormatOptions, 'style' | 'currency'> = {}
): string {
  if (isMissingNumber(value)) return MISSING_NUMBER_PLACEHOLDER;
  return getNumberFormat(locale, {
    ...options,
    style: 'currency',
    currency,
  }).format(value);
}

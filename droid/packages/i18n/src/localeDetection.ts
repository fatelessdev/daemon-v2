import {
  DEFAULT_LOCALE,
  LOCALE_TAG_ALIASES,
  SUPPORTED_LOCALES,
} from './constants';

import type { SupportedLocale } from './enums';
import type { ResolveLocaleOptions } from './types';

/**
 * Map a POSIX (`ja_JP.UTF-8`) or BCP 47 (`ja-JP`) locale string to a supported
 * locale, or null when it is empty, `C`/`POSIX`, or unsupported.
 *
 * Strips the encoding suffix, tries the full language-region tag, then the
 * language alone.
 */
export function parseLocaleString(localeStr: string): SupportedLocale | null {
  if (!localeStr || localeStr === 'C' || localeStr === 'POSIX') {
    return null;
  }

  const withoutEncoding = localeStr.split('.')[0]!;
  const normalized = withoutEncoding.replace(/_/g, '-').toLowerCase();

  const fullMatch = LOCALE_TAG_ALIASES[normalized];
  if (fullMatch) {
    return fullMatch;
  }

  const lang = normalized.split('-')[0]!;
  const langMatch = LOCALE_TAG_ALIASES[lang];
  if (langMatch) {
    return langMatch;
  }

  return SUPPORTED_LOCALES.find((l) => l.toLowerCase() === lang) ?? null;
}

/**
 * Pick the locale to render.
 *
 * Precedence: a supported `saved` preference, then the first candidate that
 * parses to a supported locale, then `DEFAULT_LOCALE` (even when `supported`
 * omits it, since English resources are always bundled).
 */
export function resolveLocale<T extends SupportedLocale = SupportedLocale>({
  saved,
  candidates = [],
  supported,
}: ResolveLocaleOptions<T>): T | typeof DEFAULT_LOCALE {
  const allowed: readonly SupportedLocale[] = supported ?? SUPPORTED_LOCALES;
  const isAllowed = (locale: string | null | undefined): locale is T =>
    !!locale && allowed.some((l) => l === locale);

  if (isAllowed(saved)) {
    return saved;
  }

  for (const candidate of candidates) {
    const parsed = candidate ? parseLocaleString(candidate) : null;
    if (isAllowed(parsed)) {
      return parsed;
    }
  }

  return DEFAULT_LOCALE;
}

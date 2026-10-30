/**
 * Constructing `Intl` formatters costs far more than calling `format`, and list
 * views can format thousands of values per render, so instances are memoized
 * per locale + options.
 */
type Locale = string | string[];

function memoizeFormatter<Options extends object, Formatter>(
  create: (locale: Locale, options: Options) => Formatter
): (locale: Locale, options: Options) => Formatter {
  const cache = new Map<string, Formatter>();
  return (locale, options) => {
    const key = `${JSON.stringify(locale)}|${JSON.stringify(options)}`;
    let formatter = cache.get(key);
    if (formatter === undefined) {
      formatter = create(locale, options);
      cache.set(key, formatter);
    }
    return formatter;
  };
}

export const getDateTimeFormat = memoizeFormatter(
  (locale, options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(locale, options)
);

export const getNumberFormat = memoizeFormatter(
  (locale, options: Intl.NumberFormatOptions) =>
    new Intl.NumberFormat(locale, options)
);

export const getRelativeTimeFormat = memoizeFormatter(
  (locale, options: Intl.RelativeTimeFormatOptions) =>
    new Intl.RelativeTimeFormat(locale, options)
);

export const getListFormat = memoizeFormatter(
  (locale, options: Intl.ListFormatOptions) =>
    new Intl.ListFormat(locale, options)
);

/**
 * The locale to format with: the app language plus the region of the system
 * locale, so an English UI on a German system formats "1.234,5" and
 * "4 Mar 2026". Combinations without locale data resolve to the language
 * (`ja` + `en-US` -> `ja`). Falls back to `appLanguage` when the system
 * locale is missing, has no region, or is not a valid tag.
 */
export function getFormattingLocale(
  appLanguage: string,
  systemLocale: string | undefined
): string {
  if (!systemLocale) return appLanguage;
  try {
    const { region } = new Intl.Locale(systemLocale);
    if (!region) return appLanguage;
    const tag = new Intl.Locale(appLanguage, { region }).toString();
    return getNumberFormat(tag, {}).resolvedOptions().locale;
  } catch (error) {
    if (error instanceof RangeError) return appLanguage;
    throw error;
  }
}

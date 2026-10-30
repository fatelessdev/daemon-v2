import { getListFormat } from './intl';

/** Human label for a snake_case, kebab-case, or spaced status, e.g. "in_review" -> "In Review". */
export function formatStatusLabel(status: string): string {
  return status
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

/**
 * Joins `items` with `locale`'s list separators and conjunction
 * (`en`: "a, b, and c", `ja`: "a、b、c"). Pass `{ type: 'disjunction' }` for
 * "or" lists.
 */
export function formatList(
  items: readonly string[],
  locale: string,
  options: Intl.ListFormatOptions = {}
): string {
  return getListFormat(locale, options).format(items);
}

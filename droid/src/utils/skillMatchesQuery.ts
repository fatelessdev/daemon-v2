/**
 * Keyword-based skill search matching.
 *
 * Splits the query into tokens on any non-alphanumeric boundary (whitespace,
 * hyphens, etc.) and requires every token to appear in the normalized
 * name/description haystack. This lets spaced queries like `fix pr` match
 * hyphenated skills like `fix-pr`. Each token is also checked against a
 * separator-stripped haystack so run-together queries like `fixpr` (e.g.
 * typed in the /skills menu, where Space is reserved for the disable
 * toggle) still match.
 */
function normalize(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ');
}

export function skillMatchesQuery(
  query: string,
  name: string,
  description?: string | null
): boolean {
  const tokens = normalize(query).split(' ').filter(Boolean);
  if (tokens.length === 0) return true;

  const haystack = normalize(`${name} ${description ?? ''}`);
  const joinedHaystack = haystack.replace(/ /g, '');
  return tokens.every(
    (token) => haystack.includes(token) || joinedHaystack.includes(token)
  );
}

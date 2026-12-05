import { expandBraces } from './expandBraces';
import { convertGlobToRegex } from './globToRegex';

/**
 * Checks if a file path matches a single glob pattern (without braces or negation)
 */
function matchesSingleGlobPattern(
  filePath: string,
  pattern: string,
  caseSensitive = true
): boolean {
  // Don't add the beginning anchor (^) to allow partial path matching which matches with Zoekt
  const regexPattern = `${convertGlobToRegex(pattern, true)}`;

  // Create regex with appropriate case sensitivity
  const regex = new RegExp(regexPattern, caseSensitive ? undefined : 'i');
  return regex.test(filePath);
}

/**
 * Checks if a file path matches a glob pattern
 * @param filePath File path to check
 * @param pattern Glob pattern (supports *, **, ?, [...], {a,b,c}, and ! for negation)
 * @param caseSensitive Whether matching should be case-sensitive
 * @returns True if the file path matches the pattern
 */
export function matchesGlobPattern(
  filePath: string,
  pattern: string,
  caseSensitive = true
): boolean {
  // Handle exclude patterns
  const isExcludePattern = pattern.startsWith('!');
  const actualPattern = isExcludePattern ? pattern.substring(1) : pattern;

  // Handle brace expansion
  if (actualPattern.includes('{') && actualPattern.includes('}')) {
    const expandedPatterns = expandBraces(actualPattern);
    const matches = expandedPatterns.some((p) =>
      matchesSingleGlobPattern(filePath, p, caseSensitive)
    );
    return isExcludePattern ? !matches : matches;
  }

  // Handle single pattern
  const matches = matchesSingleGlobPattern(
    filePath,
    actualPattern,
    caseSensitive
  );
  return isExcludePattern ? !matches : matches;
}

// Match only "*" wildcards, without interpreting regex syntax or backtracking.
export function matchesWildcard(value: string, pattern: string): boolean {
  const parts = pattern.split('*');
  if (parts.length === 1) return value === pattern;

  const prefix = parts.shift() ?? '';
  const suffix = parts.pop() ?? '';
  if (!value.startsWith(prefix) || !value.endsWith(suffix)) return false;

  let offset = prefix.length;
  const end = value.length - suffix.length;
  for (const part of parts) {
    const index = value.indexOf(part, offset);
    if (index === -1) return false;
    offset = index + part.length;
  }
  return offset <= end;
}

/** Whether one insertion, deletion, substitution, or adjacent swap turns `a` into `b`. */
export function isOneEditApart(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const restMatches = (skipA: number, skipB: number) =>
    a.slice(i + skipA) === b.slice(i + skipB);
  if (a.length > b.length) return restMatches(1, 0);
  if (a.length < b.length) return restMatches(0, 1);
  return (
    restMatches(1, 1) ||
    (a[i] === b[i + 1] && a[i + 1] === b[i] && restMatches(2, 2))
  );
}

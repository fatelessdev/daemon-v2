import {
  DROID_SHIELD_CONTEXT_RADIUS,
  DROID_SHIELD_MAX_CONTEXT_LINE_LENGTH,
} from '@factory/common/droid-shield';

import { scrubSecrets } from './scrubSecrets';

const MAX_SCRUB_PASSES = 10;

function truncateContextLine(line: string): string {
  return line.length > DROID_SHIELD_MAX_CONTEXT_LINE_LENGTH
    ? `${line.slice(0, DROID_SHIELD_MAX_CONTEXT_LINE_LENGTH - 3)}...`
    : line;
}

/**
 * Whether a raw source line matches a stored context line, accounting for
 * the truncation applied by truncateContextLine: over-length lines are
 * stored as a capped prefix plus a trailing ellipsis, so match on the
 * surviving prefix; anything else must match exactly.
 */
export function matchesPossiblyTruncatedContextLine(
  line: string,
  stored: string
): boolean {
  return stored.length === DROID_SHIELD_MAX_CONTEXT_LINE_LENGTH &&
    stored.endsWith('...')
    ? line.startsWith(stored.slice(0, -3))
    : line === stored;
}

export function buildSecretContext(
  sourceLines: string[],
  sourceFocusLine: number
): { lines: string[]; focusLine: number } {
  const start = Math.max(0, sourceFocusLine - DROID_SHIELD_CONTEXT_RADIUS);
  const end = Math.min(
    sourceLines.length,
    sourceFocusLine + DROID_SHIELD_CONTEXT_RADIUS + 1
  );
  return {
    lines: sourceLines.slice(start, end).map(truncateContextLine),
    focusLine: sourceFocusLine - start,
  };
}

export function scrubSecretContext(lines: string[]): string[] {
  return lines.map((line) => {
    let scrubbed = line;
    for (let pass = 0; pass < MAX_SCRUB_PASSES; pass += 1) {
      const next = scrubSecrets(scrubbed);
      if (next === scrubbed) return scrubbed;
      scrubbed = next;
    }
    return scrubbed;
  });
}

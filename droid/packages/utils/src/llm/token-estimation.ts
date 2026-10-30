/**
 * Approximate tokens from character count using the 4-chars-per-token heuristic.
 * Shared by CompactionManager, context telemetry, and streaming chunk accounting.
 */
export function approxTokensFromChars(chars: number): number {
  return Math.ceil(chars / 4);
}

function weightedLength(utf8Bytes: number, codeUnits: number): number {
  return Math.max(
    utf8Bytes,
    codeUnits + Math.ceil((utf8Bytes - codeUnits) * 1.5)
  );
}

/**
 * Character count to feed the 4-chars-per-token heuristic, weighted so
 * multi-byte text is not under-counted. CJK and emoji-heavy text tokenizes at
 * roughly one token per character, but counted as UTF-16 code units it looks
 * 3-4x smaller than it is, letting a transcript that "fits" blow past the
 * provider window. ASCII is unaffected.
 */
export function tokenWeightedLength(text: string): number {
  return weightedLength(Buffer.byteLength(text, 'utf8'), text.length);
}

/**
 * Conservative token estimate for plain text, including multi-byte text.
 * Use for prompt fragments rather than structured conversation messages.
 */
export function estimateTextTokens(text: string): number {
  return approxTokensFromChars(tokenWeightedLength(text));
}

/**
 * Longest prefix of `text` whose {@link estimateTextTokens} estimate fits
 * `budgetTokens`. Never splits a code point.
 */
export function truncateTextToTokenBudget(
  text: string,
  budgetTokens: number
): string {
  const maxLength = budgetTokens * 4;
  if (tokenWeightedLength(text) <= maxLength) return text;

  let utf8Bytes = 0;
  let end = 0;
  for (const character of text) {
    utf8Bytes += Buffer.byteLength(character, 'utf8');
    if (weightedLength(utf8Bytes, end + character.length) > maxLength) break;
    end += character.length;
  }
  return text.slice(0, end);
}

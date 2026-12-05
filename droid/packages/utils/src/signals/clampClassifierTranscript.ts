const TRUNCATION_MARKER = '\n…[conversation truncated for classification]…\n';

/**
 * Clamp a serialized classifier transcript to `maxChars`, keeping the head
 * (original user intent) and the tail (latest outcome) and dropping the
 * middle behind a marker. Pure and deterministic, so every request that
 * clamps the same transcript to the same bound sends identical bytes.
 *
 * Cuts land on line boundaries: a per-message id prefix (`ROLE [id=...]`)
 * always starts a line and holds no newline, so trimming the head back to its
 * last newline and the tail forward past its first keeps every id intact
 * across the seam instead of leaving a garbled partial id for a rubric to
 * echo.
 */
export function clampClassifierTranscript(
  serialized: string,
  maxChars: number
): { text: string; truncated: boolean } {
  if (serialized.length <= maxChars) {
    return { text: serialized, truncated: false };
  }
  // A cap that cannot bound anything keeps only the marker. A NaN cap makes
  // every slice arithmetic NaN and `slice(NaN)` is `slice(0)`, so the whole
  // transcript would come back over the cap instead of under it.
  const budget =
    maxChars > TRUNCATION_MARKER.length
      ? maxChars - TRUNCATION_MARKER.length
      : 0;
  const headBudget = Math.floor(budget / 2);
  const tailBudget = budget - headBudget;
  let head = serialized.slice(0, headBudget);
  const lastNewline = head.lastIndexOf('\n');
  if (lastNewline > 0) head = head.slice(0, lastNewline);
  let tail = serialized.slice(serialized.length - tailBudget);
  const firstNewline = tail.indexOf('\n');
  if (firstNewline !== -1) tail = tail.slice(firstNewline + 1);
  // Join, not `+`: the slices share the whole transcript's buffer (V8 copies
  // slices shorter than 13 chars; these run to hundreds of thousands), and a
  // `+` rope keeps that buffer alive until the clip is flattened. On the tested
  // runtimes (Bun 1.4.4 and Node 22.23.4), encoding a bare clip flattens it in
  // place, but a caller that wraps the clip first, as the issue-tracker prefix
  // does, can leave the inner rope retaining the source; join copies the kept
  // text.
  return { text: [head, TRUNCATION_MARKER, tail].join(''), truncated: true };
}

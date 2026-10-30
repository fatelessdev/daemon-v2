import { generateUnifiedDiff, getDiffLineStats } from '@factory/utils/text';

import { normalizeDiffLineArray } from '@/utils/diffLinePayload';
import { ParsedToolResult } from '@/utils/types';

import type { DiffLineStats } from '@factory/utils/text';

interface DiffData {
  oldContent: string;
  newContent: string;
  filePath: string;
}

type JsonParseOutcome = { ok: true; value: unknown } | { ok: false };

function tryParseJson(text: string): JsonParseOutcome {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    // Non-JSON results are expected here (plain-text tool output, legacy
    // formats); report the outcome instead of throwing.
    return { ok: false };
  }
}

function isDiffData(value: unknown): value is DiffData {
  return (
    typeof value === 'object' &&
    value !== null &&
    'oldContent' in value &&
    typeof value.oldContent === 'string' &&
    'newContent' in value &&
    typeof value.newContent === 'string'
  );
}

/**
 * Reads the executor-provided edit counts from a result payload. These are
 * the canonical counts: they are computed from the full diff at execution
 * time and survive preview compaction, which may slice diffLines down or
 * replace it with a placeholder entirely.
 */
function readExecutorStats(value: object): DiffLineStats | undefined {
  if (!('linesAdded' in value) || !('linesRemoved' in value)) {
    return undefined;
  }
  const { linesAdded, linesRemoved } = value;
  if (
    typeof linesAdded === 'number' &&
    Number.isInteger(linesAdded) &&
    linesAdded >= 0 &&
    typeof linesRemoved === 'number' &&
    Number.isInteger(linesRemoved) &&
    linesRemoved >= 0
  ) {
    return { additions: linesAdded, deletions: linesRemoved };
  }
  return undefined;
}

export function parseToolResultForDiff(result: string): ParsedToolResult {
  // Canonical format: JSON with a diffLines preview and authoritative counts.
  const json = tryParseJson(result);
  const parsed = json.ok ? json.value : undefined;
  if (typeof parsed === 'object' && parsed !== null) {
    const executorStats = readExecutorStats(parsed);
    const rawDiffLines = 'diffLines' in parsed ? parsed.diffLines : undefined;
    const normalizedDiffLines = Array.isArray(rawDiffLines)
      ? normalizeDiffLineArray(rawDiffLines)
      : undefined;

    if (normalizedDiffLines) {
      // Sessions persisted before counts were emitted fall back to counting
      // whatever diff lines survived compaction.
      return {
        message: '',
        diffLines: normalizedDiffLines,
        diffStats: executorStats ?? getDiffLineStats(normalizedDiffLines),
      };
    }

    if (executorStats) {
      // Compaction destroyed the diff lines entirely; the scalar counts
      // survive and still describe the edit accurately.
      return { message: '', diffStats: executorStats };
    }
  }

  // Legacy format: message followed by a DIFF_DATA payload holding the full
  // file contents. Normalize it into the canonical diffLines + stats shape so
  // components have exactly one representation to consume.
  const diffMarker = '\n\n---DIFF_DATA---\n';
  const diffIndex = result.indexOf(diffMarker);

  if (diffIndex === -1) {
    return { message: result };
  }

  const message = result.substring(0, diffIndex);
  const diffDataJson = tryParseJson(
    result.substring(diffIndex + diffMarker.length)
  );

  if (!diffDataJson.ok || !isDiffData(diffDataJson.value)) {
    return { message: result };
  }

  const diffLines = generateUnifiedDiff(
    diffDataJson.value.oldContent,
    diffDataJson.value.newContent,
    3
  );
  return { message, diffLines, diffStats: getDiffLineStats(diffLines) };
}

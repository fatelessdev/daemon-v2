import {
  formatTruncatedItemsMarker,
  getDiffLineStats,
  getTruncatedItemsCount,
} from '@factory/utils/text';

import type { DiffLine } from '@/utils/types';

import type { EditToolResult } from '@factory/droid-sdk-core/protocol/tools';

const MAX_RESULT_DIFF_LINES = 1000;

const DIFF_LINE_TYPES = new Set<DiffLine['type']>([
  'unchanged',
  'added',
  'removed',
]);

function isDiffLineType(value: unknown): value is DiffLine['type'] {
  return (
    typeof value === 'string' && DIFF_LINE_TYPES.has(value as DiffLine['type'])
  );
}

function normalizeLineNumber(
  value: unknown
): DiffLine['lineNumber'] | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const lineNumberValue = value as { old?: unknown; new?: unknown };
  const oldLine =
    typeof lineNumberValue.old === 'number' ? lineNumberValue.old : undefined;
  const newLine =
    typeof lineNumberValue.new === 'number' ? lineNumberValue.new : undefined;

  if (oldLine === undefined && newLine === undefined) {
    return undefined;
  }

  return {
    ...(oldLine !== undefined && { old: oldLine }),
    ...(newLine !== undefined && { new: newLine }),
  };
}

function normalizeDiffLine(value: unknown): DiffLine | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const candidate = value as {
    type?: unknown;
    content?: unknown;
    lineNumber?: unknown;
  };

  if (
    !isDiffLineType(candidate.type) ||
    typeof candidate.content !== 'string'
  ) {
    return null;
  }

  const lineNumber = normalizeLineNumber(candidate.lineNumber);

  return {
    type: candidate.type,
    content: candidate.content.replace(/\r/g, ''),
    ...(lineNumber && { lineNumber }),
  };
}

function createTruncatedDiffLineMarker(removedCount: number): DiffLine {
  return {
    type: 'unchanged',
    content: formatTruncatedItemsMarker(removedCount),
  };
}

/**
 * Keeps the first `maxLines` of a diff and ends it with a marker counting the
 * rest. A marker left by an earlier cut counts as the lines it stands for, so
 * a diff cut twice still reports every line it dropped.
 */
export function capDiffLines(
  diffLines: DiffLine[],
  maxLines: number
): DiffLine[] {
  const last = diffLines.at(-1);
  const alreadyDropped =
    last?.type === 'unchanged' && !last.lineNumber
      ? getTruncatedItemsCount(last.content)
      : undefined;
  const lines =
    alreadyDropped === undefined ? diffLines : diffLines.slice(0, -1);
  if (lines.length <= maxLines) return diffLines;
  return [
    ...lines.slice(0, maxLines),
    createTruncatedDiffLineMarker(
      lines.length - maxLines + (alreadyDropped ?? 0)
    ),
  ];
}

/**
 * The result a file tool stores for a change to an existing file. The counts
 * cover the whole change, so a reader takes them from here and never from
 * counting `diffLines`: those stop at `MAX_RESULT_DIFF_LINES`, which keeps a
 * rewrite of a large file from storing it a second time as a diff, and a
 * preview of the result keeps fewer still.
 */
export function toFileDiffResult({
  filePath,
  diffLines,
  systemReminder,
}: {
  filePath: string;
  diffLines: DiffLine[];
  systemReminder: string | null;
}): EditToolResult {
  const { additions, deletions } = getDiffLineStats(diffLines);
  return {
    success: true,
    file_path: filePath,
    diffLines: capDiffLines(diffLines, MAX_RESULT_DIFF_LINES),
    linesAdded: additions,
    linesRemoved: deletions,
    ...(systemReminder && { systemReminder }),
  };
}

export function normalizeDiffLineArray(value: unknown): DiffLine[] | null {
  if (!Array.isArray(value)) {
    return null;
  }

  if (value.length === 0) {
    return [];
  }

  let sawStructuredDiffLine = false;
  const normalized: DiffLine[] = [];

  for (const item of value) {
    const normalizedLine = normalizeDiffLine(item);
    if (normalizedLine) {
      normalized.push(normalizedLine);
      sawStructuredDiffLine = true;
      continue;
    }

    const removedCount = getTruncatedItemsCount(item);
    if (removedCount !== undefined) {
      normalized.push(createTruncatedDiffLineMarker(removedCount));
      continue;
    }

    return null;
  }

  return sawStructuredDiffLine ? normalized : null;
}

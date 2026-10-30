import type { DiffLine } from '@/utils/types';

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

/** Stands in for the items a compacted tool-result preview dropped from an array. */
export function formatTruncatedItemsMarker(removedCount: number): string {
  return `[... truncated ${removedCount} items]`;
}

export function getTruncatedItemsCount(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /^\[\.\.\. truncated (\d+) items\]$/.exec(value);
  return match ? Number(match[1]) : undefined;
}

export function createTruncatedDiffLineMarker(removedCount: number): DiffLine {
  return {
    type: 'unchanged',
    content: formatTruncatedItemsMarker(removedCount),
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

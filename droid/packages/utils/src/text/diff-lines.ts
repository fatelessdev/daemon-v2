import * as Diff from 'diff';

import { hasNoCommonDiffLines } from './diff';
import { getDiffLineStats } from './getDiffLineStats';

import type { DiffLine, DiffLineSegment, DiffLineStats } from './types';

/**
 * The lines of a file's text, as a diff counts them: CRLF reads as LF, and a
 * trailing newline ends the last line instead of starting an empty one.
 */
export function fileLines(text: string): string[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * Stands in for the items a compacted tool-result preview dropped from an
 * array; a diff cut short ends with it as an unnumbered unchanged line.
 */
export function formatTruncatedItemsMarker(removedCount: number): string {
  return `[... truncated ${removedCount} items]`;
}

export function getTruncatedItemsCount(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /^\[\.\.\. truncated (\d+) items\]$/.exec(value);
  return match ? Number(match[1]) : undefined;
}

/**
 * Stands in for the unchanged lines a diff skips between two changed regions;
 * a diff carries it as an unnumbered unchanged line.
 */
function formatUnchangedLinesMarker(hiddenCount: number): string {
  return `... ${hiddenCount} unchanged lines ...`;
}

/** The unchanged lines a separator stands for; undefined for any other text. */
export function getUnchangedLinesCount(value: string): number | undefined {
  const match = /^\.\.\. (\d+) unchanged lines \.\.\.$/.exec(value);
  return match ? Number(match[1]) : undefined;
}

/**
 * Whether a diff line stands for lines the diff leaves out (the separator
 * between two changed regions, or the marker that ends a diff cut short)
 * rather than for a line of the file. A line of the file may come without a
 * number, so a marker is told by what it says.
 */
export function isOmittedLinesMarker(line: {
  type: string;
  content: string;
  lineNumber?: unknown;
}): boolean {
  return (
    line.type === 'unchanged' &&
    !line.lineNumber &&
    (getUnchangedLinesCount(line.content) !== undefined ||
      getTruncatedItemsCount(line.content) !== undefined)
  );
}

/**
 * Generate a unified diff between two strings
 * @param oldContent Original content
 * @param newContent Modified content
 * @param contextLines Number of context lines to show around changes (default: 3)
 * @returns Array of diff lines
 */
export function generateUnifiedDiff(
  oldContent: string,
  newContent: string,
  contextLines: number = 3
): DiffLine[] {
  const rawOld =
    typeof oldContent === 'string' ? oldContent : String(oldContent ?? '');
  const rawNew =
    typeof newContent === 'string' ? newContent : String(newContent ?? '');

  // Fast-path: both empty
  if (!rawOld && !rawNew) {
    return [];
  }

  // The fast paths hand raw text to fileLines, which normalizes CRLF itself;
  // normalizing twice would also strip a lone \r left before a CRLF.
  if (!rawOld) {
    return fileLines(rawNew).map((content, index) => ({
      type: 'added',
      content,
      lineNumber: { new: index + 1 },
    }));
  }

  if (!rawNew) {
    return fileLines(rawOld).map((content, index) => ({
      type: 'removed',
      content,
      lineNumber: { old: index + 1 },
    }));
  }

  const safeOld = rawOld.replace(/\r\n/g, '\n');
  const safeNew = rawNew.replace(/\r\n/g, '\n');
  const diffLines: DiffLine[] = [];

  // Disjoint inputs have exactly one minimal replacement. All ambiguous
  // inputs retain jsdiff's original search and matching behavior.
  const changes = hasNoCommonDiffLines(safeOld, safeNew)
    ? [
        { value: safeOld, removed: true, added: false },
        { value: safeNew, added: true, removed: false },
      ]
    : Diff.diffLines(safeOld, safeNew);

  let oldLineNum = 1;
  let newLineNum = 1;
  let hasChanges = false;

  const pushUnchanged = (lines: string[]) => {
    for (const line of lines) {
      diffLines.push({
        type: 'unchanged',
        content: line,
        lineNumber: { old: oldLineNum++, new: newLineNum++ },
      });
    }
  };

  // First pass: check if there are any actual changes
  for (const change of changes) {
    if (change.added || change.removed) {
      hasChanges = true;
      break;
    }
  }

  if (!hasChanges) {
    return [];
  }

  // Find the first and last change indices
  let firstChangeIndex = -1;
  let lastChangeIndex = -1;
  for (const [i, change] of changes.entries()) {
    if (change.added || change.removed) {
      if (firstChangeIndex === -1) firstChangeIndex = i;
      lastChangeIndex = i;
    }
  }

  for (const [i, change] of changes.entries()) {
    const lines = (change.value || '').split('\n').filter(
      (_, idx, arr) =>
        // Remove empty last line if it's a result of split
        !(idx === arr.length - 1 && arr[idx] === '')
    );

    if (change.added) {
      // Lines added
      for (const line of lines) {
        diffLines.push({
          type: 'added',
          content: line,
          lineNumber: { new: newLineNum++ },
        });
      }
    } else if (change.removed) {
      // Lines removed
      for (const line of lines) {
        diffLines.push({
          type: 'removed',
          content: line,
          lineNumber: { old: oldLineNum++ },
        });
      }
    } else if (i < firstChangeIndex) {
      // Skip unchanged lines at the very start if they're far from first change
      const linesToSkip = Math.max(0, lines.length - contextLines);
      if (linesToSkip > 0) {
        oldLineNum += linesToSkip;
        newLineNum += linesToSkip;
        // Show only the last contextLines before the first change
        pushUnchanged(lines.slice(linesToSkip));
      } else {
        // Show all lines if within context range
        pushUnchanged(lines);
      }
    } else if (i > lastChangeIndex) {
      // Skip unchanged lines at the very end if they're far from last change
      // Show only the first contextLines after the last change
      const linesToShow = Math.min(contextLines, lines.length);
      pushUnchanged(lines.slice(0, linesToShow));
      // Skip the rest
      oldLineNum += lines.length - linesToShow;
      newLineNum += lines.length - linesToShow;
    } else if (lines.length <= contextLines * 2) {
      // Handle unchanged lines between changes
      // Show all lines if the block is small
      pushUnchanged(lines);
    } else {
      // Show context lines at start
      pushUnchanged(lines.slice(0, contextLines));

      // Add separator if there are hidden lines
      const hiddenLines = lines.length - contextLines * 2;
      if (hiddenLines > 0) {
        diffLines.push({
          type: 'unchanged',
          content: formatUnchangedLinesMarker(hiddenLines),
        });
        oldLineNum += hiddenLines;
        newLineNum += hiddenLines;
      }

      // Show context lines at end
      pushUnchanged(
        lines.slice(Math.max(lines.length - contextLines, contextLines))
      );
    }
  }

  return diffLines;
}

export function countUnifiedDiffLines(diff: string | undefined): DiffLineStats {
  if (!diff) return { additions: 0, deletions: 0 };

  let inHunk = false;
  return diff.split('\n').reduce<DiffLineStats>(
    (stats, line) => {
      if (line.startsWith('diff --git')) {
        inHunk = false;
        return stats;
      }
      if (line.startsWith('@@')) {
        inHunk = true;
        return stats;
      }
      if (!inHunk) {
        return stats;
      }
      if (line.startsWith('+')) {
        stats.additions += 1;
      } else if (line.startsWith('-')) {
        stats.deletions += 1;
      }
      return stats;
    },
    { additions: 0, deletions: 0 }
  );
}

/**
 * Canonical formatter for diff stats. Every surface that summarizes a diff
 * (status lines, summaries) formats through this function so the output is
 * identical regardless of where the stats came from.
 */
export function formatDiffStats(stats: DiffLineStats): string {
  const { additions, deletions } = stats;

  const parts: string[] = [];
  if (additions > 0) parts.push(`+${additions} added`);
  if (deletions > 0) parts.push(`-${deletions} removed`);

  return parts.length > 0 ? `(${parts.join(', ')})` : '(no changes)';
}

export function getDiffSummary(diffLines: DiffLine[]): string {
  return formatDiffStats(getDiffLineStats(diffLines));
}

/**
 * Smart truncation that shows all changes and collapses only unchanged sections
 * @param diffLines Array of diff lines
 * @param contextLines Number of context lines to show around changes (default: 3)
 * @param maxUnchangedBlock Maximum consecutive unchanged lines to show (default: 6)
 * @returns Smart truncated diff lines
 */
export function smartTruncateDiff(
  diffLines: DiffLine[],
  contextLines: number = 3,
  maxUnchangedBlock: number = 6
): DiffLine[] {
  const result: DiffLine[] = [];
  let unchangedBuffer: DiffLine[] = [];

  for (const line of diffLines) {
    if (line.type === 'unchanged' && line.lineNumber) {
      // Accumulate unchanged lines
      unchangedBuffer.push(line);
    } else if (line.type === 'added' || line.type === 'removed') {
      // Found a change, process the unchanged buffer
      if (unchangedBuffer.length > 0) {
        if (unchangedBuffer.length <= maxUnchangedBlock) {
          // Show all unchanged lines if the block is small
          result.push(...unchangedBuffer);
        } else {
          // Show context lines before the change
          const beforeContext = unchangedBuffer.slice(-contextLines);
          const hiddenCount = unchangedBuffer.length - contextLines;

          // Add context lines at the start if this is not the first block
          if (result.length > 0 && hiddenCount > contextLines) {
            result.push(...unchangedBuffer.slice(0, contextLines));
            result.push({
              type: 'unchanged',
              content: formatUnchangedLinesMarker(hiddenCount - contextLines),
            });
          }

          result.push(...beforeContext);
        }
        unchangedBuffer = [];
      }

      // Add the changed line
      result.push(line);
    } else {
      // Separator or other non-line content
      if (unchangedBuffer.length > 0) {
        // Process any buffered unchanged lines
        if (unchangedBuffer.length <= maxUnchangedBlock) {
          result.push(...unchangedBuffer);
        } else {
          result.push(...unchangedBuffer.slice(0, contextLines));
          const hiddenCount = unchangedBuffer.length - contextLines * 2;
          if (hiddenCount > 0) {
            result.push({
              type: 'unchanged',
              content: formatUnchangedLinesMarker(hiddenCount),
            });
          }
          result.push(...unchangedBuffer.slice(-contextLines));
        }
        unchangedBuffer = [];
      }
      result.push(line);
    }
  }

  // Process any remaining unchanged lines at the end
  if (unchangedBuffer.length > 0) {
    if (unchangedBuffer.length <= maxUnchangedBlock) {
      result.push(...unchangedBuffer);
    } else {
      result.push(...unchangedBuffer.slice(0, contextLines));
      const hiddenCount = unchangedBuffer.length - contextLines;
      if (hiddenCount > 0) {
        result.push({
          type: 'unchanged',
          content: formatUnchangedLinesMarker(hiddenCount),
        });
      }
    }
  }

  return result;
}

/**
 * Find common prefix/suffix between two strings and split into segments.
 * Inspired by diff-so-fancy's DiffHighlight approach: instead of word-level
 * diffing that produces multiple disjoint highlights, find the single
 * contiguous changed region by locating common prefix and suffix.
 */
function highlightPairPrefixSuffix(
  oldText: string,
  newText: string
): { oldSegs: DiffLineSegment[]; newSegs: DiffLineSegment[] } {
  const oldChars = [...oldText];
  const newChars = [...newText];

  // Find common prefix length
  let prefixLen = 0;
  while (
    prefixLen < oldChars.length &&
    prefixLen < newChars.length &&
    oldChars[prefixLen] === newChars[prefixLen]
  ) {
    prefixLen++;
  }

  // Find common suffix length (don't overlap with prefix)
  let suffixLen = 0;
  while (
    suffixLen < oldChars.length - prefixLen &&
    suffixLen < newChars.length - prefixLen &&
    oldChars[oldChars.length - 1 - suffixLen] ===
      newChars[newChars.length - 1 - suffixLen]
  ) {
    suffixLen++;
  }

  const oldPrefix = oldChars.slice(0, prefixLen).join('');
  const oldMid = oldChars
    .slice(prefixLen, oldChars.length - suffixLen)
    .join('');
  const oldSuffix = oldChars.slice(oldChars.length - suffixLen).join('');

  const newPrefix = newChars.slice(0, prefixLen).join('');
  const newMid = newChars
    .slice(prefixLen, newChars.length - suffixLen)
    .join('');
  const newSuffix = newChars.slice(newChars.length - suffixLen).join('');

  // Interestingness check: only highlight if we're highlighting a subset of the
  // line. If the prefix is only whitespace and the suffix is empty (or vice
  // versa), the entire meaningful content changed -- skip highlighting.
  const prefixInteresting = oldPrefix.trim().length > 0;
  const suffixInteresting = oldSuffix.trim().length > 0;

  if (!prefixInteresting && !suffixInteresting) {
    return {
      oldSegs: [{ text: oldText, highlighted: false }],
      newSegs: [{ text: newText, highlighted: false }],
    };
  }

  const buildSegments = (
    prefix: string,
    mid: string,
    suffix: string
  ): DiffLineSegment[] => {
    const segs: DiffLineSegment[] = [];
    if (prefix) segs.push({ text: prefix, highlighted: false });
    if (mid) segs.push({ text: mid, highlighted: true });
    if (suffix) segs.push({ text: suffix, highlighted: false });
    if (segs.length === 0) segs.push({ text: '', highlighted: false });
    return segs;
  };

  return {
    oldSegs: buildSegments(oldPrefix, oldMid, oldSuffix),
    newSegs: buildSegments(newPrefix, newMid, newSuffix),
  };
}

/**
 * Compute word-level diffs for paired removed/added lines using a common
 * prefix/suffix strategy (inspired by diff-so-fancy). Produces at most one
 * contiguous highlighted region per line.
 * Returns null when line counts don't match (can't pair).
 */
export function computeWordDiffs(
  removedLines: DiffLine[],
  addedLines: DiffLine[]
): {
  removedSegments: DiffLineSegment[][];
  addedSegments: DiffLineSegment[][];
} | null {
  if (removedLines.length === 0 || addedLines.length === 0) {
    return null;
  }
  if (removedLines.length !== addedLines.length) {
    return null;
  }

  const removedSegments: DiffLineSegment[][] = [];
  const addedSegments: DiffLineSegment[][] = [];

  for (const [i, removedLine] of removedLines.entries()) {
    const addedLine = addedLines[i];
    if (addedLine === undefined) return null;
    const oldText = removedLine.content;
    const newText = addedLine.content;

    const { oldSegs, newSegs } = highlightPairPrefixSuffix(oldText, newText);
    removedSegments.push(oldSegs);
    addedSegments.push(newSegs);
  }

  return { removedSegments, addedSegments };
}

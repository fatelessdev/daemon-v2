/**
 * Pull-request layer manifests: shared parsing, validation, and slicing.
 *
 * A layer manifest partitions a PR's synthesized unified diff into named
 * slices without storing any diff content — only coordinates (file paths and
 * line ranges keyed by the diff's SHAs). The universe being partitioned is
 * the diff's changed lines: added lines addressed on the `new` side (head
 * commit numbering) and deleted lines on the `old` side (base / merge-base
 * numbering). Context lines belong to no layer.
 *
 * The CLI validates strictly before submission; the backend validates
 * tolerantly on read (report). The frontend uses
 * `slicePullRequestDiff` to render one layer's portion of the
 * already-fetched diff.
 *
 * Code Review search text is split into terms here too, so the backend
 * search and the frontend list match the same words and phrases.
 */
import {
  PullRequestCheckStatus,
  PullRequestDiffSide,
  PullRequestFieldGroup,
  PullRequestLayerValidationStatus,
  PullRequestMergeBlockerKind,
  PullRequestMergeConflictState,
  PullRequestMergeState,
  PullRequestProvider,
  PullRequestReviewDecision,
  PullRequestState,
  PullRequestWalkthroughChangeImpact,
} from '@factory/common/api/pull-requests';
import {
  DaemonPullRequestState,
  DaemonPullRequestUnavailableReason,
} from '@factory/droid-sdk-core/protocol/daemon';

import { GitProvider, parseSupportedOrSelfHostedPullRequest } from '../git';
import { PullRequestReadiness } from './enums';

import type {
  PullRequestParsedDiffFile,
  PullRequestParsedDiffHunk,
} from './types';
import type {
  PullRequestCodeRef,
  PullRequestDiffCoverage,
  PullRequestDiffCoverageFile,
  PullRequestDiffSegment,
  PullRequestEntry,
  PullRequestLayerCoverageGap,
  PullRequestLayerEmptySegment,
  PullRequestLayerManifest,
  PullRequestLayerOverlap,
  PullRequestLayerValidation,
  PullRequestMetadataEntry,
  PullRequestSublayerIssues,
} from '@factory/common/api/pull-requests';
import type {
  DaemonPullRequestRecord,
  DaemonPullRequestStatus,
} from '@factory/droid-sdk-core/protocol/daemon';

export {
  PULL_REQUEST_SEARCH_CHECKS_STATUSES,
  PULL_REQUEST_SEARCH_LOGIN_KEYS,
  PULL_REQUEST_SEARCH_SORT_NAMES,
  PULL_REQUEST_SEARCH_STATUS_STATES,
} from './constants';
export {
  PullRequestGeneratedFileKind,
  PullRequestReadiness,
  PullRequestSearchKey,
  PullRequestSearchQueryIssueCode,
  PullRequestSearchQueryNoteCode,
  PullRequestSearchQuerySegmentKind,
} from './enums';
export {
  createPullRequestGeneratedAttributeReader,
  getPullRequestGeneratedPathKind,
  hasPullRequestGeneratedHeader,
} from './generated-files';
export { getPullRequestMovedCode } from './moved-code';
export {
  formatPullRequestSearchValue,
  getPullRequestSearchAppliedStates,
  getPullRequestSearchKeyValues,
  getPullRequestSearchLegacyStatus,
  getPullRequestSearchQueryTokenAt,
  getPullRequestSearchStates,
  getPullRequestSearchTerms,
  isPullRequestSearchKeySupported,
  parsePullRequestSearchQuery,
} from './search-query';
export type {
  PullRequestMovedCode,
  PullRequestMovedCodeBlock,
  PullRequestMovedCodeCounterpart,
  PullRequestMovedCodeFileLines,
  PullRequestMovedCodeLine,
  PullRequestMovedCodeRange,
  PullRequestParsedDiffFile,
  PullRequestParsedDiffHunk,
  PullRequestParsedSearchQuery,
  PullRequestSearchQueryIssue,
  PullRequestSearchQuerySegment,
  PullRequestSearchQueryToken,
} from './types';

// ── Unified diff parsing ────────────────────────────────────────────────────

const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const DEV_NULL = '/dev/null';

function stripPathPrefix(raw: string): string {
  // Git ends a `---`/`+++` path that holds a space with a tab.
  const path = raw.endsWith('\t') ? raw.slice(0, -1) : raw;
  if (path === DEV_NULL) return path;
  return path.startsWith('a/') || path.startsWith('b/') ? path.slice(2) : path;
}

interface FileAccumulator {
  deletedFile?: boolean;
  gitOldPath?: string;
  gitNewPath?: string;
  minusPath?: string;
  plusPath?: string;
  renameFrom?: string;
  renameTo?: string;
  newFile?: boolean;
  headerLines: string[];
  hunks: PullRequestParsedDiffHunk[];
}

function finishFile(accumulator: FileAccumulator): PullRequestParsedDiffFile {
  const oldPath =
    accumulator.renameFrom ??
    (accumulator.minusPath !== undefined && accumulator.minusPath !== DEV_NULL
      ? accumulator.minusPath
      : undefined) ??
    accumulator.gitOldPath;
  const newPath =
    accumulator.renameTo ??
    (accumulator.plusPath !== undefined && accumulator.plusPath !== DEV_NULL
      ? accumulator.plusPath
      : undefined) ??
    (accumulator.plusPath === DEV_NULL ? undefined : accumulator.gitNewPath);
  const path = newPath ?? oldPath ?? '';
  const previousPath =
    newPath !== undefined && oldPath !== undefined && oldPath !== newPath
      ? oldPath
      : undefined;
  const changeKind =
    accumulator.newFile === true || accumulator.minusPath === DEV_NULL
      ? 'added'
      : accumulator.deletedFile === true || accumulator.plusPath === DEV_NULL
        ? 'deleted'
        : accumulator.renameFrom !== undefined ||
            accumulator.renameTo !== undefined ||
            previousPath !== undefined
          ? 'renamed'
          : 'modified';
  return {
    path,
    changeKind,
    ...(previousPath !== undefined ? { previousPath } : {}),
    header: `${accumulator.headerLines.join('\n')}\n`,
    hunks: accumulator.hunks,
  };
}

/**
 * Parses a synthesized unified PR diff into per-file blocks with changed-line
 * numbers per side. Tolerant of GitLab patches that embed their own
 * `---`/`+++` headers and of pure renames without hunks.
 */
export function parsePullRequestDiff(
  diff: string
): PullRequestParsedDiffFile[] {
  const files: PullRequestParsedDiffFile[] = [];
  const lines = diff.split('\n');
  // The final newline of a well-formed diff yields one empty trailing entry.
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  let current: FileAccumulator | undefined;
  let hunkLines: string[] = [];
  let hunkOld: number[] = [];
  let hunkNew: number[] = [];
  let hunkOldStart = 0;
  let hunkNewStart = 0;
  let hunkOldCount = 0;
  let hunkNewCount = 0;
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  const finishHunk = () => {
    if (!inHunk || !current) return;
    current.hunks.push({
      raw: `${hunkLines.join('\n')}\n`,
      oldStart: hunkOldStart,
      oldCount: hunkOldCount,
      newStart: hunkNewStart,
      newCount: hunkNewCount,
      oldLines: hunkOld,
      newLines: hunkNew,
    });
    hunkLines = [];
    hunkOld = [];
    hunkNew = [];
    inHunk = false;
  };
  const finishCurrentFile = () => {
    finishHunk();
    if (current) {
      files.push(finishFile(current));
      current = undefined;
    }
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      finishCurrentFile();
      current = { headerLines: [line], hunks: [] };
      // Best-effort split; the `---`/`+++`/`rename` lines below take
      // precedence, so this only decides pure renames of exotic paths.
      const match = line.match(/^diff --git a\/(.*) b\/(.*)$/);
      if (match) {
        current.gitOldPath = match[1];
        current.gitNewPath = match[2];
      }
      continue;
    }
    if (!current) {
      // Preamble before the first file block; nothing to anchor it to.
      continue;
    }

    const hunkMatch = line.match(HUNK_HEADER_PATTERN);
    if (hunkMatch) {
      finishHunk();
      inHunk = true;
      hunkLines = [line];
      oldLine = Number(hunkMatch[1]);
      newLine = Number(hunkMatch[3]);
      hunkOldStart = oldLine;
      hunkNewStart = newLine;
      hunkOldCount = Number(hunkMatch[2] ?? 1);
      hunkNewCount = Number(hunkMatch[4] ?? 1);
      continue;
    }

    if (inHunk) {
      if (line.startsWith('+')) {
        hunkLines.push(line);
        hunkNew.push(newLine);
        newLine++;
      } else if (line.startsWith('-')) {
        hunkLines.push(line);
        hunkOld.push(oldLine);
        oldLine++;
      } else if (line.startsWith(' ') || line === '') {
        // Some providers serialize empty context lines as truly empty.
        hunkLines.push(line);
        oldLine++;
        newLine++;
      } else if (line.startsWith('\\')) {
        // "\ No newline at end of file" affects no line counters.
        hunkLines.push(line);
      } else {
        // Unrecognized content ends the hunk; fall through to header mode.
        finishHunk();
        current.headerLines.push(line);
      }
      continue;
    }

    current.headerLines.push(line);
    if (line.startsWith('new file mode ')) {
      current.newFile = true;
    } else if (line.startsWith('deleted file mode ')) {
      current.deletedFile = true;
    } else if (line.startsWith('--- ')) {
      current.minusPath = stripPathPrefix(line.slice(4));
    } else if (line.startsWith('+++ ')) {
      current.plusPath = stripPathPrefix(line.slice(4));
    } else if (line.startsWith('rename from ')) {
      current.renameFrom = line.slice('rename from '.length);
    } else if (line.startsWith('rename to ')) {
      current.renameTo = line.slice('rename to '.length);
    }
  }
  finishCurrentFile();

  return files;
}

// ── Changed-line set arithmetic ─────────────────────────────────────────────

interface SideSets {
  old: Set<number>;
  new: Set<number>;
}

/**
 * Synthetic changed-line marker for header-only file blocks such as pure
 * renames, mode changes, submodules, and binary files.
 * Real hunk lines are 1-based, so 0 never collides with one. The marker
 * makes a rename claimable by, and reportable as a coverage gap for,
 * file-level segments; ranged segments address real lines and never select
 * it, and manifest segment schemas require `startLine >= 1`, so external
 * coordinates cannot target the marker directly.
 */
const HEADER_ONLY_MARKER_LINE = 0;

function collectChangedLines(
  files: PullRequestParsedDiffFile[]
): Map<string, SideSets> {
  const byPath = new Map<string, SideSets>();
  for (const file of files) {
    const sets: SideSets = { old: new Set(), new: new Set() };
    for (const hunk of file.hunks) {
      for (const line of hunk.oldLines) sets.old.add(line);
      for (const line of hunk.newLines) sets.new.add(line);
    }
    // A header-only block is still a change a layer must own; without a
    // coverable unit it could never appear in any generated layer.
    if (file.hunks.length === 0) {
      const side = file.changeKind === 'deleted' ? sets.old : sets.new;
      side.add(HEADER_ONLY_MARKER_LINE);
    }
    byPath.set(file.path, sets);
  }
  return byPath;
}

function sideSet(sets: SideSets, side: PullRequestDiffSide): Set<number> {
  return side === PullRequestDiffSide.Old ? sets.old : sets.new;
}

const SIDES = [PullRequestDiffSide.Old, PullRequestDiffSide.New];

/**
 * The changed lines a segment list selects, per path and side, intersected
 * with the diff's actual changed lines. `matchedNothing` is true when at
 * least one segment selected no changed line at all — the strongest hint of
 * stale coordinates.
 */
function normalizeSegments(
  segments: PullRequestDiffSegment[],
  universe: Map<string, SideSets>
): { selection: Map<string, SideSets>; matchedNothing: boolean } {
  const selection = new Map<string, SideSets>();
  let matchedNothing = false;

  const target = (path: string): SideSets => {
    let sets = selection.get(path);
    if (!sets) {
      sets = { old: new Set(), new: new Set() };
      selection.set(path, sets);
    }
    return sets;
  };

  for (const segment of segments) {
    const fileSets = universe.get(segment.path);
    if (!fileSets) {
      matchedNothing = true;
      continue;
    }
    const sides = segment.side !== undefined ? [segment.side] : SIDES;
    let matched = 0;
    for (const side of sides) {
      const source = sideSet(fileSets, side);
      const destination = sideSet(target(segment.path), side);
      for (const line of source) {
        if (
          segment.startLine !== undefined &&
          segment.endLine !== undefined &&
          (line < segment.startLine || line > segment.endLine)
        ) {
          continue;
        }
        destination.add(line);
        matched++;
      }
    }
    if (matched === 0) {
      matchedNothing = true;
    }
  }

  return { selection, matchedNothing };
}

/** Sorted runs of consecutive line numbers as inclusive `[start, end]` pairs. */
export function toRanges(lines: Iterable<number>): Array<[number, number]> {
  const sorted = [...lines].sort((a, b) => a - b);
  const ranges: Array<[number, number]> = [];
  for (const line of sorted) {
    const last = ranges[ranges.length - 1];
    if (last && line === last[1] + 1) {
      last[1] = line;
    } else {
      ranges.push([line, line]);
    }
  }
  return ranges;
}

/** Builds the compact, content-free changed-line inventory for one diff. */
export function buildPullRequestDiffCoverage(
  files: PullRequestParsedDiffFile[]
): PullRequestDiffCoverage {
  const universe = collectChangedLines(files);
  return {
    files: files.map((file) => {
      const sets = universe.get(file.path) ?? {
        old: new Set<number>(),
        new: new Set<number>(),
      };
      return {
        path: file.path,
        ...(file.previousPath === undefined
          ? {}
          : { previousPath: file.previousPath }),
        changeKind: file.changeKind,
        oldRanges: toRanges(sets.old),
        newRanges: toRanges(sets.new),
      };
    }),
  };
}

function expandRanges(ranges: Array<[number, number]>): number[] {
  return ranges.flatMap(([start, end]) =>
    Array.from({ length: end - start + 1 }, (_, index) => start + index)
  );
}

/**
 * Rehydrates coverage into the parser's coordinate model. The synthetic
 * hunks carry no source content; validation consumes only their changed-line
 * arrays.
 */
export function parsePullRequestDiffCoverage(
  coverage: PullRequestDiffCoverage
): PullRequestParsedDiffFile[] {
  return coverage.files.map((file) => ({
    path: file.path,
    ...(file.previousPath === undefined
      ? {}
      : { previousPath: file.previousPath }),
    changeKind: file.changeKind,
    header: '',
    hunks: [
      {
        raw: '',
        oldStart: file.oldRanges[0]?.[0] ?? 0,
        oldCount: file.oldRanges.reduce(
          (count, [start, end]) => count + end - start + 1,
          0
        ),
        newStart: file.newRanges[0]?.[0] ?? 0,
        newCount: file.newRanges.reduce(
          (count, [start, end]) => count + end - start + 1,
          0
        ),
        oldLines: expandRanges(file.oldRanges),
        newLines: expandRanges(file.newRanges),
      },
    ],
  }));
}

type LineRange = [number, number];
interface RangeSides {
  old: LineRange[];
  new: LineRange[];
}

function rangeSide(ranges: RangeSides, side: PullRequestDiffSide): LineRange[] {
  return side === PullRequestDiffSide.Old ? ranges.old : ranges.new;
}

function mergeRanges(ranges: LineRange[]): LineRange[] {
  const merged: LineRange[] = [];
  for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1] + 1) {
      last[1] = Math.max(last[1], end);
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

function intersectRanges(left: LineRange[], right: LineRange[]): LineRange[] {
  const intersections: LineRange[] = [];
  let leftIndex = 0;
  let rightIndex = 0;
  while (leftIndex < left.length && rightIndex < right.length) {
    const leftRange = left[leftIndex];
    const rightRange = right[rightIndex];
    if (!leftRange || !rightRange) break;
    const start = Math.max(leftRange[0], rightRange[0]);
    const end = Math.min(leftRange[1], rightRange[1]);
    if (start <= end) intersections.push([start, end]);
    if (leftRange[1] < rightRange[1]) {
      leftIndex++;
    } else {
      rightIndex++;
    }
  }
  return intersections;
}

function subtractRanges(
  minuend: LineRange[],
  subtrahend: LineRange[]
): LineRange[] {
  const remaining: LineRange[] = [];
  let subtrahendIndex = 0;
  for (const [start, end] of minuend) {
    let cursor = start;
    while (subtrahendIndex < subtrahend.length) {
      const removed = subtrahend[subtrahendIndex];
      if (!removed || removed[1] >= cursor) break;
      subtrahendIndex++;
    }
    let index = subtrahendIndex;
    while (index < subtrahend.length) {
      const removed = subtrahend[index];
      if (!removed || removed[0] > end) break;
      const [removedStart, removedEnd] = removed;
      if (removedStart > cursor) {
        remaining.push([cursor, Math.min(end, removedStart - 1)]);
      }
      cursor = Math.max(cursor, removedEnd + 1);
      if (cursor > end) break;
      index++;
    }
    if (cursor <= end) remaining.push([cursor, end]);
  }
  return remaining;
}

function rangesIntersect(
  ranges: LineRange[],
  start: number,
  end: number
): boolean {
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const range = ranges[middle];
    if (!range) return false;
    if (range[1] < start) {
      low = middle + 1;
    } else if (range[0] > end) {
      high = middle - 1;
    } else {
      return true;
    }
  }
  return false;
}

function normalizeRangeSegments(
  segments: PullRequestDiffSegment[],
  universe: Map<string, RangeSides>,
  layer: Pick<PullRequestLayerEmptySegment, 'layerId' | 'parentLayerId'>
): {
  selection: Map<string, RangeSides>;
  emptySegments: PullRequestLayerEmptySegment[];
} {
  const requests = new Map<
    string,
    {
      old: { all: boolean; ranges: LineRange[] };
      new: { all: boolean; ranges: LineRange[] };
    }
  >();
  const emptySegments: PullRequestLayerEmptySegment[] = [];
  for (const [segmentIndex, segment] of segments.entries()) {
    const file = universe.get(segment.path);
    if (!file) {
      emptySegments.push({
        ...layer,
        segmentIndex,
        segment,
        reason: 'path_not_in_diff',
        changedLineBounds: {},
      });
      continue;
    }
    let matched = false;
    const requested = requests.get(segment.path) ?? {
      old: { all: false, ranges: [] },
      new: { all: false, ranges: [] },
    };
    requests.set(segment.path, requested);
    for (const side of segment.side === undefined ? SIDES : [segment.side]) {
      const source = rangeSide(file, side);
      const target =
        side === PullRequestDiffSide.Old ? requested.old : requested.new;
      if (segment.startLine === undefined || segment.endLine === undefined) {
        if (source.length > 0) {
          target.all = true;
          matched = true;
        }
      } else if (rangesIntersect(source, segment.startLine, segment.endLine)) {
        target.ranges.push([segment.startLine, segment.endLine]);
        matched = true;
      }
    }
    if (!matched) {
      const firstOld = file.old[0];
      const lastOld = file.old.at(-1);
      const firstNew = file.new[0];
      const lastNew = file.new.at(-1);
      emptySegments.push({
        ...layer,
        segmentIndex,
        segment,
        reason: 'no_changed_lines',
        changedLineBounds: {
          ...(firstOld && lastOld ? { old: [firstOld[0], lastOld[1]] } : {}),
          ...(firstNew && lastNew ? { new: [firstNew[0], lastNew[1]] } : {}),
        },
      });
    }
  }

  const selection = new Map<string, RangeSides>();
  for (const [path, requested] of requests) {
    const source = universe.get(path);
    if (!source) continue;
    const oldRanges = requested.old.all
      ? source.old
      : intersectRanges(source.old, mergeRanges(requested.old.ranges));
    const newRanges = requested.new.all
      ? source.new
      : intersectRanges(source.new, mergeRanges(requested.new.ranges));
    if (oldRanges.length > 0 || newRanges.length > 0) {
      selection.set(path, { old: oldRanges, new: newRanges });
    }
  }
  return { selection, emptySegments };
}

function operateRangeSelections(
  left: Map<string, RangeSides>,
  right: Map<string, RangeSides>,
  operation: (leftRanges: LineRange[], rightRanges: LineRange[]) => LineRange[]
): Map<string, RangeSides> {
  const result = new Map<string, RangeSides>();
  for (const [path, leftSides] of left) {
    const rightSides = right.get(path);
    const oldRanges = operation(leftSides.old, rightSides?.old ?? []);
    const newRanges = operation(leftSides.new, rightSides?.new ?? []);
    if (oldRanges.length > 0 || newRanges.length > 0) {
      result.set(path, { old: oldRanges, new: newRanges });
    }
  }
  return result;
}

function toRangeGaps(
  selection: Map<string, RangeSides>
): PullRequestLayerCoverageGap[] {
  const gaps: PullRequestLayerCoverageGap[] = [];
  for (const [path, ranges] of selection) {
    for (const side of SIDES) {
      for (const [startLine, endLine] of rangeSide(ranges, side)) {
        gaps.push({ path, side, startLine, endLine });
      }
    }
  }
  return gaps;
}

function findRangeOverlaps(
  selections: Array<{ id: string; selection: Map<string, RangeSides> }>
): PullRequestLayerOverlap[] {
  const paths = new Map<string, RangeSides>();
  for (const { selection } of selections) {
    for (const [path, ranges] of selection) {
      if (!paths.has(path)) paths.set(path, ranges);
    }
  }
  const overlaps: PullRequestLayerOverlap[] = [];
  for (const path of paths.keys()) {
    for (const side of SIDES) {
      const events = new Map<number, { add: string[]; remove: string[] }>();
      for (const { id, selection } of selections) {
        const ranges = selection.get(path);
        if (!ranges) continue;
        for (const [start, end] of rangeSide(ranges, side)) {
          const startEvents = events.get(start) ?? { add: [], remove: [] };
          startEvents.add.push(id);
          events.set(start, startEvents);
          const endEvents = events.get(end + 1) ?? { add: [], remove: [] };
          endEvents.remove.push(id);
          events.set(end + 1, endEvents);
        }
      }
      const active = new Set<string>();
      let previousPosition: number | undefined;
      for (const [position, changes] of [...events.entries()].sort(
        (a, b) => a[0] - b[0]
      )) {
        if (
          previousPosition !== undefined &&
          position > previousPosition &&
          active.size > 1
        ) {
          const previous = overlaps[overlaps.length - 1];
          const layerIds = [...active].sort();
          if (
            previous?.path === path &&
            previous.side === side &&
            previous.endLine + 1 === previousPosition
          ) {
            previous.endLine = position - 1;
            previous.layerIds = [
              ...new Set([...previous.layerIds, ...layerIds]),
            ].sort();
          } else {
            overlaps.push({
              path,
              side,
              startLine: previousPosition,
              endLine: position - 1,
              layerIds,
            });
          }
        }
        for (const id of changes.remove) active.delete(id);
        for (const id of changes.add) active.add(id);
        previousPosition = position;
      }
    }
  }
  return overlaps;
}

function partitionRanges(
  universe: Map<string, RangeSides>,
  selections: Array<{ id: string; selection: Map<string, RangeSides> }>
): {
  overlaps: PullRequestLayerOverlap[];
  uncovered: PullRequestLayerCoverageGap[];
} {
  const claimed = new Map<string, RangeSides>();
  for (const path of universe.keys()) {
    const oldRanges = mergeRanges(
      selections.flatMap(({ selection }) => selection.get(path)?.old ?? [])
    );
    const newRanges = mergeRanges(
      selections.flatMap(({ selection }) => selection.get(path)?.new ?? [])
    );
    claimed.set(path, { old: oldRanges, new: newRanges });
  }
  return {
    uncovered: toRangeGaps(
      operateRangeSelections(universe, claimed, subtractRanges)
    ),
    overlaps: findRangeOverlaps(selections),
  };
}

// ── Validation ──────────────────────────────────────────────────────────────

const PREFERRED_SECTION_CHANGED_LINES = 300;
const MAX_SECTION_CHANGED_LINES = 1000;

function getSectionSizeWarning({
  layerId,
  selection,
}: {
  layerId: string;
  selection: ReadonlyMap<string, RangeSides>;
}):
  | NonNullable<PullRequestLayerValidation['sectionSizeWarnings']>[number]
  | undefined {
  const counts = { [PullRequestDiffSide.Old]: 0, [PullRequestDiffSide.New]: 0 };
  for (const ranges of selection.values()) {
    for (const side of SIDES) {
      for (const [start, end] of rangeSide(ranges, side)) {
        // Header-only files have a coverage marker, not a changed source line.
        counts[side] += Math.max(0, end - Math.max(1, start) + 1);
      }
    }
  }
  const additions = counts[PullRequestDiffSide.New];
  const deletions = counts[PullRequestDiffSide.Old];
  const changedLines = additions + deletions;
  if (changedLines <= PREFERRED_SECTION_CHANGED_LINES) return undefined;
  return {
    layerId,
    changedLines,
    additions,
    deletions,
    ...(changedLines > MAX_SECTION_CHANGED_LINES
      ? { exceedsHardCap: true }
      : {}),
  };
}

/** Validates a manifest directly against compact coverage without expansion. */
export function validatePullRequestLayerManifestCoverage({
  manifest,
  coverage,
  strict = false,
}: {
  manifest: PullRequestLayerManifest;
  coverage: PullRequestDiffCoverage;
  strict?: boolean;
}): PullRequestLayerValidation {
  const universe = new Map<string, RangeSides>(
    coverage.files.map((file: PullRequestDiffCoverageFile) => [
      file.path,
      { old: file.oldRanges, new: file.newRanges },
    ])
  );
  const layersWithEmptySegments: string[] = [];
  const emptySegments: PullRequestLayerEmptySegment[] = [];
  const sectionSizeWarnings: NonNullable<
    PullRequestLayerValidation['sectionSizeWarnings']
  > = [];
  const primarySelections: Array<{
    id: string;
    selection: Map<string, RangeSides>;
  }> = [];

  for (const layer of manifest.primaryLayers) {
    const { selection, emptySegments: empty } = normalizeRangeSegments(
      layer.segments,
      universe,
      { layerId: layer.id }
    );
    if (empty.length > 0) layersWithEmptySegments.push(layer.id);
    emptySegments.push(...empty);
    primarySelections.push({ id: layer.id, selection });
    if (!layer.sublayers?.length) {
      const warning = getSectionSizeWarning({ layerId: layer.id, selection });
      if (warning) sectionSizeWarnings.push(warning);
    }
  }

  const { uncovered, overlaps } = partitionRanges(universe, primarySelections);

  const sublayerIssues: PullRequestSublayerIssues[] = [];
  for (const [layerIndex, layer] of manifest.primaryLayers.entries()) {
    if (!layer.sublayers) continue;
    const parent =
      primarySelections[layerIndex]?.selection ?? new Map<string, RangeSides>();
    const subSelections: Array<{
      id: string;
      selection: Map<string, RangeSides>;
    }> = [];
    const outsideParent: PullRequestLayerOverlap[] = [];
    for (const sublayer of layer.sublayers) {
      const { selection, emptySegments: empty } = normalizeRangeSegments(
        sublayer.segments,
        universe,
        { layerId: sublayer.id, parentLayerId: layer.id }
      );
      if (empty.length > 0) layersWithEmptySegments.push(sublayer.id);
      emptySegments.push(...empty);
      const warning = getSectionSizeWarning({
        layerId: sublayer.id,
        selection,
      });
      if (warning) sectionSizeWarnings.push(warning);
      const inside = operateRangeSelections(selection, parent, intersectRanges);
      subSelections.push({ id: sublayer.id, selection: inside });
      for (const gap of toRangeGaps(
        operateRangeSelections(selection, parent, subtractRanges)
      )) {
        outsideParent.push({ ...gap, layerIds: [sublayer.id] });
      }
    }

    const { uncovered: subUncovered, overlaps: subOverlaps } = partitionRanges(
      parent,
      subSelections
    );

    if (
      subUncovered.length > 0 ||
      subOverlaps.length > 0 ||
      outsideParent.length > 0
    ) {
      sublayerIssues.push({
        layerId: layer.id,
        uncovered: subUncovered,
        overlaps: subOverlaps,
        outsideParent,
      });
    }
  }

  const hasIssues =
    uncovered.length > 0 ||
    overlaps.length > 0 ||
    sublayerIssues.length > 0 ||
    (strict && layersWithEmptySegments.length > 0);
  const status = hasIssues
    ? PullRequestLayerValidationStatus.Invalid
    : PullRequestLayerValidationStatus.Valid;

  return {
    status,
    uncovered,
    overlaps,
    sublayerIssues,
    layersWithEmptySegments,
    ...(emptySegments.length > 0 ? { emptySegments } : {}),
    ...(sectionSizeWarnings.length > 0 ? { sectionSizeWarnings } : {}),
  };
}

/**
 * Checks the two partition invariants against the live diff: primary layers
 * must exactly cover the diff's changed lines (no gaps, no double claims),
 * and each primary layer's sublayers, when present, must exactly cover their
 * parent. Callers are responsible for only validating a manifest against the
 * diff revision it was computed for (matching base/head SHAs): a manifest
 * for an older revision is simply outdated and gets recomputed, not judged.
 */
export function validatePullRequestLayerManifest({
  manifest,
  files,
  strict = false,
}: {
  manifest: PullRequestLayerManifest;
  files: PullRequestParsedDiffFile[];
  strict?: boolean;
}): PullRequestLayerValidation {
  return validatePullRequestLayerManifestCoverage({
    manifest,
    coverage: buildPullRequestDiffCoverage(files),
    strict,
  });
}

/**
 * The walkthrough's unassigned changes: lines no layer claims, plus lines a
 * layer claims that none of its sublayers, which render in its place, do.
 */
export function getPullRequestUnassignedSegments(validation: {
  uncovered: readonly PullRequestLayerCoverageGap[];
  sublayerIssues: readonly Pick<PullRequestSublayerIssues, 'uncovered'>[];
}): PullRequestLayerCoverageGap[] {
  return [
    ...validation.uncovered,
    ...validation.sublayerIssues.flatMap((issue) => issue.uncovered),
  ];
}

interface PullRequestSectionClaims {
  id: string;
  segments: readonly { path: string }[];
}

/**
 * The one section that shows a file the provider left out of the patch,
 * which has no lines to partition: the first owning layer's first sublayer
 * that claims it, or that layer itself. Undefined when no layer claims it.
 */
export function getPullRequestOmittedFileSectionId(
  path: string,
  layers: readonly (PullRequestSectionClaims & {
    sublayers?: readonly PullRequestSectionClaims[];
  })[]
): string | undefined {
  const claims = ({ segments }: PullRequestSectionClaims) =>
    segments.some((segment) => segment.path === path);
  const layer = layers.find(
    (candidate) => claims(candidate) || candidate.sublayers?.some(claims)
  );
  return layer?.sublayers?.find(claims)?.id ?? layer?.id;
}

// ── Slicing ─────────────────────────────────────────────────────────────────

const SLICE_CONTEXT_LINES = 3;

interface SliceLine {
  raw: string;
  oldLine: number;
  newLine: number;
  isSelected: boolean;
  isContext: boolean;
}

function sliceHunk(
  hunk: PullRequestParsedDiffHunk,
  selection: SideSets,
  includeSelectedContext = false
): string {
  if (
    !includeSelectedContext &&
    !hunk.oldLines.some((line) => selection.old.has(line)) &&
    !hunk.newLines.some((line) => selection.new.has(line))
  ) {
    return '';
  }
  const [header, ...body] = hunk.raw.split('\n');
  // Only the last empty entry is the newline delimiter, not source context.
  if (body[body.length - 1] === '') body.pop();
  const lines: SliceLine[] = [];
  // A zero-count range names the line before the insertion/deletion point.
  let oldLine = hunk.oldStart + (hunk.oldCount === 0 ? 1 : 0);
  let newLine = hunk.newStart + (hunk.newCount === 0 ? 1 : 0);
  for (const raw of body) {
    if (raw.startsWith('\\')) {
      const previous = lines[lines.length - 1];
      if (previous) previous.raw += `${raw}\n`;
      continue;
    }
    const prefix = raw[0];
    const isContext = prefix === ' ' || raw === '';
    if (!isContext && prefix !== '-' && prefix !== '+') continue;
    lines.push({
      raw: `${raw}\n`,
      oldLine,
      newLine,
      isSelected:
        (prefix === '-' && selection.old.has(oldLine)) ||
        (prefix === '+' && selection.new.has(newLine)) ||
        (includeSelectedContext &&
          isContext &&
          (selection.old.has(oldLine) || selection.new.has(newLine))),
      isContext,
    });
    if (prefix !== '+') oldLine++;
    if (prefix !== '-') newLine++;
  }

  const kept = lines.map((line) => line.isSelected);
  for (const [index, line] of lines.entries()) {
    // Controlled windows already include the visible context and exact bounds.
    if (includeSelectedContext || !line.isSelected) continue;
    // Context cannot cross an unclaimed change: doing so would repeat another
    // section's changes or misrepresent them as unchanged source.
    for (const direction of [-1, 1]) {
      for (let distance = 1; distance <= SLICE_CONTEXT_LINES; distance++) {
        const neighbor = index + direction * distance;
        if (!lines[neighbor]?.isContext) break;
        kept[neighbor] = true;
      }
    }
  }
  if (kept.every(Boolean)) return hunk.raw;

  const parts: string[] = [];
  if (header === undefined) return hunk.raw;
  const label = header.replace(HUNK_HEADER_PATTERN, '');
  for (let start = 0; start < lines.length;) {
    if (!kept[start]) {
      start++;
      continue;
    }
    let end = start + 1;
    while (end < lines.length && kept[end]) end++;
    const group = lines.slice(start, end);
    const firstLine = lines[start];
    if (!firstLine) break;
    const oldCount = group.filter((line) => line.raw[0] !== '+').length;
    const newCount = group.filter((line) => line.raw[0] !== '-').length;
    const oldStart = firstLine.oldLine - (oldCount === 0 ? 1 : 0);
    const newStart = firstLine.newLine - (newCount === 0 ? 1 : 0);
    parts.push(
      `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@${label}\n${group
        .map((line) => line.raw)
        .join('')}`
    );
    start = end;
  }
  return parts.join('');
}

/**
 * Renders only selected changes with bounded unchanged context. Split hunks
 * retain the original old/new coordinates for comments and file navigation.
 * Coverage gaps use this same slicer for the "unassigned changes" view.
 *
 * Files are emitted in the order their paths first appear in `segments`, so
 * a manifest can present declarations before their usages; files the
 * segments never name keep their position from the original diff.
 */
export function slicePullRequestDiff(
  files: PullRequestParsedDiffFile[],
  segments: PullRequestDiffSegment[]
): string {
  const universe = collectChangedLines(files);
  const { selection } = normalizeSegments(segments, universe);
  const rank = new Map<string, number>();
  for (const segment of segments) {
    if (!rank.has(segment.path)) rank.set(segment.path, rank.size);
  }
  // Stable sort: files without a rank keep their relative diff order.
  const orderedFiles = [...files].sort(
    (a, b) =>
      (rank.get(a.path) ?? Number.MAX_SAFE_INTEGER) -
      (rank.get(b.path) ?? Number.MAX_SAFE_INTEGER)
  );
  const parts: string[] = [];
  for (const file of orderedFiles) {
    const selected = selection.get(file.path);
    if (!selected) continue;
    const sliced = file.hunks.map((hunk) => sliceHunk(hunk, selected)).join('');
    if (!sliced) {
      // Header-only changes are represented by a marker on their owning side.
      if (
        file.hunks.length === 0 &&
        (selected.old.has(HEADER_ONLY_MARKER_LINE) ||
          selected.new.has(HEADER_ONLY_MARKER_LINE))
      ) {
        parts.push(file.header);
      }
      continue;
    }
    parts.push(file.header + sliced);
  }
  return parts.join('');
}

/**
 * Prepares full context from the original patch and revision contents once.
 * The original patch, not a second diff algorithm, owns changed-line identity.
 * Undefined means the supplied contents cannot safely hydrate that patch.
 */
export function preparePullRequestDiffFile({
  file,
  oldContents,
  newContents,
}: {
  file: PullRequestParsedDiffFile;
  oldContents: string;
  newContents: string;
}): PullRequestParsedDiffFile | undefined {
  const sourceLines = (contents: string) => {
    const lines = contents.split('\n');
    if (lines.at(-1) === '') lines.pop();
    return lines;
  };
  const oldSource = sourceLines(oldContents);
  const newSource = sourceLines(newContents);
  const body: string[] = [];
  let oldIndex = 0;
  let newIndex = 0;
  const appendContext = (oldEnd: number, newEnd: number) => {
    if (
      oldEnd - oldIndex !== newEnd - newIndex ||
      oldEnd > oldSource.length ||
      newEnd > newSource.length
    )
      return false;
    while (oldIndex < oldEnd) {
      if (oldSource[oldIndex] !== newSource[newIndex]) return false;
      body.push(` ${oldSource[oldIndex]}\n`);
      oldIndex++;
      newIndex++;
      if (oldIndex === oldSource.length && !oldContents.endsWith('\n'))
        body.push('\\ No newline at end of file\n');
    }
    return true;
  };
  for (const hunk of file.hunks) {
    const oldStart = hunk.oldStart - (hunk.oldCount === 0 ? 0 : 1);
    const newStart = hunk.newStart - (hunk.newCount === 0 ? 0 : 1);
    if (!appendContext(oldStart, newStart)) return undefined;
    const hunkBody = hunk.raw.split('\n').slice(1);
    if (hunkBody[hunkBody.length - 1] === '') hunkBody.pop();
    for (const raw of hunkBody) {
      const prefix = raw[0];
      if (prefix === '\\') {
        body.push(`${raw}\n`);
        continue;
      }
      if (raw !== '' && prefix !== ' ' && prefix !== '-' && prefix !== '+')
        continue;
      if (prefix !== '+' && oldSource[oldIndex++] !== raw.slice(1))
        return undefined;
      if (prefix !== '-' && newSource[newIndex++] !== raw.slice(1))
        return undefined;
      body.push(`${raw}\n`);
    }
    if (
      oldIndex !== oldStart + hunk.oldCount ||
      newIndex !== newStart + hunk.newCount
    )
      return undefined;
  }
  if (!appendContext(oldSource.length, newSource.length)) return undefined;
  return parsePullRequestDiff(
    `${file.header}@@ -${oldSource.length ? 1 : 0},${oldSource.length} +${newSource.length ? 1 : 0},${newSource.length} @@\n${body.join('')}`
  )[0];
}

/** Select source windows without rehydrating or changing original change markers. */
export function slicePullRequestDiffContext({
  file,
  visibleFile,
  ranges,
}: {
  file: PullRequestParsedDiffFile;
  visibleFile: PullRequestParsedDiffFile;
  ranges: readonly PullRequestDiffSegment[];
}): string {
  const selection: SideSets = { old: new Set(), new: new Set() };
  const addRange = (side: 'old' | 'new', start: number, end: number) => {
    const last = file.hunks.at(-1);
    const limit = last ? last[`${side}Start`] + last[`${side}Count`] - 1 : 0;
    for (let line = Math.max(1, start); line <= Math.min(end, limit); line++)
      selection[side].add(line);
  };
  for (const visible of visibleFile.hunks) {
    addRange('old', visible.oldStart, visible.oldStart + visible.oldCount - 1);
    addRange('new', visible.newStart, visible.newStart + visible.newCount - 1);
  }
  for (const range of ranges) {
    if (
      range.path !== file.path ||
      range.startLine === undefined ||
      range.endLine === undefined
    )
      continue;
    if (range.side !== PullRequestDiffSide.New)
      addRange('old', range.startLine, range.endLine);
    if (range.side !== PullRequestDiffSide.Old)
      addRange('new', range.startLine, range.endLine);
  }
  return (
    file.header +
    file.hunks.map((hunk) => sliceHunk(hunk, selection, true)).join('')
  );
}

// ── Walkthrough insights ─────────────────────────────────────────────────────

/** The diff side a code ref cites, which is `new` (the head) when it sets none. */
export function getPullRequestCodeRefSide(
  ref: PullRequestCodeRef
): PullRequestDiffSide {
  return ref.side ?? PullRequestDiffSide.New;
}

/**
 * What the walkthrough Overview shows. Most pull requests have no internal
 * changes worth a reviewer's attention, so an empty list is left out rather
 * than announced. The legacy Mermaid diagram, from walkthroughs written
 * before the architecture existed, shows only without one.
 */
export function getPullRequestOverviewContent<
  Manifest extends {
    architecture?: unknown;
    diagram?: string;
    internalChanges?: readonly unknown[];
    productChanges?: readonly unknown[];
  },
>({
  architecture,
  diagram,
  internalChanges,
  productChanges,
}: Manifest): Pick<
  Manifest,
  'architecture' | 'diagram' | 'internalChanges' | 'productChanges'
> {
  return {
    productChanges,
    internalChanges: internalChanges?.length ? internalChanges : undefined,
    architecture,
    diagram: architecture === undefined ? diagram : undefined,
  };
}

/**
 * Walkthrough changes in the order readers see them: major changes first,
 * each impact keeping the manifest's order.
 */
export function orderPullRequestWalkthroughChanges<
  Change extends { impact: PullRequestWalkthroughChangeImpact },
>(changes: readonly Change[]): Change[] {
  return [
    ...changes.filter(
      (change) => change.impact === PullRequestWalkthroughChangeImpact.Major
    ),
    ...changes.filter(
      (change) => change.impact !== PullRequestWalkthroughChangeImpact.Major
    ),
  ];
}

// ── Comments ────────────────────────────────────────────────────────────────

/**
 * Names one comment among its feed's, whose `provider` it takes. GitLab
 * numbers draft notes apart from notes, so a pending comment there can share
 * a published one's id. GitHub publishes a pending comment under its own id,
 * so the comment keeps its name when the viewer submits their review.
 */
export function getPullRequestCommentKey(
  comment: { id: string; pending?: boolean },
  provider: PullRequestProvider | undefined
): string {
  return provider === PullRequestProvider.GitLab && comment.pending === true
    ? `pending:${comment.id}`
    : comment.id;
}

// ── Media sources ───────────────────────────────────────────────────────────

/**
 * The URL a media `src` in a PR description or comment names, resolved the
 * way the provider renders it, or undefined when it is not a secure URL the
 * media proxy may load. The backend keys a comment's media by this URL and
 * the frontend looks up the markdown's own `src` by it, so both resolve alike.
 */
export function resolvePullRequestMediaUrl(
  source: string,
  prUrl: string
): string | undefined {
  // A merge request path on any host is GitLab's, so a self-hosted
  // instance's uploads resolve under its project too, path prefix included.
  const pullRequest = parseSupportedOrSelfHostedPullRequest(prUrl);
  // GitLab writes a project upload as `/uploads/...`, a path under the
  // project rather than the host root.
  const resolved =
    pullRequest?.provider === GitProvider.GitLab &&
    source.startsWith('/uploads/')
      ? `${new URL(prUrl).origin}/${pullRequest.repositoryPath}${source}`
      : source;
  if (!URL.canParse(resolved, prUrl)) return undefined;
  const url = new URL(resolved, prUrl);
  return url.protocol === 'https:' && !url.username && !url.password
    ? url.toString()
    : undefined;
}

// ── Field groups ────────────────────────────────────────────────────────────

/**
 * `fieldGroups` and `core`, which every read returns, each once and in the
 * enum's order, so reads of the same groups select and cache alike.
 */
export function normalizePullRequestFieldGroups(
  fieldGroups: Iterable<PullRequestFieldGroup>
): PullRequestFieldGroup[] {
  const selected = new Set([PullRequestFieldGroup.Core, ...fieldGroups]);
  return Object.values(PullRequestFieldGroup).filter((group) =>
    selected.has(group)
  );
}

/**
 * A pull request as an entry holding the field groups read for it. `core` is
 * always kept. A group left out of `fieldGroups` is left out of the entry,
 * and so is a group the provider did not report the required fields of.
 */
export function toPullRequestEntry(
  pullRequest: PullRequestMetadataEntry,
  fieldGroups: Iterable<PullRequestFieldGroup>
): PullRequestEntry {
  const read = new Set(fieldGroups);
  const {
    additions,
    author,
    authorAvatarUrl,
    autoMerge,
    baseBranch,
    baseRefSha,
    baseSha,
    body,
    bodyImages,
    branch,
    checkCounts,
    checkStatus,
    commentCount,
    deletions,
    headSha,
    isDraft,
    isMergeable,
    labels,
    mergeMethods,
    mergeStatus,
    requiredChecks,
    resolvedThreadCount,
    reviewDecision,
    reviewThreadCount,
    stack,
    stackEntries,
    totalCommentCount,
    updatedAt,
  } = pullRequest;
  return {
    url: pullRequest.url,
    core: {
      title: pullRequest.title,
      state: pullRequest.state,
      openedAt: pullRequest.openedAt,
      ...(isDraft === undefined ? {} : { isDraft }),
      ...(author === undefined ? {} : { author }),
      ...(authorAvatarUrl === undefined ? {} : { authorAvatarUrl }),
      ...(updatedAt === undefined ? {} : { updatedAt }),
      ...(branch === undefined ? {} : { branch }),
      ...(baseBranch === undefined ? {} : { baseBranch }),
    },
    ...(read.has(PullRequestFieldGroup.Revision) && headSha !== undefined
      ? {
          revision: {
            headSha,
            ...(baseSha === undefined ? {} : { baseSha }),
            ...(baseRefSha === undefined ? {} : { baseRefSha }),
          },
        }
      : {}),
    // The comment counts mark stats as read. A provider can count comments
    // on a pull request whose diff it cannot count, so the line counts are
    // kept only where reported.
    ...(read.has(PullRequestFieldGroup.Stats) &&
    commentCount !== undefined &&
    reviewThreadCount !== undefined
      ? {
          stats: {
            ...(additions === undefined ? {} : { additions }),
            ...(deletions === undefined ? {} : { deletions }),
            commentCount,
            reviewThreadCount,
            ...(totalCommentCount === undefined ? {} : { totalCommentCount }),
            ...(resolvedThreadCount === undefined
              ? {}
              : { resolvedThreadCount }),
          },
        }
      : {}),
    // Both fields are absent when there is nothing to report, so only the
    // read itself says the group is known.
    ...(read.has(PullRequestFieldGroup.Status)
      ? {
          status: {
            ...(checkStatus === undefined ? {} : { checkStatus }),
            ...(reviewDecision === undefined ? {} : { reviewDecision }),
          },
        }
      : {}),
    ...(read.has(PullRequestFieldGroup.Labels) && labels !== undefined
      ? { labels: { labels } }
      : {}),
    ...(read.has(PullRequestFieldGroup.Description)
      ? {
          description: {
            body: body ?? '',
            ...(bodyImages === undefined ? {} : { bodyImages }),
          },
        }
      : {}),
    ...(read.has(PullRequestFieldGroup.Merge) &&
    isMergeable !== undefined &&
    mergeStatus !== undefined
      ? {
          merge: {
            isMergeable,
            conflicts: mergeStatus.conflicts,
            mergeState: mergeStatus.mergeState,
            ...(mergeStatus.reviewDecision === undefined
              ? {}
              : { reviewDecision: mergeStatus.reviewDecision }),
            ...(mergeStatus.blockers === undefined
              ? {}
              : { blockers: mergeStatus.blockers }),
            ...(autoMerge === undefined ? {} : { autoMerge }),
            ...(mergeMethods === undefined ? {} : { mergeMethods }),
          },
        }
      : {}),
    ...(read.has(PullRequestFieldGroup.Checks) && checkCounts !== undefined
      ? { checks: checkCounts }
      : {}),
    ...(read.has(PullRequestFieldGroup.RequiredChecks) &&
    requiredChecks !== undefined
      ? { requiredChecks }
      : {}),
    // A pull request in no stack has no membership, so only the read itself
    // says the group is known.
    ...(read.has(PullRequestFieldGroup.Stack)
      ? { stack: stack === undefined ? {} : { membership: stack } }
      : {}),
    ...(read.has(PullRequestFieldGroup.StackEntries) &&
    stackEntries !== undefined
      ? { stackEntries: { entries: stackEntries } }
      : {}),
  };
}

/**
 * An entry as the flat pull request the review surfaces hold, with the
 * fields of every group it carries. Undefined without `core`, which a flat
 * pull request cannot do without.
 */
function flattenPullRequestEntry(
  entry: PullRequestEntry
): PullRequestMetadataEntry | undefined {
  const {
    checks,
    core,
    description,
    labels,
    merge,
    requiredChecks,
    revision,
    stack,
    stackEntries,
    stats,
    status,
  } = entry;
  if (!core) return undefined;
  // Servers before the merge group carried it sent it only in `status`.
  const mergeReviewDecision = merge?.reviewDecision ?? status?.reviewDecision;
  return {
    url: entry.url,
    ...core,
    ...revision,
    ...stats,
    ...(status?.checkStatus === undefined
      ? {}
      : { checkStatus: status.checkStatus }),
    ...(status?.reviewDecision === undefined
      ? {}
      : { reviewDecision: status.reviewDecision }),
    ...labels,
    ...description,
    ...(merge
      ? {
          isMergeable: merge.isMergeable,
          mergeStatus: {
            conflicts: merge.conflicts,
            mergeState: merge.mergeState,
            ...(merge.blockers === undefined
              ? {}
              : { blockers: merge.blockers }),
            ...(mergeReviewDecision === undefined
              ? {}
              : { reviewDecision: mergeReviewDecision }),
          },
          ...(merge.autoMerge === undefined
            ? {}
            : { autoMerge: merge.autoMerge }),
          ...(merge.mergeMethods === undefined
            ? {}
            : { mergeMethods: merge.mergeMethods }),
        }
      : {}),
    ...(checks ? { checkCounts: checks } : {}),
    ...(requiredChecks ? { requiredChecks } : {}),
    ...(stack?.membership ? { stack: stack.membership } : {}),
    ...(stackEntries ? { stackEntries: stackEntries.entries } : {}),
  };
}

/** Entries as flat pull requests, skipping each entry without `core`. */
export function flattenPullRequestEntries(
  entries: readonly PullRequestEntry[]
): PullRequestMetadataEntry[] {
  return entries.flatMap((entry) => {
    const pullRequest = flattenPullRequestEntry(entry);
    return pullRequest ? [pullRequest] : [];
  });
}

// ── Merge readiness ─────────────────────────────────────────────────────────

/** Blockers a review clears. */
const PULL_REQUEST_REVIEW_BLOCKER_KINDS: ReadonlySet<PullRequestMergeBlockerKind> =
  new Set([
    PullRequestMergeBlockerKind.Approvals,
    PullRequestMergeBlockerKind.CodeOwnerReview,
    PullRequestMergeBlockerKind.LatestPushApproval,
  ]);

/** What `getPullRequestReadiness` reads of a pull request. */
type PullRequestReadinessFields = Pick<
  PullRequestMetadataEntry,
  | 'checkStatus'
  | 'isDraft'
  | 'isMergeable'
  | 'mergeStatus'
  | 'requiredChecks'
  | 'state'
>;

/**
 * Whether how ready an open pull request is to merge turns on which of its
 * checks the base branch requires: the provider blocks its merge while some
 * of its checks fail or run, and nothing more pressing explains why.
 */
export function isPullRequestReadinessCheckDependent({
  checkStatus,
  isDraft,
  mergeStatus,
  state,
}: PullRequestReadinessFields): boolean {
  return (
    state === PullRequestState.Open &&
    isDraft !== true &&
    mergeStatus?.conflicts === PullRequestMergeConflictState.None &&
    (mergeStatus.mergeState === PullRequestMergeState.Blocked ||
      mergeStatus.mergeState === PullRequestMergeState.Behind) &&
    mergeStatus.reviewDecision !== PullRequestReviewDecision.ChangesRequested &&
    (checkStatus === PullRequestCheckStatus.Failure ||
      checkStatus === PullRequestCheckStatus.Pending)
  );
}

/**
 * How ready an open pull request is to merge, by its merge verdict: the most
 * pressing reason it cannot merge, or that it can. A blocked verdict is
 * explained by the required checks only while they fail or run, since they
 * are read only then. Undefined for a merged or closed pull request, until
 * the verdict is read, while the provider is still computing it, and while a
 * blocked verdict waits on which checks are required.
 */
export function getPullRequestReadiness(
  pullRequest: PullRequestReadinessFields
): PullRequestReadiness | undefined {
  const { mergeStatus } = pullRequest;
  if (pullRequest.state !== PullRequestState.Open) return undefined;
  if (
    pullRequest.isDraft === true ||
    mergeStatus?.mergeState === PullRequestMergeState.Draft
  ) {
    return PullRequestReadiness.Draft;
  }
  if (mergeStatus === undefined) return undefined;
  if (
    mergeStatus.conflicts === PullRequestMergeConflictState.Conflicting ||
    mergeStatus.mergeState === PullRequestMergeState.Dirty
  ) {
    return PullRequestReadiness.MergeConflicts;
  }
  if (
    mergeStatus.conflicts === PullRequestMergeConflictState.Unknown ||
    mergeStatus.mergeState === PullRequestMergeState.Unknown
  ) {
    return undefined;
  }
  if (
    mergeStatus.reviewDecision === PullRequestReviewDecision.ChangesRequested
  ) {
    return PullRequestReadiness.ChangesRequested;
  }
  if (pullRequest.isMergeable === true) return PullRequestReadiness.Ready;
  const isCheckDependent = isPullRequestReadinessCheckDependent(pullRequest);
  const requiredChecks = isCheckDependent
    ? pullRequest.requiredChecks
    : undefined;
  if (isCheckDependent && requiredChecks === undefined) return undefined;
  const blockers = new Set(
    (mergeStatus.blockers ?? []).map((blocker) => blocker.kind)
  );
  if (
    (requiredChecks?.failed ?? 0) > 0 ||
    blockers.has(PullRequestMergeBlockerKind.RequiredChecksFailed)
  ) {
    return PullRequestReadiness.RequiredChecksFailing;
  }
  if (
    mergeStatus.reviewDecision === PullRequestReviewDecision.ReviewRequired ||
    [...blockers].some((kind) => PULL_REQUEST_REVIEW_BLOCKER_KINDS.has(kind))
  ) {
    return PullRequestReadiness.ReviewRequired;
  }
  if (blockers.has(PullRequestMergeBlockerKind.UnresolvedConversations)) {
    return PullRequestReadiness.UnresolvedConversations;
  }
  if (
    (requiredChecks?.pending ?? 0) > 0 ||
    blockers.has(PullRequestMergeBlockerKind.RequiredChecksPending)
  ) {
    return PullRequestReadiness.ChecksRunning;
  }
  return mergeStatus.mergeState === PullRequestMergeState.Behind
    ? PullRequestReadiness.BranchOutOfDate
    : PullRequestReadiness.MergeBlocked;
}

// ── Session pull request records ────────────────────────────────────────────

/**
 * A record as the legacy branch status older clients read: a draft is open,
 * a merged or closed request is none, and a failure reason those clients
 * predate is a failed lookup.
 */
export function projectPullRequestStatus(
  record: DaemonPullRequestRecord
): DaemonPullRequestStatus {
  switch (record.state) {
    case DaemonPullRequestState.Open:
    case DaemonPullRequestState.Draft:
      return record.url
        ? {
            state: 'open',
            url: record.url,
            ...(record.title ? { title: record.title } : {}),
          }
        : { state: 'none' };
    case DaemonPullRequestState.Merged:
    case DaemonPullRequestState.Closed:
    case DaemonPullRequestState.None:
      return { state: 'none' };
    case DaemonPullRequestState.Unavailable:
      return {
        state: 'unavailable',
        reason:
          record.reason === undefined ||
          record.reason === DaemonPullRequestUnavailableReason.RateLimited
            ? DaemonPullRequestUnavailableReason.LookupFailed
            : record.reason,
      };
    default:
      record.state satisfies never;
      return { state: 'none' };
  }
}

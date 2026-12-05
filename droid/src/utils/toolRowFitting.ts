import { getI18n } from '@/i18n';
import { TOOL_SUMMARY_MIN_TITLE_WIDTH } from '@/utils/constants';
import {
  displayWidth,
  sliceByDisplayWidth,
  splitGraphemes,
  truncateEndByDisplayWidth,
} from '@/utils/displayWidth';
import { ToolRowTone } from '@/utils/enums';
import type { ToolRowSegment, ToolRunLine } from '@/utils/types';

function rowSegmentsWidth(segments: readonly ToolRowSegment[]): number {
  return segments.reduce((sum, segment) => sum + displayWidth(segment.text), 0);
}

function takeHeadByDisplayWidth(
  segments: readonly ToolRowSegment[],
  width: number
): ToolRowSegment[] {
  const head: ToolRowSegment[] = [];
  let room = width;
  for (const segment of segments) {
    if (room <= 0) break;
    const segmentWidth = displayWidth(segment.text);
    if (segmentWidth <= room) {
      head.push(segment);
      room -= segmentWidth;
      continue;
    }
    const { slice } = sliceByDisplayWidth(segment.text, room);
    if (slice && displayWidth(slice) <= room) {
      head.push({ ...segment, text: slice });
    }
    break;
  }
  return head;
}

function takeTailByDisplayWidth(
  segments: readonly ToolRowSegment[],
  width: number
): ToolRowSegment[] {
  const tail: ToolRowSegment[] = [];
  let room = width;
  for (let index = segments.length - 1; index >= 0 && room > 0; index--) {
    const segment = segments[index]!;
    const segmentWidth = displayWidth(segment.text);
    if (segmentWidth <= room) {
      tail.unshift(segment);
      room -= segmentWidth;
      continue;
    }
    let text = '';
    for (const cluster of splitGraphemes(segment.text).toReversed()) {
      if (displayWidth(cluster + text) > room) break;
      text = cluster + text;
    }
    if (text) tail.unshift({ ...segment, text });
    break;
  }
  return tail;
}

/**
 * A Minimal line's chips in what the clauses leave of `width`: the `fit`
 * chip, the failed calls' names, shortens, and goes with the parentheses
 * around it when it would be narrower than a title.
 */
function fitRunChips(line: ToolRunLine, width: number): ToolRowSegment[] {
  const fitIndex = line.chips.findIndex((segment) => Boolean(segment.fit));
  const total = rowSegmentsWidth(line.clauses) + rowSegmentsWidth(line.chips);
  if (fitIndex === -1 || total <= width) return line.chips;
  const names = line.chips[fitIndex]!;
  const room = displayWidth(names.text) - (total - width);
  if (room < TOOL_SUMMARY_MIN_TITLE_WIDTH) {
    return line.chips.toSpliced(fitIndex - 1, 3);
  }
  return line.chips.with(fitIndex, {
    ...names,
    text: truncateEndByDisplayWidth(names.text, room),
  });
}

/**
 * Fits a Minimal line into one row of `width` columns: its failed calls'
 * names shorten first, then a line still too long loses its middle to "…",
 * so its first clause, its last clause and its chips stay.
 */
export function fitToolRunLine(
  line: ToolRunLine,
  width: number
): ToolRowSegment[] {
  const chips = fitRunChips(line, width);
  const chipsWidth = rowSegmentsWidth(chips);
  if (rowSegmentsWidth(line.clauses) + chipsWidth <= width) {
    return [...line.clauses, ...chips];
  }
  const room = Math.max(TOOL_SUMMARY_MIN_TITLE_WIDTH, width - chipsWidth) - 1;
  const headWidth = Math.ceil(room / 2);
  return [
    ...takeHeadByDisplayWidth(line.clauses, headWidth),
    { text: '…', tone: ToolRowTone.Muted },
    ...takeTailByDisplayWidth(line.clauses, room - headWidth),
    ...chips,
  ];
}

/**
 * Ends a fitted live row with the muted Ctrl+O hint, only when the row and the
 * hint fit together: the hint is dropped before anything in the row shortens.
 */
export function withLiveCtrlOHint(
  segments: readonly ToolRowSegment[],
  width: number
): ToolRowSegment[] {
  const hint = ` · ${getI18n().t('common:hints.liveCtrlOExpand')}`;
  return rowSegmentsWidth(segments) + displayWidth(hint) <= width
    ? [...segments, { text: hint, tone: ToolRowTone.Muted }]
    : [...segments];
}

function truncateRunEnd(
  run: readonly ToolRowSegment[],
  room: number
): ToolRowSegment[] {
  const head = takeHeadByDisplayWidth(run, room - 1);
  const last = head.at(-1) ?? run[0]!;
  return [...head, { ...last, text: '…' }];
}

/** The `fit` run of `segments`, from the first `fit` segment to the last. */
function fitRunBounds(segments: readonly ToolRowSegment[]) {
  return {
    start: segments.findIndex((segment) => Boolean(segment.fit)),
    end: segments.findLastIndex((segment) => Boolean(segment.fit)),
  };
}

function leastRunWidth(run: readonly ToolRowSegment[]): number {
  return Math.min(
    rowSegmentsWidth(run),
    run.some((segment) => segment.fit === 'fully')
      ? 1
      : TOOL_SUMMARY_MIN_TITLE_WIDTH
  );
}

/**
 * `segments` with their `short` forms, from the row's end, until its `fit`
 * run can have its least width in `width`.
 */
function shortenToolRowLine(
  segments: readonly ToolRowSegment[],
  width: number
): ToolRowSegment[] {
  let row = [...segments];
  const fits = () => {
    const total = rowSegmentsWidth(row);
    const { start, end } = fitRunBounds(row);
    if (total <= width || start === -1) return true;
    const run = row.slice(start, end + 1);
    return total - rowSegmentsWidth(run) + leastRunWidth(run) <= width;
  };
  for (let index = row.length - 1; index >= 0 && !fits(); index--) {
    const { short, ...segment } = row[index]!;
    if (short === undefined) continue;
    row = short
      ? row.with(index, { ...segment, text: short })
      : row.toSpliced(index, 1);
  }
  return row;
}

/**
 * Fits a line into `width` columns by shortening its `fit` run (the segments
 * from the first `fit` segment to the last), so the state at the end of the
 * row stays visible; a row too narrow for even the run's least width first
 * takes its segments' `short` forms, and then a `keep` segment's row gives
 * the run all but one column.
 */
export function fitToolRowLine(
  line: readonly ToolRowSegment[],
  width: number
): ToolRowSegment[] {
  const segments = shortenToolRowLine(line, width);
  const total = rowSegmentsWidth(segments);
  const { start: fitStart, end: fitEnd } = fitRunBounds(segments);
  if (total <= width || fitStart === -1) return segments;
  const run = segments.slice(fitStart, fitEnd + 1);
  const room = Math.max(
    segments.some((segment) => segment.keep) ? 1 : leastRunWidth(run),
    width - (total - rowSegmentsWidth(run))
  );
  if (rowSegmentsWidth(run) <= room) return segments;
  const fitted =
    run.length === 1
      ? [{ ...run[0]!, text: truncateEndByDisplayWidth(run[0]!.text, room) }]
      : truncateRunEnd(run, room);
  return [
    ...segments.slice(0, fitStart),
    ...fitted,
    ...segments.slice(fitEnd + 1),
  ];
}

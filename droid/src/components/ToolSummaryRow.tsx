import { Box, Text } from 'ink';

import { assertNever } from '@factory/utils/errors';

import { AssociatedHooksSummary } from '@/components/AssociatedHooksSummary';
import { COLORS } from '@/components/chat/themedColors';
import { ShimmerText } from '@/components/tools/ToolHeader';
import type { HistoryMessage } from '@/hooks/types';
import type { AssociatedHookExecution, ToolExecution } from '@/types/types';
import { TOOL_SUMMARY_ROW_INDENT } from '@/utils/constants';
import { ToolRowTone } from '@/utils/enums';
import {
  describeToolRun,
  describeToolSummaryRow,
  isToolSummaryRowActive,
  isToolSummaryRowEmpty,
} from '@/utils/toolOutputGrouping';
import {
  fitToolRowLine,
  fitToolRunLine,
  withLiveCtrlOHint,
} from '@/utils/toolRowFitting';
import type {
  ToolKindRowModel,
  ToolRowLine,
  ToolRowSegment,
  ToolRunLine,
  ToolSummaryRowModel,
} from '@/utils/types';

export function toneColor(tone: ToolRowTone): string {
  switch (tone) {
    case ToolRowTone.Action:
      return COLORS.toolName;
    case ToolRowTone.Title:
      return COLORS.text.primary;
    case ToolRowTone.Text:
      return COLORS.toolParam;
    case ToolRowTone.Muted:
      return COLORS.text.muted;
    case ToolRowTone.Added:
      return COLORS.gitAdditions;
    case ToolRowTone.Removed:
      return COLORS.gitDeletions;
    case ToolRowTone.Error:
      return COLORS.error;
    case ToolRowTone.Warning:
      return COLORS.warning;
    default:
      return assertNever(tone);
  }
}

function Segment({ segment }: { segment: ToolRowSegment }) {
  if (segment.shimmer === true) {
    return (
      <Text bold={segment.bold}>
        <ShimmerText text={segment.text} baseColor={COLORS.text.muted} />
      </Text>
    );
  }
  return (
    <Text color={toneColor(segment.tone)} bold={segment.bold}>
      {segment.text}
    </Text>
  );
}

/** A line's lane mark at column 1, in the columns of its indent. */
function Gutter({ line }: { line: ToolRowLine }) {
  if (line.gutter === undefined) return null;
  return (
    <Text color={toneColor(line.gutter.tone)} aria-hidden>
      {` ${line.gutter.glyph}`.padEnd(line.indent)}
    </Text>
  );
}

/** A row's fold mark, in the columns of its indent, where a lane mark would stand. */
function FoldMark({ mark, indent }: { mark: string; indent: number }) {
  return (
    <Text color={COLORS.text.muted} aria-hidden>
      {mark.padStart(indent - 1).padEnd(indent)}
    </Text>
  );
}

/** One line of a Concise row, fitted to `contentWidth`. */
export function ToolRowLineText({
  line,
  contentWidth,
  liveHint = false,
  foldMark,
}: {
  line: ToolRowLine;
  contentWidth: number;
  /** Ends the line with the Ctrl+O hint when it fits. */
  liveHint?: boolean;
  /** Drawn in its indent, saying a click opens or folds it, unless it has a lane mark. */
  foldMark?: string;
}) {
  const width = Math.max(1, contentWidth - line.indent);
  const fitted = fitToolRowLine(line.segments, width);
  const segments = liveHint ? withLiveCtrlOHint(fitted, width) : fitted;
  const mark = line.gutter === undefined ? foldMark : undefined;
  return (
    <Box marginLeft={line.gutter === undefined && !mark ? line.indent : 0}>
      <Text wrap="truncate-end">
        {mark ? <FoldMark mark={mark} indent={line.indent} /> : null}
        <Gutter line={line} />
        {segments.map((segment, segmentIndex) => (
          <Segment key={segmentIndex} segment={segment} />
        ))}
      </Text>
    </Box>
  );
}

/** A Minimal line's text, fitted to `contentWidth`. */
export function ToolRunLineText({
  line,
  contentWidth,
  liveHint = false,
  foldMark,
}: {
  line: ToolRunLine;
  contentWidth: number;
  /** Ends the line with the Ctrl+O hint when it fits. */
  liveHint?: boolean;
  /** Drawn in its indent, saying a click opens or folds it. */
  foldMark?: string;
}) {
  const width = Math.max(1, contentWidth - TOOL_SUMMARY_ROW_INDENT);
  const fitted = fitToolRunLine(line, width);
  const segments = liveHint ? withLiveCtrlOHint(fitted, width) : fitted;
  return (
    <Box marginLeft={foldMark ? 0 : TOOL_SUMMARY_ROW_INDENT}>
      <Text wrap="truncate-end">
        {foldMark ? (
          <FoldMark mark={foldMark} indent={TOOL_SUMMARY_ROW_INDENT} />
        ) : null}
        {segments.map((segment, segmentIndex) => (
          <Segment key={segmentIndex} segment={segment} />
        ))}
      </Text>
    </Box>
  );
}

interface ToolSummaryRowProps {
  row: ToolSummaryRowModel;
  items: ReadonlyArray<HistoryMessage | ToolExecution>;
  associatedHooks: readonly AssociatedHookExecution[];
  contentWidth: number;
  /** Drawn in the live region, where rows animate and name pending reviews. */
  live: boolean;
  /** See ToolSummaryRowContext. */
  printed: boolean;
  /** The turn is adding calls to the row, so it reads in the present tense. */
  growing: boolean;
  joinsPreviousRow?: boolean;
  pendingPermissionToolIds?: ReadonlySet<string>;
  /**
   * Ends the header with the Ctrl+O hint when it fits and the row is still
   * running; see getLiveHintUnitId.
   */
  liveHint?: boolean;
}

/**
 * One Concise tool row: a call or a group, plus a live group's preview or a
 * printed step's failed and interrupted calls.
 */
export function ToolSummaryRow({
  row,
  items,
  associatedHooks,
  contentWidth,
  live,
  printed,
  growing,
  joinsPreviousRow,
  pendingPermissionToolIds,
  liveHint = false,
}: ToolSummaryRowProps) {
  const active = isToolSummaryRowActive(items, live, growing);
  const lines = describeToolSummaryRow(row, items, {
    live,
    active,
    printed,
    pendingPermissionToolIds: live ? pendingPermissionToolIds : undefined,
  });
  if (lines.length === 0 || isToolSummaryRowEmpty(row)) {
    // A call that draws no row yet (an untitled Execute) still shows its hooks.
    return (
      <AssociatedHooksSummary
        hooks={associatedHooks}
        contentWidth={contentWidth}
      />
    );
  }
  return (
    <Box flexDirection="column" marginTop={joinsPreviousRow ? 0 : 1}>
      <AssociatedHooksSummary
        hooks={associatedHooks}
        contentWidth={contentWidth}
      />
      {lines.map((line, lineIndex) => (
        <ToolRowLineText
          key={lineIndex}
          line={line}
          contentWidth={contentWidth}
          liveHint={liveHint && active && lineIndex === 0}
        />
      ))}
    </Box>
  );
}

interface RunLineRowProps {
  rows: readonly ToolKindRowModel[];
  items: ReadonlyArray<HistoryMessage | ToolExecution>;
  associatedHooks: readonly AssociatedHookExecution[];
  contentWidth: number;
  live: boolean;
  growing: boolean;
  pendingPermissionToolIds?: ReadonlySet<string>;
  /**
   * Ends the line with the Ctrl+O hint when it fits and the run is still
   * running; see getLiveHintUnitId.
   */
  liveHint?: boolean;
}

/** One Minimal line: every tool call between two messages, in one row. */
export function RunLineRow({
  rows,
  items,
  associatedHooks,
  contentWidth,
  live,
  growing,
  pendingPermissionToolIds,
  liveHint = false,
}: RunLineRowProps) {
  const active = isToolSummaryRowActive(items, live, growing);
  const line = describeToolRun(rows, {
    live,
    active,
    pendingPermissionToolIds: live ? pendingPermissionToolIds : undefined,
  });
  if (!line) {
    // A run of calls that draw no row (TodoWrite) still shows their hooks.
    return (
      <AssociatedHooksSummary
        hooks={associatedHooks}
        contentWidth={contentWidth}
      />
    );
  }
  return (
    <Box flexDirection="column" marginTop={1}>
      <AssociatedHooksSummary
        hooks={associatedHooks}
        contentWidth={contentWidth}
      />
      <ToolRunLineText
        line={line}
        contentWidth={contentWidth}
        liveHint={liveHint && active}
      />
    </Box>
  );
}

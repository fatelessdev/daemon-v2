import { Box, type DOMElement, measureElement, Text } from 'ink';
import { memo, useContext, useLayoutEffect, useRef } from 'react';

import { ToolExecutionLifecyclePhase } from '@factory/droid-sdk-core/protocol/droid';
import { assertNever } from '@factory/utils/errors';

import { AskedQuestionMessage } from '@/components/askUser/AskUserContext';
import { AssociatedHooksSummary } from '@/components/AssociatedHooksSummary';
import { ASSISTANT_MESSAGE_INSET } from '@/components/chat/constants';
import { COLORS } from '@/components/chat/themedColors';
import {
  renderDetailedTool,
  renderDetailedUnit,
} from '@/components/DetailedTranscriptUnit';
import { MessageItem } from '@/components/MessageItem';
import {
  CompactTranscriptRows,
  OpenCompactToolRow,
} from '@/components/mission-control/views/CompactTranscriptEntries';
import { MouseRowSourceUnit } from '@/components/mouse/MouseRowSources';
import { MissionToolsMissionContext } from '@/components/tools/implementations/MissionAgentTools';
import { ToolRowLineText, ToolRunLineText } from '@/components/ToolSummaryRow';
import {
  FOLDED_FOLD_MARK,
  OPEN_FOLD_MARK,
  TOOL_OUTPUT_PREVIEW_LINES,
} from '@/components/transcript-rows/constants';
import {
  LeadChatRowKind,
  LeadChatUnitKind,
} from '@/components/transcript-rows/enums';
import type {
  LeadChatApprovals,
  LeadChatDrawnRowsHandler,
  LeadChatSegment,
  LeadChatUnit,
} from '@/components/transcript-rows/types';
import { getLeadChatNewerRule } from '@/components/transcript-rows/utils';
import { useRepaintOnThemeChange } from '@/hooks/useRepaintOnThemeChange';
import { getI18n } from '@/i18n';
import { getSettingsService } from '@/services/SettingsService';
import { TOOL_RESULT_INDENT } from '@/utils/constants';
import { isAwaitingReview } from '@/utils/toolOutputGrouping';
import { isLiveToolExecutionForTranscript } from '@/utils/transcriptLiveness';
import { renderTranscriptUnit } from '@/utils/transcriptRenderPlan';

/** A row's ▸ or ▾ where a click opens or folds it. */
function foldMarkOf(unit: {
  foldId?: string;
  open: boolean;
}): string | undefined {
  if (unit.foldId === undefined) return undefined;
  return unit.open ? OPEN_FOLD_MARK : FOLDED_FOLD_MARK;
}

/** What a unit of the lead chat draws, whole. */
export function LeadChatUnitBody({
  unit,
  width,
  awaitingApproval,
  printed = false,
}: {
  unit: LeadChatUnit;
  width: number;
  awaitingApproval: LeadChatApprovals;
  /**
   * Drawn into the printed Ctrl+O Detailed view, which lists every call: a
   * search's list stays capped, and a command keeps Execute's own last
   * lines, as a printed row neither opens further nor scrolls.
   */
  printed?: boolean;
}) {
  const t = getI18n().t;
  // The main chat's units inset their text as they do there.
  const contentWidth = Math.max(1, width - ASSISTANT_MESSAGE_INSET);
  switch (unit.kind) {
    case LeadChatUnitKind.Message:
      return (
        <MessageItem
          message={unit.message}
          contentWidth={contentWidth}
          // An opened agent message shows whole, as an opened tool call does.
          isDetailedView={unit.whole === true || unit.collapse?.open === true}
        />
      );
    case LeadChatUnitKind.Tool:
      return unit.hooks ? (
        <Box width={width} flexDirection="column">
          <AssociatedHooksSummary
            hooks={unit.hooks.before}
            contentWidth={contentWidth}
          />
          <CompactTranscriptRows rows={unit.rows} width={width} />
          <AssociatedHooksSummary
            hooks={unit.hooks.after}
            contentWidth={contentWidth}
          />
        </Box>
      ) : (
        <CompactTranscriptRows rows={unit.rows} width={width} />
      );
    case LeadChatUnitKind.ToolDetail: {
      const running = isLiveToolExecutionForTranscript(unit.tool);
      const awaiting =
        typeof awaitingApproval === 'boolean'
          ? awaitingApproval
          : isAwaitingReview(unit.tool, awaitingApproval);
      const indent = unit.indent ?? 0;
      const innerWidth = Math.max(1, width - indent);
      return (
        <Box width={innerWidth} marginLeft={indent} flexDirection="column">
          {/* The call row stays first, the row that folds it. */}
          {unit.header ? (
            <OpenCompactToolRow row={unit.header} width={innerWidth} />
          ) : null}
          {unit.hooks ? (
            <AssociatedHooksSummary
              hooks={unit.hooks.before}
              contentWidth={contentWidth}
            />
          ) : null}
          {renderDetailedTool(unit.tool, Math.max(1, innerWidth - 2), {
            hideHeader: true,
            showInputOnlyResult: unit.mainChat,
            showHeaderInput: unit.showInput,
            // Shown all, it draws every line, not Execute's own last 200.
            outputLineLimit: printed
              ? undefined
              : unit.cutOutputLines === undefined
                ? Number.POSITIVE_INFINITY
                : TOOL_OUTPUT_PREVIEW_LINES,
            listAllResults: !printed,
          })}
          {/* Last before the after-hooks, where a click on it is read. */}
          {unit.cutOutputLines === undefined ? null : (
            <Box marginLeft={TOOL_RESULT_INDENT}>
              <Text color={COLORS.text.muted} wrap="truncate-end">
                {`${FOLDED_FOLD_MARK} ${t(
                  'common:toolDisplay.execute.showAllLines',
                  { count: unit.cutOutputLines }
                )}`}
              </Text>
            </Box>
          )}
          {unit.hooks ? (
            <AssociatedHooksSummary
              hooks={unit.hooks.after}
              contentWidth={contentWidth}
            />
          ) : null}
          {/* A queued call has not started, as when its batch waits on another call's approval. */}
          {running ? (
            <Text color={COLORS.text.muted} wrap="truncate-end">
              {`  ${
                awaiting
                  ? t('common:workstreamControl.toolAwaitingApproval')
                  : unit.tool.executionPhase ===
                      ToolExecutionLifecyclePhase.Queued
                    ? t('common:workstreamControl.toolQueued')
                    : t('common:workstreamControl.toolRunning')
              }`}
            </Text>
          ) : null}
        </Box>
      );
    }
    case LeadChatUnitKind.ToolGroup: {
      const foldMark = foldMarkOf(unit);
      return (
        <Box
          width={Math.max(1, width - unit.indent)}
          marginLeft={unit.indent}
          flexDirection="column"
        >
          <AssociatedHooksSummary
            hooks={unit.hooks}
            contentWidth={Math.max(1, contentWidth - unit.indent)}
          />
          {'runLine' in unit.header ? (
            <ToolRunLineText
              line={unit.header.runLine}
              contentWidth={Math.max(1, contentWidth - unit.indent)}
              liveHint={unit.liveHint}
              foldMark={foldMark}
            />
          ) : (
            unit.header.lines.map((line, index) => (
              <ToolRowLineText
                key={index}
                line={line}
                contentWidth={Math.max(1, contentWidth - unit.indent)}
                liveHint={unit.liveHint && index === 0}
                foldMark={index === 0 ? foldMark : undefined}
              />
            ))
          )}
        </Box>
      );
    }
    case LeadChatUnitKind.ToolGroupItem:
      return (
        <Box
          width={Math.max(1, width - unit.indent)}
          marginLeft={unit.indent}
          flexDirection="column"
        >
          <ToolRowLineText
            line={unit.line}
            contentWidth={Math.max(1, contentWidth - unit.indent)}
            foldMark={foldMarkOf(unit)}
          />
          {unit.reason ? (
            <ToolRowLineText
              line={unit.reason}
              contentWidth={Math.max(1, contentWidth - unit.indent)}
            />
          ) : null}
        </Box>
      );
    case LeadChatUnitKind.ChatUnit: {
      const indent = unit.indent ?? 0;
      const drawn = renderTranscriptUnit(unit.unit, {
        contentWidth: Math.max(1, contentWidth - indent),
        headerWidth: width,
        showThinking: getSettingsService().getShowThinkingInMainView(),
        renderRegion: 'dynamic',
        drawProposalBodies: true,
      });
      return indent ? (
        <Box width={Math.max(1, width - indent)} marginLeft={indent}>
          {drawn}
        </Box>
      ) : (
        drawn
      );
    }
    case LeadChatUnitKind.DetailedUnit:
      return renderDetailedUnit(unit.unit, contentWidth);
    case LeadChatUnitKind.AskedQuestion:
      return (
        <AskedQuestionMessage
          question={unit.question}
          contentWidth={contentWidth}
        />
      );
    case LeadChatUnitKind.TranscriptEnd:
      return (
        <Box width={width} flexDirection="column">
          <Box width={width} height={1} />
          <Text color={COLORS.text.muted} wrap="truncate-end">
            {t('common:workstreamControl.transcriptReturn')}
          </Text>
        </Box>
      );
    default:
      return assertNever(unit);
  }
}

/**
 * What a unit of the lead chat draws, laid out whole: a long
 * prompt's preview rows, or all of them once open, then the row that opens
 * or folds it. Without the mouse it can only say how to read the rest.
 */
function LeadChatUnitContent({
  unit,
  width,
  awaitingApproval,
}: {
  unit: LeadChatUnit;
  width: number;
  awaitingApproval: LeadChatApprovals;
}) {
  const body = (
    <LeadChatUnitBody
      unit={unit}
      width={width}
      awaitingApproval={awaitingApproval}
    />
  );
  if (unit.kind === LeadChatUnitKind.Message && unit.collapse) {
    const { open, headingRows } = unit.collapse;
    return (
      <Box width={width} flexDirection="column">
        {/* Folded, the clip keeps only the heading's rows; the inner box must
            not shrink, or Yoga squeezes the message into them. */}
        <Box
          width={width}
          flexDirection="column"
          flexShrink={0}
          height={open ? undefined : headingRows}
          overflow={open ? 'visible' : 'hidden'}
        >
          <Box width={width} flexDirection="column" flexShrink={0}>
            {body}
          </Box>
        </Box>
        {open ? (
          <Text color={COLORS.text.muted} wrap="truncate-end">
            {`  ${getI18n().t('common:workstreamControl.showLess')}`}
          </Text>
        ) : null}
      </Box>
    );
  }
  const fold =
    unit.kind === LeadChatUnitKind.Message ||
    unit.kind === LeadChatUnitKind.ChatUnit
      ? unit.fold
      : undefined;
  if (!fold) return body;
  const t = getI18n().t;
  const toggle =
    unit.kind === LeadChatUnitKind.Message
      ? fold.open
        ? t('common:workstreamControl.showLess')
        : `▸ ${t('common:workstreamControl.showMore')}`
      : t('common:toolDisplay.moreLines', { count: fold.hiddenRows });
  return (
    <Box width={width} flexDirection="column">
      {/* The clip cuts whole rows; the inner box must not shrink, or Yoga
          squeezes the prompt into the preview's height. */}
      <Box
        width={width}
        flexDirection="column"
        flexShrink={0}
        height={fold.open ? undefined : fold.previewRows}
        overflow={fold.open ? 'visible' : 'hidden'}
      >
        <Box width={width} flexDirection="column" flexShrink={0}>
          {body}
        </Box>
      </Box>
      <Text color={COLORS.text.muted} wrap="truncate-end">
        {`  ${toggle}`}
      </Text>
    </Box>
  );
}

/**
 * A unit's rows in the window. It reports the rows it lays out to, which
 * the pane's row model then uses: most units' height only their renderer
 * knows, and nothing may render them during a render.
 */
function LeadChatUnitRows({
  segment,
  width,
  awaitingApproval,
  onDrawnRows,
}: {
  segment: LeadChatSegment;
  width: number;
  awaitingApproval: LeadChatApprovals;
  onDrawnRows: LeadChatDrawnRowsHandler;
}) {
  const ref = useRef<DOMElement>(null);
  const reported = useRef<{
    key: string;
    signature: string;
    width: number;
    rows: number;
  }>(undefined);
  const { unit } = segment;
  // Measured here rather than through useBoxMetrics: its own state update
  // costs each newly streamed unit another commit, and a burst of them
  // trips React's nested update limit (error #185). It measures only when
  // this renders, so a unit's height must follow from the props its memo
  // compares, or from the roster context: a rename can rewrap an agent
  // tool row's heading, and reading the context here measures again.
  useContext(MissionToolsMissionContext);
  useLayoutEffect(() => {
    if (!ref.current) return;
    const rows = measureElement(ref.current).height;
    const last = reported.current;
    if (
      last?.key === unit.key &&
      last.signature === unit.signature &&
      last.width === width &&
      last.rows === rows
    ) {
      return;
    }
    reported.current = {
      key: unit.key,
      signature: unit.signature,
      width,
      rows,
    };
    onDrawnRows(unit, width, rows);
  });
  return (
    <Box
      width={width}
      height={segment.rowCount}
      flexShrink={0}
      flexDirection="column"
      overflow="hidden"
    >
      {/* The unit lays out whole; the offset lifts the rows above the
        window out of the clip. */}
      <MouseRowSourceUnit
        unitKey={unit.key}
        ref={ref}
        position="absolute"
        top={-segment.firstRow}
        width={width}
        flexDirection="column"
      >
        <LeadChatUnitContent
          unit={unit}
          width={width}
          awaitingApproval={awaitingApproval}
        />
      </MouseRowSourceUnit>
    </Box>
  );
}

/** One run of lead chat rows: a unit clipped to the rows the window shows, or the blank row before it. */
export const LeadChatSegmentRows = memo(
  function LeadChatSegmentRows({
    segment,
    width,
    awaitingApproval,
    repaintKey,
    onDrawnRows,
  }: {
    segment: LeadChatSegment;
    width: number;
    awaitingApproval: LeadChatApprovals;
    /** Changes when settings what it draws reads, such as Show hook output, do. */
    repaintKey?: number;
    onDrawnRows: LeadChatDrawnRowsHandler;
  }) {
    useRepaintOnThemeChange();
    switch (segment.kind) {
      case LeadChatRowKind.Gap:
        return <Box width={width} height={1} flexShrink={0} />;
      case LeadChatRowKind.Unit:
        return (
          <LeadChatUnitRows
            key={repaintKey}
            segment={segment}
            width={width}
            awaitingApproval={awaitingApproval}
            onDrawnRows={onDrawnRows}
          />
        );
      default:
        return assertNever(segment.kind);
    }
  },
  // Every transcript update rebuilds each unit; a segment draws again only
  // when what it shows changes.
  (previous, next) =>
    previous.width === next.width &&
    previous.awaitingApproval === next.awaitingApproval &&
    previous.repaintKey === next.repaintKey &&
    previous.onDrawnRows === next.onDrawnRows &&
    previous.segment.kind === next.segment.kind &&
    previous.segment.firstRow === next.segment.firstRow &&
    previous.segment.rowCount === next.segment.rowCount &&
    previous.segment.unit.key === next.segment.unit.key &&
    previous.segment.unit.signature === next.segment.unit.signature
);

/**
 * A transcript's last line while it is scrolled back: a rule saying how
 * many rows sit below, and the key that follows the newest again.
 */
export function NewerLinesNotice({
  width,
  count,
}: {
  width: number;
  count: number;
}) {
  useRepaintOnThemeChange();
  const { label, before, after } = getLeadChatNewerRule(width, count);
  return (
    <Box width={width} height={1} flexShrink={0} overflow="hidden">
      <Text wrap="truncate">
        <Text color={COLORS.border}>{'─'.repeat(before)}</Text>
        <Text color={COLORS.text.muted}>{` ${label} `}</Text>
        <Text color={COLORS.border}>{'─'.repeat(after)}</Text>
      </Text>
    </Box>
  );
}

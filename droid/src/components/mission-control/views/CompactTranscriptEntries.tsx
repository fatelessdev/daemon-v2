/**
 * Shared compact transcript entry components used by both SessionViewerView
 * and ActiveWorkerPreview for consistent Lines(N) rendering of transcript rows.
 *
 * Provides:
 * - CompactMessageEntry: renders a message row with role marker + content
 * - CompactToolEntry: renders a tool call row with tag + params + result
 * - CompactTranscriptItems: renders a list of transcript items with the two
 *   entries above
 * - buildCompactTranscriptRows / CompactTranscriptRows: Workstream Control's
 *   style, one variable-height entry per item, laid out as rows to window
 */

import { Box, Text } from 'ink';

import { TOOL_RESULT_PENDING_MARKER } from '@factory/common/sessionV2';
import { ToolExecutionLifecyclePhase } from '@factory/droid-sdk-core/protocol/droid';
import { MessageRole } from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  TOOL_LLM_ID_APPLY_PATCH,
  TOOL_LLM_ID_ASK_USER,
  TOOL_LLM_ID_CREATE,
  TOOL_LLM_ID_EDIT,
  TOOL_LLM_ID_EXECUTE,
  TOOL_LLM_ID_MESSAGE_USER,
  TOOL_LLM_ID_SEND_MESSAGE,
  TOOL_LLM_ID_TODO_WRITE,
} from '@factory/droid-sdk-core/protocol/tools';
import { readSavedAskUserQuestions } from '@factory/utils/askUser';
import { getExecuteExitCode } from '@factory/utils/shell';
import { ToolCallState } from '@factory/utils/toolCallGrouping';

import {
  getAbortNoticeDisplayText,
  isAbortNoticeMessage,
} from '@/components/chat/abortNotice';
import {
  ASSISTANT_MESSAGE_INSET,
  ASSISTANT_MESSAGE_MARKER,
} from '@/components/chat/constants';
import { COLORS } from '@/components/chat/themedColors';
import { CallStopKind, ToolHeaderState } from '@/components/enums';
import {
  COMPACT_TRANSCRIPT_MESSAGE_MAX_LINES,
  MC_COLORS,
} from '@/components/mission-control/constants';
import type {
  CompactMessage,
  CompactTranscriptOptions,
  CompactTranscriptPart,
  CompactTranscriptRow,
  TranscriptUIItem,
} from '@/components/mission-control/types';
import {
  getCompactResultSummary,
  normalizeToSingleLine,
} from '@/components/mission-control/utils/compactResultSummary';
import {
  getCompactToolParams,
  getTaskParamSummary,
  isTaskToolUse,
} from '@/components/mission-control/utils/compactToolParams';
import {
  truncateWithEllipsis,
  wrapMarkdownParagraphs,
} from '@/components/mission-control/utils/text';
import {
  describeToolHeaderActivity,
  getCallStop,
  getCompactRowState,
  getHookStopText,
  splitLabelAndTail,
} from '@/components/toolHeaderState';
import {
  getFileChangeDiffStats,
  getFileChangePresentation,
} from '@/components/tools/file-change/utils';
import { AskUserTool } from '@/components/tools/implementations/AskUserTool';
import { getMissionAgentToolSummary } from '@/components/tools/implementations/MissionAgentTools';
import type { MissionToolRow } from '@/components/tools/implementations/types';
import { ShimmerText } from '@/components/tools/ToolHeader';
import { getI18n } from '@/i18n';
import { isExecuteStreamingPossibleSearch } from '@/services/ExecRuntimeConfigService';
import type { ToolExecution } from '@/types/types';
import { TOOL_RESULT_INDENT, TOOL_SUMMARY_ROW_INDENT } from '@/utils/constants';
import {
  displayWidth,
  sliceByDisplayWidth,
  truncateEndByDisplayWidth,
} from '@/utils/displayWidth';
import { getToolErrorMessage } from '@/utils/error-messages';
import { describeExplorationOutcome } from '@/utils/explorationResults';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
import { getDisplayNameForTool } from '@/utils/tool-display';
import {
  getFailedTail,
  getWaitingTail,
  isAwaitingReview,
} from '@/utils/toolOutputGrouping';
import { isLiveToolExecutionForTranscript } from '@/utils/transcriptLiveness';
import { truncateFilePath, truncateMiddle } from '@/utils/truncate';

/**
 * Transcript text, which can carry a session's raw terminal output, with
 * control sequences and styling stripped: an escape would move the cursor out
 * of the fixed-height row, and styling would hide what the row says.
 */
function toDisplayText(text: string): string {
  return sanitizeTerminalDisplayText(text, { stripSgr: true });
}

/** Get role marker symbol matching MessageItem conventions */
function getRoleMarker(role: MessageRole): string {
  switch (role) {
    case MessageRole.User:
      return '>';
    case MessageRole.Assistant:
      return ASSISTANT_MESSAGE_MARKER;
    case MessageRole.Tool:
      return '●';
    case MessageRole.System:
      return '●';
    default:
      return '●';
  }
}

/** Get role marker color matching MC v22 design spec */
function getRoleMarkerColor(role: MessageRole): string {
  switch (role) {
    case MessageRole.User:
      return MC_COLORS.active;
    case MessageRole.Assistant:
      return MC_COLORS.active;
    case MessageRole.Tool:
      return MC_COLORS.secondary;
    case MessageRole.System:
      return MC_COLORS.secondary;
    default:
      return MC_COLORS.secondary;
  }
}

/**
 * Split text across up to `maxLines` lines of `lineWidth` cells, cutting
 * only between whole characters so an emoji or CJK character stays on one
 * line. For long content that doesn't fit, shows the start with ellipsis.
 */
function splitTextForLines(
  text: string,
  lineWidth: number,
  maxLines: number
): string[] {
  if (maxLines <= 0 || lineWidth <= 0 || !text) {
    return [''];
  }

  const lines: string[] = [];
  let rest = normalizeToSingleLine(toDisplayText(text));
  while (lines.length < maxLines - 1 && rest) {
    const cut = sliceByDisplayWidth(rest, lineWidth);
    lines.push(cut.slice);
    rest = cut.rest;
  }
  // The last line ends in an ellipsis when the text runs past it.
  lines.push(truncateEndByDisplayWidth(rest, lineWidth));
  while (lines.length < maxLines) {
    lines.push('');
  }
  return lines;
}

/** A tool row's first part: the indent the main chat's tool rows start at. */
const TOOL_ROW_GUTTER = ' '.repeat(TOOL_SUMMARY_ROW_INDENT);
/** A card's continuation rows start where scrollback puts a message's text. */
const MESSAGE_TEXT_GUTTER = ' '.repeat(ASSISTANT_MESSAGE_INSET);
/** A card's result rows start where scrollback puts a tool's result. */
const TOOL_CARD_RESULT_GUTTER = ' '.repeat(TOOL_RESULT_INDENT);

/**
 * Compact message entry with configurable line height.
 * Line 1: Role marker + content start
 * Lines 2+: Content continuation (if linesPerEntry > 1)
 */
export function CompactMessageEntry({
  message,
  contentWidth,
  linesPerEntry,
}: {
  message: CompactMessage;
  contentWidth: number;
  linesPerEntry: number;
}) {
  // Scrollback draws the interrupted notice muted, with no marker.
  const abortNotice =
    message.role === MessageRole.System && isAbortNoticeMessage(message);
  const marker = abortNotice ? ' ' : getRoleMarker(message.role);
  const markerColor = getRoleMarkerColor(message.role);
  const markerGap = ' '.repeat(
    Math.max(1, ASSISTANT_MESSAGE_INSET - displayWidth(marker))
  );
  const lines = splitTextForLines(
    abortNotice ? getAbortNoticeDisplayText(message.content) : message.content,
    Math.max(10, contentWidth - ASSISTANT_MESSAGE_INSET - 2),
    linesPerEntry
  );

  const contentColor = abortNotice ? COLORS.text.muted : MC_COLORS.t2;

  return (
    <Box flexDirection="column" height={linesPerEntry}>
      <Text wrap="truncate-end">
        <Text color={markerColor} bold>
          {marker}
        </Text>
        <Text color={contentColor}>
          {markerGap}
          {lines[0] || ''}
        </Text>
      </Text>
      {lines.slice(1).map((line, lineIdx) => (
        <Text
          key={`${message.id}-l${lineIdx}`}
          color={contentColor}
          wrap="truncate-end"
        >
          {MESSAGE_TEXT_GUTTER}
          {line}
        </Text>
      ))}
    </Box>
  );
}

function getCompactPartColor(
  color: CompactTranscriptPart['color']
): string | undefined {
  switch (color) {
    case undefined:
      return undefined;
    case 'toolName':
      return COLORS.toolName;
    case 'assistantMarker':
      return COLORS.primary;
    case 'warning':
      return COLORS.warning;
    case 'muted':
      return COLORS.text.muted;
    default:
      return MC_COLORS[color];
  }
}

/** A row's part; a shimmering one keeps its leading spaces still. */
function CompactPartText({ part }: { part: CompactTranscriptPart }) {
  if (!part.shimmer) {
    return (
      <Text color={getCompactPartColor(part.color)} bold={part.bold}>
        {part.text}
      </Text>
    );
  }
  const text = part.text.trimStart();
  return (
    <Text bold={part.bold}>
      {part.text.slice(0, part.text.length - text.length)}
      <ShimmerText text={text} baseColor={COLORS.text.muted} />
    </Text>
  );
}

/**
 * Compact tool entry with configurable line height.
 * Renders entirely as pre-truncated plain strings to avoid Ink layout issues
 * with background-colored text in constrained containers.
 *
 * Line 1: TOOLNAME  params (pre-truncated to contentWidth); Task tools get an
 * uppercase tag and a 'subagent_type: description' param summary. While
 * `animate` and the call runs, its tag shimmers as the main chat's does.
 * Lines 2+: → result (pre-truncated to contentWidth)
 */
export function CompactToolEntry({
  tool,
  contentWidth,
  linesPerEntry,
  animate = false,
}: {
  tool: ToolExecution;
  contentWidth: number;
  linesPerEntry: number;
  /** Off for a transcript that is no longer live, which can end on a call that never finished. */
  animate?: boolean;
}) {
  const isTask = isTaskToolUse(tool.toolName);
  const displayName = toDisplayText(
    getDisplayNameForTool(tool.toolName, {
      input: tool.toolInput,
      result: tool.result || undefined,
      isError: tool.isError,
    })
  );

  // Task tools get uppercase tag and dedicated param summary
  const tagText = isTask ? displayName.toUpperCase() : displayName;
  const paramSummary = normalizeToSingleLine(
    toDisplayText(
      isTask
        ? getTaskParamSummary(tool.toolInput)
        : getCompactToolParams(tool.toolName, tool.toolInput)
    )
  );

  const tagStr = `${TOOL_ROW_GUTTER}${tagText}`;
  const shimmer = animate && describeToolHeaderActivity(tool).animate;

  const resultLinesCount = Math.max(0, linesPerEntry - 1);

  // --- Build tag line ---
  const truncatedParams = paramSummary
    ? truncateWithEllipsis(
        paramSummary,
        Math.max(5, contentWidth - tagStr.length - 2)
      )
    : '';
  const tagLineNode = (
    <Text wrap="truncate-end">
      <CompactPartText
        part={{ text: tagStr, color: 'primary', bold: true, shimmer }}
      />
      {truncatedParams ? (
        <Text color={MC_COLORS.secondary}>
          {'  '}
          {truncatedParams}
        </Text>
      ) : (
        ''
      )}
    </Text>
  );

  // --- Build → result sub-lines ---
  // A hook's stop is no failure: it gives the hook's reason, as every view does.
  const stop = getCallStop(tool);
  const hookStopped = stop?.kind === CallStopKind.HookStop;
  const resultSummary = hookStopped
    ? getCompactResultSummary(getHookStopText(stop.reason, 'tail'), false)
    : getCompactResultSummary(tool.result || undefined, tool.isError);
  const resultTextLines =
    resultLinesCount > 0 && resultSummary
      ? splitTextForLines(
          resultSummary,
          contentWidth - TOOL_RESULT_INDENT,
          resultLinesCount
        )
      : [];
  const subLines = resultTextLines.map((line, lineIdx) => (
    <Text
      key={`${tool.id}-r${lineIdx}`}
      color={
        hookStopped
          ? MC_COLORS.secondary
          : tool.isError
            ? MC_COLORS.fail
            : MC_COLORS.info
      }
      wrap="truncate-end"
    >
      {TOOL_CARD_RESULT_GUTTER}
      {line}
    </Text>
  ));

  // Pad remaining lines to maintain fixed height
  const padCount = Math.max(0, resultLinesCount - subLines.length);

  return (
    <Box flexDirection="column" height={linesPerEntry}>
      {tagLineNode}
      {subLines}
      {Array.from({ length: padCount }).map((_, padIdx) => (
        <Text key={`${tool.id}-pad-${padIdx}`}> </Text>
      ))}
    </Box>
  );
}

const FILE_CHANGE_TOOLS = new Set<string>([
  TOOL_LLM_ID_EDIT,
  TOOL_LLM_ID_CREATE,
  TOOL_LLM_ID_APPLY_PATCH,
]);
/** Tools whose call says enough: no outcome row. */
const CONDENSED_TOOLS = new Set<string>([
  TOOL_LLM_ID_TODO_WRITE,
  TOOL_LLM_ID_SEND_MESSAGE,
  TOOL_LLM_ID_MESSAGE_USER,
]);
/** An opened call row's mark, in place of its gutter. */
export const OPEN_TOOL_ROW_MARK = '▾'
  .padStart(TOOL_SUMMARY_ROW_INDENT - 1)
  .padEnd(TOOL_SUMMARY_ROW_INDENT);
const TOOL_RESULT_GUTTER = `${' '.repeat(TOOL_RESULT_INDENT)}↳ `;

/**
 * The folder a call's header names its file from: only a file change's
 * scrollback header uses the session's; other tools' still use this agent's.
 */
function getHeaderWorkingDirectory(
  tool: ToolExecution,
  workingDirectory: string | undefined
): string | undefined {
  return FILE_CHANGE_TOOLS.has(tool.toolName) ? workingDirectory : undefined;
}

/**
 * A file's path as scrollback's header names it, a command's first line,
 * an AskUser call's topics, or the compact params.
 */
function getToolTarget(
  tool: ToolExecution,
  workingDirectory: string | undefined
): { text: string; path?: true } {
  const input = tool.toolInput;
  if (tool.toolName === TOOL_LLM_ID_ASK_USER) {
    return {
      text: normalizeToSingleLine(
        toDisplayText(
          readSavedAskUserQuestions(input)
            .map(({ topic }) => topic)
            .join(', ')
        )
      ),
    };
  }
  const path = input.file_path ?? input.path;
  if (typeof path === 'string' && path) {
    const shown = truncateFilePath(
      path,
      getHeaderWorkingDirectory(tool, workingDirectory)
    );
    if (shown) return { text: toDisplayText(shown), path: true };
  }
  if (typeof input.command === 'string') {
    return { text: toDisplayText(input.command.trim().split('\n')[0] ?? '') };
  }
  // Execute streams `summary` before `command`: name none until it arrives.
  if (tool.toolName === TOOL_LLM_ID_EXECUTE) return { text: '' };
  // The working directory itself shortens to no path, so a search of it is
  // named by its pattern, as Concise names it.
  return {
    text: normalizeToSingleLine(
      toDisplayText(
        getCompactToolParams(tool.toolName, {
          ...input,
          file_path: undefined,
          path: undefined,
        })
      )
    ),
  };
}

/**
 * Lines a file change adds and removes, summed over the files it made: none
 * for a file still awaiting approval, or one that failed or was rejected.
 */
function getFileChangeStats(
  tool: ToolExecution
): { additions: number; deletions: number } | undefined {
  const stats = getFileChangePresentation({
    toolName: tool.toolName,
    input: tool.toolInput,
    result: tool.result,
    isError: tool.isError,
  })?.flatMap((change) => {
    const changeStats =
      change.outcome === 'succeeded'
        ? getFileChangeDiffStats(change)
        : undefined;
    return changeStats ? [changeStats] : [];
  });
  if (!stats || stats.length === 0) return undefined;
  return stats.reduce(
    (total, { additions, deletions }) => ({
      additions: total.additions + additions,
      deletions: total.deletions + deletions,
    }),
    { additions: 0, deletions: 0 }
  );
}

/**
 * What a tool did, in a few words: that a command runs, that the call was
 * interrupted, or from a finished tool's own result the lines read, matches
 * found, a command's exit code if it failed, the main chat's summary of an
 * AskUser call, or the first line of an error. Never its raw output.
 */
function getToolOutcome(
  tool: ToolExecution,
  state: ToolCallState
): { text: string; failed: boolean } | undefined {
  const t = getI18n().t;
  const result =
    tool.result === TOOL_RESULT_PENDING_MARKER ? '' : (tool.result ?? '');
  if (isLiveToolExecutionForTranscript(tool)) {
    // A call still streaming its input, or queued behind others in its
    // batch, does not run yet.
    return tool.toolName === TOOL_LLM_ID_EXECUTE &&
      tool.executionPhase !== ToolExecutionLifecyclePhase.StreamingInput &&
      tool.executionPhase !== ToolExecutionLifecyclePhase.Queued
      ? {
          text: t('common:missionControl.compactOutcome.running'),
          failed: false,
        }
      : undefined;
  }
  if (state === ToolCallState.Interrupted) {
    const stop = getCallStop(tool);
    return {
      text:
        stop?.kind === CallStopKind.HookStop
          ? getHookStopText(stop.reason, 'tail')
          : t('common:toolSummary.interruptedTail'),
      failed: false,
    };
  }
  const callFailed = state === ToolCallState.Failed;
  if (tool.toolName === TOOL_LLM_ID_ASK_USER && !callFailed) {
    const summary = AskUserTool.getSummaryLine(tool.toolInput, result, false);
    return {
      text: normalizeToSingleLine(
        toDisplayText(summary.split('\n').find((line) => line.trim()) ?? '')
      ),
      failed: false,
    };
  }
  if (tool.toolName === TOOL_LLM_ID_EXECUTE) {
    const code = getExecuteExitCode(result) ?? (callFailed ? undefined : 0);
    const failed = callFailed || !!code;
    // Only a failure names its exit, as the main chat's header names none.
    const status = !failed
      ? undefined
      : code === undefined
        ? normalizeToSingleLine(toDisplayText(result.split('\n')[0] ?? ''))
        : t('common:missionControl.compactOutcome.exitCode', { code });
    return { text: status ?? '', failed };
  }
  // A patch that failed in one file holds its files' records, not an error.
  if (callFailed && tool.isError === true) {
    const firstLine = result.split('\n').find((line) => line.trim() !== '');
    if (!firstLine) return undefined;
    // A file change's own row gives its error without the stored prefix.
    const text = FILE_CHANGE_TOOLS.has(tool.toolName)
      ? getToolErrorMessage(firstLine)
      : firstLine;
    return { text: normalizeToSingleLine(toDisplayText(text)), failed: true };
  }
  const found = describeExplorationOutcome(tool);
  return found === undefined ? undefined : { text: found, failed: false };
}

/**
 * A tool's call row as the main chat's header lays it out: the name at the
 * tool rows' indent, then its target, with a short successful outcome at its
 * end and a failed one on a red `↳` row under it, at the main chat's result
 * indent. The target is cut so the outcome fits, unless the outcome is too
 * long for the row, as a hook's reason can be: then the target keeps at
 * least half the row and the outcome is cut. A finished tool with no
 * target, file change or outcome keeps its name, so the call can still be
 * opened to its output and hooks. A Missions agent tool's `mission` row says
 * what it did to which agent, then the first line it carried.
 *
 * The row has no status mark, so its words carry the state, as the main
 * chat's do: the name shimmers while the call runs and is muted while it
 * waits or never ran; a call waiting on a review ends with what it waits
 * for, an interrupted one with `interrupted`, and a failed one always has a
 * red row, naming the failure when its result names none. An Execute whose
 * streaming input may still become a search has no row yet, as in the main
 * chat.
 */
function getToolRows(
  tool: ToolExecution,
  options: CompactTranscriptOptions,
  mission: MissionToolRow | undefined
): CompactTranscriptRow[] {
  const { width, animateRunningTools, waitingToolIds } = options;
  if (isExecuteStreamingPossibleSearch(tool, options.shellSearchDialect)) {
    return [];
  }
  const state = getCompactRowState(tool);
  const running = isLiveToolExecutionForTranscript(tool);
  const waiting = running && waitingToolIds?.has(tool.id) === true;
  const activity = describeToolHeaderActivity(tool);
  const shimmer = animateRunningTools && !waiting && activity.animate;
  const muted = waiting || activity.headerState === ToolHeaderState.NotExecuted;
  // A call that never ran is no failure, with or without a reason; a hook's
  // stop gives its reason as the outcome instead.
  const stop = getCallStop(tool);
  const neverRan =
    stop?.kind === CallStopKind.Rejected ||
    stop?.kind === CallStopKind.Interrupted;
  const rejection =
    stop?.kind === CallStopKind.Rejected ? stop.reason : undefined;
  const name = toDisplayText(
    mission?.line ??
      getDisplayNameForTool(tool.toolName, {
        input: tool.toolInput,
        result: tool.result,
        isError: tool.isError,
      })
  );
  // A failed Missions agent call's text is its reason, which goes on its red
  // row in full rather than cut short in its target.
  const missionReason =
    mission && state === ToolCallState.Failed && !neverRan
      ? normalizeToSingleLine(
          toDisplayText(
            mission.text.split('\n').find((line) => line.trim() !== '') ?? ''
          )
        )
      : undefined;
  const target = mission
    ? {
        text:
          missionReason === undefined
            ? normalizeToSingleLine(toDisplayText(mission.text))
            : '',
      }
    : getToolTarget(tool, options.workingDirectory);
  const stats = FILE_CHANGE_TOOLS.has(tool.toolName)
    ? getFileChangeStats(tool)
    : undefined;
  // Any call that was interrupted says so, even one whose row is condensed.
  const outcome =
    waiting ||
    rejection ||
    (state !== ToolCallState.Interrupted &&
      (mission || CONDENSED_TOOLS.has(tool.toolName)))
      ? undefined
      : getToolOutcome(tool, state);
  // A call that never ran is no failure: under its muted name is the reason
  // it holds, if any, as every view gives it.
  const failure = rejection
    ? normalizeToSingleLine(
        toDisplayText(
          rejection.split('\n').find((line) => line.trim() !== '') ?? ''
        )
      )
    : outcome?.failed && outcome.text
      ? outcome.text
      : state === ToolCallState.Failed && !neverRan
        ? missionReason || getFailedTail(tool)
        : undefined;
  const statsParts: CompactTranscriptPart[] = [
    // As scrollback and the Concise rows count, a count of 0 goes unnamed.
    ...(stats && (stats.additions > 0 || stats.deletions > 0)
      ? [{ text: ' ' }]
      : []),
    ...(stats && stats.additions > 0
      ? [{ text: ` +${stats.additions}`, color: 'done' as const }]
      : []),
    ...(stats && stats.deletions > 0
      ? [{ text: ` -${stats.deletions}`, color: 'fail' as const }]
      : []),
  ];
  const waitingParts: CompactTranscriptPart[] =
    waiting && isAwaitingReview(tool, waitingToolIds)
      ? [{ text: `  ${getWaitingTail(tool)}`, color: 'warning' as const }]
      : [];
  const head: CompactTranscriptPart[] = [
    { text: TOOL_ROW_GUTTER },
    {
      text: name,
      color: muted ? 'muted' : 'toolName',
      bold: true,
      ...(shimmer ? { shimmer } : {}),
    },
  ];
  // What the target and an outcome's tail share, after the space before
  // the target.
  const room =
    width -
    [...head, ...statsParts, ...waitingParts].reduce(
      (total, part) => total + displayWidth(part.text),
      0
    ) -
    1;
  const fullTail = outcome?.text && !outcome.failed ? `  ${outcome.text}` : '';
  const widths = splitLabelAndTail(
    room,
    displayWidth(target.text ?? ''),
    displayWidth(fullTail)
  );
  const targetWidth = widths.label;
  const tail = truncateEndByDisplayWidth(fullTail, widths.tail);
  const trailing: CompactTranscriptPart[] = [
    ...statsParts,
    ...(tail ? [{ text: tail, color: 'tertiary' as const }] : []),
    ...waitingParts,
  ];
  const callRow: CompactTranscriptRow = {
    key: `${tool.id}:0`,
    parts: [
      ...head,
      ...(target.text
        ? [
            {
              // A path loses its middle, never its file name.
              text: ` ${
                target.path
                  ? truncateMiddle(target.text, Math.max(1, targetWidth), '…')
                  : truncateEndByDisplayWidth(
                      target.text,
                      Math.max(1, targetWidth)
                    )
              }`,
              color: 'secondary' as const,
            },
          ]
        : []),
      ...trailing,
    ],
  };
  if (failure === undefined) return [callRow];
  return [
    callRow,
    {
      key: `${tool.id}:1`,
      parts: [
        { text: TOOL_RESULT_GUTTER, color: 'ghost' },
        { text: failure, color: 'fail' },
      ],
    },
  ];
}

function getMessageRows(
  id: string,
  role: MessageRole,
  content: string,
  width: number,
  maxLines: number
): CompactTranscriptRow[] {
  const assistant = role === MessageRole.Assistant;
  const textWidth = Math.max(1, width - 2);
  const lines = wrapMarkdownParagraphs(content, textWidth);
  if (lines.length === 0) return [];
  const shown = lines.slice(0, maxLines);
  if (lines.length > maxLines) {
    shown[maxLines - 1] = truncateWithEllipsis(
      `${shown[maxLines - 1] ?? ''} ${lines[maxLines] ?? ''}`,
      textWidth
    );
  }
  return shown.map((line, index) => ({
    key: `${id}:${index}`,
    parts: [
      index === 0
        ? {
            text: assistant ? `${ASSISTANT_MESSAGE_MARKER} ` : '› ',
            color: assistant ? 'assistantMarker' : 'ghost',
            bold: true,
          }
        : { text: '  ' },
      { text: line, color: assistant ? 't2' : 'tertiary' },
    ],
  }));
}

function getItemRowInputs(
  item: TranscriptUIItem,
  {
    width,
    animateRunningTools,
    waitingToolIds,
    shellSearchDialect,
    workingDirectory,
  }: CompactTranscriptOptions,
  mission: MissionToolRow | undefined
): unknown[] {
  if (item.kind === 'message') {
    return [width, item.data.role, item.data.content];
  }
  const tool = item.data;
  return [
    width,
    animateRunningTools,
    waitingToolIds?.has(tool.id) === true,
    tool.toolName,
    tool.scriptExecution !== undefined,
    tool.toolInput,
    tool.status,
    tool.executionPhase,
    tool.isError,
    tool.result,
    // An agent's name arrives with the roster, after its call's row is built.
    mission?.line,
    // The search rollout can change while the call's own fields do not.
    isExecuteStreamingPossibleSearch(tool, shellSearchDialect),
    getHeaderWorkingDirectory(tool, workingDirectory),
  ];
}

function getItemRows(
  item: TranscriptUIItem,
  options: CompactTranscriptOptions
): CompactTranscriptRow[] {
  const { width, rowCache } = options;
  const mission =
    item.kind === 'tool'
      ? getMissionAgentToolSummary(item.data, options.mission)
      : undefined;
  const inputs = rowCache ? getItemRowInputs(item, options, mission) : [];
  const cached = rowCache?.get(item.data.id);
  if (
    cached &&
    cached.inputs.length === inputs.length &&
    cached.inputs.every((input, index) => input === inputs[index])
  ) {
    return cached.rows;
  }
  const rows =
    item.kind === 'tool'
      ? getToolRows(item.data, options, mission)
      : getMessageRows(
          item.data.id,
          item.data.role,
          item.data.content,
          width,
          COMPACT_TRANSCRIPT_MESSAGE_MAX_LINES
        );
  rowCache?.set(item.data.id, { inputs, rows });
  return rows;
}

/**
 * Transcript items as Workstream Control's focused pane lays them out, one
 * row each, with no blank rows between them: a message's Markdown as plain
 * text under the main transcript's droid mark (or `›` for the user), at most
 * {@link COMPACT_TRANSCRIPT_MESSAGE_MAX_LINES} rows; a tool as the main chat's header draws
 * it, its name at the tool rows' indent, a short target and, for a file
 * change, the lines it added and removed, or what it did, with a failure on
 * a `↳` row under it. Each item's first row key ends in `:0`. With
 * `maxItems`, only the newest items that have a row, up to that many.
 */
export function buildCompactTranscriptRows(
  items: readonly TranscriptUIItem[],
  options: CompactTranscriptOptions,
  maxItems = Number.POSITIVE_INFINITY
): CompactTranscriptRow[] {
  const built: CompactTranscriptRow[][] = [];
  for (let i = items.length - 1; i >= 0 && built.length < maxItems; i--) {
    const item = items[i];
    const rows = item ? getItemRows(item, options) : [];
    if (rows.length > 0) built.push(rows);
  }
  const { rowCache } = options;
  if (rowCache) {
    const ids = new Set(items.map((item) => item.data.id));
    for (const id of rowCache.keys()) {
      if (!ids.has(id)) rowCache.delete(id);
    }
  }
  return built.reverse().flat();
}

/** Rows from `buildCompactTranscriptRows`, one terminal row each. */
export function CompactTranscriptRows({
  rows,
  width,
}: {
  rows: readonly CompactTranscriptRow[];
  width: number;
}) {
  return rows.map((row) => (
    <Box key={row.key} width={width} height={1} overflow="hidden">
      <Text wrap="truncate-end">
        {row.parts.map((part, index) => (
          <CompactPartText key={`${row.key}:${index}`} part={part} />
        ))}
        {row.parts.length === 0 ? ' ' : null}
      </Text>
    </Box>
  ));
}

/** Transcript items as compact entries. */
export function CompactTranscriptItems({
  items,
  contentWidth,
  linesPerEntry,
  animateRunningTools = false,
}: {
  items: readonly TranscriptUIItem[];
  contentWidth: number;
  linesPerEntry: number;
  /** Whether a running tool's tag shimmers: only while the session is live. */
  animateRunningTools?: boolean;
}) {
  return (
    <>
      {items.map((item) =>
        item.kind === 'message' ? (
          <CompactMessageEntry
            key={item.data.id}
            message={item.data}
            contentWidth={contentWidth}
            linesPerEntry={linesPerEntry}
          />
        ) : (
          <CompactToolEntry
            key={item.data.id}
            tool={item.data}
            contentWidth={contentWidth}
            linesPerEntry={linesPerEntry}
            animate={animateRunningTools}
          />
        )
      )}
    </>
  );
}

/**
 * A tool's call row from `buildCompactTranscriptRows` opened in place: `▾` in
 * the indent before the tool's name, which stays where the folded row has it,
 * and the rest wrapping under the name.
 */
export function OpenCompactToolRow({
  row,
  width,
}: {
  row: CompactTranscriptRow;
  width: number;
}) {
  const [, ...rest] = row.parts;
  return (
    <Box width={width} flexDirection="row">
      <Box flexShrink={0}>
        <Text color={COLORS.text.muted}>{OPEN_TOOL_ROW_MARK}</Text>
      </Box>
      <Box flexGrow={1} flexShrink={1}>
        <Text wrap="wrap">
          {rest.map((part, index) => (
            <CompactPartText key={`${row.key}:${index}`} part={part} />
          ))}
        </Text>
      </Box>
    </Box>
  );
}

/**
 * Shared compact transcript entry components used by both SessionViewerView
 * and ActiveWorkerPreview for consistent Lines(N) rendering of transcript rows.
 *
 * Provides:
 * - CompactMessageEntry: renders a message row with role marker + content
 * - CompactToolEntry: renders a tool call row with tag + params + result
 */

import { Box, Text } from 'ink';

import { MessageRole } from '@factory/droid-sdk-core/protocol/sessionV2';

import { MC_COLORS } from '@/components/mission-control/constants';
import type { CompactMessage } from '@/components/mission-control/types';
import {
  getCompactResultSummary,
  normalizeToSingleLine,
} from '@/components/mission-control/utils/compactResultSummary';
import {
  getCompactToolParams,
  getTaskParamSummary,
  isTaskToolUse,
} from '@/components/mission-control/utils/compactToolParams';
import { truncateWithEllipsis } from '@/components/mission-control/utils/text';
import { Spinner } from '@/components/Spinner';
import type { ToolExecution } from '@/types/types';
import { getDisplayNameForTool } from '@/utils/tool-display';

/** Get role marker symbol matching MessageItem conventions */
function getRoleMarker(role: MessageRole): string {
  switch (role) {
    case MessageRole.User:
      return '>';
    case MessageRole.Assistant:
      return '⛬';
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
 * Split text across multiple lines, preserving word boundaries when possible.
 * For long content that doesn't fit, shows the start with ellipsis.
 */
function splitTextForLines(
  text: string,
  lineWidth: number,
  maxLines: number
): string[] {
  if (maxLines <= 0 || lineWidth <= 0 || !text) {
    return [''];
  }

  const normalized = normalizeToSingleLine(text);

  if (maxLines === 1) {
    return [truncateWithEllipsis(normalized, lineWidth)];
  }

  const totalAvailableChars = lineWidth * maxLines;

  // If text fits in available space, split into lines
  if (normalized.length <= totalAvailableChars) {
    const lines: string[] = [];
    for (
      let i = 0;
      i < normalized.length && lines.length < maxLines;
      i += lineWidth
    ) {
      lines.push(normalized.slice(i, i + lineWidth));
    }
    // Pad with empty strings if fewer lines than maxLines
    while (lines.length < maxLines) {
      lines.push('');
    }
    return lines;
  }

  // Text too long - fill lines and show ellipsis on last line
  const lines: string[] = [];
  for (let i = 0; i < maxLines - 1; i++) {
    lines.push(normalized.slice(i * lineWidth, (i + 1) * lineWidth));
  }
  // Last line gets truncated with ellipsis
  const lastLineStart = (maxLines - 1) * lineWidth;
  lines.push(truncateWithEllipsis(normalized.slice(lastLineStart), lineWidth));

  return lines;
}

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
  const marker = getRoleMarker(message.role);
  const markerColor = getRoleMarkerColor(message.role);
  // Account for marker (1 char) + space (1 char) on first line
  const firstLineWidth = Math.max(10, contentWidth - 4);

  // Split content across lines
  const lines = splitTextForLines(
    message.content,
    firstLineWidth,
    linesPerEntry
  );

  const contentColor = MC_COLORS.t2;

  return (
    <Box flexDirection="column" height={linesPerEntry}>
      <Text wrap="truncate-end">
        <Text color={markerColor} bold>
          {marker}
        </Text>
        <Text color={contentColor}> {lines[0] || ''}</Text>
      </Text>
      {lines.slice(1).map((line, lineIdx) => (
        <Text
          key={`${message.id}-l${lineIdx}`}
          color={contentColor}
          wrap="truncate-end"
        >
          {'  '}
          {line}
        </Text>
      ))}
    </Box>
  );
}

/**
 * Compact tool entry with configurable line height.
 * Renders entirely as pre-truncated plain strings to avoid Ink layout issues
 * with background-colored text in constrained containers.
 *
 * Line 1: TOOLNAME  params (pre-truncated to contentWidth); Task tools get an
 * uppercase tag and a 'subagent_type: description' param summary.
 * Lines 2+: → result (pre-truncated to contentWidth)
 */
export function CompactToolEntry({
  tool,
  contentWidth,
  linesPerEntry,
  padTagLeft,
  showSpinner,
}: {
  tool: ToolExecution;
  contentWidth: number;
  linesPerEntry: number;
  padTagLeft?: boolean;
  /** When true, show an animated Spinner inline on the tag line (for in-progress tools) */
  showSpinner?: boolean;
}) {
  const isTask = isTaskToolUse(tool.toolName);
  const displayName = getDisplayNameForTool(tool.toolName, {
    input: tool.toolInput,
    result: tool.result || undefined,
    isError: tool.isError,
  });

  // Task tools get uppercase tag and dedicated param summary
  const tagText = isTask ? displayName.toUpperCase() : displayName;
  const paramSummary = isTask
    ? getTaskParamSummary(tool.toolInput)
    : getCompactToolParams(tool.toolName, tool.toolInput);

  const tagStr = padTagLeft ? `  ${tagText}` : ` ${tagText}`;

  const resultLinesCount = Math.max(0, linesPerEntry - 1);

  // --- Build tag line ---
  // Reserve 3 chars for spinner: min gap (1) + spinner char (1) + right pad (1)
  const spinnerReserved = showSpinner ? 3 : 0;
  const truncatedParams = paramSummary
    ? truncateWithEllipsis(
        paramSummary,
        Math.max(5, contentWidth - tagStr.length - 2 - spinnerReserved)
      )
    : '';
  const leftLen =
    tagStr.length + (truncatedParams ? 2 + truncatedParams.length : 0);
  // 1 char right padding to mirror the 1 char left padding in tagStr
  const spinnerGap = showSpinner ? Math.max(1, contentWidth - leftLen - 2) : 0;
  const tagLineNode = (
    <Text wrap="truncate-end">
      <Text color={MC_COLORS.primary} bold>
        {tagStr}
      </Text>
      {truncatedParams ? (
        <Text color={MC_COLORS.secondary}>
          {'  '}
          {truncatedParams}
        </Text>
      ) : (
        ''
      )}
      {showSpinner && (
        <Text>
          {' '.repeat(spinnerGap)}
          <Spinner />{' '}
        </Text>
      )}
    </Text>
  );

  // --- Build → result sub-lines ---
  const resultSummary = getCompactResultSummary(
    tool.result || undefined,
    tool.isError
  );
  const resultTextLines =
    resultLinesCount > 0 && resultSummary
      ? splitTextForLines(resultSummary, contentWidth - 2, resultLinesCount)
      : [];
  const subLines = resultTextLines.map((line, lineIdx) => (
    <Text
      key={`${tool.id}-r${lineIdx}`}
      color={tool.isError ? MC_COLORS.fail : MC_COLORS.info}
      wrap="truncate-end"
    >
      {'  '}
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

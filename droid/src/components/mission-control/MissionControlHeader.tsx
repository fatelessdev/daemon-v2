/**
 * Mission Control header component — single-line format
 *
 * Renders a single line:
 *   ⛬ Mission Control  ~/path/to/project     Time Xh Ym · Factory Standard Credits X
 *
 * The header does NOT draw its own borders — the overlay handles the frame.
 * Accepts a `width` prop to compute padding between left and right content.
 */

import path from 'node:path';
import * as os from 'os';

import { Box, Text } from 'ink';
import { useTranslation } from 'react-i18next';

import { formatRateLimitUsagePercent } from '@factory/utils/billing';
import { formatMissionFactoryStandardCredits } from '@factory/utils/mission';

import { ASSISTANT_MESSAGE_MARKER } from '@/components/chat/constants';
import { COLORS } from '@/components/chat/themedColors';
import { MC_COLORS } from '@/components/mission-control/constants';
import type { MissionControlHeaderProps } from '@/components/mission-control/types';
import { dropLowestRanked } from '@/components/mission-control/utils/text';
import { displayWidth, truncateEndByDisplayWidth } from '@/utils/displayWidth';
import { renderTerminalLine, textSegment } from '@/utils/terminalSegments';
import { TerminalTruncationPosition } from '@/utils/terminalSegments/enums';
import { canViewTokenUsage } from '@/utils/tokenUsageVisibility';

/**
 * Shortens a path by replacing home directory with ~
 */
function shortenPath(pathStr: string): string {
  const homeDir = os.homedir();
  const normalizedHomeDir =
    homeDir.endsWith(path.sep) && homeDir !== path.sep
      ? homeDir.slice(0, -1)
      : homeDir;

  if (pathStr === normalizedHomeDir) {
    return '~';
  }

  if (pathStr.startsWith(`${normalizedHomeDir}${path.sep}`)) {
    return `~${pathStr.slice(normalizedHomeDir.length)}`;
  }

  return pathStr;
}

/** Keeps the path's tail within `maxWidth` display cells, behind an ellipsis. */
function truncatePathFromLeft(pathStr: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  return renderTerminalLine(
    [textSegment(pathStr)],
    maxWidth,
    TerminalTruncationPosition.Start
  );
}

const RIGHT_SEPARATOR = ' · ';
/** The title's width a narrow row keeps before it drops the time or credits. */
const HEADER_MIN_TITLE_WIDTH = 16;

interface HeaderRightPart {
  segments: { text: string; color: string; bold?: boolean }[];
  dropRank?: number;
}

/** The right side's width, its trailing space included. */
function rightPartsWidth(parts: readonly HeaderRightPart[]): number {
  const text = parts
    .map((part) => part.segments.map((segment) => segment.text).join(''))
    .join(RIGHT_SEPARATOR);
  return displayWidth(text) + 1;
}

export function MissionControlHeader({
  title,
  machine,
  machineVersion,
  workingDirectory,
  fullPath = false,
  tokenUsage,
  rateLimitUsage,
  width,
  elapsedTime,
  parentTitle,
  notice,
  status,
  keepTitleReadable = false,
}: MissionControlHeaderProps) {
  const { t } = useTranslation('common');
  const shownPath = fullPath ? workingDirectory : shortenPath(workingDirectory);

  const breadcrumb =
    parentTitle === undefined
      ? undefined
      : {
          marker: ` ${ASSISTANT_MESSAGE_MARKER} `,
          parent: parentTitle,
          separator: '  ›  ',
          mark: '◆ ',
        };
  const timeStr = elapsedTime ?? '-';
  const timeLabel = breadcrumb
    ? t('common:missionControlHeader.timeShort')
    : t('common:stats.time');
  const showTokenUsage = canViewTokenUsage();
  const usage = showTokenUsage
    ? {
        label: breadcrumb
          ? t('common:missionControlHeader.creditsShort')
          : t('common:missionControlHeader.factoryCredits'),
        value: formatMissionFactoryStandardCredits(tokenUsage),
      }
    : {
        label: t('common:missionControlHeader.rateLimitUsage'),
        value: formatRateLimitUsagePercent(rateLimitUsage, '-'),
      };
  // Unranked, so the notice and status always stay.
  const fixedParts: HeaderRightPart[] = [
    ...(notice
      ? [{ segments: [{ text: notice, color: COLORS.warning, bold: true }] }]
      : []),
    ...(status
      ? [
          {
            segments: [
              { text: '● ', color: status.color },
              { text: status.label, color: status.color, bold: true },
            ],
          },
        ]
      : []),
  ];
  const timePart: HeaderRightPart = {
    dropRank: 1,
    segments: [
      { text: `${timeLabel} `, color: MC_COLORS.tertiary },
      { text: timeStr, color: MC_COLORS.dataValue },
    ],
  };
  const usagePart: HeaderRightPart = {
    dropRank: 0,
    segments: [
      { text: `${usage.label} `, color: MC_COLORS.tertiary },
      { text: usage.value, color: MC_COLORS.dataValue },
    ],
  };

  const contentWidth = width ?? 120;
  const titlePrefix = breadcrumb
    ? `${breadcrumb.marker}${breadcrumb.parent}${breadcrumb.separator}${breadcrumb.mark}`
    : ` ${ASSISTANT_MESSAGE_MARKER} `;
  const fullTitle = title ?? t('common:missionControl.title');
  const titleRoom = (rightWidth: number) =>
    contentWidth - rightWidth - 1 - displayWidth(titlePrefix);
  const allRightParts = [...fixedParts, timePart, usagePart];
  const rightParts = keepTitleReadable
    ? dropLowestRanked(
        allRightParts,
        (parts) =>
          titleRoom(rightPartsWidth(parts)) >=
          Math.min(displayWidth(fullTitle), HEADER_MIN_TITLE_WIDTH)
      )
    : allRightParts;
  const rightLen = rightPartsWidth(rightParts);

  // Whatever stays on the right, a long title gives way to it.
  const titleText = truncateEndByDisplayWidth(
    fullTitle,
    Math.max(1, titleRoom(rightLen))
  );
  const leftLabel = `${titlePrefix}${titleText}`;
  const leftRoom = Math.max(
    0,
    contentWidth - displayWidth(leftLabel) - rightLen - 1
  );
  // The path gives way before the machine. With a machine before it, the
  // path keeps its gaps on both sides when truncated so it doesn't run into
  // the machine or the time.
  const machineText = machine
    ? truncateEndByDisplayWidth(`  ${machine}`, leftRoom)
    : '';
  // The version gives way first, before the path is shortened.
  const versionText = machine && machineVersion ? ` ${machineVersion}` : '';
  const versionShown =
    versionText !== '' &&
    displayWidth(`  ${machine}${versionText}  ${shownPath}`) <= leftRoom;
  const shownVersion = versionShown ? versionText : '';
  const maxLeftPathLen = Math.max(
    0,
    leftRoom - displayWidth(machineText) - displayWidth(shownVersion)
  );
  const leftPath = machine
    ? maxLeftPathLen > 3
      ? `  ${truncatePathFromLeft(shownPath, maxLeftPathLen - 3)}`
      : ''
    : truncatePathFromLeft(`  ${shownPath}`, maxLeftPathLen);
  const leftLen =
    displayWidth(leftLabel) +
    displayWidth(machineText) +
    displayWidth(shownVersion) +
    displayWidth(leftPath);
  const padLen = Math.max(0, contentWidth - leftLen - rightLen);

  return (
    <Box width={contentWidth} height={1} overflow="hidden">
      {breadcrumb ? (
        <>
          <Text color={COLORS.primary} bold>
            {breadcrumb.marker}
          </Text>
          <Text color={MC_COLORS.active} bold>
            {breadcrumb.parent}
          </Text>
          <Text color={MC_COLORS.tertiary}>{breadcrumb.separator}</Text>
          <Text color={COLORS.primary}>{breadcrumb.mark}</Text>
          <Text color={MC_COLORS.emphasis} bold>
            {titleText}
          </Text>
        </>
      ) : (
        <Text color={MC_COLORS.active}>{leftLabel}</Text>
      )}
      {machineText ? <Text color={MC_COLORS.t2}>{machineText}</Text> : null}
      {shownVersion ? (
        <Text color={COLORS.text.muted}>{shownVersion}</Text>
      ) : null}
      <Text color={MC_COLORS.tertiary}>{leftPath}</Text>
      <Text>{' '.repeat(padLen)}</Text>
      {rightParts.map((part, index) => (
        <Text key={index}>
          {index > 0 ? (
            <Text color={MC_COLORS.ghost}>{RIGHT_SEPARATOR}</Text>
          ) : null}
          {part.segments.map((segment, segmentIndex) => (
            <Text key={segmentIndex} color={segment.color} bold={segment.bold}>
              {segment.text}
            </Text>
          ))}
        </Text>
      ))}
      <Text> </Text>
    </Box>
  );
}

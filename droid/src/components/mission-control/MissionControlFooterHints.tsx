/**
 * Footer keyboard hints for the Mission Control frames. Rendered in a
 * fixed-width clipped row so Ink cannot reflow it; shortcuts that don't fit
 * are truncated by terminal column, so translated (CJK) labels clip where
 * they actually end on screen.
 */

import { Box, Text } from 'ink';

import {
  MC_COLORS,
  MISSION_CONTROL_FOOTER_HINT_SEPARATOR as HINT_SEPARATOR,
} from '@/components/mission-control/constants';
import type { FooterHintPart } from '@/components/mission-control/types';
import { displayWidth } from '@/utils/displayWidth';

/** The footer's text as it draws: a leading space, then each hint between separators. */
export function getFooterHintsText(parts: readonly FooterHintPart[]): string {
  return ` ${parts.map((p) => `${p.key} ${p.label}`).join(HINT_SEPARATOR)}`;
}

export function MissionControlFooterHints({
  parts,
  contentWidth,
}: {
  parts: readonly FooterHintPart[];
  contentWidth: number;
}) {
  const footerText = getFooterHintsText(parts);
  // Explicit padding keeps the row full-width so in-place repaints overwrite
  // whatever was there before.
  const padding = ' '.repeat(
    Math.max(0, contentWidth - displayWidth(footerText))
  );

  return (
    <Box height={1}>
      <Text color={MC_COLORS.border}>│</Text>
      <Box width={contentWidth} height={1} overflow="hidden">
        <Text wrap="truncate-end">
          {' '}
          {parts.map((part, index) => (
            <Text key={`${part.key}-${index}`}>
              {index > 0 ? HINT_SEPARATOR : ''}
              <Text color={MC_COLORS.dataValue}>{part.key}</Text>
              <Text color={MC_COLORS.tertiary}>{` ${part.label}`}</Text>
            </Text>
          ))}
          {padding}
        </Text>
      </Box>
      <Text color={MC_COLORS.border}>│</Text>
    </Box>
  );
}

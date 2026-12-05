import { Box, Text, useIsScreenReaderEnabled } from 'ink';

import { COLORS } from '@/components/chat/themedColors';
import { truncateEndByDisplayWidth } from '@/utils/displayWidth';
import type { ScriptLane } from '@/utils/types';

import type { ReactNode } from 'react';

/** Columns ` ╭ ` takes before a title's text. */
const TITLE_LEAD_COLUMNS = 3;

/**
 * A call's rows under the blank row above them. On a Script lane the lane
 * is drawn over them and takes no row or column of its own: the bar at
 * column 1 of every row, and on the first call of a run the step's title in
 * the blank row. The rows lay out exactly as they do without it. The title
 * is first in a column, so a screen reader reads it on a line above the call.
 */
export function ScriptLaneRows({
  lane,
  contentWidth,
  children,
}: {
  lane: ScriptLane | undefined;
  contentWidth: number;
  children: ReactNode;
}) {
  const screenReader = useIsScreenReaderEnabled();
  const rows = (
    <Box width="100%" marginTop={1}>
      {children}
    </Box>
  );
  if (!lane) {
    return rows;
  }
  return (
    <Box flexDirection="column" width="100%">
      {lane.place === 'title' && (
        // Its own width: the scrollback's box is as wide as its widest row,
        // and a title wider than that would wrap onto the call's rows.
        <Box position="absolute" top={0} left={0} width={contentWidth}>
          <Text>
            {' '}
            <Text color={COLORS.text.muted} aria-hidden>
              ╭
            </Text>{' '}
            <Text bold color={COLORS.text.primary}>
              {/* Read aloud, a title has no row to fit. */}
              {screenReader
                ? lane.text
                : truncateEndByDisplayWidth(
                    lane.text,
                    contentWidth - TITLE_LEAD_COLUMNS
                  )}
            </Text>
          </Text>
        </Box>
      )}
      {rows}
      <Box
        position="absolute"
        top={lane.place === 'title' ? 1 : 0}
        bottom={0}
        left={1}
        width={1}
        borderStyle="single"
        borderTop={false}
        borderRight={false}
        borderBottom={false}
        borderColor={COLORS.text.muted}
      />
    </Box>
  );
}

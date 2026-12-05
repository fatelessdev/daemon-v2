import { Box, Text } from 'ink';

import { COLORS } from '@/components/chat/themedColors';
import {
  contextMapPalette,
  paintContextMap,
} from '@/components/context-map/paint';
import type { ContextMapView } from '@/components/context-map/types';

import type { ReactElement } from 'react';

/** The `/context` map frame: painted rows inside the pane border. */
export function ContextMap({
  view,
  width,
  height,
}: {
  view: ContextMapView;
  width: number;
  height: number;
}): ReactElement {
  const rows = paintContextMap(view, contextMapPalette());
  return (
    <Box
      flexDirection="column"
      width={width}
      height={height}
      borderStyle="round"
      borderColor={COLORS.text.muted}
      paddingX={1}
    >
      {rows.map((row, rowIndex) => (
        <Text key={rowIndex} wrap="truncate">
          {row.map((span, spanIndex) => (
            <Text
              key={spanIndex}
              color={span.color}
              backgroundColor={span.backgroundColor}
              bold={span.bold}
            >
              {span.text}
            </Text>
          ))}
        </Text>
      ))}
    </Box>
  );
}

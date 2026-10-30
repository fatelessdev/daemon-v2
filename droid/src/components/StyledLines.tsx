import { Text } from 'ink';

import type { StyledLine } from '@/components/types';

/**
 * Ink rendering of the line model the raw startup renderer serializes with
 * ANSI. Each line is one row; a blank line still occupies its row.
 */
export function StyledLines({ lines }: { lines: readonly StyledLine[] }) {
  return (
    <>
      {lines.map((line, row) => (
        <Text key={row}>
          {line.length === 0
            ? ' '
            : line.map((segment, index) => (
                <Text
                  key={index}
                  bold={segment.style?.bold}
                  color={segment.style?.color}
                  dimColor={segment.style?.dim}
                  inverse={segment.style?.inverse}
                  italic={segment.style?.italic}
                >
                  {segment.text}
                </Text>
              ))}
        </Text>
      ))}
    </>
  );
}

import { Text } from 'ink';

import { COLORS } from '@/components/chat/themedColors';
import type { HelpSegment } from '@/components/common/types';
import { displayWidth } from '@/utils/displayWidth';

interface StyledHelpTextProps {
  text: string;
}

const SEGMENT_SEPARATOR = ' · ';

/**
 * Joins help segments, in their given order, into one `Key label · Key label`
 * line no wider than `maxWidth`, dropping the lowest-priority segments first so
 * a narrow footer loses its least important hints whole instead of clipping
 * the last one mid-word. The highest-priority segment is always kept.
 */
export function fitHelpSegments(
  segments: ReadonlyArray<HelpSegment>,
  maxWidth: number
): string {
  const kept = [...segments];
  const join = () =>
    kept.map((segment) => segment.text).join(SEGMENT_SEPARATOR);
  while (kept.length > 1 && displayWidth(join()) > maxWidth) {
    const lowest = kept.reduce((min, segment) =>
      segment.priority < min.priority ? segment : min
    );
    kept.splice(kept.indexOf(lowest), 1);
  }
  return join();
}

/**
 * Renders help text with styled keyboard shortcuts.
 * Parses "Key label · Key label" format, coloring keys and labels differently.
 * A key may contain spaced `+` separators, such as "Alt/Option + ↑/↓".
 */
export function StyledHelpText({ text }: StyledHelpTextProps) {
  const segments = text.split(SEGMENT_SEPARATOR);
  return (
    <Text>
      {segments.map((segment, i) => {
        const spacedChord = /^(?:\S+ \+ )+\S+/.exec(segment)?.[0];
        const spaceIdx = spacedChord?.length ?? segment.indexOf(' ');
        const key = spaceIdx > 0 ? segment.slice(0, spaceIdx) : segment;
        const label = spaceIdx > 0 ? segment.slice(spaceIdx) : '';
        return (
          <Text key={i}>
            {i > 0 && <Text>{'   '}</Text>}
            <Text bold color={COLORS.text.helpKey}>
              {key}
            </Text>
            {label && <Text color={COLORS.text.helpLabel}>{label}</Text>}
          </Text>
        );
      })}
    </Text>
  );
}

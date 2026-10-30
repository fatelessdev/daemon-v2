import { Text } from 'ink';
import { useMemo, useSyncExternalStore } from 'react';

import {
  getSlashCommandCatalogSnapshot,
  subscribeSlashCommandCatalog,
} from '@/commands/commandCatalogSnapshot';
import { COLORS } from '@/components/chat/themedColors';
import type { TextRange } from '@/components/chat/types';
import { findSkillTokens, getSkillNames } from '@/utils/commandMatching';

interface TextSegment {
  text: string;
  highlighted: boolean;
}

function useSkillNames(): ReadonlySet<string> {
  const { commands } = useSyncExternalStore(
    subscribeSlashCommandCatalog,
    getSlashCommandCatalogSnapshot,
    getSlashCommandCatalogSnapshot
  );
  return useMemo(() => getSkillNames(commands), [commands]);
}

export function sameTextRanges(
  a: readonly TextRange[],
  b: readonly TextRange[]
): boolean {
  return (
    a.length === b.length &&
    a.every(
      (range, index) =>
        range.start === b[index]?.start && range.end === b[index]?.end
    )
  );
}

/** Re-bases the ranges overlapping `[from, to)` onto that window. */
export function clipTextRanges(
  ranges: readonly TextRange[],
  from: number,
  to: number
): TextRange[] {
  return ranges.flatMap(({ start, end }) => {
    const clippedStart = Math.max(start, from);
    const clippedEnd = Math.min(end, to);
    return clippedStart < clippedEnd
      ? [{ start: clippedStart - from, end: clippedEnd - from }]
      : [];
  });
}

/** Splits text into alternating plain and highlighted segments. */
export function splitTextByRanges(
  text: string,
  ranges: readonly TextRange[]
): TextSegment[] {
  const segments: TextSegment[] = [];
  let cursor = 0;
  for (const { start, end } of ranges) {
    if (start > cursor) {
      segments.push({ text: text.slice(cursor, start), highlighted: false });
    }
    segments.push({ text: text.slice(start, end), highlighted: true });
    cursor = end;
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), highlighted: false });
  }
  return segments;
}

/**
 * Text with `ranges` in the brand accent. Renders sibling `<Text>` segments,
 * so it composes inside a parent `<Text>` that owns wrapping.
 */
export function HighlightedText({
  text,
  ranges,
  color,
  dim,
  formatSegment = (segment) => segment,
}: {
  text: string;
  ranges: readonly TextRange[];
  color?: string;
  dim?: boolean;
  formatSegment?: (segment: string) => string;
}) {
  return splitTextByRanges(text, ranges).map((segment, index) => (
    <Text
      key={index}
      color={segment.highlighted ? COLORS.primary : color}
      bold={segment.highlighted}
      dimColor={dim}
    >
      {formatSegment(segment.text)}
    </Text>
  ));
}

/** Prompt text with its skill invocations highlighted. */
export function SkillTokenText({ text }: { text: string }) {
  const skillNames = useSkillNames();
  return (
    <HighlightedText text={text} ranges={findSkillTokens(text, skillNames)} />
  );
}

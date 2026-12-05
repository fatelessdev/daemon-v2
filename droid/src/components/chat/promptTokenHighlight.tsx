import { Text } from 'ink';
import { useMemo, useSyncExternalStore } from 'react';

import { assertNever } from '@factory/utils/errors';
import { findSkillTokens } from '@factory/utils/skills';

import {
  getSlashCommandCatalogSnapshot,
  subscribeSlashCommandCatalog,
} from '@/commands/commandCatalogSnapshot';
import { PromptTokenKind } from '@/components/chat/enums';
import { COLORS } from '@/components/chat/themedColors';
import type { PromptToken, TextRange } from '@/components/chat/types';
import { getSkillNames } from '@/utils/commandMatching';
import { findTaggedFileSpans } from '@/utils/extractTaggedFiles';

interface TextSegment {
  text: string;
  kind?: PromptTokenKind;
}

function useSkillNames(): ReadonlySet<string> {
  const { commands } = useSyncExternalStore(
    subscribeSlashCommandCatalog,
    getSlashCommandCatalogSnapshot,
    getSlashCommandCatalogSnapshot
  );
  return useMemo(() => getSkillNames(commands), [commands]);
}

const CONTROL_CHARACTER = /\p{Cc}/u;

/**
 * Each range's parts that no cover overlaps. Both lists are sorted and
 * disjoint, so the covers are walked once across all ranges.
 */
function uncoveredParts(
  ranges: readonly TextRange[],
  covers: readonly TextRange[]
): TextRange[] {
  const parts: TextRange[] = [];
  let first = 0;
  for (const range of ranges) {
    while (first < covers.length && covers[first].end <= range.start) {
      first += 1;
    }
    let start = range.start;
    for (
      let index = first;
      index < covers.length && covers[index].start < range.end;
      index += 1
    ) {
      if (covers[index].start > start) {
        parts.push({ start, end: covers[index].start });
      }
      start = covers[index].end;
    }
    if (start < range.end) parts.push({ start, end: range.end });
  }
  return parts;
}

/**
 * The skill invocations and file mentions in a prompt, in text order and
 * disjoint. Submission runs a skill even inside a quoted path and still
 * attaches the path, so a skill keeps its full extent and a mention is
 * colored around it.
 */
export function findPromptTokens(
  text: string,
  skillNamesLowercase: ReadonlySet<string>
): PromptToken[] {
  const skills = findSkillTokens(text, skillNamesLowercase).map(
    ({ start, end }) => ({ start, end, kind: PromptTokenKind.Skill })
  );
  const mentions = findTaggedFileSpans(text).map(({ start, end }) => {
    // A mention's color stops at a control character: segments are
    // sanitized one at a time, so an escape sequence cut by a token edge at
    // its `;` would show its tail as text.
    const controlOffset = text.slice(start, end).search(CONTROL_CHARACTER);
    return { start, end: controlOffset === -1 ? end : start + controlOffset };
  });
  return [
    ...skills,
    ...uncoveredParts(mentions, skills).map((part) => ({
      ...part,
      kind: PromptTokenKind.FileMention,
    })),
  ].sort((a, b) => a.start - b.start);
}

/** Read per call: the palette follows the active theme. */
export function promptTokenStyle(kind: PromptTokenKind): {
  color: string;
  bold: boolean;
} {
  switch (kind) {
    case PromptTokenKind.Skill:
      return { color: COLORS.primary, bold: true };
    case PromptTokenKind.FileMention:
      // The footer names the IDE's active file in this color too.
      return { color: COLORS.text.info, bold: false };
    default:
      return assertNever(kind);
  }
}

export function samePromptTokens(
  a: readonly PromptToken[],
  b: readonly PromptToken[]
): boolean {
  return (
    a.length === b.length &&
    a.every(
      (token, index) =>
        token.start === b[index]?.start &&
        token.end === b[index]?.end &&
        token.kind === b[index]?.kind
    )
  );
}

/** Re-bases the tokens overlapping `[from, to)` onto that window. */
export function clipPromptTokens(
  tokens: readonly PromptToken[],
  from: number,
  to: number
): PromptToken[] {
  return tokens.flatMap((token) => {
    const start = Math.max(token.start, from);
    const end = Math.min(token.end, to);
    return start < end
      ? [{ ...token, start: start - from, end: end - from }]
      : [];
  });
}

/** Splits text into plain segments and segments carrying a token's kind. */
export function splitTextByTokens(
  text: string,
  tokens: readonly PromptToken[]
): TextSegment[] {
  const segments: TextSegment[] = [];
  let cursor = 0;
  for (const { start, end, kind } of tokens) {
    if (start > cursor) {
      segments.push({ text: text.slice(cursor, start) });
    }
    segments.push({ text: text.slice(start, end), kind });
    cursor = end;
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor) });
  }
  return segments;
}

/**
 * Text with each token in its kind's color, skills bold. Renders sibling
 * `<Text>` segments, so it composes inside a parent `<Text>` that owns
 * wrapping.
 */
export function HighlightedText({
  text,
  tokens,
  color,
  dim,
  formatSegment = (segment) => segment,
}: {
  text: string;
  tokens: readonly PromptToken[];
  color?: string;
  dim?: boolean;
  formatSegment?: (segment: string) => string;
}) {
  return splitTextByTokens(text, tokens).map((segment, index) => {
    const style = segment.kind && promptTokenStyle(segment.kind);
    return (
      <Text
        key={index}
        color={style ? style.color : color}
        bold={style?.bold}
        dimColor={dim}
      >
        {formatSegment(segment.text)}
      </Text>
    );
  });
}

/** Prompt text with its skill invocations and file mentions highlighted. */
export function PromptTokenText({ text }: { text: string }) {
  const skillNames = useSkillNames();
  return (
    <HighlightedText text={text} tokens={findPromptTokens(text, skillNames)} />
  );
}

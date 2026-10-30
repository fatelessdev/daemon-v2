import chalk from 'chalk';

import { COLORS } from '@/components/chat/themedColors';
import {
  calculateChatInputMaxLineWidth,
  resolveInputFrameLayout,
  resolveStartupFooterReservedRows,
} from '@/components/chat/viewportBudget';
import { wrapTextToPhysicalRows } from '@/components/chat/wrapText';
import {
  buildTextInputWrappedLayout,
  locateTextInputCursor,
} from '@/components/common/inputLayout';
import { renderStartupHeaderLines } from '@/components/HeaderFrame';
import type {
  EarlyInputHandoff,
  StyledLine,
  TextStyle,
} from '@/components/types';
import { getI18n } from '@/i18n';
import { displayWidth } from '@/utils/displayWidth';
import { isWindowsLike } from '@/utils/isWsl';

const SLASH_COMMAND_MARKUP = /`(\/[a-z][\w-]*)`/g;
const MESSAGE_BULLET = '●';
const MESSAGE_INDENT = 3;

function styleText(text: string, style: TextStyle | undefined): string {
  if (!style || text.length === 0) return text;
  let formatter = chalk;
  if (style.color?.startsWith('#')) formatter = formatter.hex(style.color);
  if (style.bold) formatter = formatter.bold;
  if (style.dim) formatter = formatter.dim;
  if (style.inverse) formatter = formatter.inverse;
  if (style.italic) formatter = formatter.italic;
  return formatter(text);
}

function serializeLine(line: StyledLine, ansi: boolean): string {
  let lastSegment = line.length - 1;
  while (
    lastSegment >= 0 &&
    line[lastSegment].style === undefined &&
    line[lastSegment].text.trimEnd().length === 0
  ) {
    lastSegment--;
  }
  return line
    .slice(0, lastSegment + 1)
    .map((segment) =>
      ansi ? styleText(segment.text, segment.style) : segment.text
    )
    .join('');
}

/** Serializes rows for a terminal; trailing unstyled whitespace is dropped. */
export function serializeStyledLines(
  lines: readonly StyledLine[],
  ansi: boolean
): string {
  return lines.map((line) => serializeLine(line, ansi)).join('\n');
}

function lineWidth(line: StyledLine): number {
  return line.reduce((sum, segment) => sum + displayWidth(segment.text), 0);
}

/**
 * Splits text into plain runs and explicitly backtick-delimited slash
 * commands. Authors opt in with the backticks so a bare path-shaped substring
 * is never mistaken for a command.
 */
export function parseSlashCommandMarkup(
  text: string
): Array<{ text: string; isCommand: boolean }> {
  const runs: Array<{ text: string; isCommand: boolean }> = [];
  let lastIndex = 0;
  for (const match of text.matchAll(SLASH_COMMAND_MARKUP)) {
    if (match.index > lastIndex) {
      runs.push({ text: text.slice(lastIndex, match.index), isCommand: false });
    }
    runs.push({ text: match[1], isCommand: true });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    runs.push({ text: text.slice(lastIndex), isCommand: false });
  }
  return runs;
}

/** Columns the transcript and the startup frame both leave around a message. */
const MESSAGE_CONTENT_INSET = 6;

/**
 * The terminal-setup tip: a muted bullet, then copy wrapped to the text width
 * the transcript gives a message, so the startup frame and the transcript
 * paint the same rows.
 */
export function renderTerminalSetupNudgeLines(
  content: string,
  contentWidth: number
): StyledLine[] {
  const runs = parseSlashCommandMarkup(content);
  const plain = runs.map((run) => run.text).join('');
  const commandRanges: Array<{ start: number; end: number }> = [];
  let offset = 0;
  for (const run of runs) {
    if (run.isCommand) {
      commandRanges.push({ start: offset, end: offset + run.text.length });
    }
    offset += run.text.length;
  }

  const wrapped = wrapTextToPhysicalRows(plain, Math.max(1, contentWidth));
  let searchFrom = 0;
  return wrapped.map((line, lineIndex) => {
    const lineStart = Math.max(plain.indexOf(line, searchFrom), searchFrom);
    const lineEnd = lineStart + line.length;
    searchFrom = lineEnd;
    const segments: StyledLine =
      lineIndex === 0
        ? [
            {
              text: MESSAGE_BULLET,
              style: { bold: true, color: COLORS.text.muted },
            },
            { text: ' '.repeat(MESSAGE_INDENT - MESSAGE_BULLET.length) },
          ]
        : [{ text: ' '.repeat(MESSAGE_INDENT) }];
    let cursor = lineStart;
    for (const range of commandRanges) {
      const start = Math.max(range.start, lineStart);
      const end = Math.min(range.end, lineEnd);
      if (start >= end) continue;
      if (cursor < start) {
        segments.push({
          text: plain.slice(cursor, start),
          style: { color: COLORS.text.primary },
        });
      }
      segments.push({
        text: plain.slice(start, end),
        style: { bold: true, color: COLORS.toolName },
      });
      cursor = end;
    }
    if (cursor < lineEnd) {
      segments.push({
        text: plain.slice(cursor, lineEnd),
        style: { color: COLORS.text.primary },
      });
    }
    return segments;
  });
}

/**
 * The composer as the full app's ChatInput paints it on an empty
 * conversation: same frame chrome, same prompt glyph, same wrapping. The
 * handoff replaces these rows with ChatInput's, so any drift here is a
 * visible jump.
 */
export function renderStartupComposerLines({
  handoff,
  width,
  windowsLike,
}: {
  handoff: EarlyInputHandoff;
  width: number;
  windowsLike: boolean;
}): StyledLine[] {
  const frame = resolveInputFrameLayout(windowsLike);
  const border: TextStyle = { color: COLORS.border };
  const isPlaceholder = handoff.draft.length === 0;
  const layout = locateTextInputCursor({
    wrappedLayout: buildTextInputWrappedLayout({
      value: isPlaceholder ? handoff.placeholder : handoff.draft,
      maxLineWidth: calculateChatInputMaxLineWidth(width),
    }),
    cursorOffset: isPlaceholder ? 0 : handoff.cursor,
  });
  const textStyle: TextStyle | undefined = isPlaceholder
    ? { dim: true }
    : undefined;
  const horizontalRule: StyledLine = [
    { text: '─'.repeat(Math.max(0, width - 2)), style: border },
  ];
  const lines: StyledLine[] = [];

  lines.push(
    frame.hasBorder
      ? [
          { text: '╭', style: border },
          ...horizontalRule,
          { text: '╮', style: border },
        ]
      : []
  );
  for (let row = 0; row < layout.displayLines.length; row++) {
    const text = layout.displayLines[row] ?? '';
    const line: StyledLine = [];
    if (frame.hasBorder) line.push({ text: '│', style: border });
    line.push({ text: ' '.repeat(frame.paddingX) });
    line.push({
      text: row === 0 ? '> ' : '  ',
      style: { color: COLORS.primary },
    });
    if (row === layout.cursorLine) {
      const { cursorCol } = layout;
      line.push({ text: text.slice(0, cursorCol), style: textStyle });
      line.push({ text: text[cursorCol] ?? ' ', style: { inverse: true } });
      line.push({ text: text.slice(cursorCol + 1), style: textStyle });
    } else {
      line.push({ text, style: textStyle });
    }
    if (frame.hasBorder) {
      line.push({ text: ' '.repeat(Math.max(0, width - lineWidth(line) - 1)) });
      line.push({ text: '│', style: border });
    }
    lines.push(line);
  }
  lines.push(
    frame.hasBorder
      ? [
          { text: '╰', style: border },
          ...horizontalRule,
          { text: '╯', style: border },
        ]
      : []
  );
  return lines;
}

/**
 * The whole startup frame: header, spacer rows, the optional terminal-setup
 * tip, the composer, and blank rows reserved for the footer that hydrates at
 * handoff. The frame already has its final height so rows at or above the
 * composer never move and post-handoff growth cannot scroll the terminal.
 */
export function renderStartupShellLines({
  handoff,
  width,
  height,
  tuiDebug = false,
  windowsLike = isWindowsLike(),
}: {
  handoff: EarlyInputHandoff;
  width: number;
  height: number;
  tuiDebug?: boolean;
  windowsLike?: boolean;
}): { lines: StyledLine[]; composerStartRow: number; composerRows: number } {
  const lines: StyledLine[] = [
    ...renderStartupHeaderLines({
      width,
      height,
      t: (key) => getI18n().t(`common:${key}`),
    }).lines,
  ];
  if (tuiDebug) lines.push([]);
  lines.push([]);
  if (handoff.terminalNudgeText) {
    lines.push(
      [],
      ...renderTerminalSetupNudgeLines(
        handoff.terminalNudgeText,
        width - MESSAGE_CONTENT_INSET
      )
    );
  }
  lines.push([]);
  const composerLines = renderStartupComposerLines({
    handoff,
    width,
    windowsLike,
  });
  const composerStartRow = lines.length;
  lines.push(...composerLines);
  lines.push(
    ...Array.from(
      { length: resolveStartupFooterReservedRows(width) },
      (): StyledLine => []
    )
  );
  return { lines, composerStartRow, composerRows: composerLines.length };
}

export function serializeRawStartupShell(
  options: Parameters<typeof renderStartupShellLines>[0] & { ansi?: boolean }
): {
  output: string;
  rows: number;
  composerStartRow: number;
  composerRows: number;
} {
  const { ansi = true, ...frame } = options;
  const { lines, composerStartRow, composerRows } =
    renderStartupShellLines(frame);
  return {
    output: serializeStyledLines(lines, ansi),
    rows: lines.length,
    composerStartRow,
    composerRows,
  };
}

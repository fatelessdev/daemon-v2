/**
 * Pure vim emulation engine for the CLI chat input.
 *
 * The engine is a keystroke reducer: it receives the current buffer (flat
 * `\n`-separated text plus a flat cursor offset, matching
 * useChatKeyboardInput's representation) and one normal-mode key, and returns
 * the next engine state plus optional buffer mutations. It never touches
 * React or the terminal, so every behavior is unit-testable in isolation.
 *
 * Scope: the everyday subset of vim (motions, counts, operators, registers,
 * undo) rather than full compatibility. Insert mode is handled entirely by
 * the existing input pipeline; the engine only owns normal mode and the
 * transitions between modes.
 */

import { VimMode, VimOperator } from '@/keyboard/enums';
import type {
  TextSpan,
  VimBufferSnapshot,
  VimEngineState,
  VimKeyResult,
} from '@/keyboard/types';

const MAX_UNDO_ENTRIES = 100;
const MAX_COUNT_DIGITS = 5;
// Operator and motion counts multiply (2d3w); cap the product so a typed
// 99999d99999w cannot stall the event loop.
const MAX_COUNT = 10 ** MAX_COUNT_DIGITS - 1;

// ---------------------------------------------------------------------------
// Buffer arithmetic
// ---------------------------------------------------------------------------

/**
 * Clamp an offset into the valid cursor range for `text` (0..text.length).
 * Motion arithmetic routinely overshoots (counts like 10l, motions past the
 * ends, offsets carried over an edit that shrank the text), so every helper
 * normalizes its input instead of trusting callers to stay in bounds.
 */
function clampOffset(text: string, offset: number): number {
  return Math.max(0, Math.min(offset, text.length));
}

// Offsets are UTF-16 code units, so astral characters (emoji) span two
// units, stored as a "surrogate pair": a high surrogate (0xd800-0xdbff)
// followed by a low surrogate (0xdc00-0xdfff) that decode to one character.
// UTF-16 reserves those ranges exclusively for pair halves, which is why a
// charCodeAt range check is enough to detect them. Every cursor position and
// edit boundary must stay on a code-point boundary (never between the two
// halves) or edits would split a pair and corrupt the buffer.

function isHighSurrogateAt(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogateAt(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Snap an offset that landed between surrogate halves back to the pair start. */
function snapToCodePointStart(text: string, offset: number): number {
  return isLowSurrogateAt(text, offset) && isHighSurrogateAt(text, offset - 1)
    ? offset - 1
    : offset;
}

function nextCodePointOffset(text: string, offset: number): number {
  const width =
    isHighSurrogateAt(text, offset) && isLowSurrogateAt(text, offset + 1)
      ? 2
      : 1;
  return Math.min(text.length, offset + width);
}

function previousCodePointOffset(text: string, offset: number): number {
  const width =
    isLowSurrogateAt(text, offset - 1) && isHighSurrogateAt(text, offset - 2)
      ? 2
      : 1;
  return Math.max(0, offset - width);
}

/** Step `count` code points from `origin` toward `limit`, stopping there. */
function stepCodePoints(
  text: string,
  origin: number,
  count: number,
  limit: number
): number {
  let offset = origin;
  if (limit >= origin) {
    for (let step = 0; step < count && offset < limit; step += 1) {
      offset = Math.min(limit, nextCodePointOffset(text, offset));
    }
  } else {
    for (let step = 0; step < count && offset > limit; step += 1) {
      offset = Math.max(limit, previousCodePointOffset(text, offset));
    }
  }
  return offset;
}

function lineStartOffset(text: string, offset: number): number {
  const clamped = clampOffset(text, offset);
  // lastIndexOf treats a negative fromIndex as 0, which would falsely match
  // a newline at index 0 when offset is 0.
  if (clamped === 0) {
    return 0;
  }
  return text.lastIndexOf('\n', clamped - 1) + 1;
}

/** Exclusive end of the cursor's line: index of its `\n`, or `text.length`. */
function lineEndOffset(text: string, offset: number): number {
  const newlineIndex = text.indexOf('\n', clampOffset(text, offset));
  return newlineIndex === -1 ? text.length : newlineIndex;
}

function isLineEndAt(text: string, offset: number): boolean {
  return offset >= text.length || text[offset] === '\n';
}

function isLineStart(text: string, offset: number): boolean {
  return offset === 0 || text[offset - 1] === '\n';
}

/**
 * Normal-mode cursors sit on a character, never past the end of a line
 * (except on an empty line, where they sit on the line start).
 */
function clampNormalCursor(text: string, offset: number): number {
  const clamped = clampOffset(text, offset);
  const start = lineStartOffset(text, clamped);
  const end = lineEndOffset(text, start);
  return snapToCodePointStart(
    text,
    Math.min(Math.max(clamped, start), Math.max(start, end - 1))
  );
}

function firstNonBlankOffset(text: string, offset: number): number {
  const start = lineStartOffset(text, offset);
  const end = lineEndOffset(text, start);
  let index = start;
  while (index < end && (text[index] === ' ' || text[index] === '\t')) {
    index += 1;
  }
  return clampNormalCursor(text, index);
}

/** Widen `range` to cover every span it overlaps. */
export function expandRangeToSpans(
  spans: readonly TextSpan[],
  range: TextSpan
): TextSpan {
  let expanded = range;
  for (const span of spans) {
    if (span.start < expanded.end && span.end > expanded.start) {
      expanded = {
        start: Math.min(expanded.start, span.start),
        end: Math.max(expanded.end, span.end),
      };
    }
  }
  return expanded;
}

function isInsideSpan(spans: readonly TextSpan[], offset: number): boolean {
  return spans.some((span) => span.start <= offset && offset < span.end);
}

function getLineStarts(text: string): number[] {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') {
      starts.push(index + 1);
    }
  }
  return starts;
}

function lineIndexForOffset(lineStarts: number[], offset: number): number {
  let index = lineStarts.length - 1;
  while (index > 0 && lineStarts[index] > offset) {
    index -= 1;
  }
  return index;
}

function cursorLineIndex(text: string, offset: number): number {
  return lineIndexForOffset(getLineStarts(text), offset);
}

// ---------------------------------------------------------------------------
// Word arithmetic
// ---------------------------------------------------------------------------

const WORD_CHAR = /[A-Za-z0-9_]/;

/** Character classes that delimit vim word motions (see `:h word`). */
enum CharClass {
  /** Spaces, tabs, and newlines. */
  Whitespace,
  /** Letters, digits, and underscore. */
  Word,
  /** Everything else; a run of punctuation is its own small word. */
  Punctuation,
}

/** With `big` (W/B/E "WORD" motions) everything non-blank is one class. */
function charClassAt(text: string, index: number, big: boolean): CharClass {
  const char = text[index];
  if (char === ' ' || char === '\t' || char === '\n') {
    return CharClass.Whitespace;
  }
  if (big) {
    return CharClass.Word;
  }
  return WORD_CHAR.test(char) ? CharClass.Word : CharClass.Punctuation;
}

/** Vim counts an empty line as a word (`:h word`). */
function isEmptyLineAt(text: string, index: number): boolean {
  return text[index] === '\n' && (index === 0 || text[index - 1] === '\n');
}

function nextWordStart(text: string, offset: number, big: boolean): number {
  const length = text.length;
  const origin = clampOffset(text, offset);
  let index = origin;
  if (index >= length) {
    return length;
  }
  const startClass = charClassAt(text, index, big);
  if (startClass !== CharClass.Whitespace) {
    while (index < length && charClassAt(text, index, big) === startClass) {
      index += 1;
    }
  }
  while (
    index < length &&
    charClassAt(text, index, big) === CharClass.Whitespace
  ) {
    if (index > origin && isEmptyLineAt(text, index)) {
      return index;
    }
    index += 1;
  }
  return index;
}

function previousWordStart(text: string, offset: number, big: boolean): number {
  let index = clampOffset(text, offset);
  while (
    index > 0 &&
    charClassAt(text, index - 1, big) === CharClass.Whitespace
  ) {
    index -= 1;
    if (isEmptyLineAt(text, index)) {
      return index;
    }
  }
  if (index === 0) {
    return 0;
  }
  const runClass = charClassAt(text, index - 1, big);
  while (index > 0 && charClassAt(text, index - 1, big) === runClass) {
    index -= 1;
  }
  return index;
}

function wordEndOffset(text: string, offset: number, big: boolean): number {
  const length = text.length;
  if (length === 0) {
    return 0;
  }
  let index = clampOffset(text, offset) + 1;
  while (
    index < length &&
    charClassAt(text, index, big) === CharClass.Whitespace
  ) {
    index += 1;
  }
  if (index >= length) {
    return length - 1;
  }
  const runClass = charClassAt(text, index, big);
  while (index < length && charClassAt(text, index, big) === runClass) {
    index += 1;
  }
  return index - 1;
}

// ---------------------------------------------------------------------------
// Motion resolution
// ---------------------------------------------------------------------------

interface CharwiseMotion {
  linewise: false;
  /** Exclusive motions cover [min, max); inclusive ones also take `max`. */
  target: number;
  inclusive: boolean;
}

interface LinewiseMotion {
  linewise: true;
  targetLine: number;
  /** Cursor position when the motion is used as plain movement. */
  target: number;
  /** Sticky column to carry into the next j/k. */
  desiredColumn?: number;
}

type VimMotion = CharwiseMotion | LinewiseMotion;

const MOTION_KEYS = new Set([
  'h',
  'l',
  ' ',
  '0',
  '^',
  '$',
  'w',
  'W',
  'b',
  'B',
  'e',
  'E',
  'j',
  'k',
  'G',
]);

function resolveVerticalMotion(
  snapshot: VimBufferSnapshot,
  lineDelta: number,
  desiredColumn: number | undefined
): LinewiseMotion | undefined {
  const { text, cursor } = snapshot;
  const lineStarts = getLineStarts(text);
  const lineIndex = lineIndexForOffset(lineStarts, cursor);
  const column = desiredColumn ?? cursor - lineStarts[lineIndex];
  const targetLine = Math.max(
    0,
    Math.min(lineIndex + lineDelta, lineStarts.length - 1)
  );
  // Like vim, fail instead of clamping so dj/dk at the buffer edges cancel
  // rather than deleting the current line.
  if (targetLine === lineIndex) {
    return undefined;
  }
  const targetStart = lineStarts[targetLine];
  const targetEnd = lineEndOffset(text, targetStart);
  return {
    linewise: true,
    targetLine,
    target: Math.min(
      targetStart + column,
      Math.max(targetStart, targetEnd - 1)
    ),
    desiredColumn: column,
  };
}

function resolveLineJumpMotion(
  snapshot: VimBufferSnapshot,
  targetLine: number
): LinewiseMotion {
  const lineStarts = getLineStarts(snapshot.text);
  const boundedLine = Math.max(0, Math.min(targetLine, lineStarts.length - 1));
  return {
    linewise: true,
    targetLine: boundedLine,
    target: firstNonBlankOffset(snapshot.text, lineStarts[boundedLine]),
  };
}

function resolveMotion(
  char: string,
  snapshot: VimBufferSnapshot,
  count: number,
  hasExplicitCount: boolean,
  desiredColumn: number | undefined
): VimMotion | undefined {
  const { text, cursor } = snapshot;
  const lineStart = lineStartOffset(text, cursor);
  const lineEnd = lineEndOffset(text, cursor);

  switch (char) {
    case 'h':
      return {
        linewise: false,
        target: stepCodePoints(text, cursor, count, lineStart),
        inclusive: false,
      };
    case 'l':
    case ' ':
      return {
        linewise: false,
        target: stepCodePoints(text, cursor, count, lineEnd),
        inclusive: false,
      };
    case '0':
      return { linewise: false, target: lineStart, inclusive: false };
    case '^':
      return {
        linewise: false,
        target: firstNonBlankOffset(text, cursor),
        inclusive: false,
      };
    case '$':
      return { linewise: false, target: lineEnd, inclusive: false };
    case 'w':
    case 'W': {
      let target = cursor;
      for (let step = 0; step < count; step += 1) {
        const next = nextWordStart(text, target, char === 'W');
        if (next === target) {
          break;
        }
        target = next;
      }
      return { linewise: false, target, inclusive: false };
    }
    case 'b':
    case 'B': {
      let target = cursor;
      for (let step = 0; step < count; step += 1) {
        const next = previousWordStart(text, target, char === 'B');
        if (next === target) {
          break;
        }
        target = next;
      }
      return { linewise: false, target, inclusive: false };
    }
    case 'e':
    case 'E': {
      let target = cursor;
      for (let step = 0; step < count; step += 1) {
        const next = wordEndOffset(text, target, char === 'E');
        if (next === target) {
          break;
        }
        target = next;
      }
      return { linewise: false, target, inclusive: true };
    }
    case 'j':
      return resolveVerticalMotion(snapshot, count, desiredColumn);
    case 'k':
      return resolveVerticalMotion(snapshot, -count, desiredColumn);
    case 'G':
      return resolveLineJumpMotion(
        snapshot,
        hasExplicitCount ? count - 1 : Number.MAX_SAFE_INTEGER
      );
    default:
      return undefined;
  }
}

/** Resolve f/F/t/T against the cursor's line; undefined when the char is absent. */
function resolveFindMotion(
  command: 'f' | 'F' | 't' | 'T',
  snapshot: VimBufferSnapshot,
  targetChar: string,
  count: number
): CharwiseMotion | undefined {
  const { text, cursor } = snapshot;
  const forward = command === 'f' || command === 't';
  const lineStart = lineStartOffset(text, cursor);
  const lineEnd = lineEndOffset(text, cursor);

  let index = cursor;
  for (let found = 0; found < count; found += 1) {
    // lastIndexOf treats a negative fromIndex as 0, which would let the char
    // under the cursor match its own backward search at offset 0.
    index = forward
      ? text.indexOf(targetChar, index + 1)
      : index === 0
        ? -1
        : text.lastIndexOf(targetChar, index - 1);
    if (index === -1 || index < lineStart || index >= lineEnd) {
      return undefined;
    }
  }

  if (command === 't') {
    index = previousCodePointOffset(text, index);
  } else if (command === 'T') {
    index = nextCodePointOffset(text, index);
  }
  return { linewise: false, target: index, inclusive: forward };
}

// ---------------------------------------------------------------------------
// State plumbing
// ---------------------------------------------------------------------------

export function createVimState(): VimEngineState {
  return {
    mode: VimMode.Insert,
    countDigits: '',
    motionCountDigits: '',
    operator: undefined,
    pending: undefined,
    register: undefined,
    undoStack: [],
    desiredColumn: undefined,
  };
}

/** True while a count, operator, or multi-key command is half-typed. */
export function hasPendingVimInput(state: VimEngineState): boolean {
  return (
    state.countDigits !== '' ||
    state.motionCountDigits !== '' ||
    state.operator !== undefined ||
    state.pending !== undefined
  );
}

export function clearPendingVimInput(state: VimEngineState): VimEngineState {
  return {
    ...state,
    countDigits: '',
    motionCountDigits: '',
    operator: undefined,
    pending: undefined,
    desiredColumn: undefined,
  };
}

/** Submit clears the buffer, so drop buffer-coupled state but keep the register. */
export function resetVimStateAfterSubmit(
  state: VimEngineState
): VimEngineState {
  return { ...createVimState(), register: state.register };
}

function parseCount(digits: string): number | undefined {
  return digits === '' ? undefined : Number.parseInt(digits, 10);
}

function totalCount(state: VimEngineState): number {
  return Math.min(
    MAX_COUNT,
    (parseCount(state.countDigits) ?? 1) *
      (parseCount(state.motionCountDigits) ?? 1)
  );
}

function completeCommand(
  state: VimEngineState,
  overrides?: Partial<VimEngineState>
): VimEngineState {
  return { ...clearPendingVimInput(state), ...overrides };
}

function pushUndo(
  state: VimEngineState,
  snapshot: VimBufferSnapshot
): VimBufferSnapshot[] {
  const top = state.undoStack[state.undoStack.length - 1];
  if (top && top.text === snapshot.text) {
    return state.undoStack;
  }
  return [
    ...state.undoStack.slice(-(MAX_UNDO_ENTRIES - 1)),
    { text: snapshot.text, cursor: snapshot.cursor },
  ];
}

function swallowKey(state: VimEngineState): VimKeyResult {
  return { state: clearPendingVimInput(state) };
}

function moveCursor(
  state: VimEngineState,
  snapshot: VimBufferSnapshot,
  motion: VimMotion
): VimKeyResult {
  const target = clampNormalCursor(snapshot.text, motion.target);
  return {
    state: completeCommand(state, {
      desiredColumn: motion.linewise ? motion.desiredColumn : undefined,
    }),
    ...(target !== snapshot.cursor && { cursor: target }),
  };
}

// ---------------------------------------------------------------------------
// Mode transitions
// ---------------------------------------------------------------------------

/** Esc from insert mode: enter normal mode, moving the cursor one left like vim. */
export function enterVimNormalMode(
  state: VimEngineState,
  snapshot: VimBufferSnapshot
): VimKeyResult {
  const { text } = snapshot;
  const cursor = clampOffset(text, snapshot.cursor);
  const lineStart = lineStartOffset(text, cursor);
  const target = clampNormalCursor(
    text,
    cursor > lineStart ? cursor - 1 : cursor
  );
  return {
    state: { ...clearPendingVimInput(state), mode: VimMode.Normal },
    ...(target !== snapshot.cursor && { cursor: target }),
  };
}

const INSERT_ENTRY_KEYS = new Set(['i', 'I', 'a', 'A', 'o', 'O']);

function enterInsertMode(
  state: VimEngineState,
  snapshot: VimBufferSnapshot,
  char: string
): VimKeyResult {
  const { text, cursor } = snapshot;
  const lineStart = lineStartOffset(text, cursor);
  const lineEnd = lineEndOffset(text, cursor);
  const undoStack = pushUndo(state, snapshot);
  const insertState = completeCommand(state, {
    mode: VimMode.Insert,
    undoStack,
  });

  switch (char) {
    case 'i':
      return { state: insertState };
    case 'I':
      return { state: insertState, cursor: firstNonBlankOffset(text, cursor) };
    case 'a':
      return {
        state: insertState,
        cursor: Math.min(nextCodePointOffset(text, cursor), lineEnd),
      };
    case 'A':
      return { state: insertState, cursor: lineEnd };
    case 'o':
      return {
        state: insertState,
        text: `${text.slice(0, lineEnd)}\n${text.slice(lineEnd)}`,
        cursor: lineEnd + 1,
      };
    case 'O':
      return {
        state: insertState,
        text: `${text.slice(0, lineStart)}\n${text.slice(lineStart)}`,
        cursor: lineStart,
      };
    default:
      return swallowKey(state);
  }
}

// ---------------------------------------------------------------------------
// Operator application
// ---------------------------------------------------------------------------

function applyOperatorLinewise(
  state: VimEngineState,
  snapshot: VimBufferSnapshot,
  operator: VimOperator,
  lineA: number,
  lineB: number
): VimKeyResult {
  const { text } = snapshot;
  const lineStarts = getLineStarts(text);
  const lastLine = lineStarts.length - 1;
  const startLine = Math.max(0, Math.min(Math.min(lineA, lineB), lastLine));
  const endLine = Math.max(0, Math.min(Math.max(lineA, lineB), lastLine));
  const startOffset = lineStarts[startLine];
  const contentEnd = lineEndOffset(text, lineStarts[endLine]);
  const register = {
    text: text.slice(startOffset, contentEnd),
    linewise: true,
  };

  if (operator === VimOperator.Yank) {
    return { state: completeCommand(state, { register }) };
  }
  const undoStack = pushUndo(state, snapshot);
  if (operator === VimOperator.Change) {
    // cc keeps one empty line where the changed lines were.
    return {
      state: completeCommand(state, {
        register,
        undoStack,
        mode: VimMode.Insert,
      }),
      text: text.slice(0, startOffset) + text.slice(contentEnd),
      cursor: startOffset,
    };
  }
  // dd also removes one adjoining newline so the lines fully collapse.
  let removeStart = startOffset;
  let removeEnd = contentEnd;
  if (removeEnd < text.length) {
    removeEnd += 1;
  } else if (removeStart > 0) {
    removeStart -= 1;
  }
  const newText = text.slice(0, removeStart) + text.slice(removeEnd);
  return {
    state: completeCommand(state, { register, undoStack }),
    text: newText,
    cursor: firstNonBlankOffset(
      newText,
      clampNormalCursor(newText, removeStart)
    ),
  };
}

function applyOperatorCharwise(
  state: VimEngineState,
  snapshot: VimBufferSnapshot,
  operator: VimOperator,
  rangeStart: number,
  rangeEnd: number
): VimKeyResult {
  const { text, cursor } = snapshot;
  let end = clampOffset(text, Math.max(rangeStart, rangeEnd));
  // Inclusive motions add one code unit, which lands mid-pair on an astral
  // character; widen to cover the whole pair.
  if (isLowSurrogateAt(text, end) && isHighSurrogateAt(text, end - 1)) {
    end += 1;
  }
  const expanded = expandRangeToSpans(snapshot.atomicSpans ?? [], {
    start: snapToCodePointStart(
      text,
      clampOffset(text, Math.min(rangeStart, rangeEnd))
    ),
    end,
  });
  const { start } = expanded;
  end = expanded.end;
  if (start === end) {
    // Vim still enters insert mode when a change covers nothing (s/C on an
    // empty line).
    if (operator === VimOperator.Change) {
      return {
        state: completeCommand(state, {
          undoStack: pushUndo(state, snapshot),
          mode: VimMode.Insert,
        }),
      };
    }
    return { state: completeCommand(state) };
  }
  // `:h d`: a charwise delete across lines with only blanks before its start
  // and after its end becomes linewise.
  if (operator === VimOperator.Delete) {
    // An end on a line's newline leaves that newline, so it marks that line
    // (which may be empty) as the last one rather than the line before.
    const lastLineAnchor = isLineEndAt(text, end) ? end : end - 1;
    const lastLineEnd = lineEndOffset(text, lastLineAnchor);
    if (
      lineStartOffset(text, start) !== lineStartOffset(text, lastLineAnchor) &&
      start <= firstNonBlankOffset(text, start) &&
      text.slice(end, lastLineEnd).trim() === ''
    ) {
      return applyOperatorLinewise(
        state,
        snapshot,
        operator,
        cursorLineIndex(text, start),
        cursorLineIndex(text, lastLineAnchor)
      );
    }
  }
  const register = { text: text.slice(start, end), linewise: false };
  if (operator === VimOperator.Yank) {
    const target = clampNormalCursor(text, start);
    return {
      state: completeCommand(state, { register }),
      ...(target !== cursor && { cursor: target }),
    };
  }
  const newText = text.slice(0, start) + text.slice(end);
  const undoStack = pushUndo(state, snapshot);
  if (operator === VimOperator.Change) {
    return {
      state: completeCommand(state, {
        register,
        undoStack,
        mode: VimMode.Insert,
      }),
      text: newText,
      cursor: start,
    };
  }
  return {
    state: completeCommand(state, { register, undoStack }),
    text: newText,
    cursor: clampNormalCursor(newText, start),
  };
}

/**
 * `:h exclusive`: an exclusive range that ends in column 0 of a later line
 * stops at the end of the previous line instead of eating its newline, and
 * becomes linewise when it also starts at or before the first non-blank.
 */
function applyOperatorExclusive(
  state: VimEngineState,
  snapshot: VimBufferSnapshot,
  operator: VimOperator,
  rangeStart: number,
  rangeEnd: number
): VimKeyResult {
  const { text } = snapshot;
  const start = Math.min(rangeStart, rangeEnd);
  const stop = Math.max(rangeStart, rangeEnd);
  if (
    stop > start &&
    lineStartOffset(text, stop) === stop &&
    lineStartOffset(text, start) < stop
  ) {
    if (start <= firstNonBlankOffset(text, start)) {
      return applyOperatorLinewise(
        state,
        snapshot,
        operator,
        cursorLineIndex(text, start),
        cursorLineIndex(text, stop - 1)
      );
    }
    return applyOperatorCharwise(state, snapshot, operator, start, stop - 1);
  }
  return applyOperatorCharwise(state, snapshot, operator, rangeStart, rangeEnd);
}

function applyMotion(
  state: VimEngineState,
  snapshot: VimBufferSnapshot,
  motion: VimMotion,
  motionChar: string
): VimKeyResult {
  const operator = state.operator;
  if (!operator) {
    return moveCursor(state, snapshot, motion);
  }
  if (motion.linewise) {
    return applyOperatorLinewise(
      state,
      snapshot,
      operator,
      cursorLineIndex(snapshot.text, snapshot.cursor),
      motion.targetLine
    );
  }
  let end = motion.inclusive ? motion.target + 1 : motion.target;
  // Vim's end-of-line exception: when the last word moved over ends a line
  // (the target is the first word of a later line), dw stops at that line end
  // instead of consuming the newline. Stepping off an empty line has no word
  // to end there, so the exclusive column-0 rule applies instead.
  if (motionChar === 'w' || motionChar === 'W') {
    const { text, cursor } = snapshot;
    const targetLineStart = lineStartOffset(text, motion.target);
    if (
      cursor < lineEndOffset(text, cursor) &&
      targetLineStart > cursor &&
      !isLineStart(text, targetLineStart - 1) &&
      text.slice(targetLineStart, motion.target).trim() === ''
    ) {
      end = targetLineStart - 1;
    }
  }
  if (!motion.inclusive) {
    return applyOperatorExclusive(
      state,
      snapshot,
      operator,
      snapshot.cursor,
      end
    );
  }
  return applyOperatorCharwise(state, snapshot, operator, snapshot.cursor, end);
}

// ---------------------------------------------------------------------------
// Edit commands
// ---------------------------------------------------------------------------

// The iw/aw text objects below port vim's `current_word` (textobject.c)
// onto flat text. Vim walks a buffer whose lines each end in a NUL; here the
// `\n` that ends a line (or `text.length` for the last line) plays that NUL.

/** Vim's `cls()`: the line-end NUL counts as whitespace. */
function objectClassAt(text: string, offset: number, big: boolean): CharClass {
  return isLineEndAt(text, offset)
    ? CharClass.Whitespace
    : charClassAt(text, offset, big);
}

/**
 * Vim's `inc()`: step one character. Returns the new offset and vim's code:
 * 0 moved within the line, 2 landed on the line end, 1 crossed to the next
 * line, -1 already at the end of the buffer.
 */
function incOffset(text: string, offset: number): [number, number] {
  if (!isLineEndAt(text, offset)) {
    const next = nextCodePointOffset(text, offset);
    return [next, isLineEndAt(text, next) ? 2 : 0];
  }
  return offset >= text.length ? [offset, -1] : [offset + 1, 1];
}

/** Vim's `incl()`: like `inc()`, but never stops on a non-empty line's end. */
function inclOffset(text: string, offset: number): [number, number] {
  const [next, code] = incOffset(text, offset);
  return code === 2 ? incOffset(text, next) : [next, code];
}

/** Vim's `oneleft()`; undefined at the start of a line. */
function oneLeftOffset(text: string, offset: number): number | undefined {
  return isLineStart(text, offset)
    ? undefined
    : previousCodePointOffset(text, offset);
}

/** Vim's `decl()` from a line start: the previous line's last character. */
function previousLineLastCharOffset(text: string, lineStart: number): number {
  if (lineStart === 0) {
    return 0;
  }
  const previousEnd = lineStart - 1;
  return isLineStart(text, previousEnd)
    ? previousEnd
    : previousCodePointOffset(text, previousEnd);
}

/** Vim's `back_in_line()`: back to the start of the current run. */
function runStartInLine(text: string, offset: number, big: boolean): number {
  const runClass = objectClassAt(text, offset, big);
  let start = offset;
  while (!isLineStart(text, start)) {
    const previous = previousCodePointOffset(text, start);
    if (objectClassAt(text, previous, big) !== runClass) {
      break;
    }
    start = previous;
  }
  return start;
}

/** Vim's `fwd_word(1, big, eol=TRUE)`: the operator flavor of `w`. */
function forwardWordForObject(
  text: string,
  offset: number,
  big: boolean
): { offset: number; ok: boolean } {
  const startClass = objectClassAt(text, offset, big);
  const onLastLine = lineEndOffset(text, offset) >= text.length;
  let [position, code] = incOffset(text, offset);
  if (code === -1 || (code >= 1 && onLastLine)) {
    return { offset: position, ok: false };
  }
  if (code >= 1) {
    return { offset: position, ok: true };
  }
  if (startClass !== CharClass.Whitespace) {
    while (objectClassAt(text, position, big) === startClass) {
      [position, code] = incOffset(text, position);
      if (code !== 0) {
        return { offset: position, ok: true };
      }
    }
  }
  while (objectClassAt(text, position, big) === CharClass.Whitespace) {
    if (isLineStart(text, position) && isLineEndAt(text, position)) {
      break;
    }
    [position, code] = incOffset(text, position);
    if (code !== 0) {
      return { offset: position, ok: true };
    }
  }
  return { offset: position, ok: true };
}

/** Vim's `end_word(1, big, stop=TRUE, empty=TRUE)`; undefined on failure. */
function endWordForObject(
  text: string,
  offset: number,
  big: boolean
): number | undefined {
  const startClass = objectClassAt(text, offset, big);
  let [position, code] = incOffset(text, offset);
  if (code === -1) {
    return undefined;
  }
  const skipRun = (runClass: CharClass): boolean => {
    while (objectClassAt(text, position, big) === runClass) {
      [position, code] = incOffset(text, position);
      if (code === -1) {
        return false;
      }
    }
    return true;
  };
  if (
    startClass !== CharClass.Whitespace &&
    objectClassAt(text, position, big) === startClass
  ) {
    if (!skipRun(startClass)) {
      return undefined;
    }
  } else if (startClass === CharClass.Whitespace) {
    while (objectClassAt(text, position, big) === CharClass.Whitespace) {
      // An empty line ends the object right there.
      if (isLineStart(text, position) && isLineEndAt(text, position)) {
        return position;
      }
      [position, code] = incOffset(text, position);
      if (code === -1) {
        return undefined;
      }
    }
    if (!skipRun(objectClassAt(text, position, big))) {
      return undefined;
    }
  }
  return isLineStart(text, position)
    ? position - 1
    : previousCodePointOffset(text, position);
}

interface WordObjectRange {
  start: number;
  /** Exclusive end. */
  end: number;
  /**
   * False when vim's walk stopped at the start of a later line: the range
   * is then exclusive and gets the `:h exclusive` column-0 adjustment.
   */
  inclusive: boolean;
}

/** Vim's `current_word`: `count` iw/aw objects from the cursor. */
function wordObjectRange(
  text: string,
  cursor: number,
  count: number,
  big: boolean,
  around: boolean
): WordObjectRange | undefined {
  const start = runStartInLine(text, cursor, big);
  let position = start;
  let inclusive = true;
  let includeLeadingWhite = false;
  if ((objectClassAt(text, start, big) === CharClass.Whitespace) === around) {
    const end = endWordForObject(text, start, big);
    if (end === undefined) {
      return undefined;
    }
    position = end;
  } else {
    position = forwardWordForObject(text, start, big).offset;
    position = isLineStart(text, position)
      ? previousLineLastCharOffset(text, position)
      : (oneLeftOffset(text, position) ?? position);
    includeLeadingWhite = around;
  }

  for (let remaining = count - 1; remaining > 0; remaining -= 1) {
    inclusive = true;
    const [next, code] = inclOffset(text, position);
    if (code === -1) {
      return undefined;
    }
    position = next;
    if (
      around !==
      (objectClassAt(text, position, big) === CharClass.Whitespace)
    ) {
      const forward = forwardWordForObject(text, position, big);
      if (!forward.ok && remaining > 1) {
        return undefined;
      }
      position = forward.offset;
      const left = oneLeftOffset(text, position);
      if (left === undefined) {
        inclusive = false;
      } else {
        position = left;
      }
    } else {
      const end = endWordForObject(text, position, big);
      if (end === undefined) {
        return undefined;
      }
      position = end;
    }
  }

  let rangeStart = start;
  // aw that ends without trailing white space takes the white space before
  // the word instead, but never a line's indent.
  if (
    includeLeadingWhite &&
    (objectClassAt(text, position, big) !== CharClass.Whitespace ||
      (isLineStart(text, position) && !inclusive))
  ) {
    const left = oneLeftOffset(text, start);
    if (left !== undefined) {
      const whiteStart = runStartInLine(text, left, big);
      if (
        objectClassAt(text, whiteStart, big) === CharClass.Whitespace &&
        !isLineStart(text, whiteStart)
      ) {
        rangeStart = whiteStart;
      }
    }
  }
  // An inclusive end on a line end covers the line's text, not its newline.
  const end =
    inclusive && !isLineEndAt(text, position)
      ? nextCodePointOffset(text, position)
      : position;
  return { start: rangeStart, end, inclusive };
}

function replaceChars(
  state: VimEngineState,
  snapshot: VimBufferSnapshot,
  char: string
): VimKeyResult {
  const count = totalCount(state);
  const { text, cursor } = snapshot;
  const lineEnd = lineEndOffset(text, cursor);
  // Fail like vim when fewer than `count` characters remain on the line.
  let end = cursor;
  for (let step = 0; step < count; step += 1) {
    if (end >= lineEnd) {
      return { state: completeCommand(state) };
    }
    end = nextCodePointOffset(text, end);
  }
  // Replacing characters of an atomic span would leave a partial one.
  const replaced = { start: cursor, end };
  if (expandRangeToSpans(snapshot.atomicSpans ?? [], replaced) !== replaced) {
    return { state: completeCommand(state) };
  }
  const undoStack = pushUndo(state, snapshot);
  const newText = text.slice(0, cursor) + char.repeat(count) + text.slice(end);
  return {
    state: completeCommand(state, { undoStack }),
    text: newText,
    cursor: cursor + char.length * (count - 1),
  };
}

function pasteRegister(
  state: VimEngineState,
  snapshot: VimBufferSnapshot,
  after: boolean
): VimKeyResult {
  const register = state.register;
  // A linewise register holding '' is a yanked blank line, not an empty one.
  if (!register || (!register.linewise && register.text === '')) {
    return { state: completeCommand(state) };
  }
  const count = totalCount(state);
  const { text, cursor } = snapshot;
  const undoStack = pushUndo(state, snapshot);

  if (register.linewise) {
    const block = Array.from({ length: count }, () => register.text).join('\n');
    // An empty draft has no line to paste around, so skip the separator.
    if (text === '') {
      return {
        state: completeCommand(state, { undoStack }),
        text: block,
        cursor: firstNonBlankOffset(block, 0),
      };
    }
    if (after) {
      const lineEnd = lineEndOffset(text, cursor);
      const newText = `${text.slice(0, lineEnd)}\n${block}${text.slice(lineEnd)}`;
      return {
        state: completeCommand(state, { undoStack }),
        text: newText,
        cursor: firstNonBlankOffset(newText, lineEnd + 1),
      };
    }
    const lineStart = lineStartOffset(text, cursor);
    const newText = `${text.slice(0, lineStart)}${block}\n${text.slice(lineStart)}`;
    return {
      state: completeCommand(state, { undoStack }),
      text: newText,
      cursor: firstNonBlankOffset(newText, lineStart),
    };
  }

  const block = register.text.repeat(count);
  let insertAt = after
    ? Math.min(nextCodePointOffset(text, cursor), lineEndOffset(text, cursor))
    : cursor;
  // p on an atomic span pastes after the whole span, never inside it.
  insertAt = expandRangeToSpans(snapshot.atomicSpans ?? [], {
    start: insertAt,
    end: insertAt,
  }).end;
  const newText = text.slice(0, insertAt) + block + text.slice(insertAt);
  return {
    state: completeCommand(state, { undoStack }),
    text: newText,
    cursor: clampNormalCursor(newText, insertAt + block.length - 1),
  };
}

function joinLines(
  state: VimEngineState,
  snapshot: VimBufferSnapshot
): VimKeyResult {
  const joins = Math.max(1, totalCount(state) - 1);
  let text = snapshot.text;
  let cursor = snapshot.cursor;
  let undoStack = state.undoStack;
  let changed = false;

  for (let step = 0; step < joins; step += 1) {
    const lineEnd = lineEndOffset(text, cursor);
    if (lineEnd >= text.length) {
      break;
    }
    if (!changed) {
      undoStack = pushUndo(state, snapshot);
      changed = true;
    }
    let contentStart = lineEnd + 1;
    const nextLineEnd = lineEndOffset(text, contentStart);
    while (
      contentStart < nextLineEnd &&
      (text[contentStart] === ' ' || text[contentStart] === '\t')
    ) {
      contentStart += 1;
    }
    const joinWithSpace =
      lineEnd > lineStartOffset(text, cursor) && contentStart < nextLineEnd;
    text =
      text.slice(0, lineEnd) +
      (joinWithSpace ? ' ' : '') +
      text.slice(contentStart);
    cursor = clampNormalCursor(text, lineEnd);
  }

  if (!changed) {
    return { state: completeCommand(state) };
  }
  return { state: completeCommand(state, { undoStack }), text, cursor };
}

function toggleCase(
  state: VimEngineState,
  snapshot: VimBufferSnapshot
): VimKeyResult {
  const count = totalCount(state);
  const { text, cursor } = snapshot;
  const end = stepCodePoints(text, cursor, count, lineEndOffset(text, cursor));
  if (end === cursor) {
    return { state: completeCommand(state) };
  }
  const spans = snapshot.atomicSpans ?? [];
  let offset = cursor;
  const toggled = Array.from(text.slice(cursor, end))
    .map((candidate) => {
      const inSpan = isInsideSpan(spans, offset);
      offset += candidate.length;
      if (inSpan) {
        return candidate;
      }
      return candidate === candidate.toLowerCase()
        ? candidate.toUpperCase()
        : candidate.toLowerCase();
    })
    .join('');
  const undoStack = pushUndo(state, snapshot);
  const newText = text.slice(0, cursor) + toggled + text.slice(end);
  return {
    state: completeCommand(state, { undoStack }),
    text: newText,
    cursor: clampNormalCursor(newText, end),
  };
}

function undoLastChange(
  state: VimEngineState,
  snapshot: VimBufferSnapshot
): VimKeyResult {
  let undoStack = state.undoStack;
  while (undoStack.length > 0) {
    const entry = undoStack[undoStack.length - 1];
    undoStack = undoStack.slice(0, -1);
    if (entry.text !== snapshot.text) {
      return {
        state: completeCommand(state, { undoStack }),
        text: entry.text,
        cursor: clampNormalCursor(entry.text, entry.cursor),
      };
    }
  }
  return { state: completeCommand(state, { undoStack }) };
}

// ---------------------------------------------------------------------------
// Normal-mode dispatch
// ---------------------------------------------------------------------------

function resolvePendingChar(
  state: VimEngineState,
  snapshot: VimBufferSnapshot,
  command: 'f' | 'F' | 't' | 'T' | 'r',
  char: string
): VimKeyResult {
  if (command === 'r') {
    return replaceChars(state, snapshot, char);
  }
  const motion = resolveFindMotion(command, snapshot, char, totalCount(state));
  if (!motion) {
    return swallowKey(state);
  }
  return applyMotion(state, snapshot, motion, command);
}

/**
 * Process one printable normal-mode key. The caller is expected to swallow
 * the key regardless of the outcome — unknown keys reset pending state and
 * do nothing, mirroring vim.
 */
export function handleVimNormalModeKey(
  state: VimEngineState,
  rawSnapshot: VimBufferSnapshot,
  char: string
): VimKeyResult {
  const snapshot: VimBufferSnapshot = {
    ...rawSnapshot,
    cursor: clampNormalCursor(rawSnapshot.text, rawSnapshot.cursor),
  };

  if (state.pending?.kind === 'char') {
    return resolvePendingChar(state, snapshot, state.pending.command, char);
  }
  if (state.pending?.kind === 'g') {
    if (char === 'g') {
      const explicit =
        parseCount(state.countDigits) !== undefined ||
        parseCount(state.motionCountDigits) !== undefined;
      const motion = resolveLineJumpMotion(
        snapshot,
        explicit ? totalCount(state) - 1 : 0
      );
      return applyMotion(state, snapshot, motion, 'g');
    }
    return swallowKey(state);
  }
  if (state.pending?.kind === 'textObject') {
    const { operator } = state;
    if (operator && (char === 'w' || char === 'W')) {
      const range = wordObjectRange(
        snapshot.text,
        snapshot.cursor,
        totalCount(state),
        char === 'W',
        state.pending.around
      );
      if (!range) {
        return swallowKey(state);
      }
      if (!range.inclusive) {
        return applyOperatorExclusive(
          state,
          snapshot,
          operator,
          range.start,
          range.end
        );
      }
      return applyOperatorCharwise(
        state,
        snapshot,
        operator,
        range.start,
        range.end
      );
    }
    return swallowKey(state);
  }

  if (char >= '0' && char <= '9') {
    const digits = state.operator ? state.motionCountDigits : state.countDigits;
    if (char !== '0' || digits !== '') {
      if (digits.length >= MAX_COUNT_DIGITS) {
        return { state };
      }
      return {
        state: state.operator
          ? { ...state, motionCountDigits: digits + char }
          : { ...state, countDigits: digits + char },
      };
    }
  }

  if (char === 'd' || char === 'c' || char === 'y') {
    const operator =
      char === 'd'
        ? VimOperator.Delete
        : char === 'c'
          ? VimOperator.Change
          : VimOperator.Yank;
    if (state.operator === operator) {
      // dd / cc / yy: operate on whole lines.
      const line = cursorLineIndex(snapshot.text, snapshot.cursor);
      return applyOperatorLinewise(
        state,
        snapshot,
        operator,
        line,
        line + totalCount(state) - 1
      );
    }
    if (state.operator) {
      return swallowKey(state);
    }
    return { state: { ...state, operator } };
  }

  if (state.operator && (char === 'i' || char === 'a')) {
    return {
      state: {
        ...state,
        pending: { kind: 'textObject', around: char === 'a' },
      },
    };
  }

  if (char === 'g') {
    return { state: { ...state, pending: { kind: 'g' } } };
  }
  if (char === 'f' || char === 'F' || char === 't' || char === 'T') {
    return { state: { ...state, pending: { kind: 'char', command: char } } };
  }

  // cw/cW change to the end of the current word rather than eating trailing
  // spaces. Borrowing the e motion would overshoot into the next word when
  // the cursor already sits on the word's last character.
  if (
    state.operator === VimOperator.Change &&
    (char === 'w' || char === 'W') &&
    charClassAt(snapshot.text, snapshot.cursor, char === 'W') !==
      CharClass.Whitespace
  ) {
    const big = char === 'W';
    const runClass = charClassAt(snapshot.text, snapshot.cursor, big);
    let end = snapshot.cursor;
    while (
      end < snapshot.text.length &&
      charClassAt(snapshot.text, end, big) === runClass
    ) {
      end += 1;
    }
    for (let extra = 1; extra < totalCount(state); extra += 1) {
      const next = wordEndOffset(snapshot.text, end - 1, big) + 1;
      if (next === end) {
        break;
      }
      end = next;
    }
    return applyOperatorCharwise(
      state,
      snapshot,
      VimOperator.Change,
      snapshot.cursor,
      end
    );
  }

  if (MOTION_KEYS.has(char)) {
    const motion = resolveMotion(
      char,
      snapshot,
      totalCount(state),
      parseCount(state.countDigits) !== undefined ||
        parseCount(state.motionCountDigits) !== undefined,
      state.desiredColumn
    );
    if (!motion) {
      return swallowKey(state);
    }
    return applyMotion(state, snapshot, motion, char);
  }

  if (state.operator) {
    return swallowKey(state);
  }

  if (INSERT_ENTRY_KEYS.has(char)) {
    return enterInsertMode(state, snapshot, char);
  }

  const { text, cursor } = snapshot;
  const count = totalCount(state);
  switch (char) {
    case 'x':
      return applyOperatorCharwise(
        state,
        snapshot,
        VimOperator.Delete,
        cursor,
        stepCodePoints(text, cursor, count, lineEndOffset(text, cursor))
      );
    case 'X':
      return applyOperatorCharwise(
        state,
        snapshot,
        VimOperator.Delete,
        stepCodePoints(text, cursor, count, lineStartOffset(text, cursor)),
        cursor
      );
    case 'D':
      return applyOperatorCharwise(
        state,
        snapshot,
        VimOperator.Delete,
        cursor,
        lineEndOffset(text, cursor)
      );
    case 'C':
      return applyOperatorCharwise(
        state,
        snapshot,
        VimOperator.Change,
        cursor,
        lineEndOffset(text, cursor)
      );
    case 's':
      return applyOperatorCharwise(
        state,
        snapshot,
        VimOperator.Change,
        cursor,
        stepCodePoints(text, cursor, count, lineEndOffset(text, cursor))
      );
    case 'S': {
      const line = cursorLineIndex(text, cursor);
      return applyOperatorLinewise(
        state,
        snapshot,
        VimOperator.Change,
        line,
        line + count - 1
      );
    }
    case 'r':
      return { state: { ...state, pending: { kind: 'char', command: 'r' } } };
    case 'p':
      return pasteRegister(state, snapshot, true);
    case 'P':
      return pasteRegister(state, snapshot, false);
    case 'J':
      return joinLines(state, snapshot);
    case '~':
      return toggleCase(state, snapshot);
    case 'u':
      return undoLastChange(state, snapshot);
    default:
      return swallowKey(state);
  }
}

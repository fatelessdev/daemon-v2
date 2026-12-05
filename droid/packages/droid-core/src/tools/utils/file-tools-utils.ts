import { scrubSecrets } from '@factory/utils/secretScrubber';

import { TYPOGRAPHIC_EQUIVALENTS } from './constants';
import { normalizeChangeLineEndings } from './normalize-line-endings';
import { FileEditChange, FileEditResult } from './types';

interface MatchSpan {
  start: number;
  end: number;
}

/**
 * `text` with relaxed characters rewritten. From view position `shiftAt[k]`
 * until the next entry, adding `shiftBy[k]` gives the source offset of the
 * same character; before the first entry the two agree.
 */
interface RelaxedView {
  text: string;
  changed: boolean;
  shiftAt: number[];
  shiftBy: number[];
}

const TYPOGRAPHIC_CHARS = Object.keys(TYPOGRAPHIC_EQUIVALENTS)
  .join('')
  .replace(/[\\^\]-]/g, '\\$&');
const TYPOGRAPHIC_PATTERN = new RegExp(`[${TYPOGRAPHIC_CHARS}]`, 'g');
const LINE_ENDING_AND_TYPOGRAPHY_PATTERN = new RegExp(
  `\\r\\n|[${TYPOGRAPHIC_CHARS}]`,
  'g'
);
// The lookbehind starts each try at the start of a whitespace run, so a long
// run that does not end a line costs linear rather than quadratic time.
const TRAILING_WHITESPACE_PATTERN = new RegExp(
  `\\r\\n|(?<![ \\t])[ \\t]+(?=\\r?\\n|$)|[${TYPOGRAPHIC_CHARS}]`,
  'g'
);

// Keeps the hint within a few milliseconds; most source files are smaller.
const HINT_MAX_CONTENT_LENGTH = 128 * 1024;
const HINT_MAX_LINES = 12;
const HINT_MAX_LINE_LENGTH = 160;
// Voting stays linear in the file's lines: only old_str's leading lines
// vote, and a line repeated in old_str votes from its first few places.
const HINT_MAX_OLD_LINES = 64;
const HINT_MAX_VOTES_PER_LINE = 8;
const HINT_MIN_LINE_KEY_LENGTH = 3;
const HINT_MIN_PREFIX_LENGTH = 8;
const HINT_MIN_PREFIX_SHARE = 0.6;
const HINT_MAX_PREFIX_TARGET_LENGTH = 2048;

/**
 * Rewrites CRLF to LF and typographic lookalikes to ASCII, and with
 * `trimTrailingWhitespace` also drops spaces and tabs that end a line.
 */
function relaxedView(
  source: string,
  trimTrailingWhitespace: boolean
): RelaxedView {
  const pattern = trimTrailingWhitespace
    ? TRAILING_WHITESPACE_PATTERN
    : LINE_ENDING_AND_TYPOGRAPHY_PATTERN;
  const shiftAt: number[] = [];
  const shiftBy: number[] = [];
  let text = '';
  let cursor = 0;
  let shift = 0;
  let changed = false;
  for (const match of source.matchAll(pattern)) {
    changed = true;
    const token = match[0];
    text += source.slice(cursor, match.index);
    let output = '';
    if (token === '\r\n') output = '\n';
    else if (token[0] !== ' ' && token[0] !== '\t') {
      output = TYPOGRAPHIC_EQUIVALENTS[token]!;
    }
    text += output;
    if (token.length !== output.length) {
      shift += token.length - output.length;
      shiftAt.push(text.length);
      shiftBy.push(shift);
    }
    cursor = match.index + token.length;
  }
  if (!changed) return { text: source, changed, shiftAt, shiftBy };
  return { text: text + source.slice(cursor), changed, shiftAt, shiftBy };
}

/** The source offset of view position `position`, which may be its length. */
function sourceOffset(view: RelaxedView, position: number): number {
  let low = 0;
  let high = view.shiftAt.length - 1;
  let shift = 0;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (view.shiftAt[middle]! <= position) {
      shift = view.shiftBy[middle]!;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return position + shift;
}

/** Non-overlapping occurrences of a non-empty `needle`, left to right. */
function exactSpans(content: string, needle: string): MatchSpan[] {
  const spans: MatchSpan[] = [];
  let start = content.indexOf(needle);
  while (start !== -1) {
    spans.push({ start, end: start + needle.length });
    start = content.indexOf(needle, start + needle.length);
  }
  return spans;
}

/**
 * Where `oldStr` occurs in `content` once both have line endings and
 * typographic lookalikes normalized, or failing that, once trailing
 * whitespace is also dropped from every line. Spans are exact offsets into
 * `content`, from the first tier that matches anything.
 */
function findRelaxedMatches(content: string, oldStr: string): MatchSpan[] {
  for (const trimTrailingWhitespace of [false, true]) {
    const needle = relaxedView(oldStr, trimTrailingWhitespace).text;
    // A needle of only whitespace and line breaks would match every blank
    // line and line break in the file.
    if (!/\S/.test(needle)) continue;
    const view = relaxedView(content, trimTrailingWhitespace);
    if (!view.changed && needle === oldStr) continue;
    // Dropping the trailing whitespace ending old_str must not let it match
    // the start of a longer line: `x = 1  ` is not `x = 10`.
    const mustEndLine = trimTrailingWhitespace && /[ \t]$/.test(oldStr);
    // old_str opening with a line of only whitespace names that whitespace,
    // which the view dropped just before where the needle starts.
    const opensWithBlankLine =
      trimTrailingWhitespace && /^[ \t]+\r?\n/.test(oldStr);
    const spans: MatchSpan[] = [];
    let start = view.text.indexOf(needle);
    while (start !== -1) {
      const end = start + needle.length;
      if (mustEndLine && end < view.text.length && view.text[end] !== '\n') {
        // A rejected candidate may overlap one that does end a line.
        start = view.text.indexOf(needle, start + 1);
        continue;
      }
      let sourceStart = sourceOffset(view, start);
      while (
        opensWithBlankLine &&
        (content[sourceStart - 1] === ' ' || content[sourceStart - 1] === '\t')
      ) {
        sourceStart--;
      }
      spans.push({ start: sourceStart, end: sourceOffset(view, end) });
      start = view.text.indexOf(needle, end);
    }
    if (spans.length > 0) return spans;
  }
  return [];
}

function spliceSpans(
  original: string,
  spans: MatchSpan[],
  newStr: string
): string {
  let result = '';
  let cursor = 0;
  for (const { start, end } of spans) {
    result += original.slice(cursor, start) + newStr;
    cursor = end;
  }
  return result + original.slice(cursor);
}

/**
 * Splices `new_str` over the relaxed matches of `old_str` in `matching`,
 * at the same offsets in `original`; leaves `original` as it is when
 * several places match and `change_all` is not set.
 */
function applyRelaxedChange(
  original: string,
  matching: string,
  change: FileEditChange
): string {
  const spans = findRelaxedMatches(matching, change.old_str);
  return spans.length > 1 && !change.change_all
    ? original
    : spliceSpans(original, spans, change.new_str);
}

/**
 * Each line of `text` with typographic lookalikes normalized and all
 * whitespace removed, split as `text.split(/\r?\n/)` splits it.
 */
function lineKeys(text: string): string[] {
  return text
    .replace(TYPOGRAPHIC_PATTERN, (char) => TYPOGRAPHIC_EQUIVALENTS[char]!)
    .replace(/[^\S\n]+/g, '')
    .split('\n');
}

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a[i] === b[i]) i++;
  return i;
}

/**
 * The 0-based file line where old_str most plausibly starts, possibly
 * negative. Each file line equal to an old_str line (by `lineKeys`) votes
 * for the start it implies, weighted by its length. With no equal line, the
 * file line that best contains or shares a prefix with old_str's longest
 * line decides.
 */
function closestMatchStart(
  fileKeys: string[],
  oldKeys: string[]
): number | undefined {
  const oldIndicesByKey = new Map<string, number[]>();
  oldKeys.forEach((key, j) => {
    if (key.length < HINT_MIN_LINE_KEY_LENGTH) return;
    const indices = oldIndicesByKey.get(key);
    if (!indices) oldIndicesByKey.set(key, [j]);
    else if (indices.length < HINT_MAX_VOTES_PER_LINE) indices.push(j);
  });
  if (oldIndicesByKey.size === 0) return undefined;

  const votes = new Map<number, number>();
  let best: number | undefined;
  let bestVotes = 0;
  fileKeys.forEach((key, i) => {
    for (const j of oldIndicesByKey.get(key) ?? []) {
      const start = i - j;
      const total = (votes.get(start) ?? 0) + key.length;
      votes.set(start, total);
      if (total > bestVotes || (total === bestVotes && start < best!)) {
        best = start;
        bestVotes = total;
      }
    }
  });
  if (best !== undefined) return best;

  let longest = 0;
  oldKeys.forEach((key, j) => {
    if (key.length > oldKeys[longest]!.length) longest = j;
  });
  const target = oldKeys[longest]!;
  if (target.length > HINT_MAX_PREFIX_TARGET_LENGTH) return undefined;
  const minScore = Math.max(
    HINT_MIN_PREFIX_LENGTH,
    Math.ceil(target.length * HINT_MIN_PREFIX_SHARE)
  );
  let bestLine: number | undefined;
  let bestScore = 0;
  fileKeys.forEach((key, i) => {
    let score = commonPrefixLength(key, target);
    if (key.length >= target.length && key.includes(target)) {
      score = target.length;
    } else if (key.length >= minScore && target.includes(key)) {
      score = Math.max(score, key.length);
    }
    if (score >= minScore && score > bestScore) {
      bestLine = i;
      bestScore = score;
    }
  });
  return bestLine === undefined ? undefined : bestLine - longest;
}

/**
 * Up to `HINT_MAX_LINES` numbered lines of the file where old_str most
 * plausibly was meant to match, or '' when nothing is close or the input is
 * too large to scan cheaply. Secrets are scrubbed before any line is cut,
 * so a cut cannot leave part of one unrecognized.
 */
function closestMatchHint(content: string, oldStr: string): string {
  if (
    content.length > HINT_MAX_CONTENT_LENGTH ||
    oldStr.length > HINT_MAX_CONTENT_LENGTH
  ) {
    return '';
  }
  const oldKeys = lineKeys(oldStr);
  if (oldKeys.length > 1 && oldKeys.at(-1) === '') oldKeys.pop();
  const fileKeys = lineKeys(content);
  if (fileKeys.length > 1 && fileKeys.at(-1) === '') fileKeys.pop();

  const start = closestMatchStart(
    fileKeys,
    oldKeys.slice(0, HINT_MAX_OLD_LINES)
  );
  if (start === undefined) return '';
  const first = Math.min(Math.max(start, 0), fileKeys.length - 1);
  const last = Math.min(
    fileKeys.length,
    first + Math.min(oldKeys.length, HINT_MAX_LINES)
  );
  const excerpt = scrubSecrets(
    content.split(/\r?\n/).slice(first, last).join('\n')
  )
    .split('\n')
    .map((line, k) => {
      const shown =
        line.length > HINT_MAX_LINE_LENGTH
          ? `${line.slice(0, HINT_MAX_LINE_LENGTH)}…`
          : line;
      return `${first + k + 1}→${shown}`;
    });
  return `\nThe closest text in the file starts at line ${first + 1}. Copy old_str from it exactly, including whitespace and punctuation:\n${excerpt.join('\n')}`;
}

/**
 * Preserves the newline ending convention of the original file content.
 * If the original had a trailing newline and the new doesn't, adds it.
 * If the original didn't have a trailing newline and the new does, removes it.
 *
 * @param originalContent The original file content
 * @param newContent The new content to be written
 * @returns The new content with preserved newline ending
 */
export function preserveNewlineEnding(
  originalContent: string,
  newContent: string
): string {
  const originalHasNewline = originalContent.endsWith('\n');
  const newHasNewline = newContent.endsWith('\n');

  if (originalHasNewline && !newHasNewline) {
    return `${newContent}\n`;
  }
  if (!originalHasNewline && newHasNewline) {
    return newContent.slice(0, -1);
  }
  return newContent;
}

export function validateChange(
  content: string,
  change: FileEditChange,
  changeIndex?: number
): FileEditResult {
  const prefix = changeIndex !== undefined ? `Change ${changeIndex + 1}: ` : '';
  const normalizedChange = normalizeChangeLineEndings(content, change);
  const { old_str: oldStr, new_str: newStr } = normalizedChange;

  // Special case: if old_str is empty and file is empty, this is creating a new file
  if (oldStr === '' && content === '') {
    return {
      success: true,
      message: '',
      changesApplied: 1,
    };
  }

  // Every string includes '', so the occurrence checks below would accept
  // an empty old_str against a non-empty file and splice new_str between
  // every character.
  if (oldStr === '') {
    return {
      success: false,
      message: `${prefix}Error: old_str is empty, but the file is not empty. Provide the exact text to replace; an empty old_str only writes content into an empty file.`,
    };
  }

  const exact = exactSpans(content, oldStr);
  const spans = exact.length > 0 ? exact : findRelaxedMatches(content, oldStr);

  if (spans.length === 0) {
    return {
      success: false,
      message: `${prefix}Error: The text to replace was not found in the file. Please ensure the old_str parameter matches the exact text in the file, including whitespace and line breaks.${closestMatchHint(content, oldStr)}`,
    };
  }

  if (spans.length > 1 && !normalizedChange.change_all) {
    return {
      success: false,
      message: `${prefix}Error: Found ${spans.length} occurrences of the specified text, but change_all is false. Either:\n1. Provide more context in old_str to make it unique\n2. Set change_all to true if you want to replace all ${spans.length} occurrences`,
    };
  }

  // Replacing whole lines with text that lacks the final line break glues
  // the next line onto the replacement's last line. In a Python file that
  // can turn a statement into the tail of a comment and still parse, so the
  // loss surfaces only as wrong behavior. A join the author means is still
  // expressible by extending both strings over the joined text.
  if (
    newStr !== '' &&
    !newStr.endsWith('\n') &&
    spans.some(({ end }) => content[end - 1] === '\n' && end < content.length)
  ) {
    return {
      success: false,
      message: `${prefix}Error: old_str ends with a line break but new_str does not, so the line after the match would be joined onto the last line of new_str. End new_str with a line break (in a Script input block, leave an empty line before the tag line), or extend both strings over the text you mean to join.`,
    };
  }

  return {
    success: true,
    message: '',
    changesApplied: normalizedChange.change_all ? spans.length : 1,
  };
}

/**
 * The span of `content` that `old_str` names when it starts at exactly one
 * offset, counting overlapping matches; undefined when it starts nowhere, at
 * several offsets, or is empty. Exact only: no relaxed tier applies, so a
 * file that changed since it was read is edited only where old_str names
 * its current text byte for byte.
 */
export function soleMatchSpan(
  content: string,
  change: FileEditChange
): { start: number; end: number } | undefined {
  const { old_str: oldStr } = normalizeChangeLineEndings(content, change);
  if (oldStr === '') return undefined;
  const start = content.indexOf(oldStr);
  if (start === -1 || content.indexOf(oldStr, start + 1) !== -1) {
    return undefined;
  }
  return { start, end: start + oldStr.length };
}

export function applyChange(content: string, change: FileEditChange): string {
  const normalizedChange = normalizeChangeLineEndings(content, change);

  if (
    normalizedChange.old_str !== '' &&
    !content.includes(normalizedChange.old_str)
  ) {
    return applyRelaxedChange(content, content, normalizedChange);
  }

  // ''.split('') is [], so an empty old_str must take the single-replace
  // path to write new_str into an empty file.
  if (normalizedChange.change_all && normalizedChange.old_str !== '') {
    return content
      .split(normalizedChange.old_str)
      .join(normalizedChange.new_str);
  }
  return content.replace(
    normalizedChange.old_str,
    () => normalizedChange.new_str
  );
}

/**
 * Like `applyChange`, but locates `old_str` in `matching` while splicing the
 * replacement into `original`. Used when the caller saw a length-preserving
 * transformed view of the file (e.g. via a secret scrubber) but writes must
 * land in the untransformed bytes on disk.
 *
 * Falls back to `applyChange(original, change)` when length parity is broken
 * or `old_str` is empty.
 */
export function applyChangeByOffset(
  original: string,
  matching: string,
  change: FileEditChange
): string {
  if (original.length !== matching.length) {
    return applyChange(original, change);
  }

  const normalizedChange = normalizeChangeLineEndings(matching, change);
  const { old_str: oldStr, new_str: newStr } = normalizedChange;

  if (oldStr === '') {
    return applyChange(original, change);
  }

  const exact = exactSpans(matching, oldStr);
  if (exact.length === 0) {
    return applyRelaxedChange(original, matching, normalizedChange);
  }
  return spliceSpans(
    original,
    normalizedChange.change_all ? exact : exact.slice(0, 1),
    newStr
  );
}

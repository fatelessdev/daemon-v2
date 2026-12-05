import {
  APPLY_PATCH_ADD_FILE_MARKER,
  APPLY_PATCH_BEGIN_MARKER,
  APPLY_PATCH_DELETE_FILE_MARKER,
  APPLY_PATCH_END_MARKER,
  APPLY_PATCH_MOVE_TO_MARKER,
  APPLY_PATCH_UPDATE_FILE_MARKER,
} from '@factory/droid-sdk-core/protocol/tools';

import { SCRIPT_CALL_MAX_BYTES } from './constants';
import { ScriptCallError } from './errors';

import type { ScriptCall } from './types';

// Any line that looks like a directive attempt is one, so a near miss
// (`//@input:`, `// @inputs:`, `// @Script:`) fails instead of becoming
// program text that silently carries a body the model meant as literal.
const SCRIPT_DIRECTIVE = /^\/\/\s*@(?:script|input)/i;
// The body may end in a CR, which JSON treats as whitespace.
const SCRIPT_CONTROL_LINE = /^\/\/ @script: ([\s\S]*)$/;
// Input names and tags; the tag line index reads tags with the same pattern.
const IDENTIFIER = String.raw`[A-Za-z_$][\w$]*`;
const SCRIPT_INPUT_OPENER = new RegExp(
  `^// @input: (${IDENTIFIER}) <<'(${IDENTIFIER})'$`
);
const TAG_LINE = new RegExp(`^${IDENTIFIER}$`);
const SCRIPT_INPUT_OPENER_START = '// @input:';

/** Whether `line`, starting at its `//`, attempts a `@script` or `@input` directive. */
export function isScriptDirective(line: string): boolean {
  return SCRIPT_DIRECTIVE.test(line);
}

// A UTF-16 code unit encodes to at most three UTF-8 bytes, so most texts
// prove themselves under the limit without being encoded.
const MAX_BYTES_PER_CODE_UNIT = 3;

function exceedsMaxBytes(text: string): boolean {
  return (
    text.length * MAX_BYTES_PER_CODE_UNIT > SCRIPT_CALL_MAX_BYTES &&
    new TextEncoder().encode(text).byteLength > SCRIPT_CALL_MAX_BYTES
  );
}

function countLineBreaks(text: string, from: number, to: number): number {
  let count = 0;
  for (
    let index = text.indexOf('\n', from);
    index !== -1 && index < to;
    index = text.indexOf('\n', index + 1)
  ) {
    count++;
  }
  return count;
}

/** How many entries of the ascending `sorted` are below `value`. */
function countBelow(sorted: readonly number[], value: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (sorted[middle]! < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * 1-based line numbers of offsets in `text`. The line breaks are found once,
 * on the first lookup, so a text with many directives is not rescanned for
 * each one.
 */
function lineNumbers(text: string): (offset: number) => number {
  let breaks: number[] | undefined;
  return (offset) => {
    breaks ??= Array.from(text.matchAll(/\n/g), (match) => match.index);
    return countBelow(breaks, offset) + 1;
  };
}

function isLineAt(text: string, start: number, line: string): boolean {
  const end = start + line.length;
  return (
    text.startsWith(line, start) && (end === text.length || text[end] === '\n')
  );
}

/**
 * The start of the first line at or after the line starting at `from` and
 * before `limit` whose text is exactly `line`, or -1. Lines are the pieces
 * between newlines.
 */
function findLine(
  text: string,
  from: number,
  line: string,
  limit = text.length
): number {
  if (from < limit && isLineAt(text, from, line)) return from;
  const needle = `\n${line}`;
  for (
    let index = text.indexOf(needle, from);
    index !== -1 && index + 1 < limit;
    index = text.indexOf(needle, index + 1)
  ) {
    if (isLineAt(text, index + 1, line)) return index + 1;
  }
  return -1;
}

type TagLines = {
  /**
   * The start of the first line at or after the line starting at `from`
   * whose text is exactly `tag`, or -1.
   */
  find(from: number, tag: string): number;
  /** Answer later lookups from an index of the lines that could be tags. */
  index(): void;
};

/**
 * Tag line lookups on `text`. A search that finds the block's own tag line
 * reads only that block, and the next search starts after it, so such
 * searches cost no more together than one pass. One that misses, or whose
 * line is not used, reads past the block, so the caller then has later
 * lookups answered from an index built in one pass.
 */
function tagLines(text: string): TagLines {
  let starts: Map<string, number[]> | undefined;
  return {
    find(from, tag) {
      if (!starts) return findLine(text, from, tag);
      const list = starts.get(tag);
      return list?.[countBelow(list, from)] ?? -1;
    },
    index() {
      if (starts) return;
      starts = new Map();
      for (let start = 0; start <= text.length;) {
        const newline = text.indexOf('\n', start);
        const end = newline === -1 ? text.length : newline;
        const line = text.slice(start, end);
        if (TAG_LINE.test(line)) {
          const list = starts.get(line);
          if (list) list.push(start);
          else starts.set(line, [start]);
        }
        start = end + 1;
      }
    },
  };
}

/**
 * Where the end line of a patch body starting at `bodyStart` ends before
 * `limit`, or -1 when the body is not a patch or has no end line before
 * `limit`. A patch ends at its first end line, so a block holding one still
 * ends there when its tag line is missing. The search stops at that line, so
 * recovered blocks cost no more together than the text they cover.
 */
/**
 * Exclusive end of `marker` at `start` (including an optional trailing `\r`
 * before `\n` or EOF so CRLF patch markers match `splitPatchHunks`), or -1.
 */
function patchMarkerLineEnd(
  text: string,
  start: number,
  marker: string
): number {
  if (!text.startsWith(marker, start)) return -1;
  let end = start + marker.length;
  if (text[end] === '\r') end += 1;
  return end === text.length || text[end] === '\n' ? end : -1;
}

function patchEndMarkerStart(text: string, patchEnd: number): number {
  return (
    patchEnd -
    APPLY_PATCH_END_MARKER.length -
    (text[patchEnd - 1] === '\r' ? 1 : 0)
  );
}

function findPatchEnd(
  text: string,
  bodyStart: number,
  limit = text.length
): number {
  const beginEnd = patchMarkerLineEnd(
    text,
    bodyStart,
    APPLY_PATCH_BEGIN_MARKER
  );
  if (beginEnd === -1) return -1;
  const needle = `\n${APPLY_PATCH_END_MARKER}`;
  for (
    let index = text.indexOf(needle, beginEnd);
    index !== -1 && index + 1 < limit;
    index = text.indexOf(needle, index + 1)
  ) {
    const end = patchMarkerLineEnd(text, index + 1, APPLY_PATCH_END_MARKER);
    if (end !== -1 && end <= limit) return end;
  }
  return -1;
}

function hasMarkerPath(line: string, marker: string): boolean {
  return line.startsWith(marker) && line.slice(marker.length).trim().length > 0;
}

/**
 * Whether `[bodyStart, contentEnd)` has the line structure accepted by
 * ApplyPatch's strict splitter and hunk parser (`*** Begin Patch`, zero or
 * more Add/Delete/Update file sections with optional trailing blank separator
 * lines and mixed LF/CRLF line endings, up to `*** End Patch` or an explicit
 * closing tag when `*** End Patch` is omitted). ApplyPatch accepts unprefixed
 * column-0 context lines inside Update hunks, while Add/Delete/top-level
 * sections never allow raw opener lines; checking structure distinguishes a
 * real patch body from a broken block that crossed into the next opener and
 * keeps non-patch literals intact.
 */
function isPatchBodyValid(
  text: string,
  bodyStart: number,
  contentEnd: number
): boolean {
  const beginEnd = patchMarkerLineEnd(
    text,
    bodyStart,
    APPLY_PATCH_BEGIN_MARKER
  );
  if (beginEnd === -1) return false;
  let pos = beginEnd;
  if (pos >= contentEnd) return pos === contentEnd;
  if (text[pos] !== '\n') return false;
  pos += 1;

  let section:
    | 'top'
    | 'add'
    | 'add-trailing-blank'
    | 'update-header'
    | 'update' = 'top';
  while (pos < contentEnd) {
    const newline = text.indexOf('\n', pos);
    const lineEnd =
      newline === -1 || newline >= contentEnd ? contentEnd : newline;
    const rawLine = text.slice(pos, lineEnd);
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    pos = lineEnd + 1;

    if (hasMarkerPath(line, APPLY_PATCH_UPDATE_FILE_MARKER)) {
      section = 'update-header';
    } else if (hasMarkerPath(line, APPLY_PATCH_ADD_FILE_MARKER)) {
      section = 'add';
    } else if (hasMarkerPath(line, APPLY_PATCH_DELETE_FILE_MARKER)) {
      section = 'top';
    } else if (
      section === 'update-header' &&
      hasMarkerPath(line, APPLY_PATCH_MOVE_TO_MARKER)
    ) {
      section = 'update';
    } else if (section === 'add') {
      if (line === '') section = 'add-trailing-blank';
      else if (!line.startsWith('+')) return false;
    } else if (section === 'add-trailing-blank') {
      if (line !== '') return false;
    } else if (section === 'update-header' || section === 'update') {
      section = 'update';
      if (line === APPLY_PATCH_BEGIN_MARKER) return false;
      if (line.startsWith('@@') && line !== '@@' && !line.startsWith('@@ ')) {
        return false;
      }
    } else if (line !== '') {
      return false;
    }
  }
  return true;
}

function skipBlankLines(text: string, from: number): number {
  let pos = from;
  while (pos <= text.length) {
    const newline = text.indexOf('\n', pos);
    const lineEnd = newline === -1 ? text.length : newline;
    if (text.slice(pos, lineEnd).trimStart() !== '') return pos;
    if (newline === -1) return text.length + 1;
    pos = newline + 1;
  }
  return pos;
}

function isControlJsonObject(body: string): boolean {
  try {
    const value: unknown = JSON.parse(body);
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

// A tag may be as long as the call; a diagnostic names it only when short.
const MAX_NAMED_TAG_LENGTH = 64;

/** An `// @input:` opener line of the program: where it and its text start, and what it opens. */
type OpenerLine = {
  lineStart: number;
  start: number;
  end: number;
  name: string;
  tag: string;
};

/**
 * The first exact opener line starting at or after `from` and before
 * `limit`, or undefined. Only the lines holding `// @input:` after nothing
 * but whitespace are read, so a program costs one search, not one test per
 * line; a line that starts like an opener but is not one exactly is program
 * text, as it is to the runtime. Only a line's first candidate can be an
 * opener, so the search resumes on the next line and reads each line once.
 */
function findOpenerLine(
  text: string,
  from: number,
  limit: number
): OpenerLine | undefined {
  let start = text.indexOf(SCRIPT_INPUT_OPENER_START, from);
  while (start !== -1 && start < limit) {
    const lineStart = text.lastIndexOf('\n', start - 1) + 1;
    const newline = text.indexOf('\n', start);
    const end = newline === -1 ? text.length : newline;
    const opener =
      text.slice(lineStart, start).trim() === ''
        ? SCRIPT_INPUT_OPENER.exec(text.slice(start, end))
        : null;
    if (opener) {
      const [, name = '', tag = ''] = opener;
      return { lineStart, start, end, name, tag };
    }
    if (newline === -1) return undefined;
    start = text.indexOf(SCRIPT_INPUT_OPENER_START, newline + 1);
  }
  return undefined;
}

function findOpenerLineMatching(
  text: string,
  from: number,
  limit: number,
  tag: string | undefined,
  columnZeroOnly: boolean
): OpenerLine | undefined {
  let cursor = from;
  while (cursor < limit) {
    const opener = findOpenerLine(text, cursor, limit);
    if (!opener) return undefined;
    if (
      (tag === undefined || opener.tag === tag) &&
      (!columnZeroOnly || opener.start === opener.lineStart)
    ) {
      return opener;
    }
    cursor = opener.end + 1;
  }
  return undefined;
}

type OpenerLines = {
  /**
   * The first opener line in `[from, limit)` whose tag equals `tag` (or any
   * tag when `tag` is undefined), restricted to column-0 openers when
   * `columnZeroOnly` is true.
   */
  find(
    from: number,
    limit: number,
    tag: string | undefined,
    columnZeroOnly: boolean
  ): OpenerLine | undefined;
  /** Answer later lookups from an index built in one pass. */
  index(): void;
};

/**
 * Tag-filtered opener lookups on `text`. Follows the same lazy-indexing rule
 * as `tagLines`: direct scans stay bounded to the current block, and once a
 * patch block is recovered, later lookups use a single-pass index.
 */
function openerLines(text: string): OpenerLines {
  let all: OpenerLine[] | undefined;
  let col0: OpenerLine[] | undefined;
  let allByTag: Map<string, OpenerLine[]> | undefined;
  let col0ByTag: Map<string, OpenerLine[]> | undefined;
  const searchIndexed = (
    list: readonly OpenerLine[] | undefined,
    from: number,
    limit: number
  ): OpenerLine | undefined => {
    if (!list) return undefined;
    let low = 0;
    let high = list.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (list[middle]!.start < from) low = middle + 1;
      else high = middle;
    }
    const candidate = list[low];
    return candidate && candidate.start < limit ? candidate : undefined;
  };
  return {
    find(from, limit, tag, columnZeroOnly) {
      if (from >= limit) return undefined;
      if (!all || !col0 || !allByTag || !col0ByTag) {
        return findOpenerLineMatching(text, from, limit, tag, columnZeroOnly);
      }
      const list =
        tag === undefined
          ? columnZeroOnly
            ? col0
            : all
          : (columnZeroOnly ? col0ByTag : allByTag).get(tag);
      return searchIndexed(list, from, limit);
    },
    index() {
      if (all) return;
      all = [];
      col0 = [];
      allByTag = new Map();
      col0ByTag = new Map();
      for (
        let opener = findOpenerLine(text, 0, text.length);
        opener !== undefined;
        opener = findOpenerLine(text, opener.end + 1, text.length)
      ) {
        all.push(opener);
        const byTag = allByTag.get(opener.tag);
        if (byTag) byTag.push(opener);
        else allByTag.set(opener.tag, [opener]);
        if (opener.start === opener.lineStart) {
          col0.push(opener);
          const col0List = col0ByTag.get(opener.tag);
          if (col0List) col0List.push(opener);
          else col0ByTag.set(opener.tag, [opener]);
        }
      }
    },
  };
}

function fail(detail: string, line?: number, cause?: unknown): never {
  throw new ScriptCallError(
    detail,
    line,
    cause === undefined ? undefined : { cause }
  );
}

/**
 * Decode a call text, throwing a ScriptCallError for a text that is not one.
 *
 * A text still streaming (`partial`) is read for what its finished form
 * must contain: a directive or tag line the text ends in is not read until
 * its line break arrives, and the program ends before an opener line whose
 * tag line has not arrived, since the finished text may lift that block or
 * leave the opener as program text, and either way the body is never program.
 */
function decodeScriptCall(text: string, partial: boolean): ScriptCall {
  if (exceedsMaxBytes(text)) {
    fail('Script call text exceeds the 1 MiB limit');
  }
  const tagLineIndex = tagLines(text);
  const openerLineIndex = openerLines(text);
  const closingTagLine = (from: number, tag: string) => {
    const tagLine = tagLineIndex.find(from, tag);
    if (tagLine === -1) tagLineIndex.index();
    return partial && tagLine + tag.length === text.length ? -1 : tagLine;
  };
  const lineNumberAt = lineNumbers(text);
  const inputs = new Map<string, string>();
  const openerLineByTag = new Map<string, number>();
  let control: Record<string, unknown> | undefined;
  let recoveredPatch:
    | { lineNumber: number; tag: string; endOffset: number }
    | undefined;
  // Memoized leading-directive boundary chain used to verify that a same-tag
  // opener after `*** End Patch` is actually a later leading directive rather
  // than prose or text inside a tagged literal. Boundaries stay monotonic so
  // chained recovered blocks cost one pass together.
  let chainOrdered: number[] = [];
  let chainCursor: number | undefined;
  let chainControlAt: number | undefined;
  const chainNames = new Map<string, number>();
  const findCrossedOpener = (
    bodyStart: number,
    endOffset: number,
    tag: string | undefined,
    validPatch: () => boolean
  ): OpenerLine | undefined => {
    const col0Opener = openerLineIndex.find(bodyStart, endOffset, tag, true);
    if (col0Opener) {
      if (tag === undefined || !validPatch()) return col0Opener;
    }
    const anyOpener = openerLineIndex.find(bodyStart, endOffset, tag, false);
    if (anyOpener && !validPatch()) return anyOpener;
    return undefined;
  };
  const stepLeadingDirective = (pos: number): number | undefined => {
    if (pos > text.length) return undefined;
    const newline = text.indexOf('\n', pos);
    const lineEnd = newline === -1 ? text.length : newline;
    if (partial && newline === -1) return undefined;
    const trimmed = text.slice(pos, lineEnd).trimStart();
    if (!isScriptDirective(trimmed)) return undefined;
    const controlBody = SCRIPT_CONTROL_LINE.exec(trimmed)?.[1];
    if (controlBody !== undefined) {
      if (
        control ||
        (chainControlAt !== undefined && chainControlAt < pos) ||
        !isControlJsonObject(controlBody)
      ) {
        return undefined;
      }
      chainControlAt = pos;
      return lineEnd + 1;
    }
    const innerOpener = SCRIPT_INPUT_OPENER.exec(trimmed);
    if (!innerOpener) return undefined;
    const [, innerName = '', innerTag = ''] = innerOpener;
    const prevNameAt = chainNames.get(innerName);
    if (
      inputs.has(innerName) ||
      (prevNameAt !== undefined && prevNameAt < pos)
    ) {
      return undefined;
    }
    chainNames.set(innerName, pos);
    const bodyStart = lineEnd + 1;
    const innerTagLine = closingTagLine(bodyStart, innerTag);
    const innerIsPatch =
      patchMarkerLineEnd(text, bodyStart, APPLY_PATCH_BEGIN_MARKER) !== -1;
    const innerPatchEnd =
      innerIsPatch && (!partial || innerTagLine !== -1)
        ? findPatchEnd(
            text,
            bodyStart,
            innerTagLine === -1 ? text.length : innerTagLine
          )
        : -1;
    if (
      innerIsPatch &&
      innerPatchEnd !== -1 &&
      (innerTagLine === -1 || innerTagLine > innerPatchEnd + 1)
    ) {
      let innerPatchValid: boolean | undefined;
      const isInnerPatchValid = () => {
        innerPatchValid ??= isPatchBodyValid(
          text,
          bodyStart,
          patchEndMarkerStart(text, innerPatchEnd)
        );
        return innerPatchValid;
      };
      if (innerTagLine === -1) {
        if (partial) return undefined;
        if (
          findCrossedOpener(
            bodyStart,
            innerPatchEnd,
            undefined,
            isInnerPatchValid
          )
        ) {
          return undefined;
        }
        return innerPatchEnd + 1;
      }
      const innerAfter = openerLineIndex.find(
        innerPatchEnd + 1,
        innerTagLine,
        innerTag,
        false
      );
      if (innerAfter && isInnerPatchValid()) {
        const afterStart = skipBlankLines(text, innerPatchEnd + 1);
        if (afterStart <= text.length) {
          const afterNewline = text.indexOf('\n', afterStart);
          const afterLine = text
            .slice(afterStart, afterNewline === -1 ? text.length : afterNewline)
            .trimStart();
          if (isScriptDirective(afterLine)) return innerPatchEnd + 1;
        }
      }
    }
    if (innerTagLine === -1) return undefined;
    return innerTagLine + innerTag.length + 1;
  };
  const findReachableLeadingOpener = (
    from: number,
    limit: number,
    tag: string,
    currentName: string
  ): OpenerLine | undefined => {
    let candidate = openerLineIndex.find(from, limit, tag, false);
    if (!candidate) return undefined;
    tagLineIndex.index();
    openerLineIndex.index();
    const fromIdx = countBelow(chainOrdered, from);
    if (chainOrdered[fromIdx] !== from) {
      chainOrdered = [from];
      chainCursor = from;
      chainControlAt = undefined;
      chainNames.clear();
      chainNames.set(currentName, -1);
    }
    while (candidate) {
      const target = candidate.lineStart;
      while (chainCursor !== undefined && chainCursor < target) {
        const directiveStart = skipBlankLines(text, chainCursor);
        if (directiveStart > chainCursor) {
          chainOrdered.push(directiveStart);
          chainCursor = directiveStart;
          if (chainCursor >= target) break;
        }
        const next = stepLeadingDirective(chainCursor);
        if (next === undefined) {
          chainCursor = undefined;
          break;
        }
        chainOrdered.push(next);
        chainCursor = next;
      }
      const idx = countBelow(chainOrdered, target);
      if (chainOrdered[idx] === target) {
        const prevNameAt = chainNames.get(candidate.name);
        if (
          candidate.name !== currentName &&
          !inputs.has(candidate.name) &&
          (prevNameAt === undefined || prevNameAt >= target)
        ) {
          return candidate;
        }
        return undefined;
      }
      const resumeAt = chainOrdered[idx];
      if (resumeAt === undefined) return undefined;
      candidate = openerLineIndex.find(resumeAt, limit, tag, false);
    }
    return undefined;
  };
  let programStart = 0;
  // The directive lines are few and read one at a time; a block's body is
  // skipped with one search for its tag line, so a long body costs no more
  // than the search.
  let lineStart = 0;
  while (lineStart <= text.length) {
    const newline = text.indexOf('\n', lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    const nextLineStart = lineEnd + 1;
    const line = text.slice(lineStart, lineEnd).trimStart();
    if (line === '') {
      lineStart = nextLineStart;
      continue;
    }
    if (!isScriptDirective(line)) break;
    const lineNumber = lineNumberAt(lineStart);
    if (partial && newline === -1) {
      fail('directive line must end with a line break', lineNumber);
    }
    const controlBody = SCRIPT_CONTROL_LINE.exec(line)?.[1];
    if (controlBody !== undefined) {
      if (control) {
        fail('second control comment; a call has at most one', lineNumber);
      }
      let value: unknown;
      try {
        value = JSON.parse(controlBody);
      } catch (error) {
        if (error instanceof SyntaxError) {
          fail('control comment must be a JSON object', lineNumber, error);
        }
        throw error;
      }
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        fail('control comment must be a JSON object', lineNumber);
      }
      control = value as Record<string, unknown>;
      chainOrdered = [];
      chainCursor = undefined;
      chainControlAt = undefined;
      chainNames.clear();
      lineStart = nextLineStart;
      programStart = Math.min(lineStart, text.length);
      continue;
    }
    const opener = SCRIPT_INPUT_OPENER.exec(line);
    if (!opener) {
      fail(
        "malformed directive; expected // @script: {...} or // @input: <name> <<'TAG' with ASCII identifiers",
        lineNumber
      );
    }
    const [, name = '', tag = ''] = opener;
    if (inputs.has(name)) fail('duplicate input name', lineNumber);
    const tagLine = closingTagLine(nextLineStart, tag);
    const isPatch =
      patchMarkerLineEnd(text, nextLineStart, APPLY_PATCH_BEGIN_MARKER) !== -1;
    const patchEnd =
      isPatch && (!partial || tagLine !== -1)
        ? findPatchEnd(
            text,
            nextLineStart,
            tagLine === -1 ? text.length : tagLine
          )
        : -1;
    let patchBodyValid: boolean | undefined;
    const isCurrentPatchValid = () => {
      patchBodyValid ??=
        patchEnd !== -1 &&
        isPatchBodyValid(
          text,
          nextLineStart,
          patchEndMarkerStart(text, patchEnd)
        );
      return patchBodyValid;
    };
    // A broken patch block that omitted its closing tag may cross into another
    // input opener before `*** End Patch` (whether or not a closing tag appears
    // later), or its closing tag may actually belong to a later leading block
    // reusing `tag` after `*** End Patch`. Keep valid closed ApplyPatch blocks
    // (including unprefixed column-0 context lines inside Update hunks, mixed
    // LF/CRLF patch markers, and patches omitting `*** End Patch`) and tagged
    // literals whose post-patch lines are non-directives intact.
    let nextOpener: OpenerLine | undefined;
    if (isPatch) {
      if (tagLine === -1) {
        if (!partial) {
          const scanLimit = patchEnd === -1 ? text.length : patchEnd;
          nextOpener = findCrossedOpener(
            nextLineStart,
            scanLimit,
            undefined,
            isCurrentPatchValid
          );
        }
      } else if (patchEnd === -1) {
        const col0 = openerLineIndex.find(nextLineStart, tagLine, tag, true);
        if (col0 && !isPatchBodyValid(text, nextLineStart, tagLine)) {
          nextOpener = col0;
        }
      } else {
        const crossed = findCrossedOpener(
          nextLineStart,
          patchEnd,
          tag,
          isCurrentPatchValid
        );
        if (crossed) {
          nextOpener = crossed;
        } else if (tagLine > patchEnd + 1 && isCurrentPatchValid()) {
          nextOpener = findReachableLeadingOpener(
            patchEnd + 1,
            tagLine,
            tag,
            name
          );
        }
      }
    }
    if (tagLine === -1 || nextOpener) {
      const recoveredEnd = partial && !nextOpener ? -1 : patchEnd;
      if (
        nextOpener &&
        (recoveredEnd === -1 || recoveredEnd > nextOpener.lineStart)
      ) {
        fail(
          `input block has no closing tag line before the next opener at line ${lineNumberAt(nextOpener.start)}`,
          lineNumber
        );
      }
      if (recoveredEnd === -1) {
        fail('input block has no closing tag line', lineNumber);
      }
      tagLineIndex.index();
      openerLineIndex.index();
      recoveredPatch ??= { lineNumber, tag, endOffset: recoveredEnd };
      inputs.set(name, text.slice(nextLineStart, recoveredEnd));
      if (!openerLineByTag.has(tag)) openerLineByTag.set(tag, lineNumber);
      lineStart = recoveredEnd + 1;
      programStart = Math.min(lineStart, text.length);
      continue;
    }
    inputs.set(
      name,
      tagLine > nextLineStart ? text.slice(nextLineStart, tagLine - 1) : ''
    );
    if (!openerLineByTag.has(tag)) openerLineByTag.set(tag, lineNumber);
    lineStart = tagLine + tag.length + 1;
    programStart = Math.min(lineStart, text.length);
  }
  // A block after program lines is lifted out the same way; its lines stay
  // as empty lines so diagnostics keep the program's line numbers.
  const pieces: string[] = [];
  let interleavedInputs = false;
  let cursor = programStart;
  let searchFrom = programStart;
  let truncated = false;
  for (
    let opener = findOpenerLine(text, searchFrom, text.length);
    opener !== undefined;
    opener = findOpenerLine(text, searchFrom, text.length)
  ) {
    const bodyStart = Math.min(opener.end + 1, text.length);
    const tagLine = closingTagLine(bodyStart, opener.tag);
    // Models reuse one tag for every block, so a missing tag line would
    // otherwise be closed by a later block's and swallow the code between.
    const next = findOpenerLine(
      text,
      bodyStart,
      tagLine === -1 ? text.length : tagLine
    );
    if (next !== undefined) {
      fail(
        `input block has no closing tag line before the next opener at line ${lineNumberAt(next.start)}`,
        lineNumberAt(opener.start)
      );
    }
    if (tagLine === -1) {
      // Without its tag line the opener is left to the program, as a comment.
      if (!partial) {
        searchFrom = opener.end;
        continue;
      }
      pieces.push(text.slice(cursor, opener.lineStart));
      cursor = opener.lineStart;
      truncated = true;
      break;
    }
    const lineNumber = lineNumberAt(opener.start);
    if (inputs.has(opener.name)) {
      fail('duplicate input name', lineNumber);
    }
    inputs.set(
      opener.name,
      tagLine > bodyStart ? text.slice(bodyStart, tagLine - 1) : ''
    );
    interleavedInputs = true;
    if (!openerLineByTag.has(opener.tag)) {
      openerLineByTag.set(opener.tag, lineNumber);
    }
    const blockEnd = tagLine + opener.tag.length;
    pieces.push(
      text.slice(cursor, opener.lineStart),
      '\n'.repeat(countLineBreaks(text, opener.lineStart, blockEnd))
    );
    cursor = blockEnd;
    searchFrom = blockEnd;
  }
  if (!truncated) pieces.push(text.slice(cursor));
  const program = pieces.join('');
  if (recoveredPatch && !partial && program.trim() === '') {
    const { lineNumber, tag, endOffset } = recoveredPatch;
    const tagLineText =
      tag.length <= MAX_NAMED_TAG_LENGTH
        ? `the line ${tag}`
        : 'a line holding just its tag';
    fail(
      `input block has no closing tag line; add ${tagLineText} after its ${APPLY_PATCH_END_MARKER} line at line ${lineNumberAt(endOffset)}, then the program`,
      lineNumber
    );
  }
  // The program's lines are read once against the tags, not the program
  // once per tag.
  if (openerLineByTag.size > 0) {
    for (let start = 0, line = 1; ; line++) {
      const newline = program.indexOf('\n', start);
      const tag = program.slice(start, newline === -1 ? undefined : newline);
      if (openerLineByTag.has(tag)) {
        fail(
          `program line equals the tag of the input block opened at line ${openerLineByTag.get(tag)}; pick a tag no body line uses`,
          lineNumberAt(programStart) + line - 1
        );
      }
      if (newline === -1) break;
      start = newline + 1;
    }
  }
  return {
    script: program,
    ...(inputs.size > 0 ? { inputs: Object.fromEntries(inputs) } : {}),
    ...(control ? { control } : {}),
    ...(interleavedInputs ? { interleavedInputs: true } : {}),
  };
}

/**
 * Decode one Script call text: directives (at most one `// @script:` control
 * line and any number of `// @input: <name> <<'TAG'` heredoc blocks) in any
 * order with blank lines between them, then the program. A directive line is
 * recognized after leading whitespace, and any line that starts like one must
 * be one of the two exact forms; block bodies and tag lines are exact.
 * One exception: a leading block whose body starts with a `*** Begin Patch`
 * line and that has no tag line of its own ends at its first
 * `*** End Patch` line. That is when, in a complete call, no tag line
 * follows and no input opener crosses into the patch body, or when a valid
 * patch's closing tag line belongs to a later leading directive reusing that
 * tag after `*** End Patch`; the call fails when an opener crosses into the
 * patch before its end line.
 * An input block between program lines is read the same way when its tag
 * line follows before the next opener; an opener without one stays program
 * text, and one closed by a later opener fails.
 * A text without directives parses to itself byte for byte. A text that is
 * not a call throws a ScriptCallError naming the line.
 */
export function parseScriptCall(text: string): ScriptCall {
  return decodeScriptCall(text, false);
}

/**
 * Decode a text that may still be streaming: the call, or nothing while the
 * text has no program, whether its leading input block is still open or a
 * directive is malformed. The call's program ends before an input block
 * between program lines whose tag line has not arrived, and its inputs are
 * the blocks closed so far. Nothing is raised, as every update inside a
 * streamed block body would otherwise.
 */
export function parsePartialScriptCall(text: string): ScriptCall | undefined {
  try {
    return decodeScriptCall(text, true);
  } catch (error) {
    if (error instanceof ScriptCallError) return undefined;
    throw error;
  }
}

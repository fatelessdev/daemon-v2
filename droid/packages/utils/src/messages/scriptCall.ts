import { SCRIPT_CALL_MAX_BYTES } from './constants';
import { ScriptCallError } from './errors';

import type { ScriptCall } from './types';

// Any line that looks like a directive attempt is one, so a near miss
// (`//@input:`, `// @inputs:`, `// @Script:`) fails instead of becoming
// program text that silently carries a body the model meant as literal.
const SCRIPT_DIRECTIVE = /^\/\/\s*@(?:script|input)/i;
// The body may end in a CR, which JSON treats as whitespace.
const SCRIPT_CONTROL_LINE = /^\/\/ @script: ([\s\S]*)$/;
const SCRIPT_INPUT_OPENER =
  /^\/\/ @input: ([A-Za-z_$][\w$]*) <<'([A-Za-z_$][\w$]*)'$/;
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

/**
 * 1-based line numbers of offsets in `text`. The line breaks are found once,
 * on the first lookup, so a text with many directives is not rescanned for
 * each one.
 */
function lineNumbers(text: string): (offset: number) => number {
  let breaks: number[] | undefined;
  return (offset) => {
    breaks ??= Array.from(text.matchAll(/\n/g), (match) => match.index);
    let low = 0;
    let high = breaks.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (breaks[middle]! < offset) low = middle + 1;
      else high = middle;
    }
    return low + 1;
  };
}

/**
 * The start of the first line at or after the line starting at `from` whose
 * text is exactly `tag`, or -1. Lines are the pieces between newlines.
 */
function findTagLine(text: string, from: number, tag: string): number {
  const isLine = (start: number) => {
    const end = start + tag.length;
    return (
      text.startsWith(tag, start) && (end === text.length || text[end] === '\n')
    );
  };
  if (from <= text.length && isLine(from)) return from;
  const needle = `\n${tag}`;
  for (
    let index = text.indexOf(needle, from);
    index !== -1;
    index = text.indexOf(needle, index + 1)
  ) {
    if (isLine(index + 1)) return index + 1;
  }
  return -1;
}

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
  const closingTagLine = (from: number, tag: string) => {
    const tagLine = findTagLine(text, from, tag);
    return partial && tagLine + tag.length === text.length ? -1 : tagLine;
  };
  const lineNumberAt = lineNumbers(text);
  const inputs = new Map<string, string>();
  const openerLineByTag = new Map<string, number>();
  let control: Record<string, unknown> | undefined;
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
    if (tagLine === -1) {
      fail('input block has no closing tag line', lineNumber);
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

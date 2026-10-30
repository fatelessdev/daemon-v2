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

function parseControl(line: number, body: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch (error) {
    throw new ScriptCallError('control comment must be a JSON object', line, {
      cause: error,
    });
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ScriptCallError('control comment must be a JSON object', line);
  }
  return value as Record<string, unknown>;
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
 * A text without directives parses to itself byte for byte.
 */
export function parseScriptCall(text: string): ScriptCall {
  if (new TextEncoder().encode(text).byteLength > SCRIPT_CALL_MAX_BYTES) {
    throw new ScriptCallError('Script call text exceeds the 1 MiB limit');
  }
  const lines = text.split('\n');
  const inputs = new Map<string, string>();
  const openerLineByTag = new Map<string, number>();
  let control: Record<string, unknown> | undefined;
  let programStart = 0;
  let index = 0;
  while (index < lines.length) {
    const line = (lines[index] ?? '').trimStart();
    if (line === '') {
      index++;
      continue;
    }
    if (!SCRIPT_DIRECTIVE.test(line)) break;
    const lineNumber = index + 1;
    const controlBody = SCRIPT_CONTROL_LINE.exec(line)?.[1];
    if (controlBody !== undefined) {
      if (control) {
        throw new ScriptCallError(
          'second control comment; a call has at most one',
          lineNumber
        );
      }
      control = parseControl(lineNumber, controlBody);
      index++;
      programStart = index;
      continue;
    }
    const opener = SCRIPT_INPUT_OPENER.exec(line);
    if (!opener) {
      throw new ScriptCallError(
        "malformed directive; expected // @script: {...} or // @input: <name> <<'TAG' with ASCII identifiers",
        lineNumber
      );
    }
    const [, name = '', tag = ''] = opener;
    if (inputs.has(name)) {
      throw new ScriptCallError('duplicate input name', lineNumber);
    }
    let end = index + 1;
    while (end < lines.length && lines[end] !== tag) end++;
    if (end === lines.length) {
      throw new ScriptCallError(
        'input block has no closing tag line',
        lineNumber
      );
    }
    inputs.set(name, lines.slice(index + 1, end).join('\n'));
    if (!openerLineByTag.has(tag)) openerLineByTag.set(tag, lineNumber);
    index = end + 1;
    programStart = index;
  }
  const program = lines.slice(programStart);
  let interleavedInputs = false;
  // A block after program lines is lifted out the same way; its lines stay
  // as empty lines so diagnostics keep the program's line numbers.
  for (let line = 0; line < program.length; line++) {
    const opener = SCRIPT_INPUT_OPENER.exec((program[line] ?? '').trimStart());
    if (!opener) continue;
    const lineNumber = programStart + line + 1;
    const [, name = '', tag = ''] = opener;
    let end = line + 1;
    while (
      end < program.length &&
      program[end] !== tag &&
      !SCRIPT_INPUT_OPENER.test((program[end] ?? '').trimStart())
    ) {
      end++;
    }
    // Without its tag line the opener is left to the program, as a comment.
    if (end === program.length) continue;
    // Models reuse one tag for every block, so a missing tag line would
    // otherwise be closed by a later block's and swallow the code between.
    if (program[end] !== tag) {
      throw new ScriptCallError(
        `input block has no closing tag line before the next opener at line ${programStart + end + 1}`,
        lineNumber
      );
    }
    if (inputs.has(name)) {
      throw new ScriptCallError('duplicate input name', lineNumber);
    }
    inputs.set(name, program.slice(line + 1, end).join('\n'));
    interleavedInputs = true;
    if (!openerLineByTag.has(tag)) openerLineByTag.set(tag, lineNumber);
    program.fill('', line, end + 1);
    line = end;
  }
  for (let line = 0; line < program.length; line++) {
    const opened = openerLineByTag.get(program[line] ?? '');
    if (opened !== undefined) {
      throw new ScriptCallError(
        `program line equals the tag of the input block opened at line ${opened}; pick a tag no body line uses`,
        programStart + line + 1
      );
    }
  }
  return {
    script: program.join('\n'),
    ...(inputs.size > 0 ? { inputs: Object.fromEntries(inputs) } : {}),
    ...(control ? { control } : {}),
    ...(interleavedInputs ? { interleavedInputs: true } : {}),
  };
}

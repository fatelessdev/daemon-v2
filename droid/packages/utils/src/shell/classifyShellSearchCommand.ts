/**
 * Classify a shell command as one or more equivalent Grep/Glob/LS tool calls
 * so surfaces can render `rg`/`grep`/`ls`/`find` Execute invocations as
 * exploration rows.
 *
 * Modeled on Codex's `parse_command`: the command is unwrapped (`bash -lc`),
 * split on the safe connectors `&&`/`||`/`;`/`|`, and each stage is classified.
 * Formatting filters that only read piped input (`head`, `tail`, `wc`, `sort`,
 * ...) and static labels (`echo`) are dropped so `rg foo | head` still reads as
 * a single Grep search; a leading `cd dir` is folded into the paths of later
 * ops. Consecutive duplicate ops are de-duplicated.
 *
 * Deliberately strict for safety: unlike Codex (which drops `sed`/`awk`/`xargs`
 * as formatting even when they mutate), any stage that is neither a recognized
 * search/list op nor a known-safe filter -- including redirects, subshells,
 * substitution, and potentially-mutating helpers -- collapses the ENTIRE
 * command to `null`, so a misparse can never mislabel a destructive Execute
 * call as a benign search and callers fall back to normal Execute rendering.
 */

import {
  NO_MATCHES_FOUND,
  NO_MATCHING_FILES_FOUND,
  TOOL_LLM_ID_GLOB,
  TOOL_LLM_ID_GREP,
  TOOL_LLM_ID_LS,
} from '@factory/droid-sdk-core/protocol/tools';

import {
  findUnquotedIndex,
  tokenizeRespectingQuotes,
} from './commandExtraction';
import { stripShellWrapper } from './commandParsing';
import { ShellSearchDialect } from './enums';
import {
  dequoteShellWord,
  wordHasUnprovenSpelling,
} from './normalizeExecutableToken';
import { splitCommands } from './splitCommands';

type ClassifiedSearchToolName =
  | typeof TOOL_LLM_ID_GREP
  | typeof TOOL_LLM_ID_GLOB
  | typeof TOOL_LLM_ID_LS;

interface ClassifiedShellSearch {
  toolName: ClassifiedSearchToolName;
  input: Record<string, unknown>;
  treatsExitCodeOneAsNoMatches?: boolean;
}

// Execute appends "[Process exited with code N]" to every result and prefixes
// failed commands with "Command failed (exit code: N)"; both are stripped when
// mapping a search command onto the dedicated tool renderers. The suffix
// starts at the literal marker: a leading `\n*` backtracks quadratically over
// a long run of blank lines that the marker does not follow, and
// stripExecuteExitSuffix trims the newlines before it anyway.
const PROCESS_EXIT_SUFFIX = /\[Process exited with code (\d+)\]\s*$/i;
const COMMAND_FAILED_LINE = /^Command failed \(exit code: \d+\)\s*/i;

export function getExecuteExitCode(text: string): number | null {
  const match = text.match(PROCESS_EXIT_SUFFIX);
  return match ? Number(match[1]) : null;
}

/** The output after the "Command failed (exit code: N)" line a failed command's result opens with. */
export function stripExecuteFailedLine(text: string): string {
  return text.replace(COMMAND_FAILED_LINE, '');
}

/**
 * The output without the exit marker Execute appended at its end, whatever
 * the code, and without trailing whitespace even when there is no marker. To
 * hide only a successful command's marker, check `getExecuteExitCode()` first.
 */
export function stripExecuteExitSuffix(text: string): string {
  return text.replace(PROCESS_EXIT_SUFFIX, '').trimEnd();
}

// Long flags that consume the following token as their value.
const GREP_VALUE_LONG = new Set([
  '--glob',
  '--iglob',
  '--type',
  '--type-not',
  '--after-context',
  '--before-context',
  '--context',
  '--max-count',
  '--regexp',
  '--max-columns',
  '--max-depth',
  '--include',
  '--exclude',
]);

// Long flags that are standalone booleans (no value).
const GREP_BOOL_LONG = new Set([
  '--files',
  '--ignore-case',
  '--smart-case',
  '--case-sensitive',
  '--word-regexp',
  '--invert-match',
  '--line-number',
  '--no-line-number',
  '--files-with-matches',
  '--files-without-match',
  '--count',
  '--count-matches',
  '--fixed-strings',
  '--with-filename',
  '--no-filename',
  '--only-matching',
  '--hidden',
  '--no-ignore',
  '--no-ignore-vcs',
  '--no-heading',
  '--heading',
  '--pretty',
  '--vimgrep',
  '--null',
  '--follow',
  '--pcre2',
  '--search-zip',
  '--text',
  '--multiline',
  '--multiline-dotall',
  '--recursive',
  '--no-messages',
  '--column',
  '--crlf',
]);

// Short flags that consume a value (either attached, e.g. `-C3`, or the next
// token, e.g. `-C 3`).
const GREP_VALUE_SHORT = new Set(['g', 't', 'A', 'B', 'C', 'm', 'e', 'M', 'd']);

// Short flags that are standalone booleans and safe to cluster (e.g. `-rin`).
const GREP_BOOL_SHORT = new Set([
  'i',
  's',
  'S',
  'w',
  'v',
  'n',
  'N',
  'l',
  'L',
  'c',
  'F',
  'H',
  'h',
  'o',
  'a',
  'p',
  'u',
  'z',
  'P',
  'x',
  'U',
  '0',
  'r',
  'R',
]);

interface ParsedFlags {
  values: Map<string, string[]>;
  bools: Set<string>;
  positionals: string[];
}

/**
 * Reject commands that are anything more than a single bare invocation. Shell
 * control operators, redirects, subshells, command substitution, process
 * substitution, globs the shell would expand into the arg list, and multiline
 * commands all disqualify a command from safe classification.
 */
function isSingleBareCommand(segment: string): boolean {
  if (segment.includes('\n')) return false;

  let inSingleQuotes = false;
  let inDoubleQuotes = false;

  for (let i = 0; i < segment.length; i++) {
    const char = segment.charAt(i);

    if (char === '\\' && !inSingleQuotes && i + 1 < segment.length) {
      i++;
      continue;
    }
    if (char === "'" && !inDoubleQuotes) {
      inSingleQuotes = !inSingleQuotes;
      continue;
    }
    if (char === '"' && !inSingleQuotes) {
      inDoubleQuotes = !inDoubleQuotes;
      continue;
    }
    if (inSingleQuotes) continue;

    if (char === '`') return false;
    if (
      char === '$' &&
      (segment[i + 1] === '(' ||
        segment[i + 1] === '{' ||
        segment[i + 1] === '[')
    ) {
      return false;
    }
    if (!inDoubleQuotes && /[<>|;&]/.test(char)) return false;
  }

  return !inSingleQuotes && !inDoubleQuotes;
}

function hasUnquotedBackgroundOperator(command: string): boolean {
  let index = findUnquotedIndex(command, 0, (char) => char === '&');
  while (index !== -1) {
    let runEnd = index + 1;
    while (command[runEnd] === '&') runEnd++;
    if (runEnd - index !== 2) return true;
    index = findUnquotedIndex(command, runEnd, (char) => char === '&');
  }

  return false;
}

/**
 * Remove output redirects that only discard output. Any other redirect remains
 * disqualifying so the command cannot be mislabeled as read-only exploration.
 */
function stripDevNullRedirects(segment: string): string | null {
  const ranges: Array<{ start: number; end: number }> = [];
  let from = 0;

  while (from < segment.length) {
    const operatorIndex = findUnquotedIndex(
      segment,
      from,
      (char) => char === '>' || char === '<'
    );
    if (operatorIndex === -1) break;
    if (segment[operatorIndex] === '<' || segment[operatorIndex + 1] === '>')
      return null;

    let start = operatorIndex;
    while (start > 0 && /\d/.test(segment.charAt(start - 1))) start--;
    if (start > 0 && !/\s/.test(segment.charAt(start - 1))) return null;

    let targetStart = operatorIndex + 1;
    while (/\s/.test(segment[targetStart] ?? '')) targetStart++;
    const target = '/dev/null';
    if (!segment.startsWith(target, targetStart)) return null;

    const end = targetStart + target.length;
    if (end < segment.length && !/\s/.test(segment.charAt(end))) return null;
    ranges.push({ start, end });
    from = end;
  }

  let stripped = segment;
  for (const { start, end } of ranges.reverse()) {
    stripped = `${stripped.slice(0, start)}${stripped.slice(end)}`;
  }
  return stripped.trim();
}

function parseFlags(
  args: string[],
  valueLong: Set<string>,
  boolLong: Set<string>,
  valueShort: Set<string>,
  boolShort: Set<string>
): ParsedFlags | null {
  const values = new Map<string, string[]>();
  const bools = new Set<string>();
  const positionals: string[] = [];

  const addValue = (key: string, value: string): void => {
    const existing = values.get(key);
    if (existing) existing.push(value);
    else values.set(key, [value]);
  };

  for (let i = 0; i < args.length; i++) {
    const argument = args[i];
    if (argument === undefined) return null;
    const raw = dequoteShellWord(argument);

    if (raw === '--') {
      for (const positional of args.slice(i + 1)) {
        positionals.push(dequoteShellWord(positional));
      }
      break;
    }

    if (raw.startsWith('--')) {
      const eq = raw.indexOf('=');
      if (eq !== -1) {
        const key = raw.slice(0, eq);
        if (!valueLong.has(key) && !boolLong.has(key)) return null;
        if (valueLong.has(key)) addValue(key, raw.slice(eq + 1));
        else bools.add(key);
        continue;
      }
      if (boolLong.has(raw)) {
        bools.add(raw);
        continue;
      }
      if (valueLong.has(raw)) {
        const value = args[++i];
        if (value === undefined) return null;
        addValue(raw, dequoteShellWord(value));
        continue;
      }
      return null;
    }

    if (raw.startsWith('-') && raw.length > 1) {
      let consumedValue = false;
      for (let c = 1; c < raw.length; c++) {
        const ch = raw.charAt(c);
        if (boolShort.has(ch)) {
          bools.add(`-${ch}`);
          continue;
        }
        if (valueShort.has(ch)) {
          const attached = raw.slice(c + 1);
          if (attached) {
            addValue(`-${ch}`, attached);
          } else {
            const value = args[++i];
            if (value === undefined) return null;
            addValue(`-${ch}`, dequoteShellWord(value));
          }
          consumedValue = true;
          break;
        }
        return null;
      }
      if (consumedValue) continue;
      continue;
    }

    positionals.push(raw);
  }

  return { values, bools, positionals };
}

function firstValue(flags: ParsedFlags, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const vals = flags.values.get(key);
    if (vals && vals.length > 0) return vals[0];
  }
  return undefined;
}

function allValues(flags: ParsedFlags, ...keys: string[]): string[] {
  const out: string[] = [];
  for (const key of keys) {
    const vals = flags.values.get(key);
    if (vals) out.push(...vals);
  }
  return out;
}

function hasBool(flags: ParsedFlags, ...keys: string[]): boolean {
  return keys.some((key) => flags.bools.has(key));
}

function toNumber(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/** The paths a grep-like search reads: every positional after the pattern. */
function grepSearchRoots(flags: ParsedFlags): string[] {
  return hasBool(flags, '--files') ||
    allValues(flags, '-e', '--regexp').length > 0
    ? flags.positionals
    : flags.positionals.slice(1);
}

function classifyGrepLike(args: string[]): ClassifiedShellSearch | null {
  const flags = parseFlags(
    args,
    GREP_VALUE_LONG,
    GREP_BOOL_LONG,
    GREP_VALUE_SHORT,
    GREP_BOOL_SHORT
  );
  if (!flags) return null;

  const globs = allValues(flags, '-g', '--glob', '--iglob', '--include');

  // `rg --files` (optionally with globs) lists files rather than matching
  // content, which maps to Glob. Without globs it lists every non-ignored file.
  if (hasBool(flags, '--files')) {
    const input: Record<string, unknown> = {
      patterns: globs.length > 0 ? globs : ['**/*'],
    };
    if (flags.positionals.length > 0) input.folder = flags.positionals[0];
    return {
      toolName: TOOL_LLM_ID_GLOB,
      input,
      treatsExitCodeOneAsNoMatches: true,
    };
  }

  const explicitPatterns = allValues(flags, '-e', '--regexp');
  const pattern = explicitPatterns[0] ?? flags.positionals[0];
  if (!pattern) return null;

  const pathPositionals = grepSearchRoots(flags);

  const input: Record<string, unknown> = { pattern };
  // Grep's display contract has one optional path. Omit it rather than
  // fabricating a nonexistent path when rg searches multiple roots.
  if (pathPositionals.length === 1) input.path = pathPositionals[0];
  if (globs.length > 0) input.glob_pattern = globs[0];
  if (hasBool(flags, '-i', '--ignore-case')) input.case_insensitive = true;

  const after = toNumber(firstValue(flags, '-A', '--after-context'));
  const before = toNumber(firstValue(flags, '-B', '--before-context'));
  const context = toNumber(firstValue(flags, '-C', '--context'));
  if (context !== undefined) input.context = context;
  if (after !== undefined) input.context_after = after;
  if (before !== undefined) input.context_before = before;

  return {
    toolName: TOOL_LLM_ID_GREP,
    input,
    treatsExitCodeOneAsNoMatches: true,
  };
}

const LS_VALUE_SHORT = new Set(['I', 'w', 'T']);
const LS_BOOL_SHORT = new Set([
  'a',
  'A',
  'l',
  'h',
  'R',
  't',
  'S',
  'r',
  'd',
  'F',
  'G',
  'g',
  'o',
  'i',
  'n',
  'p',
  'q',
  's',
  'u',
  'c',
  'f',
  'k',
  'm',
  'x',
  '1',
  'C',
  'L',
  'H',
  'b',
  'B',
  'U',
  'v',
]);
const LS_VALUE_LONG = new Set([
  '--ignore',
  '--block-size',
  '--sort',
  '--time',
  '--format',
  '--time-style',
]);
const LS_BOOL_LONG = new Set([
  '--all',
  '--almost-all',
  '--human-readable',
  '--recursive',
  '--reverse',
  '--color',
  '--group-directories-first',
  '--classify',
  '--directory',
  '--numeric-uid-gid',
  '--size',
  '--inode',
]);

function classifyLs(args: string[]): ClassifiedShellSearch | null {
  const flags = parseFlags(
    args,
    LS_VALUE_LONG,
    LS_BOOL_LONG,
    LS_VALUE_SHORT,
    LS_BOOL_SHORT
  );
  if (!flags) return null;

  const input: Record<string, unknown> = {};
  if (flags.positionals.length > 0) input.directory_path = flags.positionals[0];
  const ignore = allValues(flags, '-I', '--ignore');
  if (ignore.length > 0) input.ignorePatterns = ignore;
  return { toolName: TOOL_LLM_ID_LS, input };
}

const FIND_NAME_PRIMARIES = new Set([
  '-name',
  '-iname',
  '-path',
  '-ipath',
  '-wholename',
]);
const FIND_VALUE_PRIMARIES = new Set([
  '-name',
  '-iname',
  '-path',
  '-ipath',
  '-wholename',
  '-type',
  '-maxdepth',
  '-mindepth',
  '-regex',
  '-iregex',
]);
const FIND_BOOL_PRIMARIES = new Set(['-print']);
// Primaries that indicate side effects or boolean logic we will not attempt to
// represent as a simple Glob; their presence disqualifies classification.
const FIND_DISQUALIFYING = new Set([
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-delete',
  '-print0',
  '-fprint',
  '-o',
  '-a',
  '-and',
  '-or',
  '-not',
  '!',
  '(',
  ')',
  '-newer',
  '-prune',
]);

function classifyFind(args: string[]): ClassifiedShellSearch | null {
  const folders: string[] = [];
  const patterns: string[] = [];
  let seenPrimary = false;

  for (let i = 0; i < args.length; i++) {
    const argument = args[i];
    if (argument === undefined) return null;
    const raw = dequoteShellWord(argument);

    if (FIND_DISQUALIFYING.has(raw)) return null;

    if (raw.startsWith('-') || raw === '!' || raw === '(' || raw === ')') {
      seenPrimary = true;
      if (FIND_VALUE_PRIMARIES.has(raw)) {
        const argumentValue = args[++i];
        if (argumentValue === undefined) return null;
        const value = dequoteShellWord(argumentValue);
        if (FIND_NAME_PRIMARIES.has(raw)) patterns.push(value);
        continue;
      }
      if (FIND_BOOL_PRIMARIES.has(raw)) continue;
      return null;
    }

    if (seenPrimary) return null;
    folders.push(raw);
  }

  if (patterns.length === 0) return null;

  const input: Record<string, unknown> = { patterns };
  if (folders.length > 0) input.folder = folders[0];
  return { toolName: TOOL_LLM_ID_GLOB, input };
}

function hasUnquotedShellGlob(word: string): boolean {
  return (
    findUnquotedIndex(
      word,
      0,
      (char) => char === '*' || char === '?' || char === '['
    ) !== -1
  );
}

function isSafePrintfGlob(word: string): boolean {
  return (
    hasUnquotedShellGlob(word) &&
    !word.startsWith('~') &&
    !/['"\\$`{}()]/.test(word)
  );
}

function isStaticPrintfLiteral(word: string): boolean {
  return !wordHasUnprovenSpelling(word);
}

function isSafeSearchArgument(word: string, bin: string): boolean {
  if (!wordHasUnprovenSpelling(word)) return true;
  if (!isSafePrintfGlob(word)) return false;

  // A bare glob can expand to flags such as rg's --pre or find's -delete.
  // ls has no mutating flags; printf uses the fixed format checked below.
  if (bin === 'ls' || bin === 'printf') return true;
  const slash = word.indexOf('/');
  return (
    slash !== -1 &&
    !word.startsWith('-') &&
    !hasUnquotedShellGlob(word.slice(0, slash))
  );
}

function classifyPrintf(args: string[]): ClassifiedShellSearch | 'drop' | null {
  if (args.length === 0) return 'drop';

  const [formatArgument] = args;
  if (formatArgument === undefined) return null;
  const format = dequoteShellWord(formatArgument);
  if (format !== '%s\\n') return null;

  const patternArgs = args.slice(1);
  if (patternArgs.length === 0) return 'drop';
  if (patternArgs.every(isStaticPrintfLiteral)) return 'drop';
  if (!patternArgs.every(isSafePrintfGlob)) return null;

  return {
    toolName: TOOL_LLM_ID_GLOB,
    input: { patterns: patternArgs.map(dequoteShellWord) },
  };
}

function isSafeSedPrintScript(script: string): boolean {
  return /^(?:\d+|\$)(?:,(?:\d+|\$))?p$/.test(script);
}

const SED_VALUE_LONG = new Set(['--expression']);
const SED_BOOL_LONG = new Set(['--quiet', '--silent']);
const SED_VALUE_SHORT = new Set(['e']);
const SED_BOOL_SHORT = new Set(['n']);

function classifySed(args: string[]): 'drop' | null {
  const flags = parseFlags(
    args,
    SED_VALUE_LONG,
    SED_BOOL_LONG,
    SED_VALUE_SHORT,
    SED_BOOL_SHORT
  );
  if (!flags) return null;

  const explicitScripts = allValues(flags, '-e', '--expression');
  if (explicitScripts.length > 1) return null;
  const script = explicitScripts[0] ?? flags.positionals[0];
  const expectedPositionals = explicitScripts.length === 0 ? 1 : 0;
  if (flags.positionals.length !== expectedPositionals) return null;
  return script && isSafeSedPrintScript(script) ? 'drop' : null;
}

function classifySort(args: string[]): 'drop' | null {
  return args.length === 0 ? 'drop' : null;
}

function classifyUniq(args: string[]): 'drop' | null {
  return args.length === 0 ? 'drop' : null;
}

interface FilterFlagSpec {
  valueLong?: string[];
  boolLong?: string[];
  valueShort?: string[];
  boolShort?: string[];
  /** `head -20` / `tail -20` line-count shorthand. */
  allowsNumericShorthand?: boolean;
  /** Positionals are operands (e.g. `tr` sets), never files. */
  allowsOperands?: boolean;
}

const HEAD_TAIL_FILTER_SPEC: FilterFlagSpec = {
  valueLong: ['--lines', '--bytes'],
  boolLong: ['--quiet', '--silent', '--verbose', '--zero-terminated'],
  valueShort: ['n', 'c'],
  boolShort: ['q', 'v', 'z'],
  allowsNumericShorthand: true,
};

// Known-safe formatting filters that are dropped from the op list when they
// only transform piped input, biasing toward the primary search command
// (e.g. `rg foo | head` -> a single Grep). Their flags are allowlisted and any
// file operand disqualifies the stage: a dropped stage still runs, so one that
// reads a file (`ls && cat secrets`) or a device would otherwise be hidden
// behind the search label and inherit its auto-approval. Anything not listed
// here and not a recognized search/list bin collapses the whole command (see
// `classifySegment`), which is why potentially-mutating helpers like `sed`,
// `awk`, and `xargs` are deliberately absent.
const STDIN_FILTER_SPECS = new Map<string, FilterFlagSpec>([
  ['head', HEAD_TAIL_FILTER_SPEC],
  ['tail', HEAD_TAIL_FILTER_SPEC],
  [
    'wc',
    {
      boolLong: [
        '--lines',
        '--words',
        '--bytes',
        '--chars',
        '--max-line-length',
      ],
      boolShort: ['l', 'w', 'c', 'm', 'L'],
    },
  ],
  [
    'cut',
    {
      valueLong: [
        '--delimiter',
        '--fields',
        '--characters',
        '--bytes',
        '--output-delimiter',
      ],
      boolLong: ['--only-delimited', '--complement', '--zero-terminated'],
      valueShort: ['d', 'f', 'c', 'b'],
      boolShort: ['s', 'n', 'z'],
    },
  ],
  [
    'tr',
    {
      boolLong: ['--delete', '--squeeze-repeats', '--complement'],
      boolShort: ['d', 's', 'c', 'C'],
      allowsOperands: true,
    },
  ],
  [
    'column',
    {
      valueLong: ['--separator', '--output-separator', '--output-width'],
      boolLong: ['--table', '--fillrows'],
      valueShort: ['s', 'o', 'c'],
      boolShort: ['t', 'x', 'n'],
    },
  ],
  [
    'nl',
    {
      valueShort: ['b', 'w', 's', 'n', 'v', 'i'],
    },
  ],
  [
    'tac',
    {
      valueLong: ['--separator'],
      boolLong: ['--before', '--regex'],
      valueShort: ['s'],
      boolShort: ['b', 'r'],
    },
  ],
  ['rev', {}],
  [
    'cat',
    {
      boolLong: [
        '--number',
        '--number-nonblank',
        '--squeeze-blank',
        '--show-all',
        '--show-ends',
        '--show-tabs',
        '--show-nonprinting',
      ],
      boolShort: ['n', 'b', 's', 'A', 'E', 'T', 'v', 'e', 't', 'u'],
    },
  ],
]);

// Stages that produce fixed output without reading anything.
const DROPPABLE_OUTPUT_BINS = new Set(['echo', 'true']);

function classifyStdinFilter(
  args: string[],
  spec: FilterFlagSpec
): 'drop' | null {
  const flagArgs = spec.allowsNumericShorthand
    ? args.filter((arg) => !/^-\d+$/.test(dequoteShellWord(arg)))
    : args;
  const flags = parseFlags(
    flagArgs,
    new Set(spec.valueLong),
    new Set(spec.boolLong),
    new Set(spec.valueShort),
    new Set(spec.boolShort)
  );
  if (!flags) return null;
  return spec.allowsOperands || flags.positionals.length === 0 ? 'drop' : null;
}

interface ChangeDirectory {
  changeDirectory: string;
}

function classifyCd(args: string[]): ChangeDirectory | null {
  if (args.length !== 1) return null;
  const [directoryArgument] = args;
  if (directoryArgument === undefined) return null;
  const directory = dequoteShellWord(directoryArgument);
  if (!directory || directory.startsWith('-')) return null;
  return { changeDirectory: directory };
}

function isDevicePath(word: string): boolean {
  return /^\/dev(?:\/|$)/.test(dequoteShellWord(word));
}

type SegmentClassification =
  | ClassifiedShellSearch
  | ChangeDirectory
  | 'drop'
  | null;

const SHELL_SEARCH_CLASSIFIERS = new Map<
  string,
  (args: string[]) => SegmentClassification
>([
  ['rg', classifyGrepLike],
  ['grep', classifyGrepLike],
  ['egrep', classifyGrepLike],
  ['fgrep', classifyGrepLike],
  ['ls', classifyLs],
  ['find', classifyFind],
  ['printf', classifyPrintf],
]);
const SHELL_GLOB_LOOP_COMMAND = 'for';
const CLASSIFIABLE_STAGE_BINS = [
  ...SHELL_SEARCH_CLASSIFIERS.keys(),
  ...STDIN_FILTER_SPECS.keys(),
  ...DROPPABLE_OUTPUT_BINS,
  'cd',
  'sed',
  'sort',
  'uniq',
];

/**
 * Whether a partially streamed stage already contains a redirect the
 * classifier will reject (`> file`, `>>`, `<`, heredocs). Only a discard to
 * `/dev/null`, possibly still being typed, can survive.
 */
function hasDisqualifyingRedirectPrefix(segment: string): boolean {
  let from = 0;
  while (from < segment.length) {
    const index = findUnquotedIndex(
      segment,
      from,
      (char) => char === '>' || char === '<'
    );
    if (index === -1) return false;
    if (segment[index] === '<' || segment[index + 1] === '>') return true;

    let targetStart = index + 1;
    while (/\s/.test(segment[targetStart] ?? '')) targetStart++;
    const target = segment.slice(targetStart).match(/^\S*/)?.[0] ?? '';
    const targetEnd = targetStart + target.length;
    const isComplete = targetEnd < segment.length;
    if (isComplete ? target !== '/dev/null' : !'/dev/null'.startsWith(target)) {
      return true;
    }
    from = targetEnd;
  }
  return false;
}

/**
 * Classify one pipeline/chain stage:
 * - a recognized `rg`/`grep`/`ls`/`find` op the classifier can fully parse,
 * - a `cd` whose directory is folded into the paths of later ops,
 * - `'drop'` for a known-safe filter/label stage to omit from the op list,
 * - `null` for anything unrecognized or unsafe, which collapses the whole
 *   command so callers fall back to normal Execute rendering.
 */
function classifySegment(segment: string): SegmentClassification {
  // Discard-only redirects do not change the search semantics. Other
  // redirects, subshells, substitution, backticks, and multiline stages do.
  const bareSegment = stripDevNullRedirects(segment);
  if (bareSegment === null || !isSingleBareCommand(bareSegment)) return null;

  const words = tokenizeRespectingQuotes(bareSegment);
  if (words.length === 0) return 'drop';

  // Only a bare executable is allowed: no env assignments, path prefixes, or
  // wrapper prefixes (sudo/env/...) before the command word.
  let bin = words[0];
  if (bin === undefined) return null;
  if (bin.includes('/') || wordHasUnprovenSpelling(bin)) return null;
  bin = dequoteShellWord(bin);

  const args = words.slice(1);
  if (!args.every((word) => isSafeSearchArgument(word, bin))) return null;
  // Device reads (/dev/urandom, /dev/tty) can block or run unbounded.
  if (args.some(isDevicePath)) return null;

  const classifySearch = SHELL_SEARCH_CLASSIFIERS.get(bin);
  if (classifySearch) return classifySearch(args);

  const filterSpec = STDIN_FILTER_SPECS.get(bin);
  if (filterSpec) return classifyStdinFilter(args, filterSpec);

  switch (bin) {
    case 'cd':
      return classifyCd(args);
    case 'sed':
      return classifySed(args);
    case 'sort':
      return classifySort(args);
    case 'uniq':
      return classifyUniq(args);
    default:
      return DROPPABLE_OUTPUT_BINS.has(bin) ? 'drop' : null;
  }
}

const SEARCH_OP_PATH_KEYS: Record<ClassifiedSearchToolName, string> = {
  [TOOL_LLM_ID_GREP]: 'path',
  [TOOL_LLM_ID_GLOB]: 'folder',
  [TOOL_LLM_ID_LS]: 'directory_path',
};

function resolveAgainstDirectory(directory: string, path: unknown): string {
  if (typeof path !== 'string' || path === '' || path === '.') return directory;
  if (path.startsWith('/')) return path;
  return `${directory.replace(/\/+$/, '')}/${path.replace(/^\.\//, '')}`;
}

function applyWorkingDirectory(
  op: ClassifiedShellSearch,
  directory: string | undefined
): ClassifiedShellSearch {
  if (directory === undefined) return op;
  const key = SEARCH_OP_PATH_KEYS[op.toolName];
  return {
    ...op,
    input: {
      ...op.input,
      [key]: resolveAgainstDirectory(directory, op.input[key]),
    },
  };
}

function classifySafeGlobLoop(
  command: string
): ClassifiedShellSearch | null | undefined {
  if (!command.startsWith(`${SHELL_GLOB_LOOP_COMMAND} `)) return undefined;

  const match = command.match(
    /^for\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([^\s;]+)\s*;\s*do\s+([\s\S]+?)\s*;\s*done(?:\s*\|\s*([\s\S]+))?$/
  );
  if (!match) return null;

  const [, variable, pattern, rawBody, filter] = match;
  if (variable === undefined || pattern === undefined || rawBody === undefined)
    return null;
  // Loop assignments can change shell dispatch before the body runs. Restrict
  // them to ordinary lowercase locals, not PATH or other shell environment
  // variables that could change how `basename` is resolved.
  if (!/^[a-z][a-z0-9_]*$/.test(variable)) return null;
  if (!isSafePrintfGlob(pattern)) return null;

  const variableReference = `"$${variable}"`;
  const body = rawBody.replace(/\s+/g, ' ').trim();
  const allowedBodies = new Set([
    `printf '%s\\n' ${variableReference}`,
    `echo ${variableReference}`,
    `printf '%s\\n' "$(basename ${variableReference})"`,
    `echo "$(basename ${variableReference})"`,
  ]);
  if (!allowedBodies.has(body)) return null;
  if (
    filter !== undefined &&
    !splitCommands(filter).every(
      (segment) => classifySegment(segment) === 'drop'
    )
  ) {
    return null;
  }

  return { toolName: TOOL_LLM_ID_GLOB, input: { patterns: [pattern] } };
}

// Quote characters PowerShell honors that POSIX shells treat as plain text.
const TYPOGRAPHIC_QUOTES = /[\u2018\u2019\u201A\u201B\u201C\u201D\u201E]/;

/**
 * Surfaces that cannot tell which shell ran a command (e.g. desktop viewing a
 * remote session) parse it as POSIX. Reject spellings that POSIX and
 * PowerShell split differently: PowerShell has no `\` escape, so `rg foo \;
 * rm x` is one POSIX command but two PowerShell statements, and it ends
 * strings at typographic quotes. A Windows command can then never display as
 * a search while hiding another statement.
 */
function hasDialectDivergentQuoting(command: string): boolean {
  if (TYPOGRAPHIC_QUOTES.test(command)) return true;

  let inSingleQuotes = false;
  let inDoubleQuotes = false;
  for (let i = 0; i < command.length; i++) {
    const char = command.charAt(i);
    if (inSingleQuotes) {
      if (char === "'") inSingleQuotes = false;
      continue;
    }
    if (char === '\\') {
      if (!inDoubleQuotes) return true;
      const next = command[i + 1];
      if (next === '"' || next === '$' || next === '`') return true;
      i++;
      continue;
    }
    if (char === "'" && !inDoubleQuotes) inSingleQuotes = true;
    else if (char === '"') inDoubleQuotes = !inDoubleQuotes;
  }
  return false;
}

// Characters PowerShell interprets outside single-quoted strings: escapes,
// variables/subexpressions, splatting, grouping/evaluation, script blocks,
// statement separators, redirection, array construction, comments, type
// literals, and line breaks.
const POWERSHELL_ACTIVE_CHARACTERS = new Set([
  '`',
  '$',
  '@',
  '(',
  ')',
  '{',
  '}',
  ';',
  '&',
  '<',
  '>',
  ',',
  '#',
  '[',
  ']',
  '\r',
  '\n',
]);
// PowerShell treats these dashes like `-` when binding parameters.
const POWERSHELL_DASH_LOOKALIKES = /[\u2013\u2014\u2015]/;

const POWERSHELL_RIPGREP_COMMANDS = new Set(['rg', 'rg.exe']);
const POWERSHELL_LIST_COMMANDS = new Set(['ls', 'dir', 'gci', 'get-childitem']);
const POWERSHELL_SELECT_COMMANDS = new Set(['select', 'select-object']);
const POWERSHELL_STAGE_COMMANDS = [
  ...POWERSHELL_RIPGREP_COMMANDS,
  ...POWERSHELL_LIST_COMMANDS,
];

/**
 * Split a PowerShell command into pipeline stages of literal argument values.
 * Accepts only bare words, whole single-quoted strings, and whole
 * double-quoted strings without expansions; anything PowerShell would
 * evaluate returns null.
 */
function tokenizePowerShellPipeline(command: string): string[][] | null {
  if (TYPOGRAPHIC_QUOTES.test(command)) return null;
  if (POWERSHELL_DASH_LOOKALIKES.test(command)) return null;

  const stages: string[][] = [];
  let tokens: string[] = [];
  let current: string | null = null;

  const endToken = (): void => {
    if (current !== null) tokens.push(current);
    current = null;
  };

  for (let i = 0; i < command.length; i++) {
    const char = command.charAt(i);

    if (char === ' ' || char === '\t') {
      endToken();
      continue;
    }
    if (char === '|') {
      if (command[i + 1] === '|') return null;
      endToken();
      if (tokens.length === 0) return null;
      stages.push(tokens);
      tokens = [];
      continue;
    }
    if (char === "'" || char === '"') {
      // Quotes only delimit whole tokens; `a'b'` concatenation is rejected.
      if (current !== null) return null;
      let value = '';
      let end = i + 1;
      for (; end < command.length; end++) {
        if (command[end] !== char) {
          value += command[end];
          continue;
        }
        // A doubled quote is an escaped literal quote in PowerShell.
        if (command[end + 1] === char) return null;
        break;
      }
      if (end >= command.length) return null;
      if (char === '"' && /[$`]/.test(value)) return null;
      const after = command[end + 1];
      if (
        after !== undefined &&
        after !== ' ' &&
        after !== '\t' &&
        after !== '|'
      )
        return null;
      current = value;
      i = end;
      endToken();
      continue;
    }
    if (POWERSHELL_ACTIVE_CHARACTERS.has(char)) return null;
    current = (current ?? '') + char;
  }

  endToken();
  if (tokens.length === 0) return null;
  stages.push(tokens);
  return stages;
}

/**
 * Whether a literal value reaches the native executable as exactly one argv
 * entry. Windows PowerShell 5.1 re-quotes native arguments without escaping
 * embedded quotes or trailing backslashes, which can split or merge argv
 * entries (e.g. smuggling `--pre=...` into rg).
 */
function isPowerShellNativeArgumentSafe(value: string): boolean {
  return (
    value !== '' &&
    value !== '--%' &&
    !value.includes('"') &&
    !value.endsWith('\\')
  );
}

/** WSL's file share, which a Windows session uses to reach a WSL workspace. */
const WSL_UNC_HOSTS: ReadonlySet<string> = new Set(['wsl.localhost', 'wsl$']);

/**
 * The NT object-manager prefix, which reaches a network share without a UNC
 * prefix: `\??\UNC\host\share` goes to CreateFileW unchanged.
 */
const NT_OBJECT_PATH = /^[\\/]\?\?[\\/]/;

/**
 * The `GLOBALROOT` link as a device path's root, which reaches `\Device\Mup`
 * (`\\?\GLOBALROOT\Device\Mup\host\share`): right after a device prefix
 * (`\\?\`, `\\.\`, `\??\`, either slash), or after a `..` that can climb to
 * one (`\\.\C:\..\GLOBALROOT` normalizes to `\\.\GLOBALROOT`, and a relative
 * path resolves against the current directory). A file or folder that is
 * merely named `globalroot` stays local.
 */
const GLOBALROOT_DEVICE_PATH =
  /(?:^(?:[\\/]{2}[?.]|[\\/]\?\?)|(?:^|[\\/])\.\.)[\\/]globalroot(?:[\\/]|$)/i;

/**
 * Whether reading `path` on Windows may go through the network: a UNC path
 * with either slash (`\\?\UNC\host` included), an NT object-manager path, or
 * a PowerShell provider-qualified path such as `FileSystem::\\host\share`.
 * Reading one contacts the named host over SMB, which can send it the user's
 * Windows credentials. WSL's share is local.
 */
export function isWindowsNetworkPath(path: string): boolean {
  if (
    path.includes('::') ||
    NT_OBJECT_PATH.test(path) ||
    GLOBALROOT_DEVICE_PATH.test(path)
  ) {
    return true;
  }
  const host = /^[\\/]{2}([^\\/]*)/.exec(path)?.[1];
  return host !== undefined && !WSL_UNC_HOSTS.has(host.toLowerCase());
}

function classifyPowerShellRipgrep(
  args: string[],
  localOnly: boolean
): ClassifiedShellSearch | null {
  if (
    !args.every(
      (value) => isPowerShellNativeArgumentSafe(value) && !value.includes("'")
    )
  ) {
    return null;
  }
  // The values are already literal argv entries (PowerShell does not expand
  // globs for native commands). Single-quote them so the shared rg flag
  // parser's dequoting returns each value unchanged.
  const quoted = args.map((value) => `'${value}'`);
  if (localOnly) {
    const flags = parseFlags(
      quoted,
      GREP_VALUE_LONG,
      GREP_BOOL_LONG,
      GREP_VALUE_SHORT,
      GREP_BOOL_SHORT
    );
    if (flags && grepSearchRoots(flags).some(isWindowsNetworkPath)) {
      return null;
    }
  }
  return classifyGrepLike(quoted);
}

const POWERSHELL_LIST_SWITCHES = new Set([
  '-force',
  '-name',
  '-directory',
  '-file',
  '-hidden',
]);
const POWERSHELL_LIST_PATH_PARAMETERS = new Set(['-path', '-literalpath']);

function classifyPowerShellList(
  args: string[],
  localOnly: boolean
): ClassifiedShellSearch | null {
  const paths: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const argument = args[i];
    if (argument === undefined) return null;
    const arg = argument.toLowerCase();
    if (POWERSHELL_LIST_SWITCHES.has(arg)) continue;
    if (POWERSHELL_LIST_PATH_PARAMETERS.has(arg)) {
      const value = args[++i];
      if (value === undefined) return null;
      paths.push(value);
      continue;
    }
    if (arg.startsWith('-')) return null;
    paths.push(argument);
  }
  if (paths.length > 1) return null;
  if (localOnly && paths.some(isWindowsNetworkPath)) return null;
  return {
    toolName: TOOL_LLM_ID_LS,
    input: paths.length === 1 ? { directory_path: paths[0] } : {},
  };
}

function isPowerShellRowLimit(stage: string[]): boolean {
  const [command, parameter, count] = stage;
  return (
    stage.length === 3 &&
    command !== undefined &&
    parameter !== undefined &&
    count !== undefined &&
    POWERSHELL_SELECT_COMMANDS.has(command.toLowerCase()) &&
    ['-first', '-last', '-skip'].includes(parameter.toLowerCase()) &&
    /^\d+$/.test(count)
  );
}

/**
 * PowerShell counterpart of the POSIX classifier, used where the Execute
 * shell is known to be PowerShell (native Windows). Deliberately narrow: one
 * `rg` or Get-ChildItem invocation, optionally piped to `Select-Object
 * -First/-Last/-Skip N`.
 */
function classifyPowerShellSearchOps(
  command: string,
  localOnly: boolean
): ClassifiedShellSearch[] | null {
  const stages = tokenizePowerShellPipeline(command);
  if (!stages) return null;
  const [firstStage, ...filters] = stages;
  if (firstStage === undefined) return null;
  const [name, ...args] = firstStage;
  if (name === undefined) return null;
  if (!filters.every(isPowerShellRowLimit)) return null;

  const commandName = name.toLowerCase();
  const op = POWERSHELL_RIPGREP_COMMANDS.has(commandName)
    ? classifyPowerShellRipgrep(args, localOnly)
    : POWERSHELL_LIST_COMMANDS.has(commandName)
      ? classifyPowerShellList(args, localOnly)
      : null;
  return op ? [op] : null;
}

function couldBecomePowerShellSearchCommand(command: string): boolean {
  const trimmed = command.trimStart();
  if (trimmed.length === 0) return true;
  // Close a dangling quote so the tokenizer can judge the typed prefix.
  const quoteCount = (quote: string) => trimmed.split(quote).length - 1;
  const closed =
    quoteCount("'") % 2 === 1
      ? `${trimmed}'`
      : quoteCount('"') % 2 === 1
        ? `${trimmed}"`
        : trimmed;
  const stages = tokenizePowerShellPipeline(
    closed.endsWith('|') ? `${closed} s` : closed
  );
  if (!stages) return false;

  const [firstStage, ...filters] = stages;
  const name = firstStage?.[0];
  if (name === undefined) return false;
  const prefix = name.toLowerCase();
  if (!POWERSHELL_STAGE_COMMANDS.some((bin) => bin.startsWith(prefix)))
    return false;
  return filters.every(([filterName]) => {
    if (filterName === undefined) return false;
    const filterPrefix = filterName.toLowerCase();
    return [...POWERSHELL_SELECT_COMMANDS].some((bin) =>
      bin.startsWith(filterPrefix)
    );
  });
}

function sameOp(a: ClassifiedShellSearch, b: ClassifiedShellSearch): boolean {
  return (
    a.toolName === b.toolName &&
    JSON.stringify(a.input) === JSON.stringify(b.input)
  );
}

/**
 * Classify a shell command string into an ordered list of Grep/Glob/LS ops.
 * Returns null when the command is not fully recognized (any unknown or unsafe
 * stage collapses the whole command) or reduces to no ops. `localOnly` also
 * returns null for a PowerShell search of a network path.
 */
function classifyShellSearchCommandOps(
  command: unknown,
  dialect: ShellSearchDialect = ShellSearchDialect.Posix,
  localOnly = false
): ClassifiedShellSearch[] | null {
  if (typeof command !== 'string') return null;
  const trimmed = command.trim();
  if (!trimmed) return null;
  if (dialect === ShellSearchDialect.PowerShell)
    return classifyPowerShellSearchOps(trimmed, localOnly);
  if (hasDialectDivergentQuoting(trimmed)) return null;

  let stripped = stripShellWrapper(trimmed);
  if (stripped !== trimmed) {
    const words = tokenizeRespectingQuotes(trimmed);
    // Inner quotes cannot make expansions in the outer shell inert. Only
    // unwrap a single, literal payload, resolving its quoting exactly once.
    if (
      words.length !== 3 ||
      words[2] === undefined ||
      !isSingleBareCommand(trimmed) ||
      wordHasUnprovenSpelling(words[2])
    ) {
      return null;
    }
    stripped = dequoteShellWord(words[2]);
    if (hasDialectDivergentQuoting(stripped)) return null;
  }
  if (hasUnquotedBackgroundOperator(stripped)) return null;
  const globLoop = classifySafeGlobLoop(stripped);
  if (globLoop !== undefined) return globLoop ? [globLoop] : null;
  const segments = splitCommands(stripped);
  if (segments.length === 0) return null;

  const ops: ClassifiedShellSearch[] = [];
  let workingDirectory: string | undefined;
  for (const segment of segments) {
    const classified = classifySegment(segment);
    if (classified === null) return null;
    if (classified === 'drop') continue;
    if ('changeDirectory' in classified) {
      workingDirectory =
        workingDirectory === undefined
          ? classified.changeDirectory
          : resolveAgainstDirectory(
              workingDirectory,
              classified.changeDirectory
            );
      continue;
    }
    const op = applyWorkingDirectory(classified, workingDirectory);
    const prev = ops[ops.length - 1];
    if (prev && sameOp(prev, op)) continue;
    ops.push(op);
  }

  return ops.length > 0 ? ops : null;
}

/**
 * Whether streamed input could still become a classified search command.
 * This is a display hint only; finalized input must use the full classifier.
 * It mirrors the classifier's stage rules so a chain led by dropped stages
 * (`cd repo && rg foo`) stays hidden instead of flashing as Execute first.
 */
export function couldBecomeShellSearchCommand(
  command: unknown,
  dialect: ShellSearchDialect = ShellSearchDialect.Posix
): boolean {
  if (typeof command !== 'string') return true;
  if (dialect === ShellSearchDialect.PowerShell)
    return couldBecomePowerShellSearchCommand(command);

  const trimmed = command.trimStart();
  if (trimmed.length === 0) return true;

  const firstWord = trimmed.match(/^[^\s|;&]+/)?.[0];
  if (!firstWord) return true;
  if (SHELL_GLOB_LOOP_COMMAND.startsWith(firstWord)) return true;

  const segments = splitCommands(trimmed);
  const trailing = segments.at(-1);
  if (trailing === undefined) return true;
  // Every stage before the trailing one is final, so it must classify exactly
  // as it will once the input finishes streaming.
  if (
    segments.slice(0, -1).some((segment) => classifySegment(segment) === null)
  ) {
    return false;
  }

  if (hasDisqualifyingRedirectPrefix(trailing)) return false;

  const trailingWord = trailing.match(/^[^\s|;&]+/)?.[0];
  if (!trailingWord) return true;
  const trailingBin = dequoteShellWord(trailingWord);
  return CLASSIFIABLE_STAGE_BINS.some((commandName) =>
    commandName.startsWith(trailingBin)
  );
}

/**
 * Whether every stage of a shell command is a recognized read-only
 * Grep/Glob/LS exploration operation or an explicitly allowed transformation.
 * This is intentionally all-or-nothing so permission checks can safely bypass
 * confirmation only when the full command is understood.
 */
export function isReadOnlyShellSearchCommand(
  command: unknown,
  dialect: ShellSearchDialect = ShellSearchDialect.Posix
): boolean {
  return classifyShellSearchCommandOps(command, dialect) !== null;
}

/**
 * {@link isReadOnlyShellSearchCommand} for a caller that may admit only
 * local reads: a PowerShell search of a UNC or provider-qualified path does
 * not qualify. POSIX shells read `//host/share` as a local path.
 */
export function isLocalReadOnlyShellSearchCommand(
  command: unknown,
  dialect: ShellSearchDialect = ShellSearchDialect.Posix
): boolean {
  return classifyShellSearchCommandOps(command, dialect, true) !== null;
}

interface ShellSearchDisplayOp {
  toolName: ClassifiedSearchToolName;
  input: Record<string, unknown>;
}

interface ShellSearchDisplayOverrides {
  /** Ordered recognized ops (1..N) in left-to-right execution order. */
  ops: ShellSearchDisplayOp[];
  /** Cleaned output, including the native no-matches message for a single op. */
  result: string;
  isError: boolean;
}

interface ShellSearchDisplayParams {
  command: unknown;
  resultText: string;
  isError: boolean;
  /** Defaults to POSIX for surfaces that do not know the Execute shell. */
  dialect?: ShellSearchDialect;
}

/**
 * Shared remap for a completed search Execute call: parses the command into an
 * ordered Grep/Glob/LS op list, strips Execute's exit-code annotation from the
 * result, and normalizes the single-op "no matches" case to a successful result.
 * Returns null when the command is not a classifiable search
 * invocation (any unknown/unsafe stage collapses the whole command).
 */
export function resolveShellSearchDisplayOverrides({
  command,
  resultText,
  isError,
  dialect,
}: ShellSearchDisplayParams): ShellSearchDisplayOverrides | null {
  const ops = classifyShellSearchCommandOps(command, dialect);
  if (!ops) return null;

  const exitCode = getExecuteExitCode(resultText);
  const cleanedResult = stripExecuteExitSuffix(resultText);
  const noMatches =
    ops.length === 1 &&
    isError &&
    exitCode === 1 &&
    ops[0]?.treatsExitCodeOneAsNoMatches === true &&
    stripExecuteFailedLine(cleanedResult).trim() === '';

  return {
    ops: ops.map((op) => ({ toolName: op.toolName, input: op.input })),
    result: noMatches
      ? ops[0]?.toolName === TOOL_LLM_ID_GLOB
        ? NO_MATCHING_FILES_FOUND
        : NO_MATCHES_FOUND
      : cleanedResult,
    isError: isError && !noMatches,
  };
}

interface ShellSearchDisplayOverride {
  toolName: ClassifiedSearchToolName;
  input: Record<string, unknown>;
  result: string;
  isError: boolean;
}

/**
 * Single-op convenience wrapper over {@link resolveShellSearchDisplayOverrides}
 * for surfaces that render one delegated tool. Returns null unless the command
 * reduces to exactly one recognized search/list op.
 */
export function resolveShellSearchDisplayOverride(
  params: ShellSearchDisplayParams
): ShellSearchDisplayOverride | null {
  const resolved = resolveShellSearchDisplayOverrides(params);
  if (!resolved || resolved.ops.length !== 1) return null;

  const [op] = resolved.ops;
  if (op === undefined) return null;
  return {
    toolName: op.toolName,
    input: op.input,
    result: resolved.result,
    isError: resolved.isError,
  };
}

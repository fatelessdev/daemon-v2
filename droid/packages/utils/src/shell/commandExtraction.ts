/**
 * Advanced command extraction for analyzing and normalizing shell commands
 */

import { stripShellWrapper } from './commandParsing';
import { ENV_ASSIGNMENT } from './constants';
import {
  dequoteShellWord,
  normalizeExecutableToken,
  stripWrappingQuotes,
  wordHasUnprovenSpelling,
} from './normalizeExecutableToken';
import { splitCommands } from './splitCommands';
import { CommandSegment } from './types';

/**
 * Tokenize a single command segment into words, respecting single/double
 * quotes and backslash escapes. Quote characters are preserved in the
 * returned tokens (callers decide whether to strip them).
 */
export function tokenizeRespectingQuotes(segment: string): string[] {
  const words: string[] = [];
  let current = '';
  let inSingleQuotes = false;
  let inDoubleQuotes = false;
  let i = 0;

  while (i < segment.length) {
    const char = segment.charAt(i);

    if (char === '\\' && i < segment.length - 1) {
      current += char + segment[i + 1];
      i += 2;
      continue;
    }

    if (char === "'" && !inDoubleQuotes) {
      inSingleQuotes = !inSingleQuotes;
      current += char;
    } else if (char === '"' && !inSingleQuotes) {
      inDoubleQuotes = !inDoubleQuotes;
      current += char;
    } else if (/\s/.test(char) && !inSingleQuotes && !inDoubleQuotes) {
      if (current) {
        words.push(current);
        current = '';
      }
    } else {
      current += char;
    }
    i++;
  }

  if (current) {
    words.push(current);
  }

  return words;
}

/**
 * Index of the first character at or after `from` that `matches` and that the
 * shell would read as syntax rather than literal text, or -1 when the token
 * has none. Quoted and backslash-escaped characters are literal.
 */
export function findUnquotedIndex(
  word: string,
  from: number,
  matches: (char: string) => boolean
): number {
  let inSingleQuotes = false;
  let inDoubleQuotes = false;

  for (let i = from; i < word.length; i++) {
    const char = word.charAt(i);

    if (char === '\\' && i + 1 < word.length) {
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

    if (!inSingleQuotes && !inDoubleQuotes && matches(char)) return i;
  }

  return -1;
}

// A redirection glued to the end of a word only belongs to that word when what
// precedes it is a file descriptor (`2>&1`) or the `&` of `&>`; anything else
// is an ordinary word the shell tokenizes separately (`git status>/tmp/out`).
const REDIRECT_OPERATOR_LEAD = /^[0-9]*&?$/;

function isRedirectOperator(char: string): boolean {
  return char === '>' || char === '<';
}

/**
 * Split words that glue a redirection onto the preceding word into the word
 * and the redirection, matching how the shell tokenizes them. Without this a
 * redirection swallows the command or subcommand it is attached to.
 */
function splitGluedRedirects(words: string[]): string[] {
  return words.flatMap((word) => {
    const operatorIndex = findUnquotedIndex(word, 0, isRedirectOperator);
    if (operatorIndex === -1) return word;

    // `&>` is a single operator, so the split belongs before the `&`, not
    // between `&` and `>` (`git status&>out` -> `status` + `&>out`). An
    // escaped `\&` stays literal text and keeps the split at the `>`.
    const splitIndex =
      word[operatorIndex] === '>' &&
      word[operatorIndex - 1] === '&' &&
      word[operatorIndex - 2] !== '\\'
        ? operatorIndex - 1
        : operatorIndex;

    const lead = word.slice(0, splitIndex);
    if (REDIRECT_OPERATOR_LEAD.test(lead)) return word;

    return [lead, word.slice(splitIndex)];
  });
}

/**
 * Tokenize a command segment into the words used to pick out its executable
 * and subcommand, with glued redirections split off so redirection handling
 * sees them as the separate tokens the shell would.
 */
function tokenizeCommandWords(segment: string): string[] {
  return splitGluedRedirects(tokenizeRespectingQuotes(segment));
}

// Prefix options that consume the following token as their value, so the
// value is never mistaken for the command word (e.g. `sudo -u root cmd`).
const PREFIX_VALUE_FLAGS = {
  sudo: new Set([
    '-u',
    '-g',
    '-p',
    '-r',
    '-t',
    '-C',
    '-D',
    '-R',
    '-T',
    '-U',
    '-h',
    '--user',
    '--group',
    '--prompt',
    '--role',
    '--type',
    '--close-from',
    '--chdir',
    '--chroot',
    '--other-user',
    '--host',
  ]),
  env: new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']),
  time: new Set(['-f', '--format', '-o', '--output']),
  nohup: new Set<string>(),
  command: new Set<string>(),
  builtin: new Set<string>(),
  nice: new Set(['-n', '--adjustment']),
  exec: new Set(['-a']),
  timeout: new Set(['-k', '--kill-after', '-s', '--signal']),
  doas: new Set(['-u', '-C']),
  pkexec: new Set(['--user']),
  setsid: new Set<string>(),
  chroot: new Set(['--userspec', '--groups']),
  xargs: new Set([
    '-a',
    '--arg-file',
    '-d',
    '--delimiter',
    '-E',
    '-I',
    '-L',
    '-n',
    '--max-args',
    '-P',
    '--max-procs',
    '-s',
    '--max-chars',
    '--process-slot-var',
  ]),
} satisfies Record<string, ReadonlySet<string>>;

type CommandPrefix = keyof typeof PREFIX_VALUE_FLAGS;

// Prefixes the released legacy allowlist never looked through, so `exec ls`
// or `xargs rm` cannot newly match an allowlisted `ls` or `rm`. Only
// conservative ask/block extraction unwraps them.
const ASK_ONLY_PREFIXES: ReadonlySet<CommandPrefix> = new Set([
  'builtin',
  'exec',
  'doas',
  'pkexec',
  'setsid',
  'chroot',
  'xargs',
]);

function isCommandPrefix(value: string): value is CommandPrefix {
  return Object.hasOwn(PREFIX_VALUE_FLAGS, value);
}

function resolveLongValueFlag(
  option: string,
  valueFlags: ReadonlySet<string>
): string | undefined {
  if (!option.startsWith('--') || option.length === 2) return undefined;
  if (valueFlags.has(option)) return option;

  const matches = [...valueFlags].filter(
    (flag) => flag.startsWith('--') && flag.startsWith(option)
  );
  return matches.length === 1 ? matches[0] : undefined;
}

// Reserved words that can precede a simple command. Splitting
// `if true; then rm -rf /; fi` leaves the segment `then rm -rf /`, whose
// command is `rm`. Only conservative ask/block extraction looks past them:
// the allowlist keeps treating compound syntax it does not model as an
// unknown command. Quoted spellings are ordinary words to the shell. A bare
// `(` is a subshell opener the substitution scanner could not pair.
const COMPOUND_COMMAND_KEYWORDS = new Set([
  '!',
  '{',
  '(',
  'if',
  'then',
  'elif',
  'else',
  'while',
  'until',
  'do',
  'coproc',
]);
// A `case` arm's pattern (`a)`, `*)`) precedes the arm's first command; a
// bare word ending in `)` is otherwise a syntax error in command position.
const CASE_ARM_PATTERN = /^[^()]*\)$/;
const SHELL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FUNCTION_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/**
 * Number of words a function definition header spans at `idx` (`f()`,
 * `f ()`, `f ( )`, or `function f` with optional `()`), or 0. The body
 * that follows runs whenever the function is called.
 */
function functionHeaderLength(words: readonly string[], idx: number): number {
  const keywordLength = words[idx] === 'function' ? 1 : 0;
  const word = words[idx + keywordLength] ?? '';
  const name = word.endsWith('()') ? word.slice(0, -2) : word;
  if (!FUNCTION_NAME.test(name)) return 0;
  const nameEnd = idx + keywordLength + 1;
  if (name !== word) return nameEnd - idx;
  if (words[nameEnd] === '()') return nameEnd + 1 - idx;
  if (words[nameEnd] === '(' && words[nameEnd + 1] === ')') {
    return nameEnd + 2 - idx;
  }
  // `function` makes the parentheses optional.
  return keywordLength > 0 ? nameEnd - idx : 0;
}

/**
 * Split a `case` arm pattern glued to the arm's first command (`v)shutdown`
 * -> `v)` + `shutdown`). An unquoted `)` ends a word in the shell, and
 * outside an arm pattern a bare `)` in a simple command is a syntax error.
 */
export function splitGluedCaseArmPatterns(words: string[]): string[] {
  return words.flatMap((word) => {
    const close = findUnquotedIndex(word, 0, (char) => char === ')');
    if (close === -1 || close === word.length - 1) return word;
    const pattern = word.slice(0, close + 1);
    if (findUnquotedIndex(pattern, 0, (char) => char === '(') !== -1) {
      return word;
    }
    return [pattern, word.slice(close + 1)];
  });
}

const ENV_VALUELESS_SHORT_FLAGS = new Set(['0', 'i', 'v']);
// Valueless short flags of prefixes whose short options bundle (`timeout
// -fv`, `exec -cla name`), so a cluster's trailing value flag consumes the
// next word.
const BUNDLED_VALUELESS_SHORT_FLAGS: Partial<
  Record<CommandPrefix, ReadonlySet<string>>
> = {
  timeout: new Set(['f', 'p', 'v']),
  exec: new Set(['c', 'l']),
};
const TIMEOUT_DURATION = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[smhd]?$/;
// Operands a prefix requires between its options and the command: GNU
// timeout's duration and chroot's new root.
const PREFIX_OPERAND: Partial<Record<CommandPrefix, RegExp>> = {
  timeout: TIMEOUT_DURATION,
  chroot: /./,
};

function findEnvShortSplitStringFlag(option: string): number {
  if (!option.startsWith('-') || option.startsWith('--')) return -1;

  for (let index = 1; index < option.length; index++) {
    const flag = option[index]!;
    if (flag === 'S') return index;
    if (!ENV_VALUELESS_SHORT_FLAGS.has(flag)) return -1;
  }

  return -1;
}

function shortOptionClusterConsumesNext(
  option: string,
  prefix: CommandPrefix
): boolean {
  const valuelessFlags = BUNDLED_VALUELESS_SHORT_FLAGS[prefix];
  if (!valuelessFlags || !option.startsWith('-') || option.startsWith('--')) {
    return false;
  }

  for (let index = 1; index < option.length; index++) {
    const flag = option[index]!;
    if (PREFIX_VALUE_FLAGS[prefix].has(`-${flag}`)) {
      return index === option.length - 1;
    }
    if (!valuelessFlags.has(flag)) return false;
  }

  return false;
}

interface EnvSplitString {
  optionIndex: number;
  deleteCount: 1 | 2;
  payload: string;
  retainedOption?: string;
}

interface PrefixOptionScan {
  lastConsumedIndex: number;
  canUnwrap: boolean;
  envSplitString?: EnvSplitString;
}

function readEnvSplitString(
  words: readonly string[],
  optionIndex: number
): EnvSplitString | undefined {
  const option = dequoteShellWord(words[optionIndex]!);
  const equalsIndex = option.indexOf('=');
  const longOption = equalsIndex === -1 ? option : option.slice(0, equalsIndex);
  const isLongSplitString =
    resolveLongValueFlag(longOption, PREFIX_VALUE_FLAGS.env) ===
    '--split-string';

  if (isLongSplitString && equalsIndex !== -1) {
    return {
      optionIndex,
      deleteCount: 1,
      payload: option.slice(equalsIndex + 1),
    };
  }

  const shortFlagIndex = findEnvShortSplitStringFlag(option);
  if (!isLongSplitString && shortFlagIndex === -1) return undefined;

  const attachedPayload =
    shortFlagIndex === -1 ? '' : option.slice(shortFlagIndex + 1);
  if (attachedPayload) {
    return {
      optionIndex,
      deleteCount: 1,
      payload: attachedPayload,
      retainedOption:
        shortFlagIndex === 1 ? undefined : option.slice(0, shortFlagIndex),
    };
  }

  const payload = dequoteShellWord(words[optionIndex + 1] ?? '');
  if (!payload) return undefined;
  return {
    optionIndex,
    deleteCount: 2,
    payload,
    retainedOption:
      shortFlagIndex <= 1 ? undefined : option.slice(0, shortFlagIndex),
  };
}

/**
 * Advance past a command prefix's option tokens: its flags (with the value of
 * each value-taking flag), env's `VAR=value` operands, and the `--`
 * end-of-options marker. Returns the index of the last consumed token.
 */
function skipPrefixOptions(
  words: readonly string[],
  startIdx: number,
  prefix: CommandPrefix
): PrefixOptionScan {
  const valueFlags = PREFIX_VALUE_FLAGS[prefix]!;
  let envSplitString: EnvSplitString | undefined;
  let idx = startIdx;
  while (idx + 1 < words.length) {
    const next = dequoteShellWord(words[idx + 1]!);
    if (next === '--') {
      idx++;
      break;
    }
    if (prefix === 'env' && ENV_ASSIGNMENT.test(next)) {
      idx++;
      continue;
    }
    const splitString =
      prefix === 'env' ? readEnvSplitString(words, idx + 1) : undefined;
    if (splitString) {
      envSplitString ??= splitString;
      idx += splitString.deleteCount;
      continue;
    }
    if (next.startsWith('-')) {
      const consumesNext =
        valueFlags.has(next) ||
        resolveLongValueFlag(next, valueFlags) !== undefined ||
        shortOptionClusterConsumesNext(next, prefix);
      idx += consumesNext ? 2 : 1;
      continue;
    }
    break;
  }
  const operand = PREFIX_OPERAND[prefix];
  if (operand) {
    // Without the operand, keep the prefix as the executable rather than
    // surfacing a token the shell would reject as the operand.
    if (!operand.test(dequoteShellWord(words[idx + 1] ?? ''))) {
      return { lastConsumedIndex: idx, canUnwrap: false, envSplitString };
    }
    idx++;
  }
  return { lastConsumedIndex: idx, canUnwrap: true, envSplitString };
}

function commandUsesQueryMode(
  words: readonly string[],
  startIdx: number
): boolean {
  for (let index = startIdx + 1; index < words.length; index++) {
    const word = dequoteShellWord(words[index]!);
    if (word === '--' || !word.startsWith('-')) return false;
    if (!word.startsWith('--') && /[vV]/.test(word.slice(1))) return true;
  }
  return false;
}

interface CommandWordScan {
  commandWordIndex: number;
  /** The walk went through a `sudo` before it stopped. */
  viaSudo: boolean;
  /**
   * The first ask-only prefix (`exec`, `xargs`, ...) unwrapped on the way to
   * the command word. A policy can list one by name, so conservative callers
   * inspect the invocation starting there as well as the inner one.
   */
  askOnlyPrefixIndex?: number;
  envSplitString?: EnvSplitString;
}

/**
 * Walk a tokenized segment to its command word. `conservative` selects
 * ask/block extraction: it also looks through compound syntax (reserved
 * words, `case` arm patterns, function headers), path-selected prefixes
 * (`/usr/bin/env`), and ask-only prefixes (`exec`, `xargs`). That can add a
 * prompt, but must not affect the released legacy allowlist matcher, which
 * keeps treating them as the command.
 */
export function scanCommandWords(
  words: string[],
  conservative: boolean
): CommandWordScan {
  let envSplitString: EnvSplitString | undefined;
  let askOnlyPrefixIndex: number | undefined;
  let commandPrefixIndex = -1;
  let viaSudo = false;
  const result = (commandWordIndex: number): CommandWordScan => ({
    commandWordIndex,
    askOnlyPrefixIndex,
    envSplitString,
    viaSudo,
  });

  for (let idx = 0; idx < words.length; idx++) {
    const word = words[idx];
    if (word === undefined) return result(-1);

    if (conservative) {
      if (COMPOUND_COMMAND_KEYWORDS.has(word)) {
        // `coproc NAME { ...; }` names the coprocess before its body.
        if (
          word === 'coproc' &&
          words[idx + 2] === '{' &&
          SHELL_NAME.test(words[idx + 1] ?? '')
        ) {
          idx++;
        }
        continue;
      }
      if (word === 'case') {
        const inIndex = words.indexOf('in', idx + 1);
        idx = inIndex === -1 ? words.length : inIndex;
        continue;
      }
      if (CASE_ARM_PATTERN.test(word)) continue;
      // `x ) cmd`: the pattern and its `)` are separate words.
      if (words[idx + 1] === ')' && !/[()]/.test(word)) {
        idx++;
        continue;
      }
      const headerLength = functionHeaderLength(words, idx);
      if (headerLength > 0) {
        idx += headerLength - 1;
        continue;
      }
    }

    if (ENV_ASSIGNMENT.test(word)) continue;

    if (/^[0-9]*[<>&]/.test(word)) {
      if (/^[0-9]+>&[0-9]+$/.test(word)) {
        continue;
      }
      const withoutNumbers = word.replace(/[0-9]/g, '');
      if (/^[<>&]+$/.test(withoutNumbers) && !withoutNumbers.includes('>&')) {
        idx++;
      }
      continue;
    }

    const prefix = conservative ? normalizeExecutableToken(word) : word;
    if (
      isCommandPrefix(prefix) &&
      (conservative || !ASK_ONLY_PREFIXES.has(prefix))
    ) {
      viaSudo ||= prefix === 'sudo';
      // `command -v/-V` inspects a name instead of executing it.
      if (prefix === 'command' && commandUsesQueryMode(words, idx)) {
        return result(idx);
      }
      const askOnly = ASK_ONLY_PREFIXES.has(prefix);
      if (askOnly) askOnlyPrefixIndex ??= idx;
      // Without a command, these act on the shell itself (`exec 3>out`) or
      // run a default (`xargs` runs echo), so they remain the executable.
      if (prefix === 'command' || askOnly) commandPrefixIndex = idx;
      const prefixScan = skipPrefixOptions(words, idx, prefix);
      if (!prefixScan.canUnwrap) {
        return result(idx);
      }
      idx = prefixScan.lastConsumedIndex;
      envSplitString ??= prefixScan.envSplitString;
      continue;
    }

    return result(idx);
  }

  return result(commandPrefixIndex);
}

/**
 * Whether the executable is preceded by an environment assignment or command
 * wrapper. Assignments can turn reads into code execution (`PAGER=... git
 * log`, `LD_PRELOAD=... ls`); wrappers may change privilege, scheduling, or
 * output behavior, and their flags may execute or write values. A prefix
 * spelling this walk does not recognize remains the executable itself, so a
 * rule for the trailing command cannot match it.
 */
export function hasUnprovenCommandPrefix(words: readonly string[]): boolean {
  const firstWord = words[0];
  return (
    firstWord !== undefined &&
    (ENV_ASSIGNMENT.test(firstWord) ||
      isCommandPrefix(normalizeExecutableToken(firstWord)))
  );
}

/**
 * Find the index of the executable word in a tokenized segment, skipping
 * environment-variable assignments, redirections, and command prefixes
 * along with the prefixes' own options and `--`.
 * Returns -1 when no command word is present. See {@link scanCommandWords}
 * for `conservative`.
 */
export function findCommandWordIndex(
  words: string[],
  conservative = false
): number {
  return scanCommandWords(words, conservative).commandWordIndex;
}

/**
 * Expand the first GNU env `-S`/`--split-string` option in the command-prefix
 * chain. GNU env inserts the split words into its original argv and continues
 * option processing, so callers must inspect the combined vector rather than
 * treating the payload as an independent command.
 */
export function expandEnvSplitStringWords(
  words: string[]
): string[] | undefined {
  const splitString = scanCommandWords(words, true).envSplitString;
  if (!splitString) return undefined;

  const payloadWords = tokenizeRespectingQuotes(splitString.payload);
  return [
    ...words.slice(0, splitString.optionIndex),
    ...(splitString.retainedOption ? [splitString.retainedOption] : []),
    ...payloadWords,
    ...words.slice(splitString.optionIndex + splitString.deleteCount),
  ];
}

/**
 * Rewrite a full command string so each command segment's executable token is
 * normalized to its bare name (quotes/path stripped) while arguments are left
 * intact. Segments are re-joined with `;` separators so downstream pattern
 * matching still treats them as distinct commands. Used to defeat trivial
 * denylist/blocklist evasions such as `"rm" -rf /` or `/bin/rm -rf /`.
 */
export function normalizeCommandExecutables(fullCommand: string): string {
  const strippedCommand = stripShellWrapper(fullCommand);
  const segments = splitCommands(strippedCommand);

  const normalizedSegments: string[] = [];
  for (const segment of segments) {
    const trimmed = segment.trim();
    if (!trimmed) continue;

    const words = tokenizeCommandWords(trimmed);
    if (words.length === 0) {
      normalizedSegments.push(trimmed);
      continue;
    }

    const cmdIndex = findCommandWordIndex(words);
    if (cmdIndex === -1) {
      normalizedSegments.push(trimmed);
      continue;
    }

    const commandWord = words[cmdIndex];
    if (commandWord === undefined) {
      normalizedSegments.push(trimmed);
      continue;
    }
    words[cmdIndex] = normalizeExecutableToken(commandWord);
    normalizedSegments.push(words.join(' '));
  }

  return normalizedSegments.join(' ; ');
}

/**
 * Normalize a single command segment to the form used for allow/deny matching
 * ("git commit", "npm install", "ls", ...). Returns null when the segment has
 * no command word or is a `cd`. An unnamed segment is not necessarily inert.
 */
function normalizeCommandSegment(
  words: string[],
  cmdIndex: number
): string | null {
  if (cmdIndex === -1) return null;

  let cmd = words[cmdIndex];
  if (cmd === undefined) return null;

  // Skip cd commands
  if (cmd === 'cd') return null;

  cmd = stripWrappingQuotes(cmd);

  // Handle paths (e.g., /usr/bin/ls -> ls)
  if (cmd.includes('/')) {
    cmd = cmd.split('/').pop() || cmd;
  }

  // Skip if it's not a valid command name
  if (!cmd || cmd.startsWith('-') || /^\d+$/.test(cmd)) return null;

  // For package managers, version control, and CLI tools, find the subcommand
  const subcommandTools = ['git', 'npm', 'yarn', 'pnpm', 'bun', 'gh', 'glab'];
  // Tools that use two-level subcommands (e.g., gh pr create, glab mr create)
  const twoLevelSubcommandTools = ['gh', 'glab'];
  if (!subcommandTools.includes(cmd)) {
    return cmd;
  }

  const maxSubcommands = twoLevelSubcommandTools.includes(cmd) ? 2 : 1;
  const subcommands: string[] = [];
  let skipNext = false;

  for (const word of words.slice(cmdIndex + 1)) {
    if (skipNext) {
      skipNext = false;
      continue;
    }

    // Skip redirections
    if (/^[0-9]*[<>&]/.test(word)) {
      if (/^[<>&]+$/.test(word.replace(/[0-9]/g, ''))) {
        skipNext = true; // Skip the filename
      }
      continue;
    }

    if (word.startsWith('-')) {
      // Check if this flag takes a value
      if (
        cmd === 'git' &&
        ['-C', '-c', '--git-dir', '--work-tree'].includes(word)
      ) {
        skipNext = true;
      } else if (
        (cmd === 'npm' || cmd === 'yarn' || cmd === 'pnpm' || cmd === 'bun') &&
        ['--prefix', '--workspace', '--dir', '-C'].includes(word)
      ) {
        skipNext = true;
      } else if (
        (cmd === 'gh' || cmd === 'glab') &&
        ['-R', '--repo'].includes(word)
      ) {
        skipNext = true;
      } else if (word.includes('=')) {
        // Flags with = don't need to skip next
        continue;
      } else if (
        [
          '-g',
          '--global',
          '-D',
          '--dev',
          '-h',
          '--help',
          '-v',
          '--version',
        ].includes(word)
      ) {
        continue;
      }
      // For unknown flags, continue without skipping
      continue;
    }

    // Skip quoted arguments - they're not subcommands
    if (word.startsWith('"') || word.startsWith("'")) {
      continue;
    }

    // This should be a subcommand
    subcommands.push(word);
    if (subcommands.length >= maxSubcommands) break;
  }

  return subcommands.length > 0 ? `${cmd} ${subcommands.join(' ')}` : cmd;
}

const SKIP_UNNAMED_FOR_GRANT = {
  directory: true,
  unclassified: false,
} satisfies Record<
  Extract<CommandSegment, { normalized: null }>['kind'],
  boolean
>;

/** Only classified directories may disappear from a grant's coverage. */
export function namedGrantSegments<T extends CommandSegment>(
  segments: readonly T[]
) {
  if (
    segments.length === 0 ||
    segments.some(
      (s) => s.normalized === null && SKIP_UNNAMED_FOR_GRANT[s.kind] !== true
    )
  ) {
    return undefined;
  }
  return segments.filter(
    (s): s is T & { normalized: string } => s.normalized !== null
  );
}

const CURRENT_SHELL_SUBSTITUTION = /\$\{[ \t\n|]/;

/** Bash 5.3 runs `${ cmd; }` and `${| cmd; }` in the current shell. */
export function hasCurrentShellSubstitution(command: string): boolean {
  return CURRENT_SHELL_SUBSTITUTION.test(command);
}

// `$(`, backticks and `${ cmd; }` execute inside double quotes too, and
// `<(`/`>(` spawn a subshell. The check reads the raw text, so a spelling
// Bash leaves inert (single quotes, an escaped `$`) loses the grant too.
const COMMAND_SUBSTITUTION = new RegExp(
  `\\$\\(|\`|<\\(|>\\(|${CURRENT_SHELL_SUBSTITUTION.source}`
);

const SHELL_FUNCTION_DEFINITION = /^\s*[A-Za-z_][A-Za-z0-9_-]*\s*\(\s*\)\s*\{/;

/**
 * Whether a command contains command or process substitution. Substitution
 * bodies are executed but are not parsed as command segments, so callers that
 * reason about a command's segments cannot vouch for what they contain.
 */
export function hasCommandSubstitution(command: string): boolean {
  return COMMAND_SUBSTITUTION.test(command);
}

/**
 * Whether a segment defines a shell function (`grep() { ... }`). Such a
 * definition shadows the name for the rest of the command, so the segments
 * that follow no longer mean what their command word says.
 */
export function segmentDefinesShellFunction(rawSegment: string): boolean {
  return SHELL_FUNCTION_DEFINITION.test(rawSegment);
}

interface OutputRedirect {
  /** Index just past the operator, and past the duplicated fd when present. */
  end: number;
  isDescriptorDuplication: boolean;
}

/**
 * Locate the first output redirection at or after `from` in a single token,
 * ignoring `>` characters that the shell would treat as literal text because
 * they are quoted or escaped. Tokens are scanned rather than only tested at
 * their start because a redirect can be glued to the preceding argument
 * (`tail -20>/tmp/out.txt`).
 */
function findOutputRedirect(word: string, from: number): OutputRedirect | null {
  const operatorIndex = findUnquotedIndex(word, from, (char) => char === '>');
  if (operatorIndex === -1) return null;

  let end = operatorIndex + 1;

  if (word[end] === '>' || word[end] === '|') {
    end++;
  } else if (word[end] === '&') {
    // Only an all-digit word duplicates a descriptor (`3-` also closes the
    // source, `-` just closes); `>&2out` writes to the file `2out`.
    const duplicatedFd = /^(?:[0-9]+-?|-)(?=$|[;&|()<>])/.exec(
      word.slice(end + 1)
    )?.[0];
    if (duplicatedFd !== undefined) {
      return {
        end: end + 1 + duplicatedFd.length,
        isDescriptorDuplication: true,
      };
    }
    end++;
  }

  return { end, isDescriptorDuplication: false };
}

/**
 * Whether a segment redirects output somewhere that persists. File-descriptor
 * duplications (`2>&1`) and `/dev/null` targets are not writes; everything
 * else can create or overwrite a file. Input redirections are ignored.
 */
export function segmentHasUnsafeOutputRedirect(rawSegment: string): boolean {
  const words = tokenizeRespectingQuotes(rawSegment);

  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === undefined) return true;
    let cursor = 0;

    while (cursor < word.length) {
      const redirect = findOutputRedirect(word, cursor);
      if (redirect === null) break;

      if (redirect.isDescriptorDuplication) {
        cursor = redirect.end;
        continue;
      }

      const inlineTarget = word.slice(redirect.end);
      const target = inlineTarget || words[++i] || '';

      // The shell removes quotes once, so `>"'/dev/null'"` writes to the
      // relative path `'/dev/null'`, and an expanding target can name any file.
      if (
        wordHasUnprovenSpelling(target) ||
        dequoteShellWord(target) !== '/dev/null'
      ) {
        return true;
      }
      break;
    }
  }

  return false;
}

/**
 * Split a full command into its individual segments, pairing the raw segment
 * text with its normalized command name. Callers that need per-segment context
 * (redirections, function definitions) use this; callers that only need the
 * command names use {@link extractNormalizedCommands}.
 */
export function extractCommandSegments(fullCommand: string): CommandSegment[] {
  const strippedCommand = stripShellWrapper(fullCommand);

  // Use the quote-aware splitCommands function to split by shell operators
  const segments: CommandSegment[] = [];

  for (const segment of splitCommands(strippedCommand)) {
    const trimmed = segment.trim();
    if (!trimmed) continue;

    const words = tokenizeCommandWords(trimmed);
    const { commandWordIndex, viaSudo } = scanCommandWords(words, false);
    const normalized = normalizeCommandSegment(words, commandWordIndex);
    segments.push(
      normalized === null
        ? {
            raw: trimmed,
            normalized,
            kind:
              words[0] === 'cd' && !segmentHasUnsafeOutputRedirect(trimmed)
                ? 'directory'
                : 'unclassified',
          }
        : { raw: trimmed, normalized, viaSudo }
    );
  }

  return segments;
}

/**
 * Extract normalized commands from a full command string.
 * Returns commands in format like "git commit", "npm install", etc.
 * Based on SessionConfigService.getExtractedCommands logic.
 */
export function extractNormalizedCommands(fullCommand: string): string[] {
  const commands: string[] = [];
  const seen = new Set<string>();

  for (const { normalized } of extractCommandSegments(fullCommand)) {
    if (normalized === null || seen.has(normalized)) continue;

    commands.push(normalized);
    seen.add(normalized);
  }

  return commands;
}

/**
 * Whether a `NAME=value` word up to a segment's command word may set a
 * variable for it, which withholds the segment's legacy name-based grant:
 * `PATH=…` decides what the command word resolves to and `LD_PRELOAD=…` what
 * it loads, so the command's name no longer says what runs.
 *
 * The word needs a reader. The shell reads assignments until its first other
 * word (`time` is its keyword), so not behind a leading `command`, `nice`,
 * `nohup` or `timeout`. `env` and `sudo` read them, quoted or not (the walk
 * takes sudo's quoted one for the command word), and a word of unproven
 * spelling may become either. With a reader every such word counts, and one
 * inside an option token (`env -SFOO=1`) is not seen: neither answer is proof.
 */
export function segmentAssignsVariables(segment: string): boolean {
  const words = tokenizeCommandWords(segment);
  const cmdIndex = findCommandWordIndex(words);
  const prefixWords =
    cmdIndex === -1 ? words : words.slice(0, cmdIndex > 0 ? cmdIndex + 1 : 0);
  const hasReader =
    !['command', 'nice', 'nohup', 'timeout'].includes(prefixWords[0] ?? '') ||
    prefixWords.some(
      (word) =>
        wordHasUnprovenSpelling(word) ||
        ['env', 'sudo'].includes(normalizeExecutableToken(word))
    );
  return (
    hasReader &&
    prefixWords.some((word) => ENV_ASSIGNMENT.test(dequoteShellWord(word)))
  );
}

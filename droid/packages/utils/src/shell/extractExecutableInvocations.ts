/**
 * Recursive extraction of the command invocations a shell would actually
 * execute for a given command string. Used by denylist/blocklist matching so
 * patterns are tested against real executable contexts instead of raw text,
 * defeating evasions via shell wrappers (`/bin/bash -c "..."`, `eval`),
 * command prefixes (`sudo -n ...`), command substitutions (`$(...)`,
 * backticks), subshells, and quote/escape tricks (`sh"utdown"`, `\shutdown`).
 */

import {
  expandEnvSplitStringWords,
  scanCommandWords,
  splitGluedCaseArmPatterns,
  tokenizeRespectingQuotes,
} from './commandExtraction';
import {
  dequoteShellWord,
  normalizeExecutableToken,
  resolveExecutableToken,
  wordHasUnprovenSpelling,
} from './normalizeExecutableToken';
import {
  findHeredocDelimiters,
  maskHeredocBodies,
  splitCommands,
} from './splitCommands';

import type { HeredocDelimiter } from './types';

const MAX_RECURSION_DEPTH = 8;
const MAX_INVOCATIONS = 64;

// Stands in for a substitution's output in legacy extraction, where it reads
// as a word gap in argv. Shell strings cannot contain NUL, so the mark never
// collides with command text.
const SUBSTITUTION_MARK = '\0';

// Stands in for a removed heredoc redirect, so the command it belongs to
// keeps its stdin source. NUL again keeps it apart from command text.
const HEREDOC_STDIN_MARK = '\0<<';

// Stands in for a substitution that formed a whole unquoted word, so the
// command it belongs to keeps an argument there.
const SUBSTITUTION_WORD_MARK = '\0$';

const SHELL_WRAPPERS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'cmd',
  'cmd.exe',
]);

interface SubstitutionExtraction {
  /** Command with substitutions and opted-in heredoc spans blanked out */
  outer: string;
  /** Bodies of command and process substitutions */
  bodies: string[];
  complete: boolean;
}

function findClosingParen(command: string, startIndex: number): number {
  let depth = 1;
  let inSingleQuotes = false;
  let inDoubleQuotes = false;
  let i = startIndex;

  while (i < command.length) {
    const char = command.charAt(i);
    if (char === '\\' && !inSingleQuotes && i + 1 < command.length) {
      i += 2;
      continue;
    }
    if (char === "'" && !inDoubleQuotes) {
      inSingleQuotes = !inSingleQuotes;
    } else if (char === '"' && !inSingleQuotes) {
      inDoubleQuotes = !inDoubleQuotes;
    } else if (!inSingleQuotes && !inDoubleQuotes) {
      if (char === '(') depth++;
      if (char === ')') {
        depth--;
        if (depth === 0) return i;
      }
    }
    i++;
  }

  return command.length;
}

function findClosingBacktick(command: string, startIndex: number): number {
  let i = startIndex;
  while (i < command.length) {
    const char = command.charAt(i);
    if (char === '\\' && i + 1 < command.length) {
      i += 2;
      continue;
    }
    if (char === '`') return i;
    i++;
  }
  return command.length;
}

// A reserved word glued to `(` (`then(cmd)`, `then((cmd))`) ends there:
// `(` is an operator, so what follows is in command position.
const GLUED_SUBSHELL_KEYWORD =
  /(?:^|[\s;&|()<>])(?:if|then|elif|else|while|until|do)$/;

/**
 * Pull out command substitutions (anywhere outside single quotes, including
 * inside double quotes), process substitutions (outside all quotes), and,
 * outside runtime mode, subshell bodies, then blank their spans in the
 * returned outer command.
 * In rules mode, heredoc data exposes only unquoted command substitutions.
 */
function extractSubstitutionBodies(
  command: string,
  respectHeredocs: boolean,
  runtimeOnly: boolean
): SubstitutionExtraction {
  const bodies: string[] = [];
  const pendingHeredocs: HeredocDelimiter[] = [];
  let heredocIndex = 0;
  let lineEnd = -1;
  let arithmeticEnd = -1;
  let parameterDepth = 0;
  let heredocOrderIsKnown = true;
  let atWordStart = true;
  let outer = '';
  let inSingleQuotes = false;
  let inDoubleQuotes = false;
  let inHeredoc = false;
  let i = 0;
  let complete = true;
  // Keep an active expansion in the outer argv rather than inventing literals
  // by joining the words on either side of a removed substitution.
  const substitutionWord = runtimeOnly
    ? '$__unknown_substitution__'
    : respectHeredocs
      ? ' '
      : SUBSTITUTION_MARK;
  // Without heredoc tracking, a body line like `(text)` must still not read
  // as a subshell; the legacy splitter blanks the same bodies later.
  const legacyHeredocMask =
    respectHeredocs || runtimeOnly || !command.includes('<<')
      ? undefined
      : maskHeredocBodies(command);
  const substitutionText = (
    heredoc: HeredocDelimiter | undefined,
    end: number
  ): string =>
    respectHeredocs &&
    !heredoc &&
    !inDoubleQuotes &&
    atWordStart &&
    /^$|[\s;&|<>]/.test(command.charAt(end + 1))
      ? ` ${SUBSTITUTION_WORD_MARK} `
      : substitutionWord;

  while (i < command.length) {
    const char = command.charAt(i);
    const heredoc = inHeredoc ? pendingHeredocs[heredocIndex] : undefined;

    if (heredoc && command[i - 1] === '\n') {
      const newline = command.indexOf('\n', i);
      const end = newline === -1 ? command.length : newline;
      const line = command.slice(i, end).replace(/\r$/, '');
      const terminates =
        (heredoc.stripTabs ? line.replace(/^\t+/, '') : line) ===
        heredoc.delimiter;
      if (terminates || heredoc.quoted) {
        outer += '\n';
        atWordStart = true;
        i = end + 1;
        if (terminates) {
          heredocIndex++;
          inHeredoc = heredocIndex < pendingHeredocs.length;
        }
        continue;
      }
    }

    if (respectHeredocs && !heredoc && !inSingleQuotes && !inDoubleQuotes) {
      if (char === '{' && (parameterDepth > 0 || command[i - 1] === '$')) {
        parameterDepth++;
      } else if (char === '}' && parameterDepth > 0) {
        parameterDepth--;
      }
      if (
        parameterDepth === 0 &&
        char === '(' &&
        command[i + 1] === '(' &&
        i > arithmeticEnd
      ) {
        arithmeticEnd = findClosingParen(command, i + 1);
      }
      if (
        heredocOrderIsKnown &&
        parameterDepth === 0 &&
        i > arithmeticEnd &&
        char === '#' &&
        atWordStart
      ) {
        const newline = command.indexOf('\n', i);
        const end = newline === -1 ? command.length : newline;
        outer += command.slice(i, end);
        i = end;
        continue;
      }
      if (
        heredocOrderIsKnown &&
        parameterDepth === 0 &&
        i > arithmeticEnd &&
        char === '<' &&
        command[i + 1] === '<' &&
        command[i + 2] !== '<' &&
        command[i - 1] !== '<'
      ) {
        if (lineEnd < i) {
          const newline = command.indexOf('\n', i);
          lineEnd = newline === -1 ? command.length : newline;
        }
        const line = command.slice(i, lineEnd);
        const [delimiter] = findHeredocDelimiters(line, true);
        if (delimiter) {
          pendingHeredocs.push(delimiter);
          // Remove the redirect and its body together, before command splitting.
          outer += ` ${HEREDOC_STDIN_MARK} `;
          atWordStart = false;
          i += delimiter.end;
          continue;
        }
        // Later headers may be data in this unresolved body. Do not reorder them.
        heredocOrderIsKnown = false;
      }
      if (char === '\n' && parameterDepth === 0 && i > arithmeticEnd) {
        inHeredoc = heredocIndex < pendingHeredocs.length;
      }
    }

    if (char === '\\' && !inSingleQuotes && i + 1 < command.length) {
      if (!heredoc) outer += char + command[i + 1];
      if (command[i + 1] !== '\n') atWordStart = false;
      i += 2;
      continue;
    }

    // Quotes in an expanding heredoc are data, not shell quoting.
    if (!heredoc && char === "'" && !inDoubleQuotes) {
      inSingleQuotes = !inSingleQuotes;
      atWordStart = false;
      outer += char;
      i++;
      continue;
    }

    if (!heredoc && char === '"' && !inSingleQuotes) {
      inDoubleQuotes = !inDoubleQuotes;
      atWordStart = false;
      outer += char;
      i++;
      continue;
    }

    if (!inSingleQuotes && char === '$' && command[i + 1] === '(') {
      const end = findClosingParen(command, i + 2);
      if (end === command.length) complete = false;
      bodies.push(command.slice(i + 2, end));
      outer += substitutionText(heredoc, end);
      atWordStart = false;
      i = end + 1;
      continue;
    }

    if (
      !heredoc &&
      !inSingleQuotes &&
      !inDoubleQuotes &&
      (char === '<' || char === '>') &&
      command[i + 1] === '('
    ) {
      const end = findClosingParen(command, i + 2);
      if (end === command.length) complete = false;
      bodies.push(command.slice(i + 2, end));
      outer += substitutionText(heredoc, end);
      atWordStart = false;
      i = end + 1;
      continue;
    }

    if (!inSingleQuotes && char === '`') {
      const end = findClosingBacktick(command, i + 1);
      if (end === command.length) complete = false;
      // Inside backticks the shell unescapes \` \$ \\ before re-parsing,
      // which is how backtick substitutions nest.
      bodies.push(command.slice(i + 1, end).replace(/\\([`$\\])/g, '$1'));
      outer += substitutionText(heredoc, end);
      atWordStart = false;
      i = end + 1;
      continue;
    }

    if (
      !heredoc &&
      !inSingleQuotes &&
      !inDoubleQuotes &&
      char === '(' &&
      GLUED_SUBSHELL_KEYWORD.test(outer.slice(-6))
    ) {
      outer += ' ';
      atWordStart = true;
    }

    // A `(` in command position opens a subshell, whose body runs just like
    // a substitution's. `((` is arithmetic and `()` defines a function.
    if (
      !runtimeOnly &&
      !heredoc &&
      !inSingleQuotes &&
      !inDoubleQuotes &&
      atWordStart &&
      char === '(' &&
      command[i + 1] !== '(' &&
      (legacyHeredocMask === undefined || legacyHeredocMask[i] === '(')
    ) {
      const end = findClosingParen(command, i + 1);
      const body = command.slice(i + 1, end);
      if (body.trim()) {
        if (end === command.length) complete = false;
        bodies.push(body);
        outer += ' ';
        i = end + 1;
        continue;
      }
    }

    if (!heredoc || char === '\n') outer += char;
    atWordStart =
      !heredoc &&
      !inSingleQuotes &&
      !inDoubleQuotes &&
      parameterDepth === 0 &&
      /[ \t\n;&|()<>]/.test(char);
    i++;
  }

  return {
    outer,
    bodies,
    complete: complete && !inSingleQuotes && !inDoubleQuotes,
  };
}

const UNSUPPORTED_RUNTIME_COMMANDS = new Set([
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'for',
  'while',
  'until',
  'do',
  'done',
  'case',
  'esac',
  'function',
  'select',
  'in',
  '!',
  'eval',
  'alias',
  'unalias',
  'source',
  '.',
  'export',
  'unset',
  'read',
  'set',
  'builtin',
  'command',
  'exec',
  'trap',
  'typeset',
  'declare',
  'local',
  'enable',
]);

/** Reject syntax the best-effort splitter cannot establish as executable code. */
function hasSimpleRuntimeContext(command: string): boolean {
  let quote = '';
  let hasWord = false;
  let needsCommand = false;
  for (let index = 0; index < command.length; index++) {
    const char = command[index]!;
    // Avoid tokenizer/shell disagreements, including escaped newlines.
    if (char === '\\') return false;
    if (quote) {
      if (char === quote) quote = '';
    } else if (char === "'" || char === '"') {
      quote = char;
      hasWord = true;
    } else if (
      /[(){}<>\r]/.test(char) ||
      (char === '#' &&
        (index === 0 || /[ \t\n;&|]/.test(command[index - 1]!))) ||
      (/\s/.test(char) && ![' ', '\t', '\n'].includes(char))
    ) {
      return false;
    } else if (/[;&|]/.test(char)) {
      if (!hasWord) return false;
      const doubled = command[index + 1] === char;
      if (char === '&' && !doubled) return false;
      if (char !== ';' && doubled) index++;
      hasWord = false;
      needsCommand = char !== ';';
    } else if (char === '\n') {
      if (hasWord) needsCommand = false;
      hasWord = false;
    } else if (char !== ' ' && char !== '\t') {
      hasWord = true;
    }
  }
  if (quote || (needsCommand && !hasWord)) return false;
  return splitCommands(command, false).every((segment) => {
    const first = tokenizeRespectingQuotes(segment)[0] ?? '';
    return (
      !wordHasUnprovenSpelling(first) &&
      !UNSUPPORTED_RUNTIME_COMMANDS.has(dequoteShellWord(first)) &&
      !/^[A-Za-z_][A-Za-z0-9_]*=/.test(first)
    );
  });
}

/**
 * Locate the payload of a shell wrapper's command flag (`-c`, `-lc`, `/c`)
 * among its arguments, preserving quotes, or null when absent.
 */
function findWrapperPayload(args: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) return null;
    if (arg === '--') {
      return null;
    }
    if (/^-[A-Za-z]*c$/.test(arg) || arg === '/c' || arg === '/C') {
      // `bash -c -- 'cmd'`: `--` ends the options before the command string.
      const payload = args[i + 1] === '--' ? args[i + 2] : args[i + 1];
      return payload || null;
    }
  }
  return null;
}

function skipEndOfOptions(args: string[]): string[] {
  return dequoteShellWord(args[0] ?? '') === '--' ? args.slice(1) : args;
}

/**
 * The argument words a shell re-parses as a script: a shell wrapper's `-c`
 * payload, every `eval` argument (eval joins them with spaces), or a
 * `trap` action.
 */
function findShellPayloadWords(
  executableName: string,
  args: string[]
): string[] | null {
  if (executableName === 'eval') {
    const words = skipEndOfOptions(args);
    return words.length > 0 ? words : null;
  }
  if (executableName === 'trap') {
    // A lone operand is a signal to reset; `-` resets, `-p`/`-l` print.
    const [action, ...signals] = skipEndOfOptions(args);
    return action !== undefined &&
      signals.length > 0 &&
      !dequoteShellWord(action).startsWith('-')
      ? [action]
      : null;
  }
  if (!SHELL_WRAPPERS.has(executableName.toLowerCase())) return null;
  const payload = findWrapperPayload(args);
  return payload ? [payload] : null;
}

const SHELL_VALUE_OPTIONS = new Set([
  '-o',
  '+o',
  '-O',
  '+O',
  '--rcfile',
  '--init-file',
]);

/**
 * Whether a shell without a `-c` payload reads its script from stdin (a
 * pipe, heredoc, or redirect): it has `-s` or no script operand.
 */
function shellReadsStdin(args: string[]): boolean {
  for (let index = 0; index < args.length; index++) {
    const arg = dequoteShellWord(args[index]!);
    if (/^[0-9]*[<>]/.test(args[index]!)) {
      // A bare operator (`<`, `2>`) takes the next word as its target.
      if (/^[0-9]*[<>&]+$/.test(args[index]!)) index++;
      continue;
    }
    if (arg === '--') return index + 1 >= args.length;
    if (/^-[A-Za-z]*s/.test(arg)) return true;
    if (!/^[-+]/.test(arg)) return false;
    if (SHELL_VALUE_OPTIONS.has(arg)) index++;
  }
  return true;
}

// `source <(...)` and `. /dev/stdin` run code the command line never shows.
const OPAQUE_SCRIPT_PATH = /^\/(?:dev\/(?:stdin|fd\/)|proc\/self\/fd\/)/;

/** Whether a word's value is unknown until the shell expands it. */
function isUnprovenWord(word: string): boolean {
  return word.includes(SUBSTITUTION_MARK) || wordHasUnprovenSpelling(word);
}

/**
 * Whether an invocation runs code extraction cannot list: a script read from
 * stdin or a file descriptor, or a payload whose text is only known once the
 * shell expands it.
 */
function runsOpaqueCode(
  executableName: string,
  args: string[],
  payloadWords: string[] | null
): boolean {
  if (payloadWords) return payloadWords.some(isUnprovenWord);
  if (executableName === 'source' || executableName === '.') {
    const script = skipEndOfOptions(args)[0];
    return (
      script === undefined ||
      isUnprovenWord(script) ||
      OPAQUE_SCRIPT_PATH.test(dequoteShellWord(script))
    );
  }
  return (
    SHELL_WRAPPERS.has(executableName.toLowerCase()) && shellReadsStdin(args)
  );
}

const FIND_EXEC_ACTIONS = new Set(['-exec', '-execdir', '-ok', '-okdir']);

/** The commands `find -exec cmd ... ;` (or `{} +`) runs per match. */
function findExecCommands(executableName: string, args: string[]): string[][] {
  if (executableName !== 'find') return [];
  const commands: string[][] = [];
  const endsAction = (index: number) => {
    const word = dequoteShellWord(args[index]!);
    return (
      word === ';' ||
      (word === '+' && dequoteShellWord(args[index - 1]!) === '{}')
    );
  };
  for (let index = 0; index < args.length; index++) {
    if (!FIND_EXEC_ACTIONS.has(dequoteShellWord(args[index]!))) continue;
    const start = ++index;
    while (index < args.length && !endsAction(index)) index++;
    if (index > start) commands.push(args.slice(start, index));
  }
  return commands;
}

interface ExtractInvocationsOptions {
  /**
   * Also resolve quoting/escaping inside argument words (`rm "-rf" /` ->
   * `rm -rf /`). Defaults to true, matching what the shell hands to the
   * executable. Pass false to keep argument quoting visible so callers can
   * treat quoted text as inert data (the denylist contract).
   */
  dequoteArguments?: boolean;
  /**
   * Preserve path components in argv[0] for exact public-rule matching.
   * Defaults to false for the legacy deny/block matcher, which intentionally
   * compares executable basenames.
   */
  preserveExecutablePath?: boolean;
  /**
   * Respect heredoc expansion context: heredoc redirects and bodies leave
   * argv, and `stdinIsHeredoc` records which invocations read one.
   * Unquoted substitutions also leave argv; `hasSubstitutionWord` records
   * which invocations had one as a whole word.
   */
  respectHeredocs?: boolean;
  /** Runtime findings skip heredoc-marked inputs and wrapper/payload guesses. */
  runtimeOnly?: boolean;
}

interface InvocationContext extends Required<ExtractInvocationsOptions> {
  hasUnprovenArgs: boolean;
  stdinIsHeredoc: boolean;
  hasSubstitutionWord: boolean;
}

interface ExtractedInvocation {
  argv: string[];
  hasUnprovenArgs: boolean;
  /**
   * Every occurrence of this argv reads stdin from a heredoc, directly or
   * through a wrapper. Tracked only with `respectHeredocs`.
   */
  stdinIsHeredoc: boolean;
  /**
   * Every occurrence of this argv had a substitution as a whole word in its
   * command (`python3 $(echo app.py)`), standing in for arguments argv does
   * not show. Wrapper payloads do not inherit it. Tracked only with
   * `respectHeredocs`.
   */
  hasSubstitutionWord: boolean;
}

interface InvocationExtraction {
  invocations: ExtractedInvocation[];
  /**
   * Commands may run that `invocations` does not list: extraction hit its
   * depth or invocation cap, or the command runs an expanded executable or
   * opaque code (`$x`, `... | sh`, `source <(...)`). Deny/block callers
   * must fail closed.
   */
  incomplete: boolean;
}

interface InvocationAccumulator extends InvocationExtraction {
  seen: Map<string, ExtractedInvocation>;
}

function recordInvocation(
  markedWords: readonly string[],
  context: InvocationContext,
  acc: InvocationAccumulator
): void {
  const words = markedWords.map((word) =>
    word.replaceAll(SUBSTITUTION_MARK, ' ')
  );
  const commandWord = words[0]!;
  const executable = context.preserveExecutablePath
    ? resolveExecutableToken(commandWord)
    : normalizeExecutableToken(commandWord);
  const rawArgs = words.slice(1);
  const args = context.dequoteArguments
    ? rawArgs.map(dequoteShellWord)
    : rawArgs;
  const invocation = [executable, ...args];
  const key = JSON.stringify(invocation);
  const existing = acc.seen.get(key);
  if (existing) {
    existing.hasUnprovenArgs ||= context.hasUnprovenArgs;
    existing.stdinIsHeredoc &&= context.stdinIsHeredoc;
    existing.hasSubstitutionWord &&= context.hasSubstitutionWord;
  } else if (acc.invocations.length < MAX_INVOCATIONS) {
    const extracted = {
      argv: invocation,
      hasUnprovenArgs: context.hasUnprovenArgs,
      stdinIsHeredoc: context.stdinIsHeredoc,
      hasSubstitutionWord: context.hasSubstitutionWord,
    };
    acc.seen.set(key, extracted);
    acc.invocations.push(extracted);
  } else {
    acc.incomplete = true;
  }
}

function collectInvocations(
  commandOrWords: string | string[],
  depth: number,
  context: InvocationContext,
  acc: InvocationAccumulator
): void {
  if (
    depth > MAX_RECURSION_DEPTH ||
    acc.invocations.length >= MAX_INVOCATIONS
  ) {
    acc.incomplete = true;
    return;
  }

  if (typeof commandOrWords === 'string') {
    const { outer, bodies, complete } = extractSubstitutionBodies(
      commandOrWords,
      context.respectHeredocs && !context.runtimeOnly,
      context.runtimeOnly
    );
    if (context.runtimeOnly && (!complete || !hasSimpleRuntimeContext(outer)))
      return;
    if (!context.runtimeOnly) {
      for (const body of bodies) {
        collectInvocations(body, depth + 1, context, acc);
      }
    }
    // Marked substitutions pin uncertainty to the segments that hold them.
    const marksSubstitutions = !context.respectHeredocs && !context.runtimeOnly;
    const substitutedContext = { ...context, hasUnprovenArgs: true };
    // Runtime mode skips heredoc inputs entirely. Explicit rules remove known
    // heredocs above and leave uncertain ones visible to their existing matcher.
    for (const segment of splitCommands(
      outer,
      !context.respectHeredocs && !context.runtimeOnly
    )) {
      const trimmed = segment.trim();
      if (!trimmed) continue;
      const tokens = splitGluedCaseArmPatterns(
        tokenizeRespectingQuotes(trimmed)
      );
      const words = context.respectHeredocs
        ? tokens.filter(
            (token) =>
              token !== HEREDOC_STDIN_MARK && token !== SUBSTITUTION_WORD_MARK
          )
        : tokens;
      if (words.length > 0) {
        const substituted =
          bodies.length > 0 &&
          (!marksSubstitutions || trimmed.includes(SUBSTITUTION_MARK));
        collectInvocations(
          words,
          depth,
          {
            ...(substituted ? substitutedContext : context),
            stdinIsHeredoc:
              context.stdinIsHeredoc || tokens.includes(HEREDOC_STDIN_MARK),
            hasSubstitutionWord:
              context.hasSubstitutionWord ||
              tokens.includes(SUBSTITUTION_WORD_MARK),
          },
          acc
        );
      }
    }
    return;
  }

  const expandedEnvWords = context.runtimeOnly
    ? undefined
    : expandEnvSplitStringWords(commandOrWords);
  if (expandedEnvWords) {
    collectInvocations(expandedEnvWords.join(' '), depth + 1, context, acc);
    return;
  }

  const { commandWordIndex: cmdIndex, askOnlyPrefixIndex } = scanCommandWords(
    commandOrWords,
    true
  );
  if (cmdIndex === -1) return;
  if (
    context.runtimeOnly &&
    (cmdIndex !== 0 || wordHasUnprovenSpelling(commandOrWords[0]!))
  )
    return;

  const commandWord = commandOrWords[cmdIndex];
  if (commandWord === undefined) return;

  // `exec cmd` runs `cmd`, but a policy may list `exec` itself.
  if (askOnlyPrefixIndex !== undefined && askOnlyPrefixIndex < cmdIndex) {
    recordInvocation(commandOrWords.slice(askOnlyPrefixIndex), context, acc);
  }
  // A substitution's output names the executable (`$(echo rm) -rf /`).
  if (commandWord.includes(SUBSTITUTION_MARK)) {
    acc.incomplete = true;
    return;
  }
  const executableName = normalizeExecutableToken(commandWord);
  if (!executableName) return;
  if (!context.runtimeOnly && wordHasUnprovenSpelling(commandWord)) {
    acc.incomplete = true;
  }
  recordInvocation(commandOrWords.slice(cmdIndex), context, acc);
  if (context.runtimeOnly) return;

  const rawArgs = commandOrWords.slice(cmdIndex + 1);
  // Words around the outer command are not arguments of the commands it runs.
  const innerContext = { ...context, hasSubstitutionWord: false };
  for (const words of findExecCommands(executableName, rawArgs)) {
    collectInvocations(words, depth + 1, innerContext, acc);
  }
  const payloadWords = findShellPayloadWords(executableName, rawArgs);
  if (runsOpaqueCode(executableName, rawArgs, payloadWords)) {
    acc.incomplete = true;
  }
  if (payloadWords) {
    collectInvocations(
      payloadWords.map(dequoteShellWord).join(' '),
      depth + 1,
      {
        ...innerContext,
        hasUnprovenArgs:
          context.hasUnprovenArgs || payloadWords.some(isUnprovenWord),
      },
      acc
    );
  }
}

/**
 * Retain uncertainty from active substitutions and expanding outer wrappers.
 * Consumers must not trust inner quotes when `hasUnprovenArgs` is true.
 */
export function extractExecutableInvocationsWithContext(
  fullCommand: string,
  options?: ExtractInvocationsOptions
): InvocationExtraction {
  if (
    typeof fullCommand !== 'string' ||
    !fullCommand.trim() ||
    // No heredoc boundary recovery in runtime safety, even for quoted markers.
    (options?.runtimeOnly && fullCommand.includes('<<'))
  ) {
    return { invocations: [], incomplete: false };
  }
  const acc: InvocationAccumulator = {
    invocations: [],
    incomplete: false,
    seen: new Map(),
  };
  collectInvocations(
    fullCommand,
    0,
    {
      dequoteArguments: options?.dequoteArguments ?? true,
      preserveExecutablePath: options?.preserveExecutablePath ?? false,
      respectHeredocs: options?.respectHeredocs ?? false,
      runtimeOnly: options?.runtimeOnly ?? false,
      hasUnprovenArgs: false,
      stdinIsHeredoc: false,
      hasSubstitutionWord: false,
    },
    acc
  );
  return { invocations: acc.invocations, incomplete: acc.incomplete };
}

/**
 * Extract every command invocation a shell would execute for the given
 * command string, recursively descending into command substitutions and
 * shell-wrapper `-c` payloads. Executables are dequoted and path-normalized
 * unless `preserveExecutablePath` is requested.
 */
export function extractExecutableInvocationArgvs(
  fullCommand: string,
  options?: ExtractInvocationsOptions
): string[][] {
  return extractExecutableInvocationsWithContext(
    fullCommand,
    options
  ).invocations.map(({ argv }) => argv);
}

/** Only a bare ripgrep executable needs the bundled binary on the shell PATH. */
export function invokesBareRipgrep(command: string): boolean {
  return extractExecutableInvocationArgvs(command, {
    preserveExecutablePath: true,
  }).some(
    ([executable]) =>
      executable === 'rg' || executable?.toLowerCase() === 'rg.exe'
  );
}

/** Joined-string view retained for legacy deny/block pattern matching. */
export function extractExecutableInvocations(
  fullCommand: string,
  options?: ExtractInvocationsOptions
): string[] {
  return [
    ...new Set(
      extractExecutableInvocationArgvs(fullCommand, options).map((argv) =>
        argv.join(' ').trim()
      )
    ),
  ];
}

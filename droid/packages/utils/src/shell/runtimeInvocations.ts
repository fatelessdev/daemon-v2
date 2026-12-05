/**
 * What a line runs, for the runtime safeguards: the built-in prompts for `rm`
 * on a protected target, recursive `chown` and `chmod`, the power commands
 * and the rest. A finding here only adds a prompt, so the walk reads a
 * statement where it can prove what Bash runs and leaves it unread
 * otherwise: doubt about one statement neither manufactures a finding nor
 * hides the statements the same scan is certain of.
 *
 * The walk divides a line itself rather than through `splitCommands`. That
 * splitter feeds the allow decisions, where dividing too little lets a
 * command through, so it divides at every separator outside quotes: inside
 * an unquoted `${…}`, inside a comment and at the `|` of `>|` too. Read as
 * statements here, those pieces would ask for text Bash never runs. On a
 * line that holds only words, closed quotes, escaped characters and the
 * plain separators, and no line continuation, the two divide alike, which
 * `runtimeInvocations.test.ts` samples.
 */

import {
  scanCommandWords,
  tokenizeRespectingQuotes,
} from './commandExtraction';
import { ENV_ASSIGNMENT, NON_SHELL_WHITESPACE } from './constants';
import {
  extractSubstitutionBodies,
  findClosingBracket,
} from './extractExecutableInvocations';
import {
  dequoteShellWord,
  normalizeExecutableToken,
  resolveExecutableToken,
  wordHasUnprovenSpelling,
} from './normalizeExecutableToken';

// Subshells nested deeper than this stay unread.
const MAX_SUBSHELL_DEPTH = 8;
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

/**
 * Whether a statement's words hold only plain command text: no escape, no
 * compound or redirection syntax, no comment opener, and no quoting this scan
 * could not close. The words before the command word and the arguments after
 * it are judged separately, because their two refusals differ in reach.
 */
function wordsAreProvenText(words: readonly string[]): boolean {
  const text = words.join(' ');
  let quote = '';
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    // Avoid tokenizer/shell disagreements, including escaped newlines.
    if (char === '\\') return false;
    if (quote) {
      if (char === quote) quote = '';
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (
      /[(){}<>`\r]/.test(char) ||
      (char === '#' && (index === 0 || /[ \t\n;&|]/.test(text[index - 1]!)))
    ) {
      return false;
    }
  }
  return !quote;
}

// Bash's redirection operators: `<`, `>`, `>>`, `>|`, `<>`, `<&`, `>&`, the
// here-document `<<` and `<<-` and the here-string `<<<`, each after an
// optional descriptor number, and `&>` and `&>>`. The scan reads each as one
// operator, so its `|` or `&` never ends a statement. A here-document or
// here-string ends what is read. Any other operator is set aside with its
// target when the target is plain text (a file, a descriptor, or `-`); any
// other target, or an operator glued to the word before it, leaves the
// statement unread. `<&` and `>&` copy a descriptor, so Bash takes only a
// number or `-` after them and refuses any other word as an ambiguous
// redirect, running nothing; only `>&word` and `1>&word` name a file, for
// standard output and standard error together.
const REDIRECT_OPERATOR = /^(?:&>>?|[0-9]*(?:>[>|&]?|<(?:<<|<-?|[&>])?))/;
const READ_ENDING_OPERATOR = /^<<[<-]?$/;
const REDIRECT_PLAIN_TARGET = /^[A-Za-z0-9_./@:+,%=-]+$/;
// Bash ends the operator at a `-`, so what follows it is the next word.
const DESCRIPTOR_TARGET = /^(?:-|[0-9]+-?$)/;
const FILE_DUPLICATION = /^(?:0*1)?>&$/;
// The assignment forms Bash reads in command position, of which the walk
// proves only the plain `NAME=` one.
const BASH_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;
// An escaped character first, so an escaped quote never opens a span.
const QUOTED_OR_ESCAPED_TEXT = /\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"/g;
const LEADING_BASH_BLANKS = /^[ \t\n]+/;

/**
 * Index of the quote closing the one at `openIndex`, or -1 when the text ends
 * first. Single quotes hold no escapes; `"..."` and `$'...'` do.
 */
function findClosingQuote(
  text: string,
  openIndex: number,
  escapes: boolean
): number {
  const quote = text[openIndex]!;
  for (let i = openIndex + 1; i < text.length; i++) {
    if (escapes && text[i] === '\\') {
      i++;
      continue;
    }
    if (text[i] === quote) return i;
  }
  return -1;
}

/**
 * Divide a statement list at the operators Bash reads as boundaries, in one
 * left-to-right scan over quotes, unquoted `${…}`, escapes, comments and
 * subshells. A comment runs to the end of its line, a here-document or
 * here-string operator ends what is read, and an unterminated quote (null)
 * refuses the whole input, as a line's boundaries are only known when its
 * quoting is. An unclosed `${` runs to the end of the input, so the
 * statements before it stay read.
 */
function splitRuntimeStatements(text: string): string[] | null {
  const statements: string[] = [];
  let statement = '';
  let parenDepth = 0;
  let atWordStart = true;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (char === '\\') {
      const next = text[i + 1] ?? '';
      i++;
      // A line continuation is removed before the statement is judged.
      if (next === '\n') continue;
      statement += char + next;
      atWordStart = false;
      continue;
    }
    if (char === "'" || char === '"' || (char === '$' && text[i + 1] === "'")) {
      const ansiC = char === '$';
      const end = findClosingQuote(
        text,
        ansiC ? i + 1 : i,
        ansiC || char !== "'"
      );
      if (end === -1) return null;
      statement += text.slice(i, end + 1);
      i = end;
      atWordStart = false;
      continue;
    }
    // An unquoted `${…}` is one span of a word, so Bash reads no boundary
    // inside it.
    if (char === '$' && text[i + 1] === '{') {
      const end = findClosingBracket(text, i + 2, '{');
      statement += text.slice(i, end + 1);
      i = end;
      atWordStart = false;
      continue;
    }
    // A comment runs to the end of its line, inside a subshell too.
    if (char === '#' && atWordStart) {
      const newline = text.indexOf('\n', i);
      if (newline === -1) break;
      i = newline - 1;
      continue;
    }
    const operator = /[<>&]/.test(char)
      ? REDIRECT_OPERATOR.exec(text.slice(i, i + 3))?.[0]
      : undefined;
    if (operator) {
      if (READ_ENDING_OPERATOR.test(operator)) {
        statement = '';
        break;
      }
      statement += operator;
      i += operator.length - 1;
      atWordStart = true;
      continue;
    }
    if (char === '(') parenDepth++;
    if (char === ')' && parenDepth > 0) parenDepth--;
    if (
      parenDepth === 0 &&
      (char === ';' || char === '\n' || char === '|' || char === '&')
    ) {
      if (text[i + 1] === char) i++;
      statements.push(statement);
      statement = '';
      atWordStart = true;
      continue;
    }
    statement += char;
    atWordStart = /[ \t\n;&|()<>]/.test(char);
  }
  statements.push(statement);
  return statements;
}

/**
 * A statement's words with its set-aside redirections removed, or undefined
 * when one of them has a target this scan cannot prove.
 */
function wordsWithoutRedirections(
  tokens: readonly string[]
): string[] | undefined {
  const words: string[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    const operator = REDIRECT_OPERATOR.exec(token)?.[0];
    if (!operator) {
      words.push(token);
      continue;
    }
    const target = token.slice(operator.length) || (tokens[++index] ?? '');
    if (
      !REDIRECT_PLAIN_TARGET.test(target) ||
      (operator.endsWith('&') &&
        !FILE_DUPLICATION.test(operator) &&
        !DESCRIPTOR_TARGET.test(target))
    ) {
      return undefined;
    }
  }
  return words;
}

/**
 * What one statement runs, judged on its own text: the command's words, or
 * which part of the statement refused. `'arguments'` skips this statement
 * alone; `'command'` leaves the rest of the statement list unread, because a
 * command word this scan cannot prove can change what the later text does.
 */
type RuntimeStatement = string[] | 'arguments' | 'command';

function judgeRuntimeStatement(statement: string): RuntimeStatement {
  const tokens = tokenizeRespectingQuotes(statement);
  const words = wordsWithoutRedirections(tokens);
  // When a redirection is not proven none is set aside, so each is judged
  // below as a word.
  const read = words ?? tokens;
  if (read.length === 0) return [];
  // Leading assignments are set aside: the word after them is judged as the
  // statement's first word.
  const assignmentCount = read.findIndex((word) => !ENV_ASSIGNMENT.test(word));
  const first = read[assignmentCount];
  // What can change the text after a statement is its first word (compound
  // syntax or a function header glued to its `()` opens a body, a builtin
  // this scan does not model acts on the shell itself, a spelling this scan
  // cannot prove can be an alias or a function) and an assignment with no
  // command word, which moves a variable. Text this scan cannot prove in
  // the words up to the command word ends the list as well, as in
  // `f () { echo a; rm -rf /; }`, where the header and the `{` stand before
  // `echo`. All of these are judged before any doubt that refuses the
  // statement alone.
  if (
    first === undefined ||
    read
      .slice(0, assignmentCount + 1)
      .some((word) => wordHasUnprovenSpelling(word)) ||
    UNSUPPORTED_RUNTIME_COMMANDS.has(dequoteShellWord(first))
  ) {
    return 'command';
  }
  const { commandWordIndex } = scanCommandWords(
    read.slice(assignmentCount),
    true
  );
  if (
    !wordsAreProvenText(read.slice(0, assignmentCount + commandWordIndex + 1))
  ) {
    return 'command';
  }
  if (
    !words ||
    NON_SHELL_WHITESPACE.test(statement.replace(QUOTED_OR_ESCAPED_TEXT, ''))
  ) {
    return 'arguments';
  }
  const command = words.slice(assignmentCount);
  // The command word stands first: a wrapper (`sudo`, `env`, `time`, …) is
  // not proven to run the word after it.
  return commandWordIndex !== 0 ||
    BASH_ASSIGNMENT.test(first) ||
    !normalizeExecutableToken(first) ||
    !wordsAreProvenText(command.slice(1))
    ? 'arguments'
    : command;
}

/**
 * The body of a literal subshell statement, or undefined when the `(` is not
 * one this scan proves: `((` opens arithmetic, an unclosed `(` runs to the end
 * of the input, and only set-aside redirections, or whitespace the tokenizer
 * drops, may follow the `)`.
 */
function runtimeSubshellBody(statement: string): string | undefined {
  const end = findClosingBracket(statement, 1, '(');
  const tail = judgeRuntimeStatement(statement.slice(end + 1));
  return statement[1] === '(' ||
    end === statement.length ||
    !(Array.isArray(tail) && tail.length === 0)
    ? undefined
    : statement.slice(1, end);
}

/**
 * `text` divided into statements by `splitRuntimeStatements`. Empty
 * statements are dropped; where the scan refuses the input, nothing is left
 * to read.
 */
function runtimeStatementList(text: string): string[] {
  return (splitRuntimeStatements(text) ?? [])
    .map((statement) => statement.replace(LEADING_BASH_BLANKS, ''))
    .filter(Boolean);
}

/**
 * Runtime findings read a statement list statement by statement: uncertainty
 * about one statement must neither manufacture a finding nor hide the
 * statements the same scan is certain of.
 */
function collectRuntimeInvocations(
  statements: readonly string[],
  depth: number,
  argvs: Map<string, string[]>
): void {
  if (depth > MAX_SUBSHELL_DEPTH) return;
  for (const statement of statements) {
    if (statement.startsWith('(')) {
      const body = runtimeSubshellBody(statement);
      if (body === undefined) return;
      collectRuntimeInvocations(runtimeStatementList(body), depth + 1, argvs);
      continue;
    }
    const words = judgeRuntimeStatement(statement);
    if (words === 'command') return;
    if (words === 'arguments' || words.length === 0) continue;
    // Each statement is read once, so the input bounds what is recorded.
    const command: string[] = words;
    const argv = [resolveExecutableToken(command[0]!), ...command.slice(1)];
    argvs.set(JSON.stringify(argv), argv);
  }
}

interface RuntimeInvocations {
  /** What the statements the walk reads run, once per distinct argv. */
  argvs: string[][];
  /**
   * The walk read nothing on the line that can have moved the HOME that `~`
   * expands from: its top-level statement list holds one statement, and the
   * line holds no substitution, as an arithmetic one can assign HOME. A list
   * nested in a subshell takes the line's answer; a statement there can move
   * HOME, so it can only over-ask.
   */
  homeExpansionIsKnown: boolean;
}

/**
 * What a line runs for the runtime safeguards: each statement judged on its
 * own, with neither here-document data nor the command behind a wrapper
 * (`sudo`, `env`, `sh -c '…'`) read. Argument quoting and executable paths
 * stay as written. What `extractSubstitutionBodies` reads as a substitution
 * is set aside first, for the subshell bodies too.
 */
export function extractRuntimeInvocations(command: string): RuntimeInvocations {
  const { outer, bodies } = extractSubstitutionBodies(command, false, true);
  const statements = runtimeStatementList(outer);
  const argvs = new Map<string, string[]>();
  collectRuntimeInvocations(statements, 0, argvs);
  return {
    argvs: [...argvs.values()],
    homeExpansionIsKnown: statements.length === 1 && bodies.length === 0,
  };
}

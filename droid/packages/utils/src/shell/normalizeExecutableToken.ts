/**
 * Normalize an executable token to its bare command name by stripping any
 * quoting/escaping and leading path components. E.g. `"rm"` -> `rm`,
 * `/bin/rm` -> `rm`, `'/usr/bin/git'` -> `git`, `sh"utdown"` -> `shutdown`,
 * `\shutdown` -> `shutdown`. This is the canonical form the shell itself
 * resolves and executes, so denylist/blocklist matching must use it to avoid
 * trivial quote/path/escape evasions.
 */

import { isWindowsPath } from '../paths';

/** Default syntax rejected when proving a shell word literal. */
export const UNPROVEN_UNQUOTED_CHARS = new Set([
  '$',
  '`',
  '{',
  '}',
  '*',
  '?',
  '[',
  ']',
  '(',
  ')',
  '<',
  '>',
  '#',
  ';',
  '&',
  '|',
]);

/**
 * Whether shell syntax or tokenizer ambiguity prevents proving a word literal.
 * Single quotes and escapes are inert; double quotes leave `$` and backticks
 * live. Callers checking only expansion may narrow the unquoted character set.
 */
export function wordHasUnprovenSpelling(
  token: string,
  unquotedChars: ReadonlySet<string> = UNPROVEN_UNQUOTED_CHARS
): boolean {
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < token.length; i++) {
    const char = token[i]!;

    if (inSingle) {
      // Bash keeps this backslash literal, but the tokenizer escapes the quote.
      if (char === '\\' && (i + 1 === token.length || token[i + 1] === "'")) {
        return true;
      }
      if (char === "'") inSingle = false;
      continue;
    }

    if (char === '\\') {
      i++;
      continue;
    }

    if (char === "'" && !inDouble) {
      inSingle = true;
      continue;
    }

    if (char === '"') {
      inDouble = !inDouble;
      continue;
    }

    if (inDouble) {
      if (char === '$' || char === '`') return true;
      continue;
    }

    if (unquotedChars.has(char)) return true;
    // Tilde expansion and zsh `=cmd` expansion only trigger at word start.
    if (i === 0 && (char === '~' || char === '=')) return true;
  }

  return false;
}

/**
 * Remove every layer of matching wrapping quotes from a shell word
 * (`"'ls'"` -> `ls`). A lone quote character is left untouched.
 */
export function stripWrappingQuotes(token: string): string {
  let cmd = token;
  while (
    cmd.length >= 2 &&
    ((cmd.startsWith('"') && cmd.endsWith('"')) ||
      (cmd.startsWith("'") && cmd.endsWith("'")))
  ) {
    cmd = cmd.slice(1, -1);
  }
  return cmd;
}

const ANSI_C_ESCAPES: Readonly<Record<string, string>> = {
  a: '\x07',
  b: '\b',
  e: '\x1b',
  E: '\x1b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
};
const ANSI_C_NUMERIC_ESCAPE =
  /^(?:([0-7]{1,3})|x([0-9A-Fa-f]{1,2})|u([0-9A-Fa-f]{1,4})|U([0-9A-Fa-f]{1,8}))/;

/**
 * Decode the body of a `$'...'` word starting at `start` (just past the
 * opening quote). Returns the text and the index past the closing quote.
 */
function readAnsiCQuoted(
  token: string,
  start: number
): { text: string; end: number } {
  let text = '';
  let i = start;
  while (i < token.length && token[i] !== "'") {
    if (token[i] !== '\\' || i + 1 === token.length) {
      text += token[i++];
      continue;
    }
    const rest = token.slice(i + 1);
    const numeric = ANSI_C_NUMERIC_ESCAPE.exec(rest);
    if (numeric) {
      const [match, octal, ...hex] = numeric;
      const codePoint = octal
        ? Number.parseInt(octal, 8)
        : Number.parseInt(hex.find(Boolean)!, 16);
      text += String.fromCodePoint(Math.min(codePoint, 0x10ffff));
      i += 1 + match.length;
      continue;
    }
    const escaped = rest[0]!;
    // Unknown escapes keep their backslash.
    text +=
      ANSI_C_ESCAPES[escaped] ??
      (/['"?\\]/.test(escaped) ? escaped : `\\${escaped}`);
    i += 2;
  }
  return { text, end: i + 1 };
}

/**
 * Resolve a single shell word the way the shell would: drop quote pairs
 * (including embedded ones like `sh"utdown"`), backslash escapes (like
 * `\shutdown`), and ANSI-C quoting (`$'\x72m'`), keeping the characters
 * they spell.
 */
export function dequoteShellWord(token: string): string {
  let result = '';
  let inSingleQuotes = false;
  let inDoubleQuotes = false;
  let i = 0;

  while (i < token.length) {
    const char = token[i];

    if (
      char === '$' &&
      !inSingleQuotes &&
      !inDoubleQuotes &&
      token[i + 1] === "'"
    ) {
      const { text, end } = readAnsiCQuoted(token, i + 2);
      result += text;
      i = end;
      continue;
    }

    if (inSingleQuotes) {
      if (char === "'") {
        inSingleQuotes = false;
      } else {
        result += char;
      }
      i++;
      continue;
    }

    if (char === '\\' && i + 1 < token.length) {
      const escaped = token[i + 1];
      if (
        inDoubleQuotes &&
        escaped !== '$' &&
        escaped !== '`' &&
        escaped !== '"' &&
        escaped !== '\\' &&
        escaped !== '\n'
      ) {
        result += char;
        i++;
        continue;
      }
      if (escaped !== '\n') {
        result += escaped;
      }
      i += 2;
      continue;
    }

    if (char === "'" && !inDoubleQuotes) {
      inSingleQuotes = true;
      i++;
      continue;
    }

    if (char === '"') {
      inDoubleQuotes = !inDoubleQuotes;
      i++;
      continue;
    }

    result += char;
    i++;
  }

  return result;
}

/**
 * Resolve quoting and escaping while preserving explicit path components.
 * This is the argv[0] spelling used by exact prefix rules.
 */
export function resolveExecutableToken(token: string): string {
  const unquoted = stripWrappingQuotes(token);
  // In a Windows path the backslash is a separator, not a POSIX escape.
  return isWindowsPath(unquoted) ? unquoted : dequoteShellWord(token);
}

export function normalizeExecutableToken(token: string): string {
  let cmd = resolveExecutableToken(token);

  // Strip leading path components (POSIX and Windows separators)
  if (cmd.includes('/')) {
    cmd = cmd.split('/').pop() || cmd;
  }
  if (cmd.includes('\\')) {
    cmd = cmd.split('\\').pop() || cmd;
  }

  return cmd;
}

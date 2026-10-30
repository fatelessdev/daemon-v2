import { dequoteShellWord } from './normalizeExecutableToken';

import type { HeredocDelimiter, ShellCommandSegment } from './types';

/** The rules extractor opts into whole-word quote handling; legacy splitting is unchanged. */
export function* findHeredocDelimiters(
  line: string,
  resolveQuotedWords = false
): Generator<HeredocDelimiter> {
  let inSingleQuotes = false;
  let inDoubleQuotes = false;

  for (let i = 0; i < line.length - 1; i++) {
    const char = line[i];
    if (char === '\\' && !inSingleQuotes) {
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
    if (
      inSingleQuotes ||
      inDoubleQuotes ||
      char !== '<' ||
      line[i + 1] !== '<' ||
      line[i + 2] === '<'
    ) {
      continue;
    }

    let cursor = i + 2;
    const stripTabs = line[cursor] === '-';
    if (stripTabs) cursor++;
    while (line[cursor] === ' ' || line[cursor] === '\t') cursor++;

    const start = cursor;
    const quote =
      line[cursor] === "'" || line[cursor] === '"' ? line[cursor] : '';
    if (resolveQuotedWords) {
      let wordQuote = '';
      while (cursor < line.length) {
        const wordChar = line.charAt(cursor);
        if (wordChar === '\\' && wordQuote !== "'") {
          cursor += 2;
          continue;
        }
        if (wordQuote) {
          if (wordChar === wordQuote) wordQuote = '';
        } else if (wordChar === '$' || wordChar === '`') {
          // Don't guess boundaries or quoting for expansion-shaped words.
          return;
        } else if (wordChar === "'" || wordChar === '"') {
          wordQuote = wordChar;
        } else if (/[\s;&|<>()]/.test(wordChar)) {
          break;
        }
        cursor++;
      }
      if (wordQuote || cursor > line.length) break;
    } else if (quote) {
      cursor++;
      while (cursor < line.length && line[cursor] !== quote) cursor++;
      if (line[cursor] === quote) cursor++;
    } else {
      while (cursor < line.length && !/[\s;&|<>]/.test(line.charAt(cursor))) {
        cursor++;
      }
    }
    const raw = line.slice(start, cursor);
    const delimiter = dequoteShellWord(raw);
    if (delimiter || (resolveQuotedWords && raw)) {
      yield {
        delimiter,
        stripTabs,
        quoted: /['"\\]/.test(raw),
        end: cursor,
      };
    }
    i = cursor;
  }
}

/**
 * Blank heredoc bodies and their terminators with spaces, keeping every other
 * character at its original index.
 */
export function maskHeredocBodies(command: string): string {
  const pending: HeredocDelimiter[] = [];
  return command
    .split(/(?<=\n)/)
    .map((line) => {
      const newline = line.endsWith('\n') ? '\n' : '';
      const content = newline ? line.slice(0, -1).replace(/\r$/, '') : line;
      const active = pending[0];
      if (active) {
        const candidate = active.stripTabs
          ? content.replace(/^\t+/, '')
          : content;
        if (candidate === active.delimiter) pending.shift();
        return line.replace(/[^\n]/g, ' ');
      }
      pending.push(...findHeredocDelimiters(content));
      return line;
    })
    .join('');
}

/**
 * Splits a shell command into a list of individual commands, respecting quotes.
 * This is used to separate chained commands (e.g., using &&, ||, ;).
 * Disable masking when the caller already handled heredoc expansion context.
 */
export function splitCommandsWithOperators(
  command: string,
  maskHeredocs = true
): ShellCommandSegment[] {
  const commandWithoutHeredocBodies = maskHeredocs
    ? maskHeredocBodies(command)
    : command;
  const commands: ShellCommandSegment[] = [];
  let currentCommand = '';
  let separator = '';
  let inSingleQuotes = false;
  let inDoubleQuotes = false;
  let i = 0;

  function append(nextSeparator: string) {
    const raw = currentCommand.trim();
    if (raw) {
      commands.push({ raw, separator });
    }
    currentCommand = '';
    // A newline after &&, || or | continues the same operator.
    if (raw || !['\n', '\r'].includes(nextSeparator)) {
      separator = nextSeparator;
    }
  }

  while (i < commandWithoutHeredocBodies.length) {
    const char = commandWithoutHeredocBodies[i];
    const nextChar = commandWithoutHeredocBodies[i + 1];

    if (
      char === '\\' &&
      !inSingleQuotes &&
      i < commandWithoutHeredocBodies.length - 1
    ) {
      currentCommand += char + commandWithoutHeredocBodies[i + 1];
      i += 2;
      continue;
    }

    if (char === "'" && !inDoubleQuotes) {
      inSingleQuotes = !inSingleQuotes;
    } else if (char === '"' && !inSingleQuotes) {
      inDoubleQuotes = !inDoubleQuotes;
    }

    if (!inSingleQuotes && !inDoubleQuotes) {
      if (
        (char === '&' && nextChar === '&') ||
        (char === '|' && nextChar === '|')
      ) {
        append(char + nextChar);
        i++; // Skip the next character
      } else if (char === '|' && nextChar === '&') {
        // `|&` is `2>&1 |`: still a pipe, not a pipe followed by `&`.
        append('|');
        i++;
      } else if (
        char === ';' ||
        char === '|' ||
        char === '\n' ||
        char === '\r'
      ) {
        append(char);
      } else if (char === '&') {
        // Check if this & is part of a redirection operator
        if (nextChar === '>') {
          // This is &> redirection, don't split
          currentCommand += char;
        } else if (/\d>$/.test(currentCommand.slice(-2))) {
          // This is part of a file descriptor redirection like 2>&1, don't split
          currentCommand += char;
        } else if (nextChar !== '&') {
          // This is a background operator, split here
          append(char);
        } else {
          currentCommand += char;
        }
      } else {
        currentCommand += char;
      }
    } else {
      currentCommand += char;
    }
    i++;
  }

  append('');
  return commands;
}

export function splitCommands(command: string, maskHeredocs = true): string[] {
  return splitCommandsWithOperators(command, maskHeredocs).map(
    ({ raw }) => raw
  );
}

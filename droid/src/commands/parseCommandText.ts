import shellQuote from 'shell-quote';

import { logWarn } from '@factory/logging';

const MAX_SLASH_COMMAND_LENGTH = 8192;

function normalizeCommandText(commandText: string): string | null {
  const trimmed = commandText.trim();
  if (!trimmed) {
    return null;
  }

  const normalizedText = trimmed.startsWith('/')
    ? trimmed.slice(1).trimStart()
    : trimmed;
  return normalizedText || null;
}

/**
 * Extracts a bounded slash-command candidate name without parsing arguments.
 *
 * Use before shell tokenization to check whether the registry owns the input.
 */
export function extractSlashCommandName(commandText: string): string | null {
  const normalizedText = normalizeCommandText(commandText);
  if (
    normalizedText === null ||
    normalizedText.length > MAX_SLASH_COMMAND_LENGTH
  ) {
    return null;
  }

  const firstWhitespace = normalizedText.search(/\s/);
  const commandName =
    firstWhitespace === -1
      ? normalizedText
      : normalizedText.slice(0, firstWhitespace);
  return commandName.toLowerCase();
}

/**
 * Whether submitted text addresses the slash-command registry rather than the
 * agent. A dropped or pasted path such as `/Users/me/file.zip`,
 * `/Shared\ Files/report.pdf`, or `/.env` also starts with `/`, but no command
 * name contains a path separator or starts with `.` or `~`, so those inputs are
 * prompts, not unknown commands. Shell-escaped whitespace (`\ `) stays inside
 * the first token, as it does in a dropped path.
 */
export function isSlashCommandInput(text: string): boolean {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('/')) {
    return false;
  }
  const firstToken = /^(?:\\\s|\S)*/.exec(trimmed.slice(1))?.[0] ?? '';
  return !/[/\\]/.test(firstToken) && !/^[.~]/.test(firstToken);
}

export function parseCommandText(
  commandText: string
): { commandName: string; args: string[] } | null {
  const normalizedText = normalizeCommandText(commandText);
  if (
    normalizedText === null ||
    normalizedText.length > MAX_SLASH_COMMAND_LENGTH
  ) {
    return null;
  }

  let parts: string[];
  try {
    parts = shellQuote.parse(normalizedText).map((part) => part.toString());
  } catch {
    // shell-quote throws synchronously on inputs containing shell-substitution
    // syntax (e.g. `${error:msg}` in a TS template literal), which is common
    // in pasted code that happens to start with "/". Treat unparseable input
    // as "not a slash command" rather than crashing the CLI.
    // Static message only — input content and the thrown error message may
    // contain user paste data, which the CMEK logging policy forbids.
    logWarn(
      'parseCommandText: shell-quote parse failed, treating input as chat message'
    );
    return null;
  }

  if (parts.length === 0) {
    return null;
  }

  return {
    commandName: parts[0].toLowerCase(),
    args: parts.slice(1),
  };
}

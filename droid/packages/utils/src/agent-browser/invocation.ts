const AGENT_BROWSER_COMMAND = 'agent-browser';

// Reserved words that can precede a command inside compound shell commands,
// such as `if [ -n "$X" ]; then agent-browser open <url>; fi`.
const SHELL_COMMAND_KEYWORDS = ['do', 'else', 'then'];

function isWhitespace(char: string | undefined): boolean {
  return char !== undefined && /\s/.test(char);
}

function isCommandBoundary(char: string | undefined): boolean {
  return (
    char === ';' ||
    char === '|' ||
    char === '&' ||
    char === '(' ||
    char === ')' ||
    char === '\n'
  );
}

function isNameStart(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z_]/.test(char);
}

function isNamePart(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z0-9_]/.test(char);
}

function skipWhitespace(value: string, start: number): number {
  let cursor = start;
  while (cursor < value.length && isWhitespace(value[cursor])) {
    cursor += 1;
  }
  return cursor;
}

function skipShellWord(command: string, start: number): number {
  let cursor = start;
  let quote: '"' | "'" | null = null;
  let escaped = false;

  while (cursor < command.length) {
    const char = command[cursor];

    if (escaped) {
      escaped = false;
      cursor += 1;
      continue;
    }

    if (char === '\\' && quote !== "'") {
      escaped = true;
      cursor += 1;
      continue;
    }

    if (quote) {
      if (char === quote) quote = null;
      cursor += 1;
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      cursor += 1;
      continue;
    }

    if (isWhitespace(char) || isCommandBoundary(char)) break;
    cursor += 1;
  }

  return cursor;
}

function skipAssignmentWord(command: string, start: number): number {
  if (!isNameStart(command[start])) return start;

  let cursor = start + 1;
  while (cursor < command.length && isNamePart(command[cursor])) {
    cursor += 1;
  }

  if (command[cursor] !== '=') return start;

  cursor += 1;
  return skipShellWord(command, cursor);
}

function hasShellWordAt(command: string, index: number, word: string): boolean {
  return (
    command.slice(index, index + word.length) === word &&
    (index + word.length === command.length ||
      isWhitespace(command[index + word.length]) ||
      isCommandBoundary(command[index + word.length]))
  );
}

function findShellKeywordAt(
  command: string,
  index: number
): string | undefined {
  return SHELL_COMMAND_KEYWORDS.find((word) =>
    hasShellWordAt(command, index, word)
  );
}

function skipCommandPrefix(command: string, start: number): number {
  let cursor = skipWhitespace(command, start);

  while (cursor < command.length) {
    const keyword = findShellKeywordAt(command, cursor);
    if (keyword) {
      cursor = skipWhitespace(command, cursor + keyword.length);
      continue;
    }
    const nextCursor = skipAssignmentWord(command, cursor);
    if (nextCursor === cursor) break;
    cursor = skipWhitespace(command, nextCursor);
  }

  return cursor;
}

function findCommandIndex(command: string, start: number): number {
  let cursor = skipCommandPrefix(command, start);
  if (!hasShellWordAt(command, cursor, 'env')) return cursor;

  cursor = skipWhitespace(command, skipShellWord(command, cursor));
  while (cursor < command.length) {
    const assignmentEnd = skipAssignmentWord(command, cursor);
    if (assignmentEnd !== cursor) {
      cursor = skipWhitespace(command, assignmentEnd);
      continue;
    }

    const optionEnd = skipShellWord(command, cursor);
    const option = command.slice(cursor, optionEnd);
    if (option === '--') return skipWhitespace(command, optionEnd);
    if (option === '-u' || option === '--unset') {
      cursor = skipWhitespace(command, optionEnd);
      cursor = skipWhitespace(command, skipShellWord(command, cursor));
      continue;
    }
    if (
      option.startsWith('--unset=') ||
      (option.startsWith('-u') && option.length > 2) ||
      option === '-i' ||
      option === '--ignore-environment'
    ) {
      cursor = skipWhitespace(command, optionEnd);
      continue;
    }
    break;
  }

  return cursor;
}

function findNextCommandBoundary(
  command: string,
  start: number
): number | null {
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (let cursor = start; cursor < command.length; cursor += 1) {
    const char = command[cursor];

    if (escaped) {
      escaped = false;
      continue;
    }

    if (char === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }

    if (quote) {
      if (char === quote) quote = null;
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }

    if (isCommandBoundary(char)) return cursor;
  }

  return null;
}

function skipBoundaryOperator(command: string, boundaryIndex: number): number {
  const char = command[boundaryIndex];
  const nextChar = command[boundaryIndex + 1];
  if (
    (char === '&' && nextChar === '&') ||
    (char === '|' && nextChar === '|')
  ) {
    return boundaryIndex + 2;
  }

  return boundaryIndex + 1;
}

/** Whether any command in a shell command line invokes `agent-browser`. */
export function isAgentBrowserCommand(command: string): boolean {
  let segmentStart = 0;

  while (segmentStart < command.length) {
    if (
      hasShellWordAt(
        command,
        findCommandIndex(command, segmentStart),
        AGENT_BROWSER_COMMAND
      )
    ) {
      return true;
    }

    const boundaryIndex = findNextCommandBoundary(command, segmentStart);
    if (boundaryIndex === null) return false;
    segmentStart = skipBoundaryOperator(command, boundaryIndex);
  }

  return false;
}

// Factory's skill opens with this line. While AGENT_BROWSER_SESSION is
// non-empty, shells skip its `$(…)` fallback, so it changes no agent-browser
// setting. Only a leading copy is dropped, because an earlier statement in the
// same command could have unset the variable.
const SESSION_DEFAULT_EXPORT =
  /^\s*export\s+AGENT_BROWSER_SESSION="\$\{AGENT_BROWSER_SESSION:-\$\(agent-browser\s+session\s+id(?:\s+--(?:scope|prefix)\s+[\w-]+)*\)\}"\s*(?:;|&&|\n)/;

/**
 * `command` without a leading skill export that cannot change `session`.
 * @public
 */
export function withoutSessionDefaultExport(
  command: string,
  session: string | undefined
): string {
  return session ? command.replace(SESSION_DEFAULT_EXPORT, '') : command;
}

function* agentBrowserInvocations(command: string) {
  let segmentStart = 0;

  while (segmentStart < command.length) {
    const index = findCommandIndex(command, segmentStart);
    const boundaryIndex = findNextCommandBoundary(command, segmentStart);
    if (hasShellWordAt(command, index, AGENT_BROWSER_COMMAND)) {
      const words: string[] = [];
      let cursor = skipWhitespace(
        command,
        index + AGENT_BROWSER_COMMAND.length
      );
      while (cursor < (boundaryIndex ?? command.length)) {
        const end = skipShellWord(command, cursor);
        if (end === cursor) break;
        words.push(command.slice(cursor, end));
        cursor = skipWhitespace(command, end);
      }
      yield {
        prefix: command.slice(segmentStart, index),
        words,
        start: index,
        end: cursor,
      };
    }
    if (boundaryIndex === null) return;
    segmentStart = skipBoundaryOperator(command, boundaryIndex);
  }
}

function unquote(word: string): string {
  return (word.startsWith('"') && word.endsWith('"')) ||
    (word.startsWith("'") && word.endsWith("'"))
    ? word.slice(1, -1)
    : word;
}

/**
 * Whether every agent-browser call in `command` is `read <url>`, which
 * fetches the page over HTTP instead of reading it from the browser.
 */
export function readsUrlsOnly(command: string): boolean {
  const invocations = [...agentBrowserInvocations(command)];
  return (
    invocations.length > 0 &&
    invocations.every(({ words }) => {
      const remaining = words.values();
      let subcommand = remaining.next().value ?? '';
      // Only skip output flags, never a connection or session option.
      while (
        /^--(?:json|debug|content-boundaries)$/.test(unquote(subcommand))
      ) {
        subcommand = remaining.next().value ?? '';
      }
      if (unquote(subcommand) !== 'read') return false;
      for (const rawWord of remaining) {
        // Redirections and their filenames are shell syntax, not read's URL.
        // Check the raw word so quoted or escaped operators remain arguments.
        if (/^(?:\d*|&)[<>]/.test(rawWord)) {
          if (/^(?:\d*|&)(?:>>?|<<?|<>|>\|)$/.test(rawWord)) remaining.next();
          continue;
        }
        return /^[^-]/.test(unquote(rawWord));
      }
      return false;
    })
  );
}

/** Which browser a command line drives when Factory may apply its defaults. */
type AgentBrowserConnection = 'default' | 'external';

// agent-browser reads a ws(s)/http(s) endpoint as a URL and anything else as a
// port. Expansions are excluded so the target is known before the shell runs.
function isLiteralEndpoint(word: string): boolean {
  return /^(?:\d+|(?:wss?|https?):\/\/[^\s"'`$\\]+)$/.test(unquote(word));
}

function getInvocationConnection(
  words: string[],
  cdpUrl: string
): AgentBrowserConnection | undefined {
  let desktop = false;
  let external = false;
  let commandWord = true;
  const remaining = words.values();
  for (const rawWord of remaining) {
    const word = unquote(rawWord);
    const singleQuotedLiteral = /^'[^']*'$/.test(rawWord);
    if (commandWord && word === 'connect') {
      const endpoint = remaining.next().value;
      if (
        endpoint === undefined ||
        unquote(endpoint) === cdpUrl ||
        !isLiteralEndpoint(endpoint)
      )
        return undefined;
      external = true;
      commandWord = false;
      continue;
    }
    commandWord = false;
    if (
      /^--(?:session|auto-connect|provider|engine|profile|config|pin-tab|no-pin-tab|headed|headless|namespace)(?:=|$)|^-p|^(?:connect|batch|mcp|chat)$/.test(
        word
      )
    )
      return undefined;
    if (word === '--cdp' || word.startsWith('--cdp=')) {
      const value =
        word === '--cdp' ? remaining.next().value : word.slice('--cdp='.length);
      if (value === undefined) return undefined;
      if (
        unquote(value) === cdpUrl ||
        ((word === '--cdp' || !rawWord.startsWith("'")) &&
          /^"?\$(?:(?:env:)?AGENT_BROWSER_CDP|\{(?:env:)?AGENT_BROWSER_CDP\})"?$/.test(
            value
          ))
      )
        desktop = true;
      else if (isLiteralEndpoint(value)) external = true;
      else return undefined;
    } else if (
      (/[$`]/.test(word) && !singleQuotedLiteral) ||
      (/^[-'"\\]/.test(word) && /['"\\]/.test(word.split('=', 1)[0] ?? ''))
    ) {
      return undefined;
    }
  }
  if (desktop && external) return undefined;
  return external ? 'external' : 'default';
}

/**
 * `default` when every invocation uses Factory's desktop endpoint, `external`
 * when every invocation names another browser by a literal port or URL, and
 * undefined for anything else, including mixed command lines, so explicit
 * session and pin choices stay untouched. Stricter than the idle-timeout
 * check: any word that could expand or be quoted into an option disqualifies
 * the command.
 */
export function getAgentBrowserConnection(
  command: string,
  cdpUrl: string
): AgentBrowserConnection | undefined {
  // Any AGENT_BROWSER_ name that is not a `$` expansion may be a write
  // (`set -gx`, `setenv`, `unset -v`, `Env:` drive paths, ...).
  if (
    /\bAGENT_BROWSER_\w+\}?\s*\+?=|(?<![\w$]|\$\{|\$env:|\$\{env:)AGENT_BROWSER_/i.test(
      command
    ) ||
    /\b(?:Remove-Item|Clear-Item|Set-Item|New-Item|SetEnvironmentVariable)\b/i.test(
      command
    )
  )
    return undefined;
  const invocations = [...agentBrowserInvocations(command)];
  // A mention outside a parsed invocation (`bash -c '…'`, `npx`, `time`,
  // `{ …; }`, a path) would still inherit the pin environment.
  for (const mention of command.matchAll(
    /(?<![\w-])agent-browser(?![\w-])/gi
  )) {
    if (
      !invocations.some(
        ({ start, end }) => mention.index >= start && mention.index < end
      )
    )
      return undefined;
  }
  let connection: AgentBrowserConnection | undefined;
  for (const { prefix, words } of invocations) {
    if (
      /AGENT_BROWSER_/i.test(prefix) ||
      /(?:^|\s)(?:-i|--ignore-environment)(?:\s|$)/.test(prefix)
    )
      return undefined;
    const invocationConnection = getInvocationConnection(words, cdpUrl);
    if (
      !invocationConnection ||
      (connection !== undefined && connection !== invocationConnection)
    )
      return undefined;
    connection = invocationConnection;
  }
  return connection;
}

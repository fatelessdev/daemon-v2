import { isServiceAccountId } from '../organization/serviceAccounts';

const SOFTWARE_FACTORY_BRANCH_CHANGE_ID_LENGTH = 12;

/**
 * Branch a change's implementation is pushed to and its pull request opened
 * from: `sf/<first 12 hex of the change id>`.
 */
export function buildSoftwareFactoryChangeBranch(changeId: string): string {
  return `sf/${changeId.replaceAll('-', '').slice(0, SOFTWARE_FACTORY_BRANCH_CHANGE_ID_LENGTH)}`;
}

/**
 * Branch format used before the short one. Pull requests opened then still
 * live on it, so anything that pushes to a change's branch has to accept
 * whichever of the two already exists on the remote.
 */
export function buildSoftwareFactoryLegacyChangeBranch({
  changeId,
  workstreamSlug,
}: {
  changeId: string;
  workstreamSlug: string;
}): string {
  return `sf/${workstreamSlug}/${changeId}`;
}

// A shell word that is taken literally: no expansion, substitution, escape, or
// operator can hide inside it.
const LITERAL_SHELL_WORD = String.raw`(?:"[^"$\x60\\]*"|'[^']*'|[^\s"'$\x60\\;&|<>()]+)`;
const SHELL_ASSIGNMENT = String.raw`[A-Za-z_]\w*=${LITERAL_SHELL_WORD}?`;
const DROID_EXECUTABLE_NAME = String.raw`droid(?:-dev|-local)?(?:\.exe)?`;
// A literal path to the executable: bare, or quoted when the path holds
// spaces, with POSIX or Windows separators.
const DROID_EXECUTABLE = String.raw`(?:"(?:[^"$\x60]*[/\\])?${DROID_EXECUTABLE_NAME}"|'(?:[^']*[/\\])?${DROID_EXECUTABLE_NAME}'|(?:[^\s"'$\x60;&|<>()]*[/\\])?${DROID_EXECUTABLE_NAME})`;
// Agents launch the CLI through the app-bundled binary path, environment
// prefixes, or after a literal `cd`. None of these write to stdout, so the
// output is still exactly what the Software Factory command printed.
const SOFTWARE_FACTORY_CLI_LAUNCH = new RegExp(
  String.raw`^\s*(?:cd\s+${LITERAL_SHELL_WORD}\s*&&\s*)?` +
    String.raw`(?:${SHELL_ASSIGNMENT}\s+)*` +
    String.raw`(?:env(?:\s+(?:-u\s+[A-Za-z_]\w*|-i|${SHELL_ASSIGNMENT}))*\s+)?` +
    String.raw`${DROID_EXECUTABLE}(?=\s)`
);
// Matched against the arguments that follow the launched `droid` executable.
const SOFTWARE_FACTORY_WORKSTREAM_CREATE_COMMAND =
  /^\s+(?:sf|software-factory)\s+db-create-workstream(?:\s|$)/;

/**
 * The arguments after the `droid` executable when a shell command launches the
 * CLI in a way that leaves its stdout untouched, or undefined otherwise.
 */
export function getSoftwareFactoryCliArguments(
  command: string
): string | undefined {
  const launch = SOFTWARE_FACTORY_CLI_LAUNCH.exec(command);
  return launch ? command.slice(launch[0].length) : undefined;
}

/** Whether a shell command creates a workstream through either CLI alias. */
export function isSoftwareFactoryWorkstreamCommand(command: string): boolean {
  return SOFTWARE_FACTORY_WORKSTREAM_CREATE_COMMAND.test(
    getSoftwareFactoryCliArguments(command) ?? ''
  );
}

/** Execute output without the exit-status trailer the shell appends, trimmed. */
export function normalizeSoftwareFactoryOutput(output: string): string {
  // Start at the literal footer, not every preceding newline. Trimming removes
  // its whitespace without quadratic backtracking on newline-heavy output.
  return output
    .replace(/\[Process exited with code \d+\]\s*$/i, '')
    .replace(/exited with code:?\s*\d+\s*$/i, '')
    .trim();
}

function parseSoftwareFactoryJsonOutput(
  output: string
): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Array.isArray(parsed) ||
    !('ok' in parsed) ||
    parsed.ok !== true
  ) {
    return undefined;
  }
  return { ...parsed };
}

/**
 * The `{ ok: true, ... }` object a Software Factory command printed, read from
 * its Execute output with the trailing exit-status line removed.
 */
export function parseSoftwareFactoryCommandOutput(
  output: string
): Record<string, unknown> | undefined {
  return parseSoftwareFactoryJsonOutput(normalizeSoftwareFactoryOutput(output));
}

const WORKSTREAM_DISPLAY_COMMAND_LIMIT = 65_536;
const WORKSTREAM_DISPLAY_OUTPUT_LIMIT = 262_144;
const WORKSTREAM_DISPLAY_DEPTH_LIMIT = 64;
const DISPLAY_DROID_TOKEN =
  /(?:^|[\s"'`/\\([{,;=])droid(?:-dev|-local)?(?:\.exe)?(?=$|[\s"'`,;)\]}])/;
const DISPLAY_FACTORY_TOKEN =
  /(?:^|[\s"'`([{,;=])(?:sf|software-factory)(?=$|[\s"'`,;)\]}])/;
const DISPLAY_CREATE_TOKEN =
  /(?:^|[\s"'`([{,;=])db-create-workstream(?=$|[\s"'`,;)\]}])/;

/** Display prefilter only: tokens in a wrapper are not proof of execution. */
export function isSoftwareFactoryWorkstreamDisplayCommand(
  command: string
): boolean {
  return (
    isSoftwareFactoryWorkstreamCommand(command) ||
    (command.length <= WORKSTREAM_DISPLAY_COMMAND_LIMIT &&
      DISPLAY_DROID_TOKEN.test(command) &&
      DISPLAY_FACTORY_TOKEN.test(command) &&
      DISPLAY_CREATE_TOKEN.test(command))
  );
}

/**
 * Display-only recovery of one complete envelope surrounded by plain output.
 * Never use this for creation announcements or other execution evidence.
 * Callers must still validate the full workstream schema.
 */
export function parseSoftwareFactoryWorkstreamDisplayOutput(
  output: string
): Record<string, unknown> | undefined {
  const text = normalizeSoftwareFactoryOutput(output);
  const strict = parseSoftwareFactoryJsonOutput(text);
  if (strict || output.length > WORKSTREAM_DISPLAY_OUTPUT_LIMIT) return strict;

  const stack: string[] = [];
  let start = -1;
  let end = -1;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === '{' || char === '[') {
      if (stack.length === 0) {
        // An array or a second root is ambiguous; never salvage its children.
        if (char !== '{' || start !== -1) return undefined;
        start = index;
      }
      stack.push(char);
      if (stack.length > WORKSTREAM_DISPLAY_DEPTH_LIMIT) return undefined;
    } else if (char === '}' || char === ']') {
      if (stack.pop() !== (char === '}' ? '{' : '[')) return undefined;
      if (stack.length === 0) end = index + 1;
    }
  }
  if (inString || stack.length || start === -1 || end === -1) return undefined;
  // Only one candidate parse, after checking the entire bounded output.
  return parseSoftwareFactoryJsonOutput(text.slice(start, end));
}

/**
 * The human a workstream belongs to: its owner when that is a person, else
 * (a service account is never a recipient or a "Yours" match) the operator who
 * created it through the service account. `undefined` when neither resolves
 * to a person, so callers treat the row as nobody's. Shared by the inbox
 * recipient routing and the frontend ownership filter so they cannot drift.
 */
export function getWorkstreamHumanOwnerId(workstream: {
  userId?: string;
  createdByOperatorUserId?: string;
}): string | undefined {
  const { userId, createdByOperatorUserId } = workstream;
  const candidate =
    userId !== undefined && isServiceAccountId(userId)
      ? createdByOperatorUserId
      : userId;
  return candidate === undefined || isServiceAccountId(candidate)
    ? undefined
    : candidate;
}

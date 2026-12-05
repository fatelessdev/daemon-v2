import {
  getExecuteExitCode,
  stripExecuteExitSuffix,
  stripExecuteFailedLine,
} from '@factory/utils/shell';
import { stripErrorEnvelope } from '@factory/utils/toolCallGrouping';

import { EXECUTE_MISSING_RISK_PARAMS_REJECTION_PREFIX } from '@/constants/constants';
import { getI18n } from '@/i18n';
import { displayWidth as getDisplayWidth } from '@/utils/displayWidth';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
import { truncateLongLine } from '@/utils/truncate';

const MAX_EXECUTE_ERROR_LINES = 5;
const MAX_EXECUTE_DETAILED_VIEW_LINES = 200;

export function formatExecutePreviewLine(
  line: string,
  { contentWidth, prefix = '' }: { contentWidth: number; prefix?: string }
): string {
  return truncateLongLine(
    sanitizeTerminalDisplayText(line),
    Math.floor(contentWidth) - getDisplayWidth(prefix)
  );
}

export function getTextLineWindow(
  text: string | undefined | null,
  {
    maxLines = MAX_EXECUTE_DETAILED_VIEW_LINES,
    direction = 'start',
  }: { maxLines?: number; direction?: 'start' | 'end' } = {}
): {
  displayText: string;
  isTruncated: boolean;
  totalLines: number;
  shownLineCount: number;
  hiddenLineCount: number;
} {
  if (!text) {
    return {
      displayText: '',
      isTruncated: false,
      totalLines: 0,
      shownLineCount: 0,
      hiddenLineCount: 0,
    };
  }

  const lines = text.split('\n');
  const totalLines = lines.length;

  if (totalLines <= maxLines) {
    return {
      displayText: text,
      isTruncated: false,
      totalLines,
      shownLineCount: totalLines,
      hiddenLineCount: 0,
    };
  }

  const displayLines =
    direction === 'start'
      ? lines.slice(0, maxLines)
      : lines.slice(totalLines - maxLines);

  return {
    displayText: displayLines.join('\n'),
    isTruncated: true,
    totalLines,
    shownLineCount: displayLines.length,
    hiddenLineCount: totalLines - displayLines.length,
  };
}

/**
 * Matches the Execute risk-param policy denial (with or without the stored
 * "Error: " prefix) so display surfaces can soften it: the raw reason is
 * corrective feedback for the model, not the user. The match is a strict
 * prefix check, so a real command failure whose output merely mentions the
 * denial text keeps its normal error rendering.
 */
export function isExecuteMissingRiskParamsRejection(text: string): boolean {
  const message = text.startsWith('Error: ') ? text.slice(7) : text;
  return message.startsWith(EXECUTE_MISSING_RISK_PARAMS_REJECTION_PREFIX);
}

export function truncateExecuteErrorForDisplay(errorMessage: string): string {
  if (!errorMessage) return errorMessage;

  const message = errorMessage.startsWith('Error: ')
    ? errorMessage.slice(7)
    : errorMessage;

  const lines = message.split('\n').filter((line) => line.trim() !== '');

  if (lines.length <= MAX_EXECUTE_ERROR_LINES) {
    return errorMessage;
  }

  const firstLines = lines.slice(0, MAX_EXECUTE_ERROR_LINES);
  const remainingLineCount = lines.length - MAX_EXECUTE_ERROR_LINES;

  const prefix = errorMessage.startsWith('Error: ') ? 'Error: ' : '';
  return `${prefix}${firstLines.join('\n')}\n${getI18n().t('common:toolDisplay.execute.andMoreLines', { count: remainingLineCount })}`;
}

/** A failed command's label, with the exit code it gave where it gave one. */
export function getExecuteFailedLabel(code: number | string | null): string {
  return code === null
    ? getI18n().t('common:toolDisplay.execute.summaryFailed')
    : getI18n().t('common:toolDisplay.execute.summaryFailedWithCode', { code });
}

/** The first non-empty line of `text` that `accept` takes, trimmed. */
export function findLine(
  text: string,
  accept: (line: string) => boolean = () => true
): string | undefined {
  let start = 0;
  while (start <= text.length) {
    const end = text.indexOf('\n', start);
    const line = text.slice(start, end === -1 ? undefined : end).trim();
    if (line !== '' && accept(line)) return line;
    if (end === -1) return undefined;
    start = end + 1;
  }
  return undefined;
}

/** The last non-empty line of `text`, trimmed. */
function findLastLine(text: string): string | undefined {
  let end = text.length;
  while (end > 0) {
    const newline = text.lastIndexOf('\n', end - 1);
    const line = text.slice(newline + 1, end).trim();
    if (line !== '') return line;
    end = newline;
  }
  return undefined;
}

/**
 * The note Execute appends after a command's output when the sandbox blocked
 * its network access, which makes the call fail whatever its exit code.
 */
const SANDBOX_NETWORK_DENIAL_PREFIX = 'Sandbox: network access was denied to: ';

/** A line of command output that reads as an error: `error TS2304`, `FAIL a.test.ts`, `ValueError: x`. */
const ERROR_LIKE_LINE =
  /(?:error|exception)s?\b|\b(?:fail(?:ed|ure|s)?|fatal|panic(?:ked)?|denied|cannot|could not|not found|no such)\b|ERR!/i;

/** A count that says nothing went wrong: `0 errors`, `no failures`. */
const ZERO_ERROR_COUNT =
  /\b(?:0|no) (?:errors?|exceptions?|fail(?:ed|ures?|s)?)\b/gi;

/** The command a package manager or shell echoes before it runs: `> vitest run src/error.test.ts`. */
const ECHOED_COMMAND_LINE = /^[>$] /;

function isErrorLikeLine(line: string): boolean {
  return (
    !ECHOED_COMMAND_LINE.test(line) &&
    ERROR_LIKE_LINE.test(line.replace(ZERO_ERROR_COUNT, ''))
  );
}

/**
 * Why a command failed: the sandbox denial Execute noted, else Execute's own
 * message where it gave one (a timeout, a signal), else the first output line
 * that reads as an error, else the last, since tools print a banner first
 * and their verdict last.
 */
export function getCommandErrorLine(result: string): string | undefined {
  const text = stripExecuteExitSuffix(stripErrorEnvelope(result)).trimStart();
  const last = findLastLine(text);
  if (last?.startsWith(SANDBOX_NETWORK_DENIAL_PREFIX)) return last;
  const output = stripExecuteFailedLine(text);
  if (output === text) return findLine(text);
  return findLine(output, isErrorLikeLine) ?? findLastLine(output);
}

export function filterExitCodeZeroFromDisplay(text: string): string {
  if (!text) return text;

  return getExecuteExitCode(text) === 0
    ? stripExecuteExitSuffix(text)
    : text.trimEnd();
}

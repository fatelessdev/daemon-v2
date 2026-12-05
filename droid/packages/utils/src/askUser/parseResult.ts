import { PENDING_QUEUED_ASK_USER_HEADING } from './constants';

import type { AskUserResultEntry } from './types';

// A marker opens a field only at the start of a line; every other line, blank
// ones included, continues the open field because answers and questions may
// span several lines and paragraphs.
const QUESTION_LINE_RE = /^(?:\d+\.\s*)?\[question\][ \t]*(.*)$/i;
const ANSWER_LINE_RE = /^\[answer\][ \t]*(.*)$/i;
const LEADING_BACKSLASHES_RE = /^\\+/;

/**
 * Whether a line of a question or answer, less any leading backslashes,
 * would read as a marker or as the pending list's heading.
 */
function isMarkerLikeLine(line: string): boolean {
  const bare = line.replace(LEADING_BACKSLASHES_RE, '');
  return (
    QUESTION_LINE_RE.test(bare) ||
    ANSWER_LINE_RE.test(bare) ||
    bare === PENDING_QUEUED_ASK_USER_HEADING
  );
}

/**
 * A question or answer as result text. A later line that would read as a
 * marker gets one more leading backslash, which `parseAskUserResult` takes
 * off, so a pasted `[answer] ...` line stays part of its answer.
 */
function formatField(text: string): string {
  const [first = '', ...rest] = text.split(/\r?\n/);
  return [
    first,
    ...rest.map((line) => (isMarkerLikeLine(line) ? `\\${line}` : line)),
  ].join('\n');
}

function unescapeFieldLine(line: string): string {
  return LEADING_BACKSLASHES_RE.test(line) && isMarkerLikeLine(line)
    ? line.slice(1)
    : line;
}

type EntryLines = { question: string[]; answer?: string[] };

/**
 * The lines before the pending queued sets' list, which follows the last
 * answer after a blank line. Without the cut it would read as more of that
 * answer.
 */
function withoutPendingQueuedList(lines: string[]): string[] {
  const lastAnswer = lines.findLastIndex((line) => ANSWER_LINE_RE.test(line));
  if (lastAnswer === -1) return lines;
  const heading = lines.findIndex(
    (line, index) =>
      index > lastAnswer + 1 &&
      line === PENDING_QUEUED_ASK_USER_HEADING &&
      lines[index - 1]?.trim() === ''
  );
  return heading === -1 ? lines : lines.slice(0, heading);
}

/**
 * The `N. [question] ...` / `[answer] ...` text an AskUser result carries for
 * its answers, which `parseAskUserResult` reads back.
 */
export function formatAskUserResult(
  answers: readonly (AskUserResultEntry & { index: number })[]
): string {
  return answers
    .flatMap((answer) => [
      `${answer.index}. [question] ${formatField(answer.question)}`,
      `[answer] ${formatField(answer.answer)}`,
      '',
    ])
    .join('\n')
    .trim();
}

/** Parses the `N. [question] ...` / `[answer] ...` text an AskUser result carries. */
export function parseAskUserResult(result: string): AskUserResultEntry[] {
  const entries: EntryLines[] = [];
  let field: string[] | undefined;

  for (const line of withoutPendingQueuedList(result.split(/\r?\n/))) {
    const questionMatch = QUESTION_LINE_RE.exec(line);
    if (questionMatch) {
      field = [questionMatch[1] ?? ''];
      entries.push({ question: field });
      continue;
    }

    const answerMatch = ANSWER_LINE_RE.exec(line);
    if (answerMatch) {
      field = [answerMatch[1] ?? ''];
      const current = entries.at(-1);
      if (current && !current.answer) {
        current.answer = field;
      } else {
        entries.push({ question: [], answer: field });
      }
      continue;
    }

    field?.push(unescapeFieldLine(line));
  }

  return entries.map((entry) => ({
    question: entry.question.join('\n').trim(),
    answer: (entry.answer ?? []).join('\n').trim(),
  }));
}

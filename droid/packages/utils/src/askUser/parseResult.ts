import type { AskUserResultEntry } from './types';

// A marker opens a field only at the start of a line; every other line, blank
// ones included, continues the open field because answers and questions may
// span several lines and paragraphs.
const QUESTION_LINE_RE = /^(?:\d+\.\s*)?\[question\][ \t]*(.*)$/i;
const ANSWER_LINE_RE = /^\[answer\][ \t]*(.*)$/i;

type EntryLines = { question: string[]; answer?: string[] };

/** Parses the `N. [question] ...` / `[answer] ...` text an AskUser result carries. */
export function parseAskUserResult(result: string): AskUserResultEntry[] {
  const entries: EntryLines[] = [];
  let field: string[] | undefined;

  for (const line of result.split(/\r?\n/)) {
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

    field?.push(line);
  }

  return entries.map((entry) => ({
    question: entry.question.join('\n').trim(),
    answer: (entry.answer ?? []).join('\n').trim(),
  }));
}

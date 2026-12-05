import {
  askUserQuestionsInputSchema,
  savedAskUserQuestionsInputSchema,
} from '@factory/common/askUser';
import { MetaError } from '@factory/common/errors';
import { logWarnOnce } from '@factory/logging';

import { parseAskUserQuestionnaire } from './parseQuestionnaire';

import type { AskUserParsedQuestionnaire } from './types';
import type { AskUserQuestion } from '@factory/droid-sdk-core/protocol/droid';

const RECOMMENDED_MARKER = /\s*\((recommended)\)\s*$/i;

/**
 * Splits the trailing "(Recommended)" the AskUser tool asks the model to put
 * on the option it recommends off an option label: `label` is the option's
 * name and `tag` the marker as written. The option itself, which is what
 * gets answered, keeps the marker.
 */
export function splitRecommendedLabel(option: string): {
  label: string;
  tag?: string;
} {
  const match = RECOMMENDED_MARKER.exec(option);
  const label = match ? option.slice(0, match.index) : option;
  return match && label ? { label, tag: match[1] } : { label: option };
}

function invalidInput(message: string): MetaError {
  return new MetaError('Invalid AskUser input', { message });
}

const LEADING_BLANK_LINES_RE = /^(?:[^\S\r\n\u2028\u2029]*[\r\n\u2028\u2029])+/;

/**
 * AskUser text without the blank lines before it or the whitespace after it.
 * The first line keeps its indentation, which can make it a code block.
 */
function trimAskUserText(text: string): string {
  return text.replace(LEADING_BLANK_LINES_RE, '').trimEnd();
}

/**
 * Each field of a structured question as every reader reads it, the parse
 * and the saved reader alike: the context keeps its indentation, every other
 * field drops the whitespace around it.
 */
function normalizeAskUserQuestion(q: {
  question: string;
  header?: string;
  context?: string;
  options: readonly { label: string; description?: string }[];
}) {
  return {
    question: q.question.trim(),
    topic: q.header?.trim() ?? '',
    context: (q.context && trimAskUserText(q.context)) || undefined,
    options: q.options.map((option) => ({
      label: option.label.trim(),
      description: option.description?.trim() ?? '',
    })),
  };
}

/** Whether an AskUser input uses the structured `questions` shape. */
export function isAskUserQuestionsInput(
  input: unknown
): input is { questions: unknown[] } {
  return (
    typeof input === 'object' &&
    input !== null &&
    Array.isArray((input as { questions?: unknown }).questions)
  );
}

function parseAskUserQuestionsInput(
  input: unknown
): AskUserParsedQuestionnaire {
  const parsed = askUserQuestionsInputSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw invalidInput(
      issue
        ? `${issue.path.join('.') || '(input)'}: ${issue.message}`
        : 'Invalid questions'
    );
  }

  const questions = parsed.data.questions.map(
    (q, questionIdx): AskUserQuestion => {
      const path = `questions.${questionIdx}`;
      const {
        question,
        topic: header,
        context,
        options: read,
      } = normalizeAskUserQuestion(q);
      if (!question) throw invalidInput(`${path}.question: text is required`);
      if (!header) throw invalidInput(`${path}.header: text is required`);

      const seen = new Set<string>();
      const options = read.map(({ label, description }, optionIdx) => {
        const optionPath = `${path}.options.${optionIdx}`;
        if (!label) throw invalidInput(`${optionPath}.label: text is required`);
        if (!description) {
          throw invalidInput(`${optionPath}.description: text is required`);
        }
        const key = label.toLowerCase();
        if (seen.has(key)) {
          throw invalidInput(
            `${optionPath}.label: duplicates an earlier option`
          );
        }
        seen.add(key);
        return { label, description };
      });

      return {
        index: questionIdx + 1,
        topic: header,
        question,
        options: options.map((option) => option.label),
        optionDescriptions: options.map((option) => option.description),
        ...(q.multiSelect ? { multiSelect: true } : {}),
        ...(context ? { context } : {}),
      };
    }
  );

  return { questions };
}

/**
 * Parses either AskUser input shape (the `questionnaire` markup string or the
 * structured `questions` array) into the shared questions model.
 */
export function parseAskUserToolInput(
  input: unknown
): AskUserParsedQuestionnaire {
  if (isAskUserQuestionsInput(input)) {
    return parseAskUserQuestionsInput(input);
  }
  const questionnaire =
    typeof input === 'object' && input !== null
      ? (input as { questionnaire?: unknown }).questionnaire
      : undefined;
  if (typeof questionnaire === 'string') {
    return parseAskUserQuestionnaire(questionnaire);
  }
  throw invalidInput('expected a questions array or a questionnaire string');
}

/** Whether a (possibly still streaming) AskUser input can be shown. */
export function isAskUserToolInputReady(input: Record<string, unknown>) {
  return (
    typeof input.questionnaire === 'string' || isAskUserQuestionsInput(input)
  );
}

/** A saved questionnaire's questions: none when it does not parse. */
function readSavedQuestionnaire(questionnaire: string): AskUserQuestion[] {
  try {
    return parseAskUserQuestionnaire(questionnaire).questions;
  } catch (error: unknown) {
    // Once, because a transcript reads the same refused call on every render.
    // The error's name alone, because the parser's error quotes the text it
    // refused.
    logWarnOnce(
      'ask-user-unreadable-questionnaire',
      'Read no question from a saved AskUser questionnaire that does not parse',
      { errorName: error instanceof Error ? error.name : 'unknown' }
    );
    return [];
  }
}

/**
 * Reads the questions of an AskUser input saved in a session, for display.
 * Unlike {@link parseAskUserToolInput}, it applies none of execution's limits
 * and never throws: it skips a structured question it cannot read, and reads
 * none from a `questionnaire` that does not parse or an input in neither
 * shape, because execution refused that call or its input still streams.
 */
export function readSavedAskUserQuestions(input: unknown): AskUserQuestion[] {
  if (isAskUserQuestionsInput(input)) {
    return savedAskUserQuestionsInputSchema
      .parse(input)
      .questions.map((q, idx) => {
        const { options, ...read } = normalizeAskUserQuestion(q);
        return {
          index: idx + 1,
          ...read,
          options: options.map((option) => option.label),
          optionDescriptions: options.map((option) => option.description),
        };
      });
  }
  const questionnaire =
    typeof input === 'object' && input !== null
      ? (input as { questionnaire?: unknown }).questionnaire
      : undefined;
  return typeof questionnaire === 'string'
    ? readSavedQuestionnaire(questionnaire)
    : [];
}

/**
 * The question text of an AskUser input, for notifications and previews. A
 * structured input is written in the questionnaire markup, options (with any
 * description) and `(multi)` included, so surfaces that quote it preserve
 * option trade-offs while reading like the legacy shape.
 */
export function getAskUserInputQuestionText(input: unknown): string {
  if (isAskUserQuestionsInput(input)) {
    return savedAskUserQuestionsInputSchema
      .parse(input)
      .questions.map((q, idx) => {
        // A [context] is one line in the markup, so a saved one with line
        // breaks is quoted on one line.
        const context = q.context?.replace(/\s+/g, ' ').trim();
        return [
          `${idx + 1}. [question] ${q.question}${q.multiSelect ? ' (multi)' : ''}`,
          ...(q.header === undefined ? [] : [`[topic] ${q.header}`]),
          ...(context ? [`[context] ${context}`] : []),
          ...q.options.map((option) => {
            const description = option.description?.replace(/\s+/g, ' ').trim();
            return description
              ? `[option] ${option.label} — ${description}`
              : `[option] ${option.label}`;
          }),
        ].join('\n');
      })
      .join('\n\n');
  }
  const questionnaire =
    typeof input === 'object' && input !== null
      ? (input as { questionnaire?: unknown }).questionnaire
      : undefined;
  return typeof questionnaire === 'string' ? questionnaire : '';
}

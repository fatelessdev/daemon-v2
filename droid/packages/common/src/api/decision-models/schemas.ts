import { z } from 'zod';

import { MIN_CHOICE_OPTIONS, MIN_SCORE_LEVELS } from './constants';

// Kept non-recursive: tool input schemas become JSON Schema for LLM providers,
// several of which reject recursive `$ref` definitions.
const StructuredValueSchema = z.union([
  z.string(),
  z.record(z.unknown()),
  z.array(z.unknown()),
]);

const InstructionsSchema = StructuredValueSchema.describe(
  'The question to evaluate. A string, or an object holding the question in one field and data it refers to (by name, in backticks) in others.'
);

const NoulQuestionSchema = z.object({
  type: z.literal('noul'),
  instructions: InstructionsSchema,
  criteria: z
    .object({
      true: StructuredValueSchema.optional().describe(
        'What a yes (value near 1) means.'
      ),
      false: StructuredValueSchema.optional().describe(
        'What a no (value near 0) means.'
      ),
    })
    .optional(),
});

const ChoiceQuestionSchema = z.object({
  type: z.literal('choice'),
  instructions: InstructionsSchema,
  criteria: z
    .record(StructuredValueSchema.nullable())
    .refine((options) => Object.keys(options).length >= MIN_CHOICE_OPTIONS, {
      message: `Choice criteria must have at least ${MIN_CHOICE_OPTIONS} option`,
    })
    .describe(
      'Map of option name to a description of that option (null when the name is self-explanatory).'
    ),
});

const ScoreQuestionSchema = z.object({
  type: z.literal('score'),
  instructions: InstructionsSchema,
  criteria: z
    .array(StructuredValueSchema)
    .min(MIN_SCORE_LEVELS)
    .describe('Ordered level descriptions, lowest first.'),
});

const DecisionQuestionSchema = z.discriminatedUnion('type', [
  NoulQuestionSchema,
  ChoiceQuestionSchema,
  ScoreQuestionSchema,
]);

/**
 * Body of `POST /api/llm/decision/v1/evaluate`. Mirrors TypeSafe's System One
 * request so the official TypeSafe SDKs can target Factory unchanged, except
 * that the routes accept only registry aliases for `model`: pinned
 * `jev-<version>` ids get a 400.
 */
export const DecisionModelEvaluateRequestSchema = z.object({
  model: z
    .string()
    .optional()
    .describe('Decision model to use. Defaults to jev-latest.'),
  state: StructuredValueSchema.describe(
    'The content every question is evaluated against: plain text, or a JSON object/array (records, chat logs, application state).'
  ),
  questions: z
    .record(DecisionQuestionSchema)
    .refine((questions) => Object.keys(questions).length > 0, {
      message: 'At least one question is required',
    })
    .describe(
      'Map of question id (your choice; answers come back under the same id) to question.'
    ),
});

const ProbabilitiesSchema = z.record(z.number());

const NoulAnswerSchema = z
  .object({ type: z.literal('noul'), noul: z.number() })
  .passthrough();

const ChoiceAnswerSchema = z
  .object({
    type: z.literal('choice'),
    choice: z.string(),
    probabilities: ProbabilitiesSchema,
    confidence: z.number(),
  })
  .passthrough();

const ScoreAnswerSchema = z
  .object({
    type: z.literal('score'),
    score: z.number(),
    legend: z.record(z.unknown()),
    probabilities: ProbabilitiesSchema,
    confidence: z.number(),
  })
  .passthrough();

const DecisionAnswerSchema = z.discriminatedUnion('type', [
  NoulAnswerSchema,
  ChoiceAnswerSchema,
  ScoreAnswerSchema,
]);

const DecisionModelUsageSchema = z
  .object({
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative().optional(),
  })
  .passthrough();

/**
 * TypeSafe's System One response. Unknown fields on the envelope, answers,
 * and usage pass through unchanged to API callers and the DecisionModel tool;
 * an unknown answer `type` fails validation.
 */
export const DecisionModelEvaluateResponseSchema = z
  .object({
    model: z.string(),
    answers: z.record(DecisionAnswerSchema),
    usage: DecisionModelUsageSchema,
  })
  .passthrough();

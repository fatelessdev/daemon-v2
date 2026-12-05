import { z } from 'zod';

import { readableListSchema } from '@factory/droid-sdk-core/protocol/shared';

import {
  ASK_USER_MAX_OPTION_DESCRIPTION_LENGTH,
  ASK_USER_MAX_OPTIONS,
  ASK_USER_MAX_QUESTIONS,
  ASK_USER_MIN_OPTIONS,
  ASK_USER_MIN_QUESTIONS,
  ASK_USER_SUGGESTED_OPTION_DESCRIPTION_LENGTH,
  ASK_USER_SUGGESTED_QUESTION_CONTEXT_LENGTH,
} from './constants';

// Field descriptions follow Claude Code's AskUserQuestion input schema
// (@anthropic-ai/claude-agent-sdk sdk-tools.d.ts), minus option previews.
export const askUserQuestionsInputSchema = z.object({
  questions: z
    .array(
      z.object({
        question: z
          .string()
          .describe(
            'The complete question to ask the user. Should be clear, specific, and end with a question mark. Example: "Which plan should new users start on?" If multiSelect is true, phrase it accordingly, e.g. "Which features do you want to enable?"'
          ),
        header: z
          .string()
          .describe(
            'Very short label displayed as a chip/tag (max 12 chars). Example: "Plan".'
          ),
        options: z
          .array(
            z.object({
              label: z
                .string()
                .describe(
                  'The display text for this option that the user will see and select. Should be concise (1-5 words) and clearly describe the choice.'
                ),
              description: z
                .string()
                .max(
                  ASK_USER_MAX_OPTION_DESCRIPTION_LENGTH,
                  `Option descriptions must be at most ${ASK_USER_MAX_OPTION_DESCRIPTION_LENGTH} characters`
                )
                .describe(
                  `Explanation of what this option means or what will happen if chosen. Useful for providing context about trade-offs or implications. Aim for ${ASK_USER_SUGGESTED_OPTION_DESCRIPTION_LENGTH} characters or fewer.`
                ),
            })
          )
          .min(ASK_USER_MIN_OPTIONS)
          .max(ASK_USER_MAX_OPTIONS)
          .describe(
            `The available choices for this question. Must have ${ASK_USER_MIN_OPTIONS}-${ASK_USER_MAX_OPTIONS} options. Each option should be a distinct, mutually exclusive choice (unless multiSelect is enabled). There should be no 'Other' option, that will be provided automatically.`
          ),
        multiSelect: z
          .boolean()
          .describe(
            'Set to true to allow the user to select multiple options instead of just one. Use when choices are not mutually exclusive.'
          ),
        // The length and line-break limits are checked when the call runs, so
        // inputs saved under other limits still read.
        context: z
          .string()
          .optional()
          .describe(
            `Shown under the question: why it is asked and what the choice affects. Usually 1-2 sentences; at most 4 sentences in one paragraph, with no line breaks and at most ${ASK_USER_SUGGESTED_QUESTION_CONTEXT_LENGTH} characters.`
          ),
      })
    )
    .min(ASK_USER_MIN_QUESTIONS)
    .max(ASK_USER_MAX_QUESTIONS)
    .describe(
      `Questions to ask the user (${ASK_USER_MIN_QUESTIONS}-${ASK_USER_MAX_QUESTIONS} questions)`
    ),
});

/**
 * Reads structured AskUser inputs already saved in a session: no count or
 * length limits apply, so inputs written under other versions' limits still
 * read, and unreadable items are skipped. Looser than execution because saved
 * inputs include calls execution rejected, which display surfaces still quote.
 */
export const savedAskUserQuestionsInputSchema = z.object({
  questions: readableListSchema(
    z.object({
      question: z.string(),
      header: z.string().optional().catch(undefined),
      context: z.string().optional().catch(undefined),
      options: readableListSchema(
        z.object({
          label: z.string(),
          description: z.string().optional().catch(undefined),
        })
      ).catch([]),
      multiSelect: z.boolean().optional().catch(undefined),
    })
  ),
});

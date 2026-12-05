import { z } from 'zod';

import { ChatCompletionReasoningDetailType } from '@factory/common/api/llm-proxy';

import type { ChatCompletionReasoningDetail } from './types';

const openaiChatUsageSchema = z.object({
  completion_tokens: z.number(),
  prompt_tokens: z.number(),
  total_tokens: z.number(),
  prompt_tokens_details: z
    .object({
      cached_tokens: z.number(),
    })
    .optional(),
  completion_tokens_details: z
    .object({
      reasoning_tokens: z.number(),
      accepted_prediction_tokens: z.number(),
      rejected_prediction_tokens: z.number(),
    })
    .optional(),
});

export const openaiMessagesChunkSchema = z.object({
  choices: z.array(
    z.object({
      delta: z
        .object({
          content: z.string().nullish(),
          refusal: z.string().nullish(),
          role: z
            .union([
              z.literal('user'),
              z.literal('assistant'),
              z.literal('system'),
              z.literal('tool'),
            ])
            .optional(),
          tool_calls: z
            .array(
              z.object({
                index: z.number(),
                id: z.string().optional(),
                type: z.literal('function').optional(),
                function: z
                  .object({
                    name: z.string().optional(),
                    arguments: z.string().optional(),
                  })
                  .optional(),
              })
            )
            .optional(),
        })
        // is empty for Azure OpenAI responses, so we have to make it optional
        .optional(),
      finish_reason: z
        .union([
          z.literal('stop'),
          z.literal('length'),
          z.literal('tool_calls'),
          z.literal('content_filter'),
        ])
        .nullable(),
      // Kimi K3 streams can report usage on the choice instead of the chunk.
      usage: openaiChatUsageSchema.nullish(),
    })
  ),
  usage: openaiChatUsageSchema
    .nullable()
    // is empty for Azure OpenAI responses, so we have to make it optional
    .optional(),
  // Azure OpenAI specific fields (the very first chunk of the response)
  prompt_filter_results: z
    .array(
      z.object({
        prompt_index: z.number(),
        content_filter_results: z.object({
          hate: z.object({
            filtered: z.boolean(),
            severity: z.string(),
          }),
          jailbreak: z.object({
            filtered: z.boolean(),
            detected: z.boolean(),
          }),
          self_harm: z.object({
            filtered: z.boolean(),
            severity: z.string(),
          }),
          sexual: z.object({
            filtered: z.boolean(),
            severity: z.string(),
          }),
          violence: z.object({
            filtered: z.boolean(),
            severity: z.string(),
          }),
        }),
      })
    )
    .optional(),
  // Standard OpenAI fields
  created: z.number().optional(),
  id: z.string().optional(),
  model: z.string().optional(),
  object: z.string().optional(),
});

const reasoningDetailIndex = z.number().int().nonnegative().optional();

/**
 * A Moonshot/Kimi `reasoning_details` entry; `index` exists only while
 * streaming. An empty payload carries nothing to replay.
 */
export const chatCompletionReasoningDetailSchema = z.discriminatedUnion(
  'type',
  [
    z.object({
      type: z.literal(ChatCompletionReasoningDetailType.Summary),
      summary: z.string().min(1),
      index: reasoningDetailIndex,
    }),
    z.object({
      type: z.literal(ChatCompletionReasoningDetailType.Encrypted),
      encrypted: z.string().min(1),
      index: reasoningDetailIndex,
    }),
  ]
);

/** The well-formed entries of a `reasoning_details` value; the rest are dropped. */
export function parseChatCompletionReasoningDetails(
  value: unknown
): ChatCompletionReasoningDetail[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    const parsed = chatCompletionReasoningDetailSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

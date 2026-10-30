import { z } from 'zod';

import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import { tolerantPinnedOptional } from '@factory/droid-sdk-core/protocol/shared';

import { MESSAGE_ID_WRITE_MAX_LENGTH } from '../session/constants';

/**
 * Token usage schema for tracking LLM token consumption.
 */
export const TokenUsageSchema = z.object({
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  cacheCreationInputTokens: z.number().int(),
  cacheReadInputTokens: z.number().int(),
  thinkingTokens: z.number().int(),
  factoryCredits: z.number().optional(),
});

/** Request body accepted by hosted and Prem custom-model usage endpoints. */
export const RecordCustomModelUsageSchema = z.object({
  /** Absent from CLIs that predate idempotent usage reports; servers then treat the report as a new event. */
  usageEventID: z.string().uuid().optional(),
  model: z.string().min(1).max(1024),
  baseUrl: z.string().min(1).max(2048),
  usage: TokenUsageSchema,
  sessionId: z.string().min(1).max(128).optional(),
  messageId: z.string().min(1).max(MESSAGE_ID_WRITE_MAX_LENGTH).optional(),
  /**
   * Reasoning effort the client reports for the request. Deliberately tolerant:
   * any value this build cannot read, such as an effort from a newer client,
   * reads as absent so the usage report still bills.
   */
  reasoningEffort: tolerantPinnedOptional(
    z.nativeEnum(ReasoningEffort).optional()
  ),
});

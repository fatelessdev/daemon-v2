import { z } from 'zod';

import {
  SLACK_PROFILE_APP_GENERATION_MAX_LENGTH,
  SLACK_PROFILE_APP_HANDLE_MAX_LENGTH,
} from './constants';

/**
 * Only Slack's own limits on a bot's display name: Slack judges the rest,
 * such as a reserved name, and the app's step records its refusal. Parsing
 * yields the handle as sent: trimmed, without a leading `@`, which Slack
 * already shows before every handle.
 */
export const SlackProfileAppHandleSchema = z
  .string()
  .transform((handle) => handle.trim().replace(/^@+/, '').trim())
  .pipe(z.string().min(1).max(SLACK_PROFILE_APP_HANDLE_MAX_LENGTH));

export const SlackProfileAppGenerationSchema = z
  .string()
  .min(1)
  .max(SLACK_PROFILE_APP_GENERATION_MAX_LENGTH);

export const CreateAgentProfileSlackAppRequestSchema = z.object({
  handle: SlackProfileAppHandleSchema.optional(),
});

export const RenameAgentProfileSlackAppRequestSchema = z.object({
  generation: SlackProfileAppGenerationSchema,
  handle: SlackProfileAppHandleSchema.optional(),
});

export const AgentProfileSlackAppGenerationRequestSchema = z.object({
  generation: SlackProfileAppGenerationSchema,
});

import { z } from 'zod';

import { ModelMetadataSchema } from '../../models';
import { wireRole } from '../../shared/wire-role';
import {
  SLACK_CHANNEL_PATTERN_MAX_COUNT,
  SLACK_TRIGGER_ON_DESCRIPTION,
} from './constants';

/**
 * Schema for available model configuration returned in session init/load responses.
 * This represents both built-in models (feature-flag filtered) and custom BYOK models.
 *
 * @deprecated Use `ModelMetadataSchema` from `protocol/models`.
 */
export const AvailableModelConfigSchema = ModelMetadataSchema;

// String twin of `SlackMessageSource` in @factory/common, which this package
// does not depend on. The CLI maps it back to the enum before the create
// request.
export const SlackMessageSourceSchema = z.enum(['anyone', 'humans', 'bots']);

// String twin of `SlackTriggerEvent` in @factory/common, for the same reason.
export const SlackTriggerEventSchema = z.enum([
  'user_messages',
  'bot_messages',
  'emoji_reactions',
]);

export const SlackListEntrySchema = z.string().trim().min(1);

// Template discovery describes triggers independently of what the create
// tool accepts as input, so the filter is its own enum rather than
// `AutomationTriggerSchema`.
export const AutomationTemplateTriggerSchema = z.enum([
  'schedule',
  'webhook',
  'slack',
]);

/**
 * The edit fields that only mean something on a Slack automation. Owned here
 * so the tool-input schema, its refinements, and the CLI service that decides
 * whether an edit touches the Slack trigger config all read one field set.
 * Slack list edits are add/remove pairs rather than whole-list replacement,
 * so a caller never has to read the current list back to keep the rest.
 *
 * wireRole('write'): this schema validates what the caller submits on an
 * edit. Consumers spread its `.shape` into the tool-input schemas, so the
 * wire-schema reachability walk never reaches it from them.
 */
export const SlackAutomationEditFieldsSchema = wireRole(
  z.object({
    addSlackChannels: z
      .array(SlackListEntrySchema)
      .max(50)
      .optional()
      .describe(
        'Slack channels (name or id) to start triggering on; names are resolved against the channels the Factory Slack app can see, ids come straight from chooseSlackChannels. Existing channels are kept. Remote Slack automations only.'
      ),
    removeSlackChannels: z
      .array(SlackListEntrySchema)
      .max(50)
      .optional()
      .describe(
        'Slack channels (name or id) to stop triggering on; each must currently be configured. Remote Slack automations only.'
      ),
    addSlackChannelPatterns: z
      .array(SlackListEntrySchema)
      .max(SLACK_CHANNEL_PATTERN_MAX_COUNT)
      .optional()
      .describe(
        'Wildcard channel-name rules such as "incident-*" to add. Remote Slack automations only.'
      ),
    removeSlackChannelPatterns: z
      .array(SlackListEntrySchema)
      .max(SLACK_CHANNEL_PATTERN_MAX_COUNT)
      .optional()
      .describe(
        'Wildcard channel-name rules to drop, as currently configured. Remote Slack automations only.'
      ),
    addKeywords: z
      .array(SlackListEntrySchema)
      .max(50)
      .optional()
      .describe(
        'Phrases to add to the keyword filter; once any keyword is set, only messages containing one of them trigger a run. Remote Slack automations only.'
      ),
    removeKeywords: z
      .array(SlackListEntrySchema)
      .max(50)
      .optional()
      .describe(
        'Phrases to drop from the keyword filter; dropping the last one makes every message eligible. Remote Slack automations only.'
      ),
    addExcludedKeywords: z
      .array(SlackListEntrySchema)
      .max(50)
      .optional()
      .describe(
        'Phrases to add to the exclusion filter; messages containing any of them never trigger a run. Remote Slack automations only.'
      ),
    removeExcludedKeywords: z
      .array(SlackListEntrySchema)
      .max(50)
      .optional()
      .describe(
        'Phrases to drop from the exclusion filter. Remote Slack automations only.'
      ),
    addExcludedAuthors: z
      .array(SlackListEntrySchema)
      .max(50)
      .optional()
      .describe(
        'Senders to stop triggering on: a Slack member id, a bot id, or a bot display name. Remote Slack automations only.'
      ),
    removeExcludedAuthors: z
      .array(SlackListEntrySchema)
      .max(50)
      .optional()
      .describe(
        'Senders to drop from the exclusion list. Remote Slack automations only.'
      ),
    triggerOn: z
      .array(SlackTriggerEventSchema)
      .min(1)
      .optional()
      .describe(
        `Replaces the event list. ${SLACK_TRIGGER_ON_DESCRIPTION} Remote Slack automations only.`
      ),
    addReactionEmojis: z
      .array(SlackListEntrySchema)
      .max(50)
      .optional()
      .describe(
        'Emoji names (such as "ticket" or ":ticket:") whose reaction starts a run when triggerOn includes "emoji_reactions". Existing emojis are kept. Remote Slack automations only.'
      ),
    removeReactionEmojis: z
      .array(SlackListEntrySchema)
      .max(50)
      .optional()
      .describe(
        'Emoji names whose reaction should no longer start a run; each must currently be configured, and emoji reactions need at least one left. Remote Slack automations only.'
      ),
    messageSource: SlackMessageSourceSchema.optional().describe(
      'Older, messages-only form of triggerOn: "anyone", "humans", or "bots". Remote Slack automations only.'
    ),
  }),
  'write'
);

/** Every key of `SlackAutomationEditFieldsSchema`, for presence checks. */
export const SLACK_AUTOMATION_EDIT_FIELDS =
  SlackAutomationEditFieldsSchema.keyof().options;

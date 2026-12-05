import { z } from 'zod';

import { CloudSyncSessionIdSchema } from '@factory/common/api/prem';
import { CodeChannelRepositorySchema } from '@factory/common/api/remote-delegations';
import { DROID_TOOL_NAMES } from '@factory/droid-sdk-core/protocol/tools';

export const SLACK_POST_FILE_MAX_BYTES = 100 * 1024 * 1024;
export const SLACK_POST_FILE_TOOL_ID = 'slack_post_file';
export const SLACK_POST_MESSAGE_TOOL_ID = 'slack_post_message';
export const SLACK_CREATE_OR_UPDATE_CODE_CHANNEL_TOOL_ID =
  'slack_create_or_update_code_channel';
export const SLACK_ARCHIVE_CODE_CHANNEL_TOOL_ID = 'slack_archive_code_channel';
export const SLACK_LIST_CHANNELS_TOOL_ID = 'slack_list_channels';
/**
 * Native Slack tools, which act through the org's Slack app rather than a
 * user-credentialed connector. Enabled for both Slack-delegated sessions and
 * automation runs granted the Factory posting identity; unlike the Slack
 * connector, these cover file uploads. `SlackListChannels` rides along so
 * the agent can look up a channel's ID.
 */
export const SLACK_BOT_POSTING_TOOL_IDS = [
  SLACK_POST_FILE_TOOL_ID,
  SLACK_POST_MESSAGE_TOOL_ID,
  SLACK_LIST_CHANNELS_TOOL_ID,
];
// Model-facing names. The snake_case ids above stay as the stable registry /
// enablement keys (enabledToolIds, sandbox policy, server routes); the model
// sees PascalCase like every other native tool, and the ToolSearch alias
// table maps the old snake_case spellings onto these.
export const SLACK_POST_FILE_LLM_TOOL_ID = DROID_TOOL_NAMES.SlackPostFile;
export const SLACK_POST_MESSAGE_LLM_TOOL_ID = DROID_TOOL_NAMES.SlackPostMessage;
export const SLACK_CREATE_OR_UPDATE_CODE_CHANNEL_LLM_TOOL_ID =
  DROID_TOOL_NAMES.SlackCreateOrUpdateCodeChannel;
export const SLACK_ARCHIVE_CODE_CHANNEL_LLM_TOOL_ID =
  DROID_TOOL_NAMES.SlackArchiveCodeChannel;
export const SLACK_LIST_CHANNELS_LLM_TOOL_ID =
  DROID_TOOL_NAMES.SlackListChannels;
export const SLACK_LIST_CHANNELS_DEFAULT_LIMIT = 100;
const SLACK_LIST_CHANNELS_MAX_LIMIT = 500;

const SLACK_POST_TARGET_REQUIRED_MESSAGE =
  'Provide a channel ID, or set dmUser: true to DM the user.';

function validateSlackPostTarget(
  data: { channel?: string; dmUser?: boolean },
  ctx: z.RefinementCtx
) {
  if (!data.channel && !data.dmUser) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: SLACK_POST_TARGET_REQUIRED_MESSAGE,
    });
  }
}

function createSlackPostTargetShape({
  channelDescription,
  dmUserDescription,
  threadTsDescription,
}: {
  channelDescription: string;
  dmUserDescription: string;
  threadTsDescription: string;
}) {
  return {
    channel: z.string().optional().describe(channelDescription),
    dmUser: z.boolean().optional().describe(dmUserDescription),
    threadTs: z.string().optional().describe(threadTsDescription),
  };
}

export function getSlackPostFileMetadata(parameters: {
  filePath: string;
  filename?: string;
  title?: string;
}): { filename: string; title: string } {
  const normalizedPath = parameters.filePath.replaceAll('\\', '/');
  const basename = normalizedPath.split('/').filter(Boolean).pop();
  const filename = parameters.filename ?? basename ?? 'upload';
  return {
    filename,
    title: parameters.title ?? filename,
  };
}

export const slackPostMessageSchema = z
  .object({
    message: z
      .string()
      .min(1, 'message must not be empty')
      .describe('The message content to send'),
    ...createSlackPostTargetShape({
      channelDescription:
        'The Slack channel ID to send a message to (e.g., "C365A0B3U8N"). In an automation run, the exact channel name (e.g., "#eng-alerts") also works, private channels included. Required unless dmUser is true.',
      dmUserDescription:
        'Set to true to send the message as a DM to the user instead of a channel. When true, channel is not required.',
      threadTsDescription:
        'Optional thread timestamp to reply to an existing thread (e.g., "1234567890.123456")',
    }),
  })
  .superRefine(validateSlackPostTarget);
export const slackPostMessageUpdateSchema = z.string();

export type SlackPostMessageUpdate = z.infer<
  typeof slackPostMessageUpdateSchema
>;

export const slackPostMessageResultSchema = z.object({
  ok: z.boolean(),
  ts: z.string(),
  channel: z.string(),
  message: z.object({
    text: z.string(),
    ts: z.string(),
    user: z.string(),
  }),
});

export type SlackPostMessageResult = z.infer<
  typeof slackPostMessageResultSchema
>;

export const slackCreateOrUpdateCodeChannelSchema = z.object({
  baseBranch: z
    .string()
    .min(1)
    .max(255)
    .optional()
    .describe(
      'PR target branch, including a stacked-PR target. Omit to use the repository default. Selects the diff baseline, not patch content.'
    ),
  name: z
    .string()
    .min(1, 'name must not be empty')
    .max(200, 'name must be 200 characters or fewer')
    .describe(
      'Short, human-readable title for the task (e.g. "Fix login redirect loop"). Slack derives the channel name from it and ensures uniqueness.'
    ),
  repositoryPath: z
    .string()
    .min(1)
    .nullable()
    .optional()
    .describe(
      'Path to the actively selected local checkout, relative to the working directory or absolute. The CLI reads its actual Git metadata. Omit to preserve context; use null to clear it when leaving repository work.'
    ),
});

export type SlackCreateOrUpdateCodeChannelInput = z.infer<
  typeof slackCreateOrUpdateCodeChannelSchema
>;

export const slackCreateOrUpdateCodeChannelUpdateSchema = z.string();

/** CLI-discovered context, never model-supplied labels or raw remotes. */
const slackCodeChannelRepositorySchema = CodeChannelRepositorySchema;

export type SlackCodeChannelRepository = z.infer<
  typeof slackCodeChannelRepositorySchema
>;

/** The existing create endpoint accepts old clients and locally discovered context. */
export const slackCodeChannelRequestSchema =
  slackCreateOrUpdateCodeChannelSchema
    .omit({ repositoryPath: true, baseBranch: true })
    .extend({
      configurationId: z.string().uuid().optional(),
      sessionId: z.string().min(1),
      repository: slackCodeChannelRepositorySchema.nullable().optional(),
    });

/**
 * `created` retains the legacy channel-available meaning. `updated` distinguishes
 * an existing channel; context refresh failure never undoes a successful bind.
 */
export const slackCreateOrUpdateCodeChannelResultSchema = z.object({
  created: z.boolean(),
  updated: z.boolean().optional(),
  channelId: z.string().optional(),
  reason: z.string().optional(),
  contextRefresh: z.enum(['updated', 'failed']).optional(),
});

export type SlackCreateOrUpdateCodeChannelResult = z.infer<
  typeof slackCreateOrUpdateCodeChannelResultSchema
>;

export const slackArchiveCodeChannelSchema = z.object({
  summary: z
    .string()
    .min(1, 'summary must not be empty')
    .describe(
      'Brief Slack mrkdwn wrap-up posted in the channel before it is archived: outcome, PR links, anything still open.'
    ),
});

export const slackArchiveCodeChannelUpdateSchema = z.string();

export const slackArchiveCodeChannelResultSchema = z.object({
  archived: z.boolean(),
  channelId: z.string().optional(),
  reason: z.string().optional(),
});

export type SlackArchiveCodeChannelResult = z.infer<
  typeof slackArchiveCodeChannelResultSchema
>;

export const slackPostFileSchema = z
  .object({
    filePath: z
      .string()
      .min(1, 'filePath must not be empty')
      .describe(
        'Path to the file on the current machine to upload to Slack. Relative paths resolve from the current working directory.'
      ),
    filename: z
      .string()
      .min(1, 'filename must not be empty')
      .optional()
      .describe(
        'Optional Slack filename. Defaults to the basename of filePath.'
      ),
    title: z
      .string()
      .min(1, 'title must not be empty')
      .optional()
      .describe('Optional display title for the Slack file.'),
    initialComment: z
      .string()
      .min(1, 'initialComment must not be empty')
      .optional()
      .describe(
        'Optional Slack mrkdwn message to post with the uploaded file.'
      ),
    ...createSlackPostTargetShape({
      channelDescription:
        'The Slack channel ID to upload the file to (e.g., "C365A0B3U8N"). In an automation run, the exact name of a channel the Factory Slack app is in (e.g., "#eng-alerts") also works, private channels included. Required unless dmUser is true.',
      dmUserDescription:
        'Set to true to upload the file in a DM to the user instead of a channel. When true, channel is not required.',
      threadTsDescription:
        'Optional thread timestamp to upload the file as a reply in an existing thread (e.g., "1234567890.123456")',
    }),
  })
  .superRefine(validateSlackPostTarget);

export const slackPostFileUpdateSchema = z.string();

export type SlackPostFileInput = z.infer<typeof slackPostFileSchema>;

export type SlackPostFileUpdate = z.infer<typeof slackPostFileUpdateSchema>;

export const slackPostFilePrepareResultSchema = z.object({
  ok: z.literal(true),
  uploadUrl: z.string().url(),
  fileId: z.string(),
  channel: z.string(),
  filename: z.string(),
  title: z.string(),
  threadTs: z.string().optional(),
});

export type SlackPostFilePrepareResult = z.infer<
  typeof slackPostFilePrepareResultSchema
>;

export const slackPostFileResultSchema = z.object({
  ok: z.boolean(),
  fileId: z.string(),
  channel: z.string(),
  filename: z.string(),
  title: z.string(),
  threadTs: z.string().optional(),
});

export type SlackPostFileResult = z.infer<typeof slackPostFileResultSchema>;

export const slackListChannelsSchema = z.object({
  query: z
    .string()
    .trim()
    .min(1, 'query must not be empty')
    .optional()
    .describe(
      'Optional case-insensitive substring to match against channel names. A leading "#" is ignored. Omit to list every channel the Factory Slack app can access.'
    ),
  includeArchived: z
    .boolean()
    .optional()
    .describe('Include archived channels. Defaults to false.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(SLACK_LIST_CHANNELS_MAX_LIMIT)
    .optional()
    .describe(
      `Maximum number of channels to return after filtering. Defaults to ${SLACK_LIST_CHANNELS_DEFAULT_LIMIT}, max ${SLACK_LIST_CHANNELS_MAX_LIMIT}.`
    ),
});

export const slackListChannelsUpdateSchema = z.string();

export type SlackListChannelsInput = z.infer<typeof slackListChannelsSchema>;

/**
 * The client's list-channels request: the tool's arguments plus the calling
 * session, which admits a person's computer key from a Slack delegation it
 * owns and picks the Slack app that lists them. `sessionId` stays optional
 * because clients from before the field send none and list as the org app.
 */
export const slackListChannelsRequestSchema = slackListChannelsSchema.extend({
  sessionId: CloudSyncSessionIdSchema.optional(),
});

export type SlackListChannelsRequest = z.input<
  typeof slackListChannelsRequestSchema
>;

export type SlackListChannelsUpdate = z.infer<
  typeof slackListChannelsUpdateSchema
>;

const slackListChannelsChannelSchema = z.object({
  id: z.string(),
  name: z.string(),
  isPrivate: z.boolean(),
  isArchived: z.boolean(),
});

export type SlackListChannelsChannel = z.infer<
  typeof slackListChannelsChannelSchema
>;

export const slackListChannelsResultSchema = z.object({
  ok: z.literal(true),
  channels: z.array(slackListChannelsChannelSchema),
  /** Total matches before `limit` was applied. */
  totalMatches: z.number().int().nonnegative(),
});

export type SlackListChannelsResult = z.infer<
  typeof slackListChannelsResultSchema
>;

export function filterSlackChannels(
  channels: SlackListChannelsChannel[],
  parameters: Pick<SlackListChannelsInput, 'query' | 'limit'>
): SlackListChannelsResult {
  const normalizedQuery = parameters.query
    ?.trim()
    .replace(/^#/, '')
    .toLowerCase();
  const matches = normalizedQuery
    ? channels.filter((channel) =>
        channel.name.toLowerCase().includes(normalizedQuery)
      )
    : channels;
  const sorted = [...matches].sort((a, b) => {
    if (normalizedQuery) {
      // Exact name matches first so "#general" resolves unambiguously even
      // when "general-announcements" also matches.
      const aExact = a.name.toLowerCase() === normalizedQuery;
      const bExact = b.name.toLowerCase() === normalizedQuery;
      if (aExact !== bExact) {
        return aExact ? -1 : 1;
      }
    }
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });
  const limit = parameters.limit ?? SLACK_LIST_CHANNELS_DEFAULT_LIMIT;
  return {
    ok: true,
    channels: sorted.slice(0, limit),
    totalMatches: sorted.length,
  };
}

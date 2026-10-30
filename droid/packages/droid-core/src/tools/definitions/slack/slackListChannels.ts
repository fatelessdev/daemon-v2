import { ToolExecutionLocation } from '@factory/droid-sdk-core/protocol/tools';

import {
  SLACK_LIST_CHANNELS_LLM_TOOL_ID,
  SLACK_LIST_CHANNELS_TOOL_ID,
  slackListChannelsResultSchema,
  slackListChannelsSchema,
  slackListChannelsUpdateSchema,
} from './schema';
import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import { isSlackBotToolAvailable } from '../../utils/get-toolkit-status';

export const slackListChannelsTool = createTool({
  id: SLACK_LIST_CHANNELS_TOOL_ID,
  llmId: SLACK_LIST_CHANNELS_LLM_TOOL_ID,
  uiGroupId: ToolUIGroupId.SlackListChannels,
  displayName: 'List Channels',
  description:
    'List the Slack channels the Factory Slack app has joined, with their channel IDs. Use it to resolve a channel name (e.g. "#eng-alerts") to the ID that `SlackPostMessage` and `SlackPostFile` require. Never guess a channel. A channel the app has not been invited to will not appear: ask the user to run `/invite` in it. Private channels are limited to the ones the current user is a member of in Slack.\n' +
    '\n' +
    'Pass `query` to filter by a case-insensitive substring of the channel name (a substring, not a glob); exact name matches are listed first. Omit `query` to list every accessible channel.\n' +
    '\n' +
    'Returns channels with `id`, `name`, `isPrivate`, and `isArchived`, plus the total number of matches before `limit` was applied.',
  executionLocation: ToolExecutionLocation.Server,
  inputSchema: slackListChannelsSchema,
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  outputSchemas: {
    updates: slackListChannelsUpdateSchema,
    result: slackListChannelsResultSchema,
  },
  sideEffects: [SandboxSideEffect.ExternalService],
  toolkit: Toolkit.Slack,
  deferred: true,
  isToolEnabled: (params) =>
    isSlackBotToolAvailable(params, SLACK_LIST_CHANNELS_TOOL_ID),
});

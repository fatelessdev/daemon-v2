import { ToolExecutionLocation } from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import { isSlackBotToolAvailable } from '../../utils/get-toolkit-status';
import {
  SLACK_ARCHIVE_CODE_CHANNEL_LLM_TOOL_ID,
  SLACK_ARCHIVE_CODE_CHANNEL_TOOL_ID,
  slackArchiveCodeChannelSchema,
  slackArchiveCodeChannelUpdateSchema,
  slackArchiveCodeChannelResultSchema,
} from './schema';

export const slackArchiveCodeChannelTool = createTool({
  id: SLACK_ARCHIVE_CODE_CHANNEL_TOOL_ID,
  llmId: SLACK_ARCHIVE_CODE_CHANNEL_LLM_TOOL_ID,
  backendOnly: true,
  uiGroupId: ToolUIGroupId.SlackArchiveCodeChannel,
  displayName: 'Archive Code Channel',
  description:
    'Post a wrap-up summary in the Slack code channel bound to this session and archive the channel. ' +
    'Call this only when the user explicitly asks to archive, close, or wrap up the code channel. ' +
    'Do not call it proactively when work is done; the user may still have follow-ups. ' +
    'Has no effect when this session is not bound to a code channel.',
  executionLocation: ToolExecutionLocation.Server,
  inputSchema: slackArchiveCodeChannelSchema,
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  outputSchemas: {
    updates: slackArchiveCodeChannelUpdateSchema,
    result: slackArchiveCodeChannelResultSchema,
  },
  sideEffects: [SandboxSideEffect.ExternalService],
  toolkit: Toolkit.Slack,
  deferred: true,
  isToolEnabled: (params) =>
    isSlackBotToolAvailable(params, SLACK_ARCHIVE_CODE_CHANNEL_TOOL_ID),
});

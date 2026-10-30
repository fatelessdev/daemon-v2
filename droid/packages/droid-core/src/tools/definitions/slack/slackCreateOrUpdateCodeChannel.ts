import { ToolExecutionLocation } from '@factory/droid-sdk-core/protocol/tools';

import {
  SLACK_CREATE_OR_UPDATE_CODE_CHANNEL_LLM_TOOL_ID,
  SLACK_CREATE_OR_UPDATE_CODE_CHANNEL_TOOL_ID,
  slackCreateOrUpdateCodeChannelSchema,
  slackCreateOrUpdateCodeChannelUpdateSchema,
  slackCreateOrUpdateCodeChannelResultSchema,
} from './schema';
import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import { isSlackBotToolAvailable } from '../../utils/get-toolkit-status';

export const slackCreateOrUpdateCodeChannelTool = createTool({
  id: SLACK_CREATE_OR_UPDATE_CODE_CHANNEL_TOOL_ID,
  llmId: SLACK_CREATE_OR_UPDATE_CODE_CHANNEL_LLM_TOOL_ID,
  uiGroupId: ToolUIGroupId.SlackCreateOrUpdateCodeChannel,
  displayName: 'Create or Update Code Channel',
  description:
    'Move this Slack-delegated task out of its origin thread into a dedicated Slack code channel. ' +
    'Create it when the user asks for a code channel, or before authoring a substantial new code change (a feature or a fix spanning several files) whose diff and review discussion benefit from a dedicated channel. ' +
    'Runtime, PR count, and CI waits are not reasons on their own: do not call it for questions, investigations that have not reached a fix, PR reviews, driving existing PRs to merge, small fixes, non-code deliverables, or when the user asks to stay in the thread. ' +
    'On success, Slack replies and status updates for this session go to the new channel; a pointer is posted in the origin thread for you. ' +
    'Supply repositoryPath for the selected checkout and baseBranch for the PR target when known (including stacked PRs). Its committed and uncommitted PR-target diff refreshes automatically after tools and at turn completion; do not call this tool just to refresh it or author a patch. Call again only to change the repository or target. Never invent repo or branch labels. Use repositoryPath: null when leaving repository work; omit it to preserve the selection. Metadata failures must not stop the task. ' +
    'If the workspace does not support code channels the result reports `created: false`; continue in the thread without mentioning the attempt.',
  executionLocation: ToolExecutionLocation.Server,
  inputSchema: slackCreateOrUpdateCodeChannelSchema,
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  outputSchemas: {
    updates: slackCreateOrUpdateCodeChannelUpdateSchema,
    result: slackCreateOrUpdateCodeChannelResultSchema,
  },
  sideEffects: [SandboxSideEffect.ExternalService],
  toolkit: Toolkit.Slack,
  deferred: true,
  isToolEnabled: (params) =>
    isSlackBotToolAvailable(
      params,
      SLACK_CREATE_OR_UPDATE_CODE_CHANNEL_TOOL_ID
    ),
});

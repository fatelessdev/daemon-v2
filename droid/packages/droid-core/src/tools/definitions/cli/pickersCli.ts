import { z } from 'zod';

import { ToolExecutionLocation } from '@factory/droid-sdk-core/protocol/tools';

import { PICK_SLACK_CHANNELS_CLI_TOOL_ID } from './constants';
import { pickSlackChannelsSchema } from './schema';
import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';

const PICK_SLACK_CHANNELS_LLM_TOOL_ID = 'PickSlackChannels';

export const pickSlackChannelsCliTool = createTool({
  id: PICK_SLACK_CHANNELS_CLI_TOOL_ID,
  llmId: PICK_SLACK_CHANNELS_LLM_TOOL_ID,
  uiGroupId: ToolUIGroupId.Planning,
  displayName: 'Pick Slack Channels',
  description:
    'Retired: Slack channels are chosen with CreateAutomation or EditAutomation called with chooseSlackChannels: true.',
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: pickSlackChannelsSchema,
  outputSchemas: {
    result: z.string(),
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  toolkit: Toolkit.Base,
  deferred: true,
  sideEffects: [SandboxSideEffect.ExternalService],
  // Never offered: channel choosing moved into CreateAutomation and
  // EditAutomation. The definition stays registered so earlier sessions'
  // calls still render.
  isToolEnabled: false,
});

import {
  ToolExecutionLocation,
  TOOL_LLM_ID_MESSAGE_USER,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { Toolkit, ToolUIGroupId } from '../../enums';
import { MESSAGE_USER_DESCRIPTION } from './constants';
import {
  MessageUserInputSchema,
  MessageUserLlmInputSchema,
  MessageUserResultSchema,
} from './schema';

export const messageUserTool = createTool({
  id: 'message-user',
  llmId: TOOL_LLM_ID_MESSAGE_USER,
  uiGroupId: ToolUIGroupId.Planning,
  displayName: 'Message User',
  description: MESSAGE_USER_DESCRIPTION,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: MessageUserInputSchema,
  llmInputSchema: MessageUserLlmInputSchema,
  outputSchemas: {
    result: MessageUserResultSchema,
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [],
  toolkit: Toolkit.Base,
  isToolEnabled: true,
});

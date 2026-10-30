import {
  ToolExecutionLocation,
  TOOL_LLM_ID_SEND_MESSAGE,
} from '@factory/droid-sdk-core/protocol/tools';

import { SendMessageInputSchema, SendMessageResultSchema } from './schema';
import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';

export const sendMessageTool = createTool({
  id: 'send-message',
  llmId: TOOL_LLM_ID_SEND_MESSAGE,
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'Send Message',
  description: `Send a message to another session in this workstream by its session id: an agent, or the orchestrator. The recipient sees it as a user message headed with your identity.

The call returns as soon as the message is queued; nothing waits for a reply. If the recipient is mid-turn the message steers it; if it is idle the message starts its next turn. Replies arrive later as messages headed [From orchestrator] or [From agent "title"]. Only the orchestrator may address agents; agents may send only to their orchestrator's session id, given in their brief. The orchestrator can use ListAgents to find recipients. Use AskUser for questions only the human can answer.`,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: SendMessageInputSchema,
  outputSchemas: {
    result: SendMessageResultSchema,
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.ExternalService],
  toolkit: Toolkit.Base,
  isToolEnabled: true,
});

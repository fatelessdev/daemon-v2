import {
  ToolExecutionLocation,
  TOOL_LLM_ID_SEND_MESSAGE,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import {
  SendMessageInputSchema,
  SendMessageOrchestratorInputSchema,
  SendMessageResultSchema,
} from './schema';

export const sendMessageTool = createTool({
  id: 'send-message',
  llmId: TOOL_LLM_ID_SEND_MESSAGE,
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'Send Message',
  // The orchestrator's description; agents get SEND_MESSAGE_AGENT_DESCRIPTION.
  description: `Send a message to an agent in this workstream by its session id, from SpawnAgent or ListAgents. The agent sees it as a user message headed [From orchestrator].

The call returns as soon as the message is queued; nothing waits for a reply. If the agent is mid-turn the message steers it; if it is idle the message starts its next turn. Replies arrive later as messages headed [From agent "title"].`,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: SendMessageOrchestratorInputSchema,
  // The catalog advertises `taskId` only to the orchestrator, and only while
  // the session's stored workstream tasks value is on.
  llmInputSchema: SendMessageInputSchema,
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

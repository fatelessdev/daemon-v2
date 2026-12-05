import {
  ToolExecutionLocation,
  TOOL_LLM_ID_INTERRUPT_AGENT,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import {
  InterruptAgentInputSchema,
  InterruptAgentResultSchema,
} from './schema';

export const interruptAgentTool = createTool({
  id: 'interrupt-agent',
  llmId: TOOL_LLM_ID_INTERRUPT_AGENT,
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'Interrupt Agent',
  description: `Stop an agent's current turn, addressing it by session id. The agent keeps its session and computer; it simply goes idle, so follow up with SendMessage to redirect it. Idempotent when the agent is already idle.

Use it when an agent is working on something that is no longer wanted, not to check on progress.`,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: InterruptAgentInputSchema,
  outputSchemas: {
    result: InterruptAgentResultSchema,
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.ExternalService],
  toolkit: Toolkit.Base,
  isToolEnabled: true,
});

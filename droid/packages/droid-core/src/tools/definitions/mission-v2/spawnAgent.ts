import {
  ToolExecutionLocation,
  TOOL_LLM_ID_SPAWN_AGENT,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import { SPAWN_AGENT_DESCRIPTION } from './constants';
import {
  SpawnAgentBaseInputSchema,
  SpawnAgentInputSchema,
  SpawnAgentResultSchema,
} from './schema';

export const spawnAgentTool = createTool({
  id: 'spawn-agent',
  llmId: TOOL_LLM_ID_SPAWN_AGENT,
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'Spawn Agent',
  description: SPAWN_AGENT_DESCRIPTION,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: SpawnAgentInputSchema,
  // The catalog advertises `taskId` only while the session's stored
  // workstream tasks value is on.
  llmInputSchema: SpawnAgentBaseInputSchema,
  outputSchemas: {
    result: SpawnAgentResultSchema,
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.ExternalService],
  toolkit: Toolkit.Base,
  isToolEnabled: true,
});

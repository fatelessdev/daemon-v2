import {
  ToolExecutionLocation,
  TOOL_LLM_ID_SPAWN_AGENT,
} from '@factory/droid-sdk-core/protocol/tools';

import {
  SpawnAgentBaseInputSchema,
  SpawnAgentInputSchema,
  SpawnAgentResultSchema,
} from './schema';
import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';

export const spawnAgentTool = createTool({
  id: 'spawn-agent',
  llmId: TOOL_LLM_ID_SPAWN_AGENT,
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'Spawn Agent',
  description: `Start a new agent for this workstream. The agent is a separate droid session on one of the workstream's machines; it runs your \`prompt\` as its opening message and keeps its session for the rest of the workstream.

Pick \`target\` from the machine labels in the workstream brief, or omit it to use the brief's default machine. Give it a short \`title\` describing what it owns (this becomes its session title, shown to the user and on its messages) and a \`prompt\` that states what it owns and the first piece of work; the agent knows nothing about the workstream beyond that prompt and how to reach you with SendMessage.

The call returns the new agent's session id after its opening message is accepted; it never waits for the agent's work to finish. Every call starts a new agent, so use SendMessage to give an existing agent more work and ListAgents to see who already exists.`,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: SpawnAgentInputSchema,
  // The catalog advertises `listenerId` only while Listeners are on.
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

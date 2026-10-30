import {
  ToolExecutionLocation,
  TOOL_LLM_ID_LIST_AGENTS,
} from '@factory/droid-sdk-core/protocol/tools';

import { ListAgentsInputSchema, ListAgentsResultSchema } from './schema';
import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';

export const listAgentsTool = createTool({
  id: 'list-agents',
  llmId: TOOL_LLM_ID_LIST_AGENTS,
  uiGroupId: ToolUIGroupId.Planning,
  displayName: 'List Agents',
  description: `List the agents in this workstream: each one's session id, title, current status (idle, pending, or running), what it is waiting on, and when it was created and last changed.

Use it to see who already exists before spawning, to find session ids for SendMessage and InterruptAgent, and to check on progress. Fields may be null when unknown. \`waitingOn\` is \`permission\` when the agent needs a tool approval, \`ask-user\` when it asked the user a question, null when it waits on neither, and \`unknown\` when its prompts could not be read. An agent is \`running\` while its own turn is active and also after that turn ended while a subagent it started is still running; \`waitingOn\` is \`permission\` when one of those subagents is waiting for a tool approval.

Archived agents are left out unless they are running or waiting on the user, and \`archivedNote\` says how many; pass \`includeArchived: true\` to list them too, marked \`archived: true\`.`,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: ListAgentsInputSchema,
  outputSchemas: {
    result: ListAgentsResultSchema,
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.ExternalService],
  toolkit: Toolkit.Base,
  isToolEnabled: true,
});

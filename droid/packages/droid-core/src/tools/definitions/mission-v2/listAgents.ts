import {
  ToolExecutionLocation,
  TOOL_LLM_ID_LIST_AGENTS,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import { ListAgentsInputSchema, ListAgentsResultSchema } from './schema';

export const listAgentsTool = createTool({
  id: 'list-agents',
  llmId: TOOL_LLM_ID_LIST_AGENTS,
  uiGroupId: ToolUIGroupId.Planning,
  displayName: 'List Agents',
  description: `List the agents in this workstream: each one's session id, title, current status (idle, pending, or running), what it is waiting on, and when it was created and last changed.

Use it to find session ids for SendMessage and InterruptAgent, and to check on progress. Fields may be null when unknown. \`waitingOn\` is \`permission\` when the agent needs a tool approval, \`ask-user\` when it asked the user a question, null when it waits on neither, and \`unknown\` when its prompts could not be read. An agent is \`running\` while its own turn is active and also after that turn ended while a subagent it started is still running; \`waitingOn\` is \`permission\` when one of those subagents is waiting for a tool approval.

\`transcriptPath\` is where to read an agent's transcript on this machine. Null means it isn't available here, for example for an agent on another machine whose transcript isn't published; ask that agent with SendMessage instead.

Archived agents are left out unless they are running or waiting on the user, and \`archivedNote\` says how many; pass \`includeArchived: true\` to list them too. An archived agent carries \`archived\`: \`computer-kept\` means SendMessage to it restores it, unless its machine was removed from the workstream; \`computer-deleted\` means its computer was deleted, so it is gone and takes no messages or interrupts, and its work needs a replacement agent.`,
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

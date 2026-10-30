import {
  ToolExecutionLocation,
  TOOL_LLM_ID_RENAME_AGENT,
} from '@factory/droid-sdk-core/protocol/tools';

import { RenameAgentInputSchema, RenameAgentResultSchema } from './schema';
import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';

export const renameAgentTool = createTool({
  id: 'rename-agent',
  llmId: TOOL_LLM_ID_RENAME_AGENT,
  uiGroupId: ToolUIGroupId.Planning,
  displayName: 'Rename Agent',
  description: `Change an agent's title, addressing it by session id. The title names the agent's area of responsibility, in words a person scanning the Agents tab understands, and labels its messages to you.

Rename only when that area has changed: the agent took on different work, its scope grew or shrank, or the title no longer describes what it owns. Don't rename to show progress or status, such as done, waiting on review, a new pull request number, or the next step; the Agents tab already shows status. Most agents keep their first title for the whole workstream.

If the user renamed the agent, the call is refused: keep their title.`,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: RenameAgentInputSchema,
  outputSchemas: {
    result: RenameAgentResultSchema,
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.ExternalService],
  toolkit: Toolkit.Base,
  isToolEnabled: true,
});

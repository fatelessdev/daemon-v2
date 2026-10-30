import {
  ToolExecutionLocation,
  TOOL_LLM_ID_ARCHIVE_AGENT,
} from '@factory/droid-sdk-core/protocol/tools';

import { ArchiveAgentResultSchema, InterruptAgentInputSchema } from './schema';
import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';

export const archiveAgentTool = createTool({
  id: 'archive-agent',
  llmId: TOOL_LLM_ID_ARCHIVE_AGENT,
  uiGroupId: ToolUIGroupId.Planning,
  displayName: 'Archive Agent',
  description: `Archive an agent whose area is finished, when you don't expect to give it more work in this workstream: for example its pull request merged or closed, a one-off check or investigation reported back, or another agent took over its area. Archiving is the same session archive people use: it hides the agent from ListAgents and moves it to the Agents tab's collapsed Archived group, and its transcript and computer stay.

Don't archive an agent that is waiting on review, CI or a decision, or one that may get follow-ups. An idle agent costs nothing, so if unsure, leave it.

The call is refused unless the agent is idle with nothing pending: no running turn, permission prompt or question, subagent, background command or Script. An archived agent stays usable: SendMessage to it restores it first.`,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: InterruptAgentInputSchema,
  outputSchemas: {
    result: ArchiveAgentResultSchema,
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.ExternalService],
  toolkit: Toolkit.Base,
  isToolEnabled: true,
});

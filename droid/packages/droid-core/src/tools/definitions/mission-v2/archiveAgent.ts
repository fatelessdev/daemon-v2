import {
  ToolExecutionLocation,
  TOOL_LLM_ID_ARCHIVE_AGENT,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import { ArchiveAgentResultSchema, InterruptAgentInputSchema } from './schema';

export const archiveAgentTool = createTool({
  id: 'archive-agent',
  llmId: TOOL_LLM_ID_ARCHIVE_AGENT,
  uiGroupId: ToolUIGroupId.Planning,
  displayName: 'Archive Agent',
  description: `Archive an agent whose work is finished, when you don't expect to give it more work in this workstream: for example its pull request merged or closed, a one-off check or investigation reported back, or another agent took over its work. Archiving is the same session archive people use: it hides the agent from ListAgents and moves it to the Agents tab's collapsed Archived group, and its transcript and computer stay.

Don't archive an agent that is waiting on review, CI or a decision, or one that may get follow-ups.

The call is refused while the agent has anything pending: a running turn, permission prompt or question, subagent, background command or Script. A machine running an older Droid can't report background commands and Scripts; the result says when those couldn't be checked. An agent whose machine is off or asleep is archived without waking it, unless it last reported working or waiting on a prompt. An archived agent stays usable: SendMessage to it restores it first, unless its machine was removed from the workstream.`,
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

import { z } from 'zod';

import { DroidMode } from '@factory/common/shared';
import {
  ToolExecutionLocation,
  TOOL_LLM_ID_PROPOSE_WORKSTREAM,
} from '@factory/droid-sdk-core/protocol/tools';

import { PROPOSE_WORKSTREAM_TOOL_ID } from './constants';
import { proposeWorkstreamSchema } from './schema';
import { createTool } from '../../create-tool';
import { Toolkit, ToolUIGroupId } from '../../enums';

export const proposeWorkstreamTool = createTool({
  id: PROPOSE_WORKSTREAM_TOOL_ID,
  llmId: TOOL_LLM_ID_PROPOSE_WORKSTREAM,
  uiGroupId: ToolUIGroupId.Planning,
  displayName: 'Propose Workstream',
  description: `Present a researched Software Factory workstream proposal for explicit user review. The user sees one editable approval with Approve, Request Changes, and Cancel.

Important:
- This tool never creates or activates a workstream. Only an explicit Approve answer approves the proposal; a summary, a reply in chat, or any other text is not approval.
- Keep requestId from the creation kickoff and sessionId from this session.
- Thinking/reasoning content is hidden by default. Before calling this tool, emit a brief user-visible assistant message that introduces the proposal.
- Use AskUser for general clarification questions and other confirmations.
`,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: proposeWorkstreamSchema,
  llmInputSchema: proposeWorkstreamSchema.extend({
    proposal: proposeWorkstreamSchema.shape.proposal
      .innerType()
      .omit({ executionTemplateId: true }),
  }),
  outputSchemas: {
    result: z
      .string()
      .describe('A plain-text record of the proposal question and answer.'),
  },
  streamingSchemas: {
    result: {
      content: z.string(),
    },
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: true,
  deferred: true,
  sideEffects: [],
  toolkit: Toolkit.Base,
  isToolEnabled: ({ cliDroidMode, askUserToolEnabled }) =>
    askUserToolEnabled === true &&
    (cliDroidMode === DroidMode.TerminalUI ||
      cliDroidMode === DroidMode.InteractiveCLI),
});

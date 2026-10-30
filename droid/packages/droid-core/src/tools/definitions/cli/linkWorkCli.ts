import { z } from 'zod';

import { ToolExecutionLocation } from '@factory/droid-sdk-core/protocol/tools';

import { linkWorkItemCliSchema } from './schema';
import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';

const LINK_WORK_ITEM_CLI_TOOL_ID = 'link-work-item-cli';
const LINK_WORK_ITEM_LLM_TOOL_ID = 'LinkWorkItem';

export const linkWorkItemCliTool = createTool({
  id: LINK_WORK_ITEM_CLI_TOOL_ID,
  llmId: LINK_WORK_ITEM_LLM_TOOL_ID,
  displayName: 'Link Work Item',
  description:
    'Attribute this Droid session to a Linear work item for cost and productivity tracking. Call this ONLY when the user clearly identifies the specific ticket this session is working on (names a Linear ticket, pastes its URL, or the branch/PR unambiguously maps to one). Do NOT guess or link tickets merely mentioned in passing. Pass the full Linear URL as workItemUrl (bare ticket keys and non-Linear URLs are rejected). A human can override via the /link-work command (last write wins).',
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: linkWorkItemCliSchema,
  outputSchemas: {
    result: z.string(),
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  toolkit: Toolkit.Base,
  deferred: false,
  sideEffects: [SandboxSideEffect.ExternalService],
  isToolEnabled: true,
});

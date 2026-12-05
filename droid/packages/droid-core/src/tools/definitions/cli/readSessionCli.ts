import {
  DROID_TOOL_NAMES,
  ToolExecutionLocation,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import { MODEL_TEXT_BUDGET_BYTES } from '../../utils/constants';
import { readSessionCliToolSchema, readSessionResultSchema } from './schema';

/** Registration must apply the live rollout and principal gates; this descriptor alone does not. */
export const readSessionCliTool = createTool({
  id: 'read_session_cli',
  llmId: DROID_TOOL_NAMES.ReadSession,
  uiGroupId: ToolUIGroupId.FetchUrl,
  displayName: 'ReadSession',
  description: `Read a synced Droid session's transcript: yours, or one shared with you or your organization.
Use it when the user pastes a Factory session link or ID, or a SearchSessions hit has no local file.
Returns the latest messages that fit one result, oldest first, with long tool input and output cut; pass the returned cursor to read older messages.`,
  executionLocation: ToolExecutionLocation.Client,
  modelResultBudgetBytes: MODEL_TEXT_BUDGET_BYTES,
  inputSchema: readSessionCliToolSchema,
  outputSchemas: { result: readSessionResultSchema },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.Network],
  toolkit: Toolkit.CodeSearch,
  deferred: true,
  isToolEnabled: true,
});

import {
  ToolExecutionLocation,
  TOOL_LLM_ID_SET_WORKSTREAM_PR_AUTOFIX,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import {
  SetWorkstreamPrAutofixInputSchema,
  SetWorkstreamPrAutofixResultSchema,
} from './schema';

export const setWorkstreamPrAutofixTool = createTool({
  id: 'set-workstream-pr-autofix',
  llmId: TOOL_LLM_ID_SET_WORKSTREAM_PR_AUTOFIX,
  uiGroupId: ToolUIGroupId.Planning,
  displayName: 'Set Workstream PR Auto-fix',
  description: `Read or change this workstream's PR auto-fix settings, the same ones the user sees in the workstream settings. Pass only the settings to change; call with no fields to read the current settings. Each setting also takes null to go back to the user's own default.

enabled applies to PRs the agents open from now on; use SetPrAutofix for a PR that is already open. deliveryLimit, updateTypes and includeDraftPrs apply to every PR of the workstream.

Change these only when the user asks, or when the workstream's plan clearly calls for it; say what you changed.`,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: SetWorkstreamPrAutofixInputSchema,
  outputSchemas: {
    result: SetWorkstreamPrAutofixResultSchema,
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.ExternalService],
  toolkit: Toolkit.Base,
  isToolEnabled: true,
  // Rarely needed, so its schema loads on demand.
  deferred: true,
});

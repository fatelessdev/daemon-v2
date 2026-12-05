import {
  ToolExecutionLocation,
  TOOL_LLM_ID_SET_PR_AUTOFIX,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import { SetPrAutofixInputSchema, SetPrAutofixResultSchema } from './schema';

export const setPrAutofixTool = createTool({
  id: 'set-pr-autofix',
  llmId: TOOL_LLM_ID_SET_PR_AUTOFIX,
  uiGroupId: ToolUIGroupId.Planning,
  displayName: 'Set PR Auto-fix',
  // The orchestrator's description; agents get SET_PR_AUTOFIX_AGENT_DESCRIPTION.
  description: `Turn PR auto-fix on or off for one pull request an agent in this workstream opened or worked on. While it is on, the PR's failed checks, reviews and comments, and merge conflicts are sent as messages to that agent, which wakes it.

Turn it off when nobody should act on the PR's updates anymore: the work was handed elsewhere, the user asked to stop working on it, or the PR is parked. Turn it on when the agent should keep the PR green and answer reviews. Only the user can turn it on for a PR an agent worked on but did not open.`,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: SetPrAutofixInputSchema,
  outputSchemas: {
    result: SetPrAutofixResultSchema,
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

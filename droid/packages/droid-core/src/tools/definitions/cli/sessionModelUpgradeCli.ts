import { ToolExecutionLocation } from '@factory/droid-sdk-core/protocol/tools';

import {
  UPGRADE_SESSION_MODEL_DESCRIPTION,
  UPGRADE_SESSION_MODEL_TOOL_ID,
} from './constants';
import {
  sessionModelUpgradeCliSchema,
  sessionModelUpgradeOutputSchema,
} from './schema';
import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';

export const upgradeSessionModelCliTool = createTool({
  id: UPGRADE_SESSION_MODEL_TOOL_ID,
  llmId: 'UpgradeSessionModel',
  uiGroupId: ToolUIGroupId.Planning,
  displayName: 'Upgrade Session Model',
  description: UPGRADE_SESSION_MODEL_DESCRIPTION,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: sessionModelUpgradeCliSchema,
  outputSchemas: {
    result: sessionModelUpgradeOutputSchema,
  },
  isVisibleToUser: false,
  isTopLevelTool: true,
  requiresConfirmation: false,
  toolkit: Toolkit.Base,
  sideEffects: [SandboxSideEffect.PersistentSettings],
  isToolEnabled: true,
});

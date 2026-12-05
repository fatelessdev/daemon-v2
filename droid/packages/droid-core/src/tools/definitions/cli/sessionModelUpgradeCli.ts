import {
  DROID_TOOL_NAMES,
  ToolExecutionLocation,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import {
  UPGRADE_SESSION_MODEL_DESCRIPTION,
  UPGRADE_SESSION_MODEL_TOOL_ID,
} from './constants';
import {
  sessionModelUpgradeCliSchema,
  sessionModelUpgradeOutputSchema,
} from './schema';

export const upgradeSessionModelCliTool = createTool({
  id: UPGRADE_SESSION_MODEL_TOOL_ID,
  llmId: DROID_TOOL_NAMES.UpgradeSessionModel,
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

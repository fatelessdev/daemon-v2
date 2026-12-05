import {
  ListSettingsToolInputSchema,
  ListSettingsToolResultSchema,
  TOOL_LLM_ID_LIST_SETTINGS,
  ToolExecutionLocation,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../create-tool';
import { Toolkit, ToolUIGroupId } from '../enums';

export const listSettingsTool = createTool({
  id: 'list_settings',
  llmId: TOOL_LLM_ID_LIST_SETTINGS,
  uiGroupId: ToolUIGroupId.Planning,
  displayName: 'List Settings',
  description: `List the settings, resource, and account operations the user can stage with StageSettingsChanges from the Factory desktop or web app.

Each operation has an operationId, its settings page and section, a label and description, its kind and risk level, and the JSON schema its arguments must match. Call this tool before StageSettingsChanges and stage only operations it returned, with arguments matching their schema. It returns an error when the user has not sent a message from the Factory desktop or web app in this session.`,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: ListSettingsToolInputSchema,
  outputSchemas: {
    result: ListSettingsToolResultSchema,
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  deferred: true,
  sideEffects: [],
  toolkit: Toolkit.Base,
  isToolEnabled: true,
});

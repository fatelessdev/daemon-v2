import {
  StageSettingsChangesToolInputSchema,
  StageSettingsChangesToolResultSchema,
  TOOL_LLM_ID_STAGE_SETTINGS_CHANGES,
  ToolExecutionLocation,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../create-tool';
import { Toolkit, ToolUIGroupId } from '../enums';

export const stageSettingsChangesTool = createTool({
  id: 'stage_settings_changes',
  llmId: TOOL_LLM_ID_STAGE_SETTINGS_CHANGES,
  uiGroupId: ToolUIGroupId.Planning,
  displayName: 'Stage Settings Changes',
  description: `Stage settings, resource, or account changes for the user to review and apply in the desktop chat.

Call ListSettings first and use only the operation IDs it returned, with arguments matching each operation's input schema. The tool does not apply anything and returns immediately. The user reviews a familiar settings card and explicitly applies each item. You may batch up to 20 requested changes.

Prefer a direct setting operation whenever one matches the request. Use a settings-target operation only when no direct operation covers the requested change. If the user names only a settings page or broad category, use AskUser to identify the exact setting or section before calling this tool. Never guess a specific target and never stage a generic page-opening action. After clarifying an available operation, call this tool with the user's answers. Droid Computer creation is the exception: stage it immediately and let the renderer collect missing details. Do not substitute CLI commands, shell commands, or manual settings instructions for an operation ListSettings returned.

Never include passwords, API keys, tokens, secret values, or other credentials. Protected values are collected directly from the user by the desktop UI and never enter the transcript. Never claim that a staged change has been applied.`,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: StageSettingsChangesToolInputSchema,
  outputSchemas: {
    result: StageSettingsChangesToolResultSchema,
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  deferred: true,
  sideEffects: [],
  toolkit: Toolkit.Base,
  isToolEnabled: true,
});

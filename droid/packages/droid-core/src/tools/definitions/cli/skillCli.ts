import { z } from 'zod';

import { SKILL_CLI_TOOL_ID } from '@factory/droid-sdk-core/protocol/droid';
import {
  DROID_TOOL_NAMES,
  ToolExecutionLocation,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import { MODEL_TEXT_BUDGET_BYTES } from '../../utils/constants';

const skillToolSchema = z.object({
  skill: z.string().describe('The skill name to execute'),
});

export const skillTool = createTool({
  id: SKILL_CLI_TOOL_ID,
  llmId: DROID_TOOL_NAMES.Skill,
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'Skill',
  description: '',
  executionLocation: ToolExecutionLocation.Client,
  modelResultBudgetBytes: MODEL_TEXT_BUDGET_BYTES,
  inputSchema: skillToolSchema,
  outputSchemas: {
    result: z.string().describe('The skill execution result message'),
  },
  isVisibleToUser: false,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.FilesystemRead],
  toolkit: Toolkit.Base,
  isToolEnabled: true,
});

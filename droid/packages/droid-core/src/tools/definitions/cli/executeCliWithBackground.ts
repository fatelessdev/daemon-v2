import { z } from 'zod';

import { ToolProgressUpdateSchema } from '@factory/droid-sdk-core/protocol/droid';
import {
  ToolExecutionLocation,
  TOOL_LLM_ID_EXECUTE,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import { EXECUTE_CLI_TOOL_ID } from './constants';
import {
  executeCommandRiskSubject,
  getExecuteCliDescription,
} from './executeCli';
import {
  executeCliResultSchema,
  executeCliWithBackgroundLlmSchema,
  executeCliWithBackgroundSchema,
} from './schema';

const BASH_DESCRIPTION = getExecuteCliDescription({
  includeCoAuthoredByDroid: false,
});

// Note: We reuse the same tool ID so it overwrites the standard execute tool in the registry
export const executeCliWithBackgroundTool = createTool({
  id: EXECUTE_CLI_TOOL_ID,
  llmId: TOOL_LLM_ID_EXECUTE,
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'Execute',
  description: BASH_DESCRIPTION,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: executeCliWithBackgroundSchema,
  llmInputSchema: executeCliWithBackgroundLlmSchema,
  outputSchemas: {
    result: executeCliResultSchema,
  },
  streamingSchemas: {
    result: {
      content: z.string(),
    },
    progress: ToolProgressUpdateSchema,
  },
  isVisibleToUser: false,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.Process],
  riskSubject: executeCommandRiskSubject,
  toolkit: Toolkit.Base,
  isToolEnabled: true,
});

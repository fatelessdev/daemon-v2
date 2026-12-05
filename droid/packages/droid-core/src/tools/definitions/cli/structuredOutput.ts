import { z } from 'zod';

import {
  DROID_TOOL_NAMES,
  ToolExecutionLocation,
} from '@factory/droid-sdk-core/protocol/tools';

import { buildStructuredOutputToolInstruction } from '../../../llms/client/structured-output/prompts';
import { createTool } from '../../create-tool';
import { Toolkit } from '../../enums';
import { STRUCTURED_OUTPUT_TOOL_LLM_ID } from './constants';

const structuredOutputToolSchema = z.object({}).passthrough();

/** Session-only final-result tool whose contract is supplied at runtime. */
export const structuredOutputCliTool = createTool({
  id: 'structured-output-cli',
  llmId: DROID_TOOL_NAMES.StructuredOutput,
  displayName: STRUCTURED_OUTPUT_TOOL_LLM_ID,
  description: buildStructuredOutputToolInstruction(),
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: structuredOutputToolSchema,
  outputSchemas: {
    result: z.string().describe('Confirmation that the result was recorded'),
  },
  isVisibleToUser: false,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [],
  toolkit: Toolkit.Base,
  isToolEnabled: true,
});

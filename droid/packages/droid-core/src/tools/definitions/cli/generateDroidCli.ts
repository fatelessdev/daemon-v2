import { z } from 'zod';

import {
  DROID_TOOL_NAMES,
  ToolExecutionLocation,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';

const generateDroidSchema = z.object({
  description: z
    .string()
    .min(10)
    .describe(
      'Comprehensive description of what this droid should do and when it should be used'
    ),
  location: z
    .enum(['project', 'personal'])
    .default('project')
    .describe(
      'Where to save the droid: project (.factory/droids) or personal (~/.factory/droids)'
    ),
});

const generateDroidOutputSchema = z.object({
  identifier: z
    .string()
    .regex(/^[a-z0-9-_]+$/)
    .describe('Unique kebab-case identifier (e.g., "security-code-reviewer")'),
  description: z
    .string()
    .min(120)
    .describe(
      "Expanded multi-sentence summary of the droid's responsibilities and scope"
    ),
  systemPrompt: z
    .string()
    .min(200)
    .describe(
      "Comprehensive system prompt defining the droid's specific role and behavior"
    ),
});

export const generateDroidCliTool = createTool({
  id: 'generate-droid-cli',
  llmId: DROID_TOOL_NAMES.GenerateDroid,
  backendOnly: true,
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'Generate Droid Configuration',
  description:
    'Generate a custom droid configuration based on your description using AI',
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: generateDroidSchema,
  outputSchemas: {
    result: generateDroidOutputSchema,
  },
  isVisibleToUser: false,
  isTopLevelTool: false,
  requiresConfirmation: false,
  // The executor only calls the Factory LLM API and returns the generated
  // config; persisting it to disk happens through the regular file tools,
  // which carry their own sandbox checks.
  sideEffects: [SandboxSideEffect.ExternalService],
  toolkit: Toolkit.Base,
  deferred: true,
  isToolEnabled: true,
});

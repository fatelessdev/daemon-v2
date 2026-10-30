import { z } from 'zod';

import {
  ToolExecutionLocation,
  TOOL_LLM_ID_EXIT_SPEC_MODE,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';

const exitSpecModeSchema = z.object({
  title: z
    .string()
    .optional()
    .describe('Optional spec title to use when saving the spec.'),
  plan: z
    .string()
    .describe(
      'The single concrete plan you came up with, that you want to run by the user for approval. Supports markdown. The plan should be pretty concise. Do not include multiple unresolved options or alternatives here; use AskUser first so the user chooses one option, then put only the selected approach in this plan.'
    ),
});

const exitSpecModeResultSchema = z.object({
  approved: z.boolean().describe('Whether the user approved the plan'),
});

export const exitSpecModeTool = createTool({
  id: 'exit-spec-mode',
  llmId: TOOL_LLM_ID_EXIT_SPEC_MODE,
  uiGroupId: ToolUIGroupId.Planning,
  displayName: 'Propose Specification',
  description: `Use this tool only in spec mode (the "Spec mode is active" system message is present), once you have finished a concrete implementation plan the user needs to review before you start coding. It presents the plan, gets explicit approval, and exits spec mode so you can begin implementation.

Do not call it for pure research or investigation tasks, or while you are still gathering context; only when you are proposing implementation steps. If relevant, include minimal key code snippets in the plan where they clarify the approach.

If requirements are ambiguous or several approaches are equally strong (or the user asked for options), do not put unresolved Option A/Option B sections in the plan. First lay out the alternatives as normal assistant text, then call AskUser with a short questionnaire so the user picks one, and pass only the chosen approach to ExitSpecMode.`,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: exitSpecModeSchema,
  outputSchemas: {
    result: exitSpecModeResultSchema,
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: true, // This will trigger the approval modal
  sideEffects: [SandboxSideEffect.FilesystemWrite],
  toolkit: Toolkit.Base,
  isToolEnabled: true,
});

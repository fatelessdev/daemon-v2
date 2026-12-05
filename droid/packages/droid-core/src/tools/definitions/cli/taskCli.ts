import { z } from 'zod';

import { ToolProgressUpdateSchema } from '@factory/droid-sdk-core/protocol/droid';
import {
  ToolExecutionLocation,
  TOOL_LLM_ID_TASK,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import {
  ComplexityTier,
  SandboxSideEffect,
  Toolkit,
  ToolUIGroupId,
} from '../../enums';
import { MODEL_TEXT_BUDGET_BYTES } from '../../utils/constants';
import { DEFAULT_TASK_TOOL_DESCRIPTION } from './constants';

// Script declarations cut parameter docs past 320 characters, so the whole
// contract has to fit inside that cap.
const TIME_LIMIT_MINUTES_DESCRIPTION =
  "Limit in minutes, enforced by the harness. In its last quarter the subagent sees the time left; at the limit it is told to report, and 2 minutes later it is stopped with its report so far returned. Set it a bit above the piece's expected time. Foreground only. If omitted, a default may apply; results show the limit.";

function buildTaskToolSchema() {
  return z.object({
    subagent_type: z
      .string()
      .describe(
        'An available agent type from the catalog; do not invent names.'
      ),
    description: z
      .string()
      .describe('A short (3-5 word) description of the task'),
    prompt: z
      .string()
      .describe(
        'A self-contained handoff containing the goal, gathered context, constraints, remaining work, validation status, and expected output.'
      ),
    image_paths: z
      .array(z.string())
      .optional()
      .describe(
        'Optional local image file paths to attach to the subagent. Use this when the original user message included images relevant to the task; pass paths only, never base64 image data.'
      ),
    complexity: z
      .nativeEnum(ComplexityTier)
      .optional()
      .describe(
        "Optional complexity tier. When the subagent inherits this session's model, caps how hard it reasons (light does not reason at all where the model allows it, heavy reasons most) and never raises it above this session. Also selects the tier model when complexity→model routing is configured in settings. Ignored for custom subagents, which run on their configured model and reasoning effort, or on this session's when they inherit."
      ),
    resume: z
      .string()
      .optional()
      .describe(
        'Task ID (session ID) from a previous invocation to resume with full context preserved'
      ),
    time_limit_minutes: z
      .number()
      .optional()
      .describe(TIME_LIMIT_MINUTES_DESCRIPTION),
  });
}

/**
 * Creates the Task tool. The description here is the session-independent
 * base; the CLI's tool catalog composes the one the model reads from the
 * session each turn.
 */
export function createTaskCliTool() {
  return createTool({
    id: 'task-cli',
    llmId: TOOL_LLM_ID_TASK,
    uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
    displayName: 'Task',
    description: DEFAULT_TASK_TOOL_DESCRIPTION,
    executionLocation: ToolExecutionLocation.Client,
    modelResultBudgetBytes: MODEL_TEXT_BUDGET_BYTES,
    inputSchema: buildTaskToolSchema(),
    outputSchemas: {
      result: z
        .string()
        .describe('The output from the task subagent execution'),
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
    // Task spawns a subagent as an externally-chosen execution path; the
    // subagent's own tool calls are individually sandbox-checked, so the tool's
    // direct sandbox-relevant effect is Process.
    sideEffects: [SandboxSideEffect.Process],
    toolkit: Toolkit.Base,
    isToolEnabled: true,
  });
}

/**
 * Default instance kept for backward compatibility. Consumers of this
 * instance match on its identity (`id`/`llmId`); the tool the model actually
 * sees is registered by TaskToolManager once the runtime is up.
 */
export const taskCliTool = createTaskCliTool();

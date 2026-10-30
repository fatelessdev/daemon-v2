import { z } from 'zod';

import { ToolProgressUpdateSchema } from '@factory/droid-sdk-core/protocol/droid';
import {
  ToolExecutionLocation,
  TOOL_LLM_ID_TASK,
} from '@factory/droid-sdk-core/protocol/tools';

import {
  DEFAULT_TASK_TOOL_DESCRIPTION,
  TASK_REMOTE_EXECUTION_HEADING,
} from './constants';
import { createTool } from '../../create-tool';
import {
  ComplexityTier,
  SandboxSideEffect,
  Toolkit,
  ToolUIGroupId,
} from '../../enums';
import { MODEL_TEXT_BUDGET_BYTES } from '../../utils/constants';

import type { InputJSONSchema } from '../../types';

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
  });
}

const machineNameShape = {
  machine_name: z
    .string()
    .optional()
    .describe(
      "Optional name of a cloud computer to run the subagent on. When omitted, the subagent runs on the local machine. Only use the user's preferred computer from the tool description, a name the user provided, or a name returned by the ListComputers tool."
    ),
};

/**
 * The Task tool's model-facing description and schema without cloud-computer
 * targeting: no remote-execution section and no machine_name parameter.
 */
export function withoutTaskRemoteExecution({
  description,
  inputSchema,
}: {
  description: string;
  inputSchema: InputJSONSchema;
}): { description: string; inputSchema: InputJSONSchema } {
  const remoteSectionStart = description.indexOf(
    `\n${TASK_REMOTE_EXECUTION_HEADING}`
  );
  const { machine_name: _machineName, ...properties } = inputSchema.properties;
  return {
    description:
      remoteSectionStart === -1
        ? description
        : description.slice(0, remoteSectionStart),
    inputSchema: { ...inputSchema, properties },
  };
}

interface CreateTaskCliToolOptions {
  description?: string;
  enableRemoteExecution?: boolean;
}

/**
 * Creates a task CLI tool with an optional custom description.
 * If no description is provided, uses the default description.
 * When enableRemoteExecution is true, exposes the machine_name param for
 * cloud-computer targeting.
 */
export function createTaskCliTool(options?: string | CreateTaskCliToolOptions) {
  const description =
    typeof options === 'string' ? options : options?.description;
  const enableRemoteExecution =
    typeof options === 'object'
      ? (options.enableRemoteExecution ?? false)
      : false;

  const taskToolSchema = buildTaskToolSchema();
  const taskToolSchemaWithRemote = taskToolSchema.extend(machineNameShape);

  return createTool({
    id: 'task-cli',
    llmId: TOOL_LLM_ID_TASK,
    uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
    displayName: 'Task',
    description: description || DEFAULT_TASK_TOOL_DESCRIPTION,
    executionLocation: ToolExecutionLocation.Client,
    modelResultBudgetBytes: MODEL_TEXT_BUDGET_BYTES,
    inputSchema: enableRemoteExecution
      ? taskToolSchemaWithRemote
      : taskToolSchema,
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
 * sees is built per-registration by TaskToolManager once the runtime is up.
 */
export const taskCliTool = createTaskCliTool();

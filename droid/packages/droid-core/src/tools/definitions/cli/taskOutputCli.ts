import { z } from 'zod';

import { ToolProgressUpdateSchema } from '@factory/droid-sdk-core/protocol/droid';
import {
  DROID_TOOL_NAMES,
  ToolExecutionLocation,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';
import { MODEL_TEXT_BUDGET_BYTES } from '../../utils/constants';

const taskOutputSchema = z.object({
  task_id: z.string().describe('The task ID (session id) to get output from'),
  block: z
    .boolean()
    .default(true)
    .describe(
      'Whether to wait for completion (default: true). Completed reports are delivered to you automatically, so prefer block=false progress peeks; reserve blocking for a report you must have before finishing this task.'
    ),
  timeout: z
    .number()
    .optional()
    .default(30000)
    .describe('Max wait time in ms (default: 30000, max: 1200000)'),
});

// eslint-disable-next-line factory/types-file-organization
export type TaskOutputParams = z.input<typeof taskOutputSchema>;

export const taskOutputCliTool = createTool({
  id: 'task-output-cli',
  llmId: DROID_TOOL_NAMES.TaskOutput,
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  displayName: 'Result',
  description: `Retrieves output from a running or completed background task.
- Takes a task_id from a directly launched background Task or a Script terminal result's backgroundTasks list
- A background task's completed report is delivered to you automatically; do NOT call TaskOutput in a loop or as a blocking wait for that delivery
- Use block=false to peek at a running task's progress or re-read a finished report
- Use block=true only when you cannot finish the current task without the report
- Returns the task output along with status information
- timeout controls max wait time in ms (default: 30000)`,
  executionLocation: ToolExecutionLocation.Client,
  modelResultBudgetBytes: MODEL_TEXT_BUDGET_BYTES,
  inputSchema: taskOutputSchema,
  outputSchemas: {
    result: z.string().describe('The task output and status'),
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
  sideEffects: [SandboxSideEffect.PersistentSettings],
  toolkit: Toolkit.Base,
  isToolEnabled: true,
});

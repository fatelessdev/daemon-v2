import { z } from 'zod';

import {
  ToolExecutionLocation,
  TOOL_LLM_ID_TODO_WRITE,
} from '@factory/droid-sdk-core/protocol/tools';
import {
  todoWriteInputSchema,
  todoWriteLlmInputSchema,
} from '@factory/utils/todo';

import {
  TODO_WRITE_ACTION_TOOLS,
  TODO_WRITE_INPUT_FORMAT,
  TODO_WRITE_LIST_RULES,
  TODO_WRITE_PURPOSE,
} from './constants';
import { createTool } from '../../create-tool';
import { Toolkit } from '../../enums';

export const todoWriteTool = createTool({
  id: 'todo_write',
  llmId: TOOL_LLM_ID_TODO_WRITE,
  displayName: 'Plan',
  description: `${TODO_WRITE_PURPOSE}

## ALWAYS BATCH THIS CALL
TodoWrite MUST go out in the SAME message as at least one action tool ${TODO_WRITE_ACTION_TOOLS} whenever a next action exists. Never spend a turn on TodoWrite alone.
- Starting work: emit the list AND your first exploration or action tool together, in one message.
- Advancing work: mark the finished item [completed], mark the next [in_progress], AND issue the next action, all in one message.
A solo TodoWrite produces nothing the user asked for and delays every later step by a full round trip. The only call that may stand alone is the final update, once no work remains.

## Input format
${TODO_WRITE_INPUT_FORMAT}

## When to use
- The user's task needs 3+ distinct actions/tool calls, the user gives multiple tasks, or the user explicitly asks for todo tracking.
- Skip it for 1-2 step tasks, purely conversational/informational requests, and todos inferred from system context rather than the user's explicit ask.

## Rules
- Keep exactly one [in_progress] item while anything else is [pending]; work on items one at a time.
${TODO_WRITE_LIST_RULES}
- Call TodoWrite in parallel with your first action tools rather than as a separate step; when doing so, mark the started item [in_progress].`,
  executionLocation: ToolExecutionLocation.Client,
  isTopLevelTool: true,
  requiresConfirmation: false,
  inputSchema: todoWriteInputSchema,
  llmInputSchema: todoWriteLlmInputSchema,
  outputSchemas: {
    result: z.string(),
  },
  isVisibleToUser: false,
  sideEffects: [],
  toolkit: Toolkit.Base,
  isToolEnabled: true,
});

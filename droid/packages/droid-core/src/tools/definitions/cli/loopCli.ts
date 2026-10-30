import { z } from 'zod';

import { LoopToolInputSchema } from '@factory/droid-sdk-core/protocol/droid';
import { ToolExecutionLocation } from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';

const LOOP_CLI_TOOL_ID = 'loop-cli';
const LOOP_LLM_TOOL_ID = 'Loop';

/** Creates, lists, pauses, resumes, or cancels recurring prompts scoped to the active session. */
export const loopCliTool = createTool({
  id: LOOP_CLI_TOOL_ID,
  llmId: LOOP_LLM_TOOL_ID,
  displayName: 'Loop',
  description: `Create and manage recurring prompt loops for this session (the /loop mechanism). One tool, five actions: create, list, pause, resume, cancel.

action "create" — schedule \`prompt\` on a 5-field \`cron\` expression (UTC). Step cadences like "*/15 * * * *" are anchored to loop creation (first fire 15m after create); explicit fields like "0 9 * * *" are wall-clock. Also fires once on creation unless \`runImmediately: false\`.

action "list" — list this session's loops (plus any root-scoped loops), with their loopIds.

action "pause" — stop one loop from firing by \`loopId\`, keeping it so it can be resumed.

action "resume" — make a paused loop fire again by \`loopId\`.

action "cancel" — cancel one loop by \`loopId\`.`,
  uiGroupId: ToolUIGroupId.ExecuteTerminalCommand,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: LoopToolInputSchema,
  outputSchemas: {
    result: z.string(),
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  toolkit: Toolkit.Base,
  deferred: true,
  sideEffects: [SandboxSideEffect.ExternalService],
  isToolEnabled: true,
});

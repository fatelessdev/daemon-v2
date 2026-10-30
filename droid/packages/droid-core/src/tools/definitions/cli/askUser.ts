import { z } from 'zod';

import { DroidMode } from '@factory/common/shared';
import {
  ToolExecutionLocation,
  TOOL_LLM_ID_ASK_USER,
} from '@factory/droid-sdk-core/protocol/tools';

import { ASK_USER_TOOL_ID } from './constants';
import { askUserSchema } from './schema';
import { createTool } from '../../create-tool';
import { Toolkit, ToolUIGroupId } from '../../enums';

export const askUserTool = createTool({
  id: ASK_USER_TOOL_ID,
  llmId: TOOL_LLM_ID_ASK_USER,
  uiGroupId: ToolUIGroupId.Planning,
  displayName: 'Ask User',
  description: `Use this tool when you need to ask the user 1-4 quick multiple-choice questions at once during execution to clarify requirements or decisions.

Important:
- Keep the questionnaire short and focused.
- The tool can be used more than once if there are important questions that needs to be asked
- User has an option to provide own custom answers, if they don't like suggested ones.
- Questions are single-choice by default. When multiple selections are sensible ("select all that apply"), mark that question with (multi) at the end of its [question] line; the user can then pick several options and the answer is returned as a comma-separated list. Single and (multi) questions can be mixed in one questionnaire.
- Thinking/reasoning content is hidden by default. Before calling AskUser, always emit a brief user-visible assistant message explaining why the answer is needed and any relevant context or trade-offs.
- Make each [question] understandable on its own by repeating only the essential context because some interfaces render only the question. Keep each [question] focused on the decision itself. The user should not need to open the thinking block.
- Keep option labels short.
`,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: askUserSchema,
  outputSchemas: {
    result: z
      .string()
      .describe('A plain-text list of questions and the selected answers.'),
  },
  streamingSchemas: {
    result: {
      content: z.string(),
    },
  },
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: true,
  sideEffects: [],
  toolkit: Toolkit.Base,
  isToolEnabled: ({ cliDroidMode, askUserToolEnabled }) =>
    askUserToolEnabled === true &&
    (cliDroidMode === DroidMode.TerminalUI ||
      cliDroidMode === DroidMode.InteractiveCLI),
});

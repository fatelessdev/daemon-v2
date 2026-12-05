import { z } from 'zod';

import { askUserQuestionsInputSchema } from '@factory/common/askUser';
import { DroidMode } from '@factory/common/shared';
import {
  ToolExecutionLocation,
  TOOL_LLM_ID_ASK_USER,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { Toolkit, ToolUIGroupId } from '../../enums';
import {
  ASK_USER_QUESTION_CONTEXT_GUIDANCE,
  ASK_USER_QUESTIONS_DESCRIPTION,
  ASK_USER_QUESTIONS_VISIBILITY,
  ASK_USER_RECOMMENDED_OPTION_RULE,
  ASK_USER_TOOL_ID,
} from './constants';
import { askUserInputSchema } from './schema';

export const askUserTool = createTool({
  id: ASK_USER_TOOL_ID,
  llmId: TOOL_LLM_ID_ASK_USER,
  uiGroupId: ToolUIGroupId.Planning,
  displayName: 'Ask User',
  description: ASK_USER_QUESTIONS_DESCRIPTION,
  executionLocation: ToolExecutionLocation.Client,
  inputSchema: askUserInputSchema,
  llmInputSchema: askUserQuestionsInputSchema,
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

// The description for a session with a pinned thinking display. The usage
// notes follow Claude Code 2.1.305's AskUserQuestion; when-to-ask and
// custom-answer wording stay ours so asking frequency does not change.
export function getAskUserQuestionsDescription(
  visibility: keyof typeof ASK_USER_QUESTIONS_VISIBILITY
): string {
  return `Use this tool when you need to ask the user 1-4 quick multiple-choice questions at once during execution to clarify requirements or decisions.

Usage notes:
- The tool can be used more than once if there are important questions that need to be asked.
- User has an option to provide own custom answers, if they don't like suggested ones.
- Use multiSelect: true to allow multiple answers to be selected for a question
- ${ASK_USER_RECOMMENDED_OPTION_RULE}
- ${ASK_USER_QUESTIONS_VISIBILITY[visibility]} Write anything the user must read in full (the findings, tables, comparisons, or proposed wording the decision rests on) and your recommendation as text before calling this tool. Do not refer to anything the user has not seen.
- ${ASK_USER_QUESTION_CONTEXT_GUIDANCE}`;
}

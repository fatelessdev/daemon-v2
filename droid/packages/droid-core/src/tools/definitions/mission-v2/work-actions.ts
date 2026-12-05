import { DROID_TOOL_NAMES } from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { WORK_TOOL_SHARED } from './constants';
import {
  AnswerPromptInputSchema,
  AnswerPromptResultSchema,
  MessageSessionInputSchema,
  MessageSessionResultSchema,
} from './schema';

const DRIVEN_DIRECTLY_RULE =
  "A session the user is driving directly (ViewSession says `drivenDirectly: true`) is theirs to steer, and one whose driver couldn't be read (`drivenDirectly: null`) is treated the same: the call is refused unless the user asked for this exact action, in which case set `userRequested: true`.";

export const messageSessionTool = createTool({
  ...WORK_TOOL_SHARED,
  id: 'message-session',
  llmId: DROID_TOOL_NAMES.MessageSession,
  displayName: 'Message Session',
  requiresConfirmation: false,
  description: `Send a message to one of the user's sessions, workstreams or workstream agents by session id, as ListSessions lists it. The session sees it as a user message headed [From Personal Partner], so it can tell you from the user.

The call returns as soon as the message is queued; nothing waits for a reply. If the session is mid-turn the message steers it; if it is idle the message starts its next turn. Check on the result later with ViewSession, or Watch the session to hear when it finishes. To reach a workstream, message its orchestrator (the workstream's own session id), not its agents, unless the user asks for one agent.

${DRIVEN_DIRECTLY_RULE}`,
  inputSchema: MessageSessionInputSchema,
  outputSchemas: { result: MessageSessionResultSchema },
});

export const answerPromptTool = createTool({
  ...WORK_TOOL_SHARED,
  id: 'answer-prompt',
  llmId: DROID_TOOL_NAMES.AnswerPrompt,
  displayName: 'Answer Prompt',
  requiresConfirmation: true,
  description: `Answer a permission prompt or question one of the user's sessions is waiting on. The update about a waiting session you watch summarizes its prompt: the \`requestId\`, the tool calls a permission prompt asks about with the options it accepts, or the questions of an AskUser prompt. Read the session with ViewSession first when you have no such update, or when the summary leaves out what you need, such as a question's context or what its options mean: its \`pendingPrompts\` give the full prompt.

Answer a permission prompt with \`selectedOption\`, one of its options' \`value\`s. Answer questions with \`answers\`, one per question by \`index\`, or dismiss them with \`cancelled: true\`. Only answer what the user decided or clearly asked you to decide; when in doubt, ask the user first. Never approve a high-impact tool call (a command, a Factory tool or a connector action) or a safeguard override: only a person may approve those, in that session, so tell the user to approve it there. The call fails when the prompt is no longer pending, for example because someone answered it first.

${DRIVEN_DIRECTLY_RULE}`,
  inputSchema: AnswerPromptInputSchema,
  outputSchemas: { result: AnswerPromptResultSchema },
});

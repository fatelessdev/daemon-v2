import {
  DROID_TOOL_NAMES,
  TOOL_LLM_ID_LIST_WORK,
  TOOL_LLM_ID_READ_WORK,
} from '@factory/droid-sdk-core/protocol/tools';

import { createTool } from '../../create-tool';
import { WORK_TOOL_SHARED } from './constants';
import {
  ListSessionsInputSchema,
  ListSessionsResultSchema,
  ViewSessionInputSchema,
  ViewSessionResultSchema,
} from './schema';

export const listSessionsTool = createTool({
  ...WORK_TOOL_SHARED,
  id: 'list-sessions',
  llmId: DROID_TOOL_NAMES.ListSessions,
  displayName: 'List Sessions',
  replaces: ['list-work', TOOL_LLM_ID_LIST_WORK],
  description: `List the user's own sessions, workstreams and workstream agents on every machine, most recently updated first: each one's session id, title, kind, status (idle, pending, or running), what it is waiting on, its workstream, its pull requests, and when it was created and last changed.

\`kind\` is \`session\` for a plain session, \`workstream\` for a workstream orchestrator and \`agent\` for an agent a workstream started; an agent's \`workstreamId\` is its orchestrator's session id. \`waitingOn\` is \`permission\` when the session needs a tool approval, \`ask-user\` when it asked the user a question, null when it waits on neither, and \`unknown\` when that could not be read. Archived sessions, subagents and Personal Partner sessions like this one are left out.

Set \`watching\` to list only the sessions you're watching. A page holds up to 25 items and can hold fewer, or none, while more remain; pass \`nextCursor\` back as \`cursor\` to read older work. Use ViewSession for one item's recent transcript.`,
  inputSchema: ListSessionsInputSchema,
  outputSchemas: { result: ListSessionsResultSchema },
});

export const viewSessionTool = createTool({
  ...WORK_TOOL_SHARED,
  id: 'view-session',
  llmId: DROID_TOOL_NAMES.ViewSession,
  displayName: 'View Session',
  replaces: ['read-work', TOOL_LLM_ID_READ_WORK],
  description: `Read one of the user's sessions, workstreams or workstream agents by session id, as ListSessions lists it: its status, what it is waiting on, its pull requests and other records it worked on, and its latest transcript messages, oldest first.

Messages are cut short when long, and tool results are left out; a message that only called tools lists their names. Ask for up to 30 messages with \`messageLimit\` (10 by default), and pass \`olderMessagesCursor\` back as \`cursor\` to read further back. \`transcriptNote\` says why the transcript is missing or incomplete, for example when the session's machine is offline and its transcript is not synced.

While the session waits on a permission prompt or a question, \`pendingPrompts\` lists them, read from the session's computer, with the \`requestId\` AnswerPrompt needs.

\`drivenDirectly\` is true when a person, not you, sent its latest human message: the user is driving it, so only relay what it says. It is null when that couldn't be read.`,
  inputSchema: ViewSessionInputSchema,
  outputSchemas: { result: ViewSessionResultSchema },
});

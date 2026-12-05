import { ToolExecutionLocation } from '@factory/droid-sdk-core/protocol/tools';

import { SandboxSideEffect, Toolkit, ToolUIGroupId } from '../../enums';

/** Defaults every top-level work tool shares. */
export const WORK_TOOL_SHARED = {
  uiGroupId: ToolUIGroupId.Planning,
  executionLocation: ToolExecutionLocation.Client,
  isVisibleToUser: true,
  isTopLevelTool: true,
  requiresConfirmation: false,
  sideEffects: [SandboxSideEffect.ExternalService],
  toolkit: Toolkit.Base,
  isToolEnabled: true,
} as const;

const SPAWN_AGENT_SESSION = `it runs your \`prompt\` as its opening message and keeps its session for the rest of the workstream.`;

const SPAWN_AGENT_TITLE_AND_PROMPT = `Give it a short \`title\` describing what it owns (this becomes its session title, shown to the user and on its messages) and a \`prompt\` that states what it owns and the first piece of work; the agent knows nothing about the workstream beyond that prompt and how to reach you with SendMessage.`;

const SPAWN_AGENT_RESULT = `The call returns the new agent's session id after its opening message is accepted; it never waits for the agent's work to finish. Every call starts a new agent.`;

export const SPAWN_AGENT_DESCRIPTION = `Start a new agent for this workstream. The agent is a separate droid session on one of the workstream's machines; ${SPAWN_AGENT_SESSION}

Pick \`target\` from the machine labels in the workstream brief, or omit it to use the brief's default machine. ${SPAWN_AGENT_TITLE_AND_PROMPT}

${SPAWN_AGENT_RESULT}`;

export const SPAWN_AGENT_LOCALITY_CLAUSE =
  'on this machine, where every agent of this workstream runs';

/** For a workstream whose shared folder is a directory on this machine. */
export const SPAWN_AGENT_ONE_MACHINE_DESCRIPTION = `Start a new agent for this workstream. The agent is a separate droid session ${SPAWN_AGENT_LOCALITY_CLAUSE}; ${SPAWN_AGENT_SESSION}

${SPAWN_AGENT_TITLE_AND_PROMPT}

${SPAWN_AGENT_RESULT}`;

/**
 * Appended to SpawnAgent's description while a task is required. The executor
 * exempts every unattended agent; the text names the listener, the one the
 * orchestrator guidance spawns without a task.
 */
export const SPAWN_AGENT_TASK_REQUIRED_PARAGRAPH = `Pass \`taskId\`: the id of the workstream task the agent works on. Create the task with CreateTask first, then pass its id. \`taskId\` is required unless you are starting an unattended listener agent (\`unattended: true\`), since watching a source is not a task.`;

const SPAWN_AGENT_TOP_LEVEL_SESSION = `it runs your \`prompt\` as its opening message and keeps its session until you archive it.`;

const SPAWN_AGENT_TOP_LEVEL_TITLE_AND_PROMPT = `Give it a short \`title\` describing what it owns (this becomes its session title, shown to the user) and a \`prompt\` that states the goal, the constraints and what done looks like; the agent knows nothing beyond that prompt. It can't message you: it is put on your watch list, so you get a note each time it finishes a turn or starts waiting on a permission prompt or question.`;

const SPAWN_AGENT_TOP_LEVEL_RESULT = `The call returns the new agent's session id after its opening message is accepted; it never waits for the agent's work to finish. Every call starts a new agent, so use MessageSession to give an existing agent more work and ListSessions to see which agents exist. RenameAgent retitles one and ArchiveAgent archives one when its work is done.`;

/** For a top-level session with no machine but its own computer. */
export const SPAWN_AGENT_TOP_LEVEL_DESCRIPTION = `Start a new agent of your own for the user. The agent is a separate droid session on this computer; ${SPAWN_AGENT_TOP_LEVEL_SESSION}

${SPAWN_AGENT_TOP_LEVEL_TITLE_AND_PROMPT}

${SPAWN_AGENT_TOP_LEVEL_RESULT}`;

/** For a top-level session whose machine list names machines beyond its own computer. */
export const SPAWN_AGENT_TOP_LEVEL_MACHINES_DESCRIPTION = `Start a new agent of your own for the user. The agent is a separate droid session on one of your machines; ${SPAWN_AGENT_TOP_LEVEL_SESSION}

Pick \`target\` from the machine labels in your Machines section, or omit it to use its default machine. ${SPAWN_AGENT_TOP_LEVEL_TITLE_AND_PROMPT}

${SPAWN_AGENT_TOP_LEVEL_RESULT}`;

/**
 * MessageUser's description. Its orchestrator posts in threads, so
 * `threadId` names the thread of what caused the post, not only of a
 * message being answered.
 */
export const MESSAGE_USER_DESCRIPTION =
  "Send a message to the human in this workstream's chat. This is the only output the human sees; your plain text is hidden from them. Set threadId to the id of the thread this post belongs in, however much later the post comes: the thread= value of the message that caused it, a threadId an earlier call returned, or the messageId of a top-level post you made; the post joins that thread. Omit threadId only for a post nothing in the chat caused or the title of a thread you open for a piece of work; either starts a new top-level thread. Returns the message id, which is the new thread's id for a top-level post. Use AskUser when you need a decision from the human.";

/**
 * Appended to RequestAttention's description for an orchestrator that posts
 * in threads, which is also advertised `threadId`. No other text says where a
 * request goes, so it names the piece's thread itself. It says when to name
 * no message for the reason AskUser's section does: a model otherwise hangs
 * the request on the latest message. It opens with a blank line because a
 * description is pinned trimmed.
 */
export const REQUEST_ATTENTION_THREAD_POSTING_SECTION = `

Set threadId by the rule for a MessageUser post, so the request shows in the thread of the message that caused it, or in the piece's own thread for a piece of work that has one. Leave threadId out when no message asked for the file, even though other messages are recent.`;
export const REQUEST_ATTENTION_THREAD_POSTING_THREAD_ID_DESCRIPTION =
  "The id of the thread this request shows in: a message's thread= value, a threadId an earlier call returned, or the messageId of a top-level post you made; leave out when no message asked for the file";

/** SendMessage as a workstream agent reads it: its one recipient is its orchestrator. */
export const SEND_MESSAGE_AGENT_DESCRIPTION = `Send a message to your orchestrator, by the session id in your brief. It sees the message as a user message headed with your title.

The call returns as soon as the message is queued; nothing waits for a reply. If the orchestrator is mid-turn the message steers it; if it is idle the message starts its next turn. Its replies arrive later as messages headed [From orchestrator].`;

/** SetPrAutofix as a workstream agent reads it: it may set only its own PRs. */
export const SET_PR_AUTOFIX_AGENT_DESCRIPTION = `Turn PR auto-fix on or off for a pull request you opened or worked on. While it is on, the PR's failed checks, reviews and comments, and merge conflicts are sent to you as messages, which wake you.

Turn it off when nobody should act on the PR's updates anymore: the work was handed elsewhere, the user asked to stop working on it, or the PR is parked. Turn it on when you should keep the PR green and answer reviews. Only the user can turn it on for a PR you worked on but did not open.`;

/** RenameAgent as a top-level session reads it: its agents have no workstream. */
export const RENAME_AGENT_TOP_LEVEL_DESCRIPTION = `Change the title of one of your agents, addressing it by session id. The title names what the agent owns, in words the user scanning their sessions understands.

Rename only when that has changed: the agent took on different work, or the title no longer describes what it owns. Don't rename to show progress or status, such as done or waiting on review. Most agents keep their first title.

If the user renamed the agent, the call is refused: keep their title.`;

/** ArchiveAgent as a top-level session reads it: MessageSession can't reach an archived agent. */
export const ARCHIVE_AGENT_TOP_LEVEL_DESCRIPTION = `Archive one of your agents whose work is finished, when you don't expect to give it more work: for example its pull request merged or closed, or a one-off check or investigation reported back. Archiving is the same session archive people use: ListSessions leaves the agent out, and its transcript and computer stay.

Don't archive an agent that is waiting on review, CI or a decision, or one that may get follow-ups. An idle agent costs nothing, so if unsure, leave it. MessageSession can't reach an archived agent, and only the user can restore it.

The call is refused while the agent has anything pending: a running turn, permission prompt or question, subagent, background command or Script.`;

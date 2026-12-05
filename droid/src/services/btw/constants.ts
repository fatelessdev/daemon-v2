import type { ForkSessionOptions } from '@/services/types';

import type { ForkCopyBoundary } from '@factory/runtime/session-paths/fork';

/**
 * Copy boundary for /btw forks: include the main session's in-flight turn up to
 * its last settled tool round. Side chats are most useful during long-running
 * turns, and cutting at the last completed turn hid hours of that work, so the
 * fork attributed it to another session. {@link BTW_FORK_REMINDER} keeps the
 * fork from continuing the main task. Applied by the JSON-RPC fork handler
 * to every btw-tagged fork, from the TUI, desktop, or web.
 */
export const BTW_FORK_COPY_BOUNDARY: ForkCopyBoundary = {
  kind: 'lastSettledPoint',
};

/**
 * forkSession options that make a fork behave as a hidden /btw side
 * conversation: hidden from listings/sync, created without switching the
 * current session, and keeping the main session's prompt cache key. Applied
 * by the JSON-RPC fork handler to every btw-tagged fork. Pair with
 * {@link BTW_FORK_COPY_BOUNDARY}.
 */
export const BTW_FORK_SESSION_OPTIONS = {
  skipRemoteCreation: true,
  preserveCurrentSession: true,
  useBtwDirectory: true,
  keepPromptCacheKey: true,
} as const satisfies ForkSessionOptions;

/**
 * LLM-only instruction persisted into /btw fork sessions. Forks inherit the
 * main session's transcript, autonomy, and tools, so without this the model
 * believes it is the main agent: it resumes the task, edits files, and calls
 * AskUser, which the side panel cannot answer. Tools stay enabled so the
 * fork's request keeps the main session's cached prefix. Deduplication
 * matches the exact text; keep it stable.
 */
export const BTW_FORK_REMINDER =
  "You are in a side chat: a separate copy of the main session's agent, forked from the conversation above so the user can ask questions and understand things (the work so far, the code, decisions, or what the main agent is doing) without interrupting it. You are not the main agent. The main session keeps running on its own, it cannot see this side chat, and the task above is not yours to continue. The conversation above may end partway through the main agent's current turn, and it has likely kept working since the fork, so recent changes you find in files, git, or logs are most likely its own work. Answer the user's side questions directly, using the conversation above and read-only investigation such as reading files and searching. This side chat is read-only even when the user asks for a change: do not edit, create, or delete files, run commands that change state, or continue the main session's task, because tools that would are refused. If the user wants a change, tell them to make it in the main session. Do not use AskUser: the side chat cannot display it, so the user would be left waiting. If a question is ambiguous, state your assumption and answer.";

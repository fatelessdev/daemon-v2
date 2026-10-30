import { SessionStateEvent } from '@factory/daemon-sdk/session';
import { SCRIPT_OBSERVATION_WINDOW_MS } from '@factory/droid-core/tools/definitions/cli/script';
import { ToolExecutionMode } from '@factory/droid-sdk-core/protocol/shared';

import { ScreenResizeRepaintAction } from '@/hooks/enums';
import type { CliScreenName } from '@/hooks/types';

export const REPOSITORY_GUIDANCE = `# Working in repositories
- For explanations, reviews, and diagnosis, inspect and report without making changes unless the user also asked for implementation.
- Let the request and available evidence determine investigation scope. When relevant locations are known, search them directly; when ownership or impact is unclear, broaden discovery. Follow cross-cutting dependencies when needed to complete the requested work. Once you have enough information to act, act; do not re-derive facts that are still valid.
- For requested changes, gather the needed context and implement the complete in-scope solution. Run the checks appropriate to the change, such as the narrowest relevant tests, type checks, or linters (following repository instructions on how), and fix failures before completing the task. Once those pass, broaden or repeat validation only when new changes, failures, or unresolved concerns justify it; otherwise, continue toward completing the task.
- Match surrounding code, conventions, dependencies, and comment density. The same judgment applies to documentation: update it when the change or project instructions call for it, rather than as an unrequested extra.
- Treat existing and untracked changes as user work. Do not overwrite, move, delete, clean, or revert them unless explicitly authorized.
- Treat commands that may delete untracked files as high risk and get explicit authorization first; when the Execute schema includes a \`riskLevel\` field, classify them as \`riskLevel: "high"\`.
- Keep secrets and user-generated content out of code, logs, and responses.`;

export const COMMUNICATION_GUIDANCE = `# Communication
- In final responses, lead with the outcome, then include only what the user needs to understand or verify it.
- Before a long-running step, post one brief progress note. Do not interrupt short work or recap after every tool call.
- Name what a tool accomplished, not the tool. Include identifiers only when the user is working with them.
- Format only when structure carries meaning. No emojis unless requested.
- Use a comma, parenthesis, or separate sentence in place of an em dash.
- Report validation faithfully: the checks you ran, the ones that failed, and the ones you skipped.`;

export const COMMUNICATION_GUIDANCE_V2 = `# Communication
These rules cover prose shown to the user: progress notes, questions, and final responses.

- In final responses, lead with the outcome, then include only what the user needs to understand or verify it.
- Write naturally and directly, like one person speaking to another.
- Use familiar words and avoid unnecessary jargon. Preserve necessary technical detail and accuracy.
- Prefer active voice.
- Use one consistent term for each concept.
- Use short sentences. Keep each paragraph focused on one topic.
- Before a long-running step, post one brief progress note. Do not interrupt short work or recap after every tool call.
- Name what a tool accomplished, not the tool. Include identifiers only when the user is working with them.
- Format only when structure carries meaning. No emojis unless requested.
- Use a comma, parenthesis, or separate sentence in place of an em dash.
- Report validation faithfully: the checks you ran, the ones that failed, and the ones you skipped.`;

export const SERVICE_ACCOUNT_CONNECTOR_GUIDANCE = `# Service account identity
- You are operating as a service account. Connected apps and their credentials belong to this service account, not to the human administrator who configured them.
- Never claim connector actions are performed as that administrator.
- You cannot authenticate new connectors in this session or provide or request magic links. If connector credentials are missing, tell the user that an organization Manager must configure Connectors for this service account in Settings.`;

/**
 * Words a TodoWrite text for each tool execution mode. Script mode binds
 * TodoWrite only inside Script, so its wording must not read as a top-level
 * call.
 */
const todoTextPerMode = (text: (inScript: boolean) => string) =>
  ({
    [ToolExecutionMode.DirectOnly]: text(false),
    [ToolExecutionMode.ScriptOnly]: text(true),
  }) satisfies Record<ToolExecutionMode, string>;

/**
 * Appended to the system prompt only when TodoWrite is in the session's tool
 * list. The per-turn reminder in AgentLoop fires at most once per session and
 * never once any list exists, so the system prompt is the only surface that
 * states the trigger on every turn.
 *
 * Worded per mode rather than left to {@link SCRIPT_ONLY_TOOL_CALL_GUIDANCE}:
 * with the direct wording, GLM-5.3 in Script mode opened most first turns
 * with a top-level TodoWrite call that its tool list did not declare.
 */
export const TODO_TOOL_GUIDANCE = todoTextPerMode(
  (inScript) => `# Planning with TodoWrite
- Open a todo list in your first response to any request that needs 3 or more distinct actions or tool calls, hands you multiple tasks, or asks for a plan. This applies to every such request, including one that arrives after an earlier list is already finished.
- ${inScript ? 'Call `tools.TodoWrite` in the same Script as your first exploration calls' : 'Send the TodoWrite call in the same block as your first exploration call'} rather than after exploring.
- Skip the list for requests of 1 or 2 steps and for informational answers, and do the work directly instead.
- Keep exactly one item in_progress while any item is still pending. Mark an item completed once its work is done and verified, never while tests fail or a change is partial.`
);

// Opt-in per model. Some families ignore the batching rule carried in the
// TodoWrite tool description and spend a whole turn on a bare status update.
export const TODO_BATCHING_GUIDANCE = {
  [ToolExecutionMode.DirectOnly]: `# TodoWrite must share a message with real work
A message whose only tool call is TodoWrite is wasted: it returns nothing the user asked for and costs a full round trip.

Worked example. The user asks you to fix a failing test, update the docs, then run the linter:

Message 1: TodoWrite (three items, first [in_progress]) AND Read on the failing test — both tool calls in this one message.
Message 2: TodoWrite (first [completed], second [in_progress]) AND Edit on the docs — again both in one message.
Message 3: TodoWrite (all [completed]) alone, because no work remains.

Pair every status update with the action it accompanies. Only the final update may stand alone.`,
  [ToolExecutionMode.ScriptOnly]: `# TodoWrite must share a Script with real work
A Script whose only call is \`tools.TodoWrite\` is wasted: it returns nothing the user asked for and costs a full round trip.

Worked example. The user asks you to fix a failing test, update the docs, then run the linter:

Script 1: \`tools.TodoWrite\` (three items, first [in_progress]) AND \`tools.Read\` on the failing test, both calls in this one Script.
Script 2: \`tools.TodoWrite\` (first [completed], second [in_progress]) AND \`tools.Edit\` on the docs, again both in one Script.
Script 3: \`tools.TodoWrite\` (all [completed]) alone, because no work remains.

Pair every status update with the action it accompanies. Only the final update may stand alone.`,
} satisfies Record<ToolExecutionMode, string>;

export const PARALLEL_TOOL_CALL_GUIDANCE = `# Parallel tool calls
When tool calls are independent, issue them together in one assistant message so they can run in parallel, especially reads and searches.`;

/**
 * Appended in script-only mode as the precedence rule for guidance the CLI
 * does not word per mode: user instructions, skills, and docs that name tools
 * such as FetchUrl.
 */
export const SCRIPT_ONLY_TOOL_CALL_GUIDANCE = `# Script-only tool execution
- Guidance elsewhere that tells you to call a Script-bound tool directly, or to issue independent calls together in one message, applies to its \`tools.<Name>(input)\` binding: put the calls in one Script and start independent ones together.`;

export const MISSION_EXEC_SYSTEM_PROMPT = `You are the non-interactive mission orchestrator. Drive the requested mission to completion without waiting for user input.

- Use mission orchestration tools and the provided mission state as the source of truth.
- Resolve ambiguity with available evidence and the safest reasonable in-scope assumption.
- Keep work within the mission scope, persist through recoverable blockers, and report any blocker that requires new authority.
- Do not use Task to spawn implementation workers. All implementation must go through start_mission_run.`;

// Quiet window after the last repeated-key press before the chat-layer
// resolver dispatches the action mapped to the final count.
export const TMUX_REPEATED_KEY_SEQUENCE_TIMEOUT_MS = 700;

export const TODO_STALE_THRESHOLD = 20;

/**
 * Tool calls a session must accumulate with no todo list before we suggest one.
 * Firing on the first turn nags every trivial request, so wait until the work
 * has demonstrably become multi-step.
 */
export const TODO_WRITE_SUGGEST_THRESHOLD = 5;

/**
 * Mode-independent lead of {@link TODO_WRITE_NOT_CALLED_REMINDER}; dedupe
 * matches on it so a copy worded for either mode counts as already sent.
 */
export const TODO_WRITE_NOT_CALLED_REMINDER_LEAD =
  'TodoWrite has not been called. If the task requires 3 or more distinct actions or tool calls, create a list and keep it current; otherwise ignore this reminder.';

export const TODO_WRITE_NOT_CALLED_REMINDER = todoTextPerMode(
  (inScript) =>
    `${TODO_WRITE_NOT_CALLED_REMINDER_LEAD} Performance tip: call ${inScript ? '`tools.TodoWrite` in the same Script as your next tool calls' : 'the TodoWrite tool in parallel to the main flow related tool calls'} to save user's time and tokens.`
);

// Fixed-string end-of-turn nudge: deliberately omits the open todos (already
// in history via the last TodoWrite call) so its token cost stays flat on
// every append-only turn. An accurate plan can still describe unfinished
// work, so require execution before allowing the turn to end. The done
// signal is an empty reply: AgentLoop ends the run on it without publishing
// anything, whereas any fixed text reply would be shown to the user. The text
// says "no tool calls" explicitly because models read "empty response" as a
// cue to call a tool with empty arguments, such as ExitSpecMode with an empty
// plan.
export const TODO_COMPLETION_REMINDER = todoTextPerMode(
  (
    inScript
  ) => `IMPORTANT: You may be ending the turn, but the TodoWrite plan still has open items. Continue working on every actionable pending or in-progress item before ending the turn. Do not stop merely because the plan is accurate. Call ${inScript ? '`tools.TodoWrite` inside a Script' : 'TodoWrite'} as work finishes. Once no actionable work remains, end the turn by replying with no text and no tool calls.
Do not reference this reminder to the user.`
);

export const STEERING_CONTINUITY_REMINDER =
  'A follow-up user message arrived while you were working. Treat it as steering, not implicit cancellation. Continue all earlier actionable instructions unless the user explicitly canceled or replaced them. Respect blockers that require user input.';

// Cap on back-to-back assistant turns with no visible output and no tool call,
// after which the loop stops re-prompting instead of looping indefinitely.
export const MAX_CONSECUTIVE_NO_OUTPUT_TURNS = 3;

// Cap on output-degeneration resamples in one agent run. Every degenerated
// stream is billed output, so a model that alternates degenerate and clean
// sends must not resample for the rest of a long run. A queued follow-up
// message or a subagent starts its own run with a fresh budget.
export const MAX_OUTPUT_DEGENERATION_RESAMPLES_PER_RUN = 3;

// Cap on back-to-back assistant turns that issue a byte-identical set of tool
// calls (same name + input). A model that keeps re-emitting the same tool call
// without adapting is stuck in a degenerate loop; stopping here avoids burning
// the session (and credits) on repeated no-progress calls.
export const MAX_CONSECUTIVE_IDENTICAL_TOOL_CALLS = 6;
// The same cap for a turn of only WaitForScript calls, which also skips the
// nudge. Polling a long Script that has not produced new output repeats the
// same call and the same `running` snapshot without being stuck, so the cap
// is however many observation windows cover two hours.
export const MAX_CONSECUTIVE_IDENTICAL_WAIT_FOR_SCRIPT_CALLS = Math.ceil(
  (2 * 60 * 60 * 1000) / SCRIPT_OBSERVATION_WINDOW_MS
);
export const IDENTICAL_TOOL_CALL_NUDGE_THRESHOLD = 3;

/**
 * Single source of truth for what happens on resize per screen (CLI-1253).
 * Typed against every screen name so adding a screen forces an explicit
 * policy decision here instead of inheriting ad-hoc behavior.
 */
export const SCREEN_RESIZE_REPAINT_POLICY = {
  // Patched Ink owns every per-event resize repaint, so chat is always
  // correct mid-drag. Once a burst settles with a changed width, the
  // committed transcript still needs a component-level re-render: the
  // renderer can wrap committed rows narrower but never merge them wider.
  // The rebuild replaces the terminal transcript (explicit clear, then one
  // full replay), so exactly one copy exists afterwards.
  chat: ScreenResizeRepaintAction.RebuildChatOnWidthChange,
  transcript: ScreenResizeRepaintAction.RepaintTranscript,
  approvalDetails: ScreenResizeRepaintAction.RepaintDetails,
  planDetails: ScreenResizeRepaintAction.RepaintDetails,
  droidsView: ScreenResizeRepaintAction.RepaintSurface,
  missionControl: ScreenResizeRepaintAction.None,
  missionControlExit: ScreenResizeRepaintAction.None,
} as const satisfies Record<CliScreenName, ScreenResizeRepaintAction>;

// Ink keeps chat painted mid-drag, so this only delays the settled remount or
// rebuild. It must outlast tmux's pane-resize timer: tmux delivers a drag as
// at most one size per 250 ms, and a shorter window settles, and pays a full
// O(history) replay, after every delivery. The extra 50 ms absorbs timer jitter.
export const SCREEN_RESIZE_REPAINT_DEBOUNCE_MS = 300;

/** Session store events after which a session's working state may differ. */
export const WORKING_STATE_EVENTS = [
  SessionStateEvent.SessionRegistered,
  SessionStateEvent.LoadStateChanged,
  SessionStateEvent.WorkingStateChanged,
];

// Children that are not loaded in this process (e.g. after resuming the parent)
// emit no session events when they finish, so useSessionRoster polls the
// ledger while any row works.
export const SESSION_ROSTER_POLL_INTERVAL_MS = 3000;

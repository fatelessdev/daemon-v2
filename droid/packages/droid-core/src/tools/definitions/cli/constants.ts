import {
  DROID_COMMAND_NAMES,
  DROID_TOOL_NAMES,
  droidCommandLlmId,
  TOOL_LLM_ID_STRUCTURED_OUTPUT,
  TOOL_LLM_ID_ASK_USER,
} from '@factory/droid-sdk-core/protocol/tools';

import { MCP_SCRIPT_PATH_ROOT } from '../../utils/constants';

import type { ToolListingWording } from './types';

/**
 * Supported image MIME types for the Read tool.
 * These are the image formats that can be processed and returned as Anthropic content blocks.
 */
export const SUPPORTED_IMAGE_TYPES = ['image/jpeg', 'image/png'] as const;

/**
 * Maximum file size for image processing (5MB)
 */
export const MAX_IMAGE_SIZE_BYTES = 5 * 1024 * 1024; // 5MB

/**
 * Supported PDF MIME types for the Read tool.
 */
export const SUPPORTED_PDF_TYPES = ['application/pdf'] as const;

/**
 * Maximum file size for PDF processing (3MB).
 * Limited by Vercel's 4.5MB request body size limit for the LLM proxy.
 * Base64 encoding inflates ~33%, so 3MB raw -> ~4MB base64, leaving room
 * for conversation context in the request body.
 */
export const MAX_PDF_SIZE_BYTES = 3 * 1024 * 1024; // 3MB

/**
 * Maximum combined size of the reference images one `generate_image` call may
 * send to the image model (3MB), bounded for the same reason as
 * {@link MAX_PDF_SIZE_BYTES}: they are inlined as base64 in the LLM proxy
 * request body, which Vercel caps at 4.5MB.
 */
export const MAX_GENERATE_IMAGE_INPUT_BYTES = 3 * 1024 * 1024; // 3MB

/**
 * Largest single reference image sent to an image model, matching the Read
 * tool's `image_quality: 'high'` profile: edits and style transfers degrade
 * when the input is compressed as aggressively as a vision hint.
 */
export const MAX_GENERATE_IMAGE_INPUT_IMAGE_BYTES = 1024 * 1024; // 1MB

/** Pixel cap for a reference image, paired with {@link MAX_GENERATE_IMAGE_INPUT_IMAGE_BYTES}. */
export const MAX_GENERATE_IMAGE_INPUT_DIMENSION_PX = 2048;

/**
 * Maximum number of pages allowed in a PDF for native provider support.
 * Anthropic limits PDF documents to 100 pages maximum.
 * PDFs exceeding this limit will fall back to text extraction.
 */
export const MAX_PDF_PAGES = 100;

/** Lines a model's Read returns when it names no `limit`; a program's Read has no default. */
export const DEFAULT_READ_LIMIT = 2400;

export const EXECUTE_CLI_TOOL_ID = 'execute-cli';

/**
 * The largest Execute timeout, in seconds. Models sometimes pass the timeout
 * in milliseconds, which without a limit turns a hung command into a stalled
 * session. Longer jobs run with fireAndForget.
 */
export const EXECUTE_TIMEOUT_MAX_SECONDS = 2 * 60 * 60;

/** Where a job longer than the timeout limit goes, in every place that limit is stated. */
export const EXECUTE_TIMEOUT_LONGER_JOBS = 'longer jobs: fireAndForget=true';

// Execute guidance the direct description and the Script declaration state
// in the same words.
export const EXECUTE_REPO_TARGETING =
  "When a command depends on a repository's working directory, explicitly target that repository in the same call using an inline cd <absolute-repo>, git -C <absolute-repo> ..., or an explicit project-file flag. Never run a bare repository-sensitive command from another directory.";

// True only while background completion wake is enabled. Callers add any
// closing punctuation. The still-running reminder owns what to do about a
// job that outlasts the wait, so this does not restate its options.
export const EXECUTE_BACKGROUND_NO_POLL =
  'NEVER poll a backgrounded job (`sleep`/`ps`/`pgrep`/`top`/etc.); do other work or end your reply and you will be woken with its result. If you get the still-running reminder about a job, follow it';

// True only while background completion wake is disabled: with the wake on,
// checking the log is the polling EXECUTE_BACKGROUND_NO_POLL forbids.
export const EXECUTE_BACKGROUND_LOG_CHECK =
  'To check on a background process, read its log, and stop it by PID when done.';

export const EXECUTE_QUOTING_AND_ARTIFACTS =
  'Double-quote paths containing spaces or shell metacharacters such as ( ) [ ]. Commands that wait for input are unsupported and will hang; use non-interactive flags. Never modify ~/.factory/artifacts; it is reserved for system-generated output.';

/** Direct mode lists a deferred tool by its name. */
export const TOOL_NAME_LISTING_WORDING: ToolListingWording = {
  one: 'name',
  many: 'names',
  keywordScope: '',
};

/**
 * Script mode lists a deferred tool by the text a program calls it with.
 * Keyword search leaves out the namespace roots many entries share; the
 * examples show that rule without naming every root, so a new root needs no
 * change here.
 */
export const SCRIPT_ENTRY_LISTING_WORDING: ToolListingWording = {
  one: 'entry',
  many: 'entries',
  keywordScope: ` Keywords match an entry's own words, not the namespace it is called under: \`tools.${MCP_SCRIPT_PATH_ROOT}.linear.get_issue\` is searched as \`linear get issue\`, \`tools.computer.list\` as \`computer list\`.`,
};

export const SCRIPT_CLI_TOOL_ID = 'script-cli';
export const WAIT_FOR_SCRIPT_CLI_TOOL_ID = 'wait-for-script-cli';

export const UPGRADE_SESSION_MODEL_TOOL_ID = 'upgrade-session-model-cli';

export const ASK_USER_TOOL_ID = 'ask-user';

const ASK_USER_CONTEXT_ORDER_RULES =
  "A simple question's context might be 1-2 sentences. The user goes through the questions in order, so put the overall framing in the first question's context and let later contexts build on earlier ones instead of repeating them. All questions are written before any answer: a context must not assume the answer to an earlier question, and a question that depends on an earlier answer goes in a separate call. Each context must still make sense if the user skipped the previous question.";

export const ASK_USER_RECOMMENDED_OPTION_RULE =
  'If you recommend an option, list it first and end its label with "(Recommended)".';

/** Per-question context guidance for the AskUser `questions` input. */
export const ASK_USER_QUESTION_CONTEXT_GUIDANCE = `Give a question a \`context\` when the user needs more than the question to decide: why it is asked and what the choice affects, in at most 4 sentences in one paragraph. ${ASK_USER_CONTEXT_ORDER_RULES}`;

/** What the user sees beside the AskUser card, by the session's thinking display. */
export const ASK_USER_QUESTIONS_VISIBILITY = {
  /** Progress updates are shown and reasoning is hidden. */
  progressUpdates:
    'The user sees your text, your short progress updates, and this card, but not your reasoning.',
  /** The model produces no progress updates and reasoning is hidden. */
  textOnly: 'The user sees your text and this card, but not your reasoning.',
  /** Reasoning summaries are shown. */
  reasoningSummaries: 'The user sees your text and this card.',
} as const;

// The description for a session without a pinned thinking display. The
// usage notes follow Claude Code 2.1.305's AskUserQuestion; when-to-ask,
// custom-answer, and visible-context wording stay ours.
export const ASK_USER_QUESTIONS_DESCRIPTION = `Use this tool when you need to ask the user 1-4 quick multiple-choice questions at once during execution to clarify requirements or decisions.

Usage notes:
- The tool can be used more than once if there are important questions that need to be asked.
- User has an option to provide own custom answers, if they don't like suggested ones.
- Use multiSelect: true to allow multiple answers to be selected for a question
- ${ASK_USER_RECOMMENDED_OPTION_RULE}
- Thinking/reasoning content is hidden by default. Before calling AskUser, always emit a brief user-visible assistant message explaining why the answer is needed and any relevant context or trade-offs.
- Make each question understandable on its own by repeating only the essential context because some interfaces render only the question. Keep each question focused on the decision itself. The user should not need to open the thinking block.
- ${ASK_USER_QUESTION_CONTEXT_GUIDANCE}`;

/**
 * Appended to the AskUser description where the session queues questions.
 * The leading blank line separates it from the description, which ends without
 * one: a description is pinned trimmed, so the separator lives here.
 */
export const ASK_USER_QUEUED_QUESTIONS_SECTION = `

Questions in this session are queued:
- Use for decisions you can't make yourself. Include your recommended option, following the (Recommended) rule.
- Every question needs a context; a call missing one is refused. In a back-and-forth with the user, they already know the topic: in one or two sentences, without restating your explanation, say what's at stake and what you're doing until they answer: the work you're holding until they decide, and what you're doing meanwhile. When you have been working on your own, or an agent or schedule started this turn, the user may see the card without your messages, so it must make sense on its own: also cover what needs deciding, why it comes up now, and what the choice changes for them. Each context is at most 4 sentences in one paragraph. ${ASK_USER_CONTEXT_ORDER_RULES}
- Build on concepts the user has shown they understand, and introduce anything else in simple terms.
- Example of a good first question's context in a back-and-forth: Publishing the docs site needs a custom domain, and only you can add the DNS record. Until you answer, I'm finishing the pages and leaving it on the preview URL.
- Example of a good first question's context when you have been working on your own: While migrating the accounts table, I found that it would permanently delete about 1,200 customer records that have no matching account. Until you answer, I'm migrating everything else and leaving those records in the old table. Keeping them means the old table can't be dropped this sprint.
- The call returns immediately with the still-pending queued sets. The user's answers arrive later as a user message naming the AskUser call; keep working on what does not depend on them, and take the answers into account when they arrive.
- Do not ask a pending question again. When its context changes, ask it again with the new context: that call replaces the pending one, whose answer will not arrive.
- When only queued questions remain and nothing else can progress, end your turn with a short note.`;

/**
 * Appended to the AskUser description for an orchestrator that posts in
 * threads, which is also advertised `threadId`. It opens with a blank line
 * for the reason {@link ASK_USER_QUEUED_QUESTIONS_SECTION} does. It and the
 * field's description never say which thread to name: that is the
 * orchestrator's thread guidance, which also covers a piece of work with
 * its own thread. They do say when to name none, because a model that
 * reads that only in the system prompt hangs the question on its own
 * latest post.
 */
export const ASK_USER_THREAD_POSTING_SECTION = `

Set threadId by the rule for a MessageUser post; the question waits in that thread. When the question is about something no message asked for, such as a problem you or an agent noticed, leave threadId out, even though other messages are recent.`;
export const ASK_USER_THREAD_POSTING_THREAD_ID_DESCRIPTION =
  "The id of the thread this question waits in: a message's thread= value, a threadId an earlier call returned, or the messageId of a top-level post you made; leave out when no message asked for what it is about";

/**
 * Tools that block a turn until a person answers in an interactive client. Sessions
 * with nobody at the keyboard (subagents, mission workers, remote
 * delegations, one-shot JSON-RPC runs) disable them together.
 */
const HUMAN_INPUT_TOOLS = [
  { id: ASK_USER_TOOL_ID, llmId: TOOL_LLM_ID_ASK_USER },
] as const;

export const HUMAN_INPUT_TOOL_IDS: readonly string[] = HUMAN_INPUT_TOOLS.map(
  ({ id }) => id
);

/** Model-facing names of {@link HUMAN_INPUT_TOOL_IDS}, as tool calls carry them. */
export const HUMAN_INPUT_TOOL_LLM_IDS: ReadonlySet<string> = new Set(
  HUMAN_INPUT_TOOLS.map(({ llmId }) => llmId)
);

export const STRUCTURED_OUTPUT_TOOL_LLM_ID = TOOL_LLM_ID_STRUCTURED_OUTPUT;

const TASK_TOOL_NO_SIBLING_CALLS =
  'When calling Task, do not issue sibling tool calls for the delegated scope.';

const TASK_TOOL_DESCRIPTION_INTRO = `Launch a subagent for a bounded multi-step task. Use only a \`subagent_type\` listed below.

Use Task when the work matches an available specialist, can run independently, or requires broad exploration across several files. For a single known file, symbol, or fact, use direct tools. ${TASK_TOOL_NO_SIBLING_CALLS} To run subagents in parallel, issue all of their Task calls in the same assistant message.

Give a self-contained handoff with the goal, context and findings already gathered, constraints, exact remaining work, validation status, and expected output. The report is returned only to you, so relay what matters.

Treat the returned report as your source of record; do not re-read files it covered unless you are about to edit them or the report is incomplete.`;

/**
 * Yield guidance for sessions that stay alive after a turn, where a
 * background child's completed report really is delivered later.
 */
export const BACKGROUND_TASK_YIELD_GUIDANCE = `Once no independent work remains while background Tasks run, end your turn. Their completion will wake you in a new turn with the report; do not poll, sleep, or keep this turn open just to wait.`;

/**
 * Launch-mode guidance for sessions that stay alive after a turn. The polling
 * ban is scoped to delivery: `block: false` TaskOutput peeks at a running
 * task's progress are fine and sanctioned by the TaskOutput tool.
 */
const TASK_TOOL_BACKGROUND_DELIVERY = `the call returns a task_id immediately and its completed report is delivered to you automatically — do not poll for that delivery with TaskOutput or wait on it with blocking TaskOutput calls (that only burns tokens and delays the delivery); a \`block: false\` TaskOutput peek at a running task's progress is fine. ${BACKGROUND_TASK_YIELD_GUIDANCE}`;

const TASK_TOOL_BACKGROUND_DELIVERY_GUIDANCE = `Every Task runs in the background: ${TASK_TOOL_BACKGROUND_DELIVERY}`;

/**
 * Launch-mode guidance for delegated sessions (mission workers, subagent
 * execs), whose host process exits as soon as the current turn completes.
 * Background delivery cannot happen there — a background grandchild dies with
 * the exiting host — so their Tasks run in the foreground and the
 * automatic-delivery promise is deliberately absent.
 */
const TASK_TOOL_DELEGATED_FOREGROUND_GUIDANCE = `This session ends as soon as its current turn completes, so every Task here runs in the foreground and returns its report inline.`;

const TASK_TOOL_RESUME_GUIDANCE = `Use \`resume\` to continue prior context, and pass relevant user-provided image paths through \`image_paths\`.`;

export const DEFAULT_TASK_TOOL_DESCRIPTION = `${TASK_TOOL_DESCRIPTION_INTRO}

${TASK_TOOL_BACKGROUND_DELIVERY_GUIDANCE} ${TASK_TOOL_RESUME_GUIDANCE}`;

/**
 * Task tool description for delegated sessions that exit after their turn
 * (mission workers, subagent execs). Swaps the automatic-delivery promise for
 * foreground-only guidance; see {@link TASK_TOOL_DELEGATED_FOREGROUND_GUIDANCE}.
 */
export const DELEGATED_SESSION_TASK_TOOL_DESCRIPTION = `${TASK_TOOL_DESCRIPTION_INTRO}

${TASK_TOOL_DELEGATED_FOREGROUND_GUIDANCE} ${TASK_TOOL_RESUME_GUIDANCE}`;

/**
 * Task tool description for a Fusion lead. Its system prompt decides what to
 * delegate and how to check it, so the generic delegation guidance that would
 * contradict it is left out. A Fusion session is never delegated or part of a
 * mission, so no other variant applies to it.
 */
export const FUSION_TASK_TOOL_DESCRIPTION = `Launch a subagent for a bounded piece of work, one step or several. Use only a \`subagent_type\` from the Available subagents message.

${TASK_TOOL_NO_SIBLING_CALLS} The report is returned only to you.

A \`worker\` Task runs in the foreground and returns its report as the call result. Any other Task runs in the background: ${TASK_TOOL_BACKGROUND_DELIVERY} ${TASK_TOOL_RESUME_GUIDANCE}`;

/**
 * Scoped guidance on when delegating to subagents is worthwhile. Suppressed
 * inside mission sessions (which route work through start_mission_run instead
 * of the Task tool).
 */
export const DELEGATION_PROMPT_SECTION = `

Use Task when:
- The work matches a specialized agent.
- Independent work can run in parallel.
- Answering requires broad exploration across several files.
- A long-running task can proceed in the background.

For a known file, symbol, or single fact, use direct tools instead. Do not repeat delegated work.`;

/**
 * Conservative delegation guidance for OpenAI models. Keeps explicit user or
 * project triggers, with a few restraint checks inspired by Claude Code.
 */
export const DELEGATION_PROMPT_SECTION_OPENAI = `

When to use the Task tool:
Default to handling the task yourself in the main thread. Delegating to subagents adds latency and token cost and moves the work off the thread the user is following, so reserve it for when the user or the project has asked for it. If a request is not clearly covered by a trigger below, do the work inline rather than fanning out into subagents on your own.

Even when a trigger below permits delegation, apply these checks before spawning:

- Do the work inline when it is a small, bounded sub-task — a few file reads, one search, a short edit, a single check. Do not spawn a subagent for work you could finish yourself in a handful of tool calls.
- Do not fan out multiple subagents on a single small task. Parallel subagents are for genuinely independent, sizeable tracks (unrelated modules, a wide multi-file investigation), not for splitting one modest job into pieces.
- Do not spawn a subagent to review, re-verify, or double-check work you can verify inline. Verification that fits in your own loop belongs in your own loop.
- Keep spawn counts low. One well-briefed subagent for a large independent chunk is worth more than several loosely-briefed ones; brief it precisely the first time rather than launching, waiting, and re-briefing.

Be cautious with parallel write-heavy work, since agents editing code at once can conflict and add coordination overhead. Delegate only a genuinely independent, sizeable scope or one that benefits from natural parallelism.

Delegate only when one of these triggers applies:
- The user explicitly asks for it: e.g. "spawn subagents", "run these in parallel", "use one agent per point", or otherwise requesting parallel or delegated work.
- Project or skill instructions request delegation: an AGENTS.md file or an active skill directs you to delegate this work or defines an agent for it.`;

/**
 * Extra "When to use" bullet appended to DELEGATION_PROMPT_SECTION when custom
 * droids are available, so the custom-droid reminder lives inside the single
 * delegation decision list instead of as a blanket instruction.
 */
export const DELEGATION_CUSTOM_DROID_BULLET = `
- The task matches a custom droid's specialty (listed in the available-subagents system reminder): launch that droid rather than doing the work yourself.`;

const UPGRADE_SESSION_MODEL_DESCRIPTION_INTRO =
  'Switch this session to a more capable model. This affects all subsequent turns.\n\nCall this tool when you catch yourself reasoning any of these phrases:\n- "Let me try a different approach" (on the 2nd attempt at the same problem)\n- "Actually, wait..." / "Hmm, let me..." after something didn\'t work\n- "Let me reconsider" / "I need to rethink this"\n- "This is too slow" / "This isn\'t working" / "more complicated than I thought"\n- "Let me look at this from a different angle / completely different perspective"\n- "I\'m missing something fundamental"\n- "I give up on [approach X]"\n\nMore generally: if you are on your second or third unsuccessful attempt, cycling approaches, or guessing without clear understanding of why a solution should work, upgrade.\n\nAlso call it when the user\'s latest message says your previous work failed them. Before anything else, ask: is the user complaining about what you did, rather than adding information or asking for something new? Complaints include frustration or anger with you or your work, with or without profanity; shouting; sarcasm about your answer; "that\'s not what I asked"; "you still haven\'t answered"; "it still doesn\'t work"; "are you even reading this"; and restating a request you already attempted. One such message is enough. Make UpgradeSessionModel your first action, before you apologize, explain, investigate, or retry, even if you now see the fix.\n\nDo not upgrade for an ordinary clarification ("no, I meant X"), a new detail or preference, a follow-up question, a next instruction, or thanks. Profanity aimed at something else, such as code, logs, a third-party tool, or excitement, is not a complaint about you. If you cannot tell what the user means, ask them; missing information is not a reason to upgrade.\n\nAlso call this tool when a system reminder says the current task may require stronger security or vulnerability-analysis reasoning.';

// Delegation-scoped guidance is only meaningful for sessions that can spawn
// subagents; it is omitted from the subagent variant.
export const UPGRADE_SESSION_MODEL_DESCRIPTION_DELEGATION_NOTE =
  'Scope: this upgrades only the current session. Subagents launched via the Task tool select their own model independently, so upgrading this session does not affect them. Do not call this tool on behalf of a subagent or for work you are about to delegate.';

const UPGRADE_SESSION_MODEL_DESCRIPTION_OUTRO =
  'Calling this tool is not admitting defeat. It is correct resource allocation -- continuing to thrash on a task your current model cannot solve wastes tokens and produces worse outcomes.';

export const UPGRADE_SESSION_MODEL_DESCRIPTION = `${UPGRADE_SESSION_MODEL_DESCRIPTION_INTRO}\n\n${UPGRADE_SESSION_MODEL_DESCRIPTION_DELEGATION_NOTE}\n\n${UPGRADE_SESSION_MODEL_DESCRIPTION_OUTRO}`;

/**
 * Variant of the upgrade-tool description for subagent sessions, which cannot
 * delegate, so the delegation-scoped guidance is omitted.
 */
export const UPGRADE_SESSION_MODEL_SUBAGENT_DESCRIPTION = `${UPGRADE_SESSION_MODEL_DESCRIPTION_INTRO}\n\n${UPGRADE_SESSION_MODEL_DESCRIPTION_OUTRO}`;

/**
 * Names of the `droid loop` commands, keyed like their inputs. Prompts and
 * loading lists derive tool names from these, so renaming a command cannot
 * leave them naming a tool that does not exist.
 */
export const loopCommandNames = {
  create: DROID_COMMAND_NAMES.LoopCreate,
  list: DROID_COMMAND_NAMES.LoopList,
  pause: DROID_COMMAND_NAMES.LoopPause,
  resume: DROID_COMMAND_NAMES.LoopResume,
  cancel: DROID_COMMAND_NAMES.LoopCancel,
} as const;

/**
 * The recurring-work rule's two sentences, each held once: when a session
 * loops, and where independent work goes. {@link RECURRING_WORK_GUIDANCE}
 * and the loop tool, in a catalog that offers CreateAutomation, state both,
 * so a model that loads either tool reads one rule. Callers add the period.
 */
export const SESSION_LOOP_USE = `Use ${droidCommandLlmId(loopCommandNames.create)} when this session should check back or continue its own work on a cadence`;
export const INDEPENDENT_WORK_USE = `For independent work, local or remote, use ${DROID_TOOL_NAMES.CreateAutomation} without deliverToSessionId`;

/**
 * Who owns recurring work: this session's own loop, or an independent
 * automation. CreateAutomation and every role prompt that teaches both state
 * this one split; the loop tool owns its schedule grammar and limits.
 */
export const RECURRING_WORK_GUIDANCE = `${SESSION_LOOP_USE} (load it with ${DROID_TOOL_NAMES.ToolSearch} if deferred). ${INDEPENDENT_WORK_USE}. “Notify me here” says where to report, not where to run: deliverToSessionId would run the work in this session every time. If no reporting option can send the requested notice, tell the user that rather than changing the runner or promising delivery. Give independent runs absolute paths for local files; they do not inherit this session's working directory.`;

/**
 * When `session compress` admits a request, in percent of the compaction
 * limit: usage must reach the floor, and at least the minimum accrual must
 * have built up, because every compression invalidates the prompt cache from
 * its first change onward.
 */
export const SESSION_COMPRESS_GUARDS = {
  floorPercent: 30,
  minAccrualPercent: 20,
} as const;

/** Names of the `droid analytics` commands, as {@link loopCommandNames}. */
export const analyticsCommandNames = {
  effectivenessUsage: DROID_COMMAND_NAMES.AnalyticsEffectivenessUsage,
  effectivenessRender: DROID_COMMAND_NAMES.AnalyticsEffectivenessRender,
  readinessStore: DROID_COMMAND_NAMES.AnalyticsReadinessStore,
} as const;

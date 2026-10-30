import {
  TOOL_LLM_ID_ASK_USER,
  TOOL_LLM_ID_PROPOSE_WORKSTREAM,
} from '@factory/droid-sdk-core/protocol/tools';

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

export const EXECUTE_CLI_TOOL_ID = 'execute-cli';

// Execute guidance the direct description and the Script declaration state
// in the same words.
export const EXECUTE_REPO_TARGETING =
  "When a command depends on a repository's working directory, explicitly target that repository in the same call using an inline cd <absolute-repo>, git -C <absolute-repo> ..., or an explicit project-file flag. Never run a bare repository-sensitive command from another directory.";

// True only while background completion wake is enabled. Callers add any
// closing punctuation.
export const EXECUTE_BACKGROUND_NO_POLL =
  'NEVER poll a backgrounded job (`sleep`/`ps`/`pgrep`/`top`/etc.); do other work or end your reply and you will be woken with its input';

export const EXECUTE_QUOTING_AND_ARTIFACTS =
  'Double-quote paths containing spaces or shell metacharacters such as ( ) [ ]. Commands that wait for input are unsupported and will hang; use non-interactive flags. Never modify ~/.factory/artifacts; it is reserved for system-generated output.';

// ToolSearch's query guidance; each surface adds its own rule for a tool
// already loaded, because the loaded tool is called differently there.
export const TOOL_SEARCH_QUERY_GUIDANCE =
  'Load schemas for deferred tools so they can be called. Two query forms: "select:<name>[,<name>...]" loads the exact names from the "Deferred tools:" system reminder; a keyword query (e.g. "linear issue", or "+slack send" to require "slack" in the tool name) matches words in tool names and auto-loads the best matches. Prefer "select:" when you know the exact name; keywords match names only, never descriptions, so a capability no listed name suggests cannot be found by searching.';

export const SCRIPT_CLI_TOOL_ID = 'script-cli';
export const WAIT_FOR_SCRIPT_CLI_TOOL_ID = 'wait-for-script-cli';

export const UPGRADE_SESSION_MODEL_TOOL_ID = 'upgrade-session-model-cli';

export const ASK_USER_TOOL_ID = 'ask-user';
export const PROPOSE_WORKSTREAM_TOOL_ID = 'propose-workstream';
export const PICK_SLACK_CHANNELS_CLI_TOOL_ID = 'slack-channels-pick-cli';

/**
 * Tools that block a turn until a person answers in an interactive client. Sessions
 * with nobody at the keyboard (subagents, mission workers, remote
 * delegations, one-shot JSON-RPC runs) disable them together.
 */
const HUMAN_INPUT_TOOLS = [
  { id: ASK_USER_TOOL_ID, llmId: TOOL_LLM_ID_ASK_USER },
  { id: PROPOSE_WORKSTREAM_TOOL_ID, llmId: TOOL_LLM_ID_PROPOSE_WORKSTREAM },
] as const;

export const HUMAN_INPUT_TOOL_IDS: readonly string[] = HUMAN_INPUT_TOOLS.map(
  ({ id }) => id
);

/** Model-facing names of {@link HUMAN_INPUT_TOOL_IDS}, as tool calls carry them. */
export const HUMAN_INPUT_TOOL_LLM_IDS: ReadonlySet<string> = new Set(
  HUMAN_INPUT_TOOLS.map(({ llmId }) => llmId)
);

export const STRUCTURED_OUTPUT_TOOL_LLM_ID = 'StructuredOutput';

const TASK_TOOL_DESCRIPTION_INTRO = `Launch a subagent for a bounded multi-step task. Use only a \`subagent_type\` listed below.

Use Task when the work matches an available specialist, can run independently, or requires broad exploration across several files. For a single known file, symbol, or fact, use direct tools. When calling Task, do not issue sibling tool calls for the delegated scope. To run subagents in parallel, issue all of their Task calls in the same assistant message.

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
const TASK_TOOL_BACKGROUND_DELIVERY_GUIDANCE = `Every Task runs in the background: the call returns a task_id immediately and its completed report is delivered to you automatically — do not poll for that delivery with TaskOutput or wait on it with blocking TaskOutput calls (that only burns tokens and delays the delivery); a \`block: false\` TaskOutput peek at a running task's progress is fine. ${BACKGROUND_TASK_YIELD_GUIDANCE}`;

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

/** Heading of the Task description's cloud-computer section, always its last. */
export const TASK_REMOTE_EXECUTION_HEADING =
  '## Remote Execution on Cloud Computers';

const LIST_COMPUTERS_AUTOMATION_TARGETS =
  "Also lists the Factory Environments a remote automation (schedule, webhook, Slack, or chained) can run on (pass one as CreateAutomation's environmentName for a fresh computer per run). Pass serviceAccountId or serviceAccountName to list a service account's computers and the templates it can launch instead (Manager role or higher), for example to pick the target of an automation that runs as that service account; ListServiceAccounts shows the accounts you can choose from.";

export const LIST_COMPUTERS_DESCRIPTION = `List the org's cloud computers available as remote execution targets. Pass a returned computer name as the Task tool's machine_name to run a subagent on that computer. ${LIST_COMPUTERS_AUTOMATION_TARGETS}`;

/** Where work goes instead of a remote Task in Missions v2 sessions and their subagents. */
export const MISSION_V2_LOCAL_TASK_GUIDANCE =
  "Task subagents in a Workstreams session always run on this computer; for work on another machine, the orchestrator starts an agent there with SpawnAgent on one of the workstream's machines (an agent asks the orchestrator)";

export const LIST_COMPUTERS_MISSION_V2_DESCRIPTION = `List the org's cloud computers. ${MISSION_V2_LOCAL_TASK_GUIDANCE}. ${LIST_COMPUTERS_AUTOMATION_TARGETS}`;

const UPGRADE_SESSION_MODEL_DESCRIPTION_INTRO =
  'Switch this session to a more capable model. This affects all subsequent turns.\n\nCall this tool when you catch yourself reasoning any of these phrases:\n- "Let me try a different approach" (on the 2nd attempt at the same problem)\n- "Actually, wait..." / "Hmm, let me..." after something didn\'t work\n- "Let me reconsider" / "I need to rethink this"\n- "This is too slow" / "This isn\'t working" / "more complicated than I thought"\n- "Let me look at this from a different angle / completely different perspective"\n- "I\'m missing something fundamental"\n- "I give up on [approach X]"\n\nAlso call it when the user signals that the current model is failing them: frustration or anger at your work, repeated corrections of the same mistake, "that\'s not what I asked", "it still doesn\'t work", or re-explaining a request you already attempted. The user\'s pushback is the same signal as your own stuck phrases; upgrade before retrying.\n\nMore generally: if you are on your second or third unsuccessful attempt, cycling approaches, or guessing without clear understanding of why a solution should work, upgrade.\n\nAlso call this tool when a system reminder says the current task may require stronger security or vulnerability-analysis reasoning.';

// Delegation-scoped guidance is only meaningful for sessions that can spawn
// subagents; it is omitted from the subagent variant.
const UPGRADE_SESSION_MODEL_DESCRIPTION_DELEGATION_NOTE =
  'Scope: this upgrades only the current session. Subagents launched via the Task tool select their own model independently, so upgrading this session does not affect them. Do not call this tool on behalf of a subagent or for work you are about to delegate.';

const UPGRADE_SESSION_MODEL_DESCRIPTION_OUTRO =
  'Calling this tool is not admitting defeat. It is correct resource allocation -- continuing to thrash on a task your current model cannot solve wastes tokens and produces worse outcomes.';

export const UPGRADE_SESSION_MODEL_DESCRIPTION = `${UPGRADE_SESSION_MODEL_DESCRIPTION_INTRO}\n\n${UPGRADE_SESSION_MODEL_DESCRIPTION_DELEGATION_NOTE}\n\n${UPGRADE_SESSION_MODEL_DESCRIPTION_OUTRO}`;

/**
 * Variant of the upgrade-tool description for subagent sessions, which cannot
 * delegate, so the delegation-scoped guidance is omitted.
 */
export const UPGRADE_SESSION_MODEL_SUBAGENT_DESCRIPTION = `${UPGRADE_SESSION_MODEL_DESCRIPTION_INTRO}\n\n${UPGRADE_SESSION_MODEL_DESCRIPTION_OUTRO}`;

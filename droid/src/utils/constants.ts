import {
  SYSTEM_REMINDER_END,
  SYSTEM_REMINDER_START,
} from '@factory/droid-sdk-core/protocol/droid';
import { EnvironmentVariable } from '@factory/environment/constants';
import { WORKLOAD_CGROUP_OVERRIDE_JOIN } from '@factory/runtime/shell/constants';

import type {
  DroidCoreOverageSnapshot,
  ModelSlotLabel,
  SessionModelSource,
} from '@/utils/types';

/**
 * Pin the production renderer implementations when bundling, independently
 * of the Factory deployment environment selected by the executable.
 *
 * Bun.build inlines `process.env.NODE_ENV` as "development" unless a define
 * pins it, and React picks its build from that literal at bundle time. An
 * unpinned bundle therefore ships the development reconciler: an owner-stack
 * `Error()` per element, prop diffing, and key validation on every render.
 *
 * Ink's own development switch is the generic `DEV=true` shell variable
 * (`ink/build/utils.js`); its devtools branch reads Ink's `package.json`
 * relative to the module, which does not exist inside a compiled executable.
 * Pinning it here keeps that branch out of every distributed bundle while
 * unbundled source runs still honour `DEV`. The patched helper reads the
 * global `process` so this define can reach it.
 */
export const PRODUCTION_BUNDLE_DEFINES = {
  'process.env.NODE_ENV': JSON.stringify('production'),
  'process.env.DEV': JSON.stringify('false'),
} as const;

/**
 * Precedes a refreshed environment block while an earlier one is still in
 * view, whose header says it ran at session start.
 */
export const ENVIRONMENT_REFRESH_NOTICE = `${SYSTEM_REMINDER_START}The environment changed; the snapshot below replaces the earlier one.${SYSTEM_REMINDER_END}`;

/** How ripgrep is run by `executeRipgrep`; the Grep notices name the buffer by this size. */
export const RIPGREP_DEFAULTS = {
  TIMEOUT: 10_000, // 10 seconds
  MAX_BUFFER: 20 * 1024 * 1024, // 20MB buffer to handle large result sets
} as const;

/**
 * The keytar release whose prebuilt `keytar.node` files are in `assets/bin`;
 * `scripts/download-keytar.ts` downloads this release.
 */
export const KEYTAR_VERSION = '7.9.0';

/** Fallback cache TTL: 7 days in milliseconds (bounds the cache where stores cannot be fingerprinted) */
export const CERTIFICATE_CACHE_FALLBACK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Cache file name */
export const CERTIFICATE_CACHE_FILE = 'system-certs-cache.json';
/** Current cache schema version - increment when cache structure changes */
export const CERTIFICATE_CACHE_VERSION = 4;
/** macOS keychains whose trusted certificates `security find-certificate` exports */
export const MAC_SYSTEM_KEYCHAINS = [
  '/System/Library/Keychains/SystemRootCertificates.keychain',
  '/Library/Keychains/System.keychain',
];
/** PEM bundle macOS ships alongside its keychains */
export const MAC_SYSTEM_BUNDLE_FILE = '/etc/ssl/cert.pem';

/**
 * Shared refusal copy for the file-write executors' automation state guard
 * (see ./automationFileProtection.ts). The message doubles as the
 * agent-facing instruction: there is no scaffold template that reliably
 * reaches every automation author, so the guard teaches the convention at
 * the moment it is violated.
 */
export const AUTOMATION_STATE_FILE_LLM_ERROR =
  "Cannot write to an automation's memory/state.json. That file holds the " +
  'automation identity (cloud record UUID) and run bookkeeping managed by the ' +
  'Factory daemon; overwriting it causes duplicate automation registrations. ' +
  'Keep agent-managed state in a different file under memory/ (for example ' +
  'memory/agent-state.json).';

export const AUTOMATION_STATE_FILE_USER_ERROR =
  'Cannot write to the daemon-managed automation state file';

/**
 * Refusal copy for the file-write executors' automation memory and skills
 * guards (see ./automationFileProtection.ts and the AutomationMemoryTools
 * flag): during an automation run, files under `memory/` and `skills/`
 * change only through the EditAutomationFiles tool, which refuses a rewrite
 * of a file a user changed since the run read it and keeps every SKILL.md
 * one the loader accepts. Each completes "Cannot <verb> ...".
 */
export const AUTOMATION_FILES_RUN_WRITE_LLM_ERROR =
  "files under an automation's memory/ or skills/ with this tool during an " +
  'automation run. Read them with ReadAutomationFiles and change them with ' +
  'EditAutomationFiles (operation "replace" for a targeted edit, "write" ' +
  'with the read\'s baseSha256 for a rewrite, "append" to add to the end, ' +
  '"delete" for a file or a skill directory, "create" for a new skill ' +
  'directory, "move" to rename a skill) so a change another writer made ' +
  'since you read the file is never overwritten unseen and every skill ' +
  'stays one the loader accepts. memory/state.json is daemon-owned and ' +
  'never written by hand; memory/runs.json changes only through ' +
  'SetAutomationRunOutcome.';

export const AUTOMATION_FILES_RUN_WRITE_USER_ERROR =
  'automation memory or skill files directly during a run; use EditAutomationFiles';

/**
 * Refusal copy for a write under `memory/` or `skills/` during a run whose
 * dispatch marked the scaffold as hosted on an execution-template Computer
 * while this droid's AutomationMemoryTools flag is off: the run's upload
 * drops both sections, so the write would be lost, and the edit tool the
 * flagged refusal points to is unavailable here (it is registered with that
 * flag as its availability). Each completes "Cannot <verb> ...".
 */
export const AUTOMATION_FILES_CLOUD_OWNED_RUN_WRITE_LLM_ERROR =
  "files under an automation's memory/ or skills/ during this automation " +
  'run: they are owned by the cloud copy, so a change written here would ' +
  'be dropped from the upload, and no automation file edit tool is ' +
  'available in this session. They cannot be changed from this run.';

export const AUTOMATION_FILES_CLOUD_OWNED_RUN_WRITE_USER_ERROR =
  'automation memory or skill files during a run whose files are owned by the cloud copy';

/**
 * Refusal copy for the Execute guard against `git clone` / `git worktree add`
 * into an automation directory (see ./automationFileProtection.ts). Like the
 * state-file copy above, it teaches the convention at the moment it is
 * violated.
 */
export const AUTOMATION_DIR_CHECKOUT_LLM_ERROR =
  'Cannot create a git checkout inside an automation directory: the Factory ' +
  'daemon mirrors its memory/ and skills/ to the cloud on every sync, and a ' +
  'checkout there breaks that sync. Clone or add worktrees outside the ' +
  "automation directory, for example under the automation's configured " +
  'workingDirectory or ~/.';

export const AUTOMATION_DIR_CHECKOUT_USER_ERROR =
  'Cannot create a git checkout inside an automation directory';

/** Opening of the note that stands in for a refused guideline file. */
export const SKIPPED_GUIDELINE_NOTE_PREFIX = '[Not loaded: ';
export const DYNAMIC_GUIDELINES_HEADER =
  'Additional project instructions discovered along the accessed paths:';
export const DYNAMIC_SKILLS_HEADER =
  'New skills discovered along the accessed paths and now available via the Skill tool:';
export const UNTRUSTED_DISCOVERY_HEADER =
  'Project guidelines and skills in these folders were not loaded because the folders are not trusted. The user can trust one by opening Droid in it and accepting the trust prompt:';
export const PLUGIN_SETUP_REMINDER =
  'A project plugin is being set up in the background. Continue unless you need it; if so, wait briefly for its skills to become available.';

/**
 * Home-relative directories where coding agents keep per-user instructions,
 * rules, or skills. Their contents are that agent's personal configuration
 * (or shared across agents, like `~/.agents`), never project context, so
 * dynamic context discovery does not scan them. To cover another agent, add
 * the directory it documents for global instructions or skills.
 */
export const AGENT_HOME_CONFIG_DIRS = [
  '.agents', // Shared skills (~/.agents/skills: Droid, Amp, Cursor)
  '.claude', // Claude Code (CLAUDE.md, skills, agents)
  '.codeium', // Windsurf (~/.codeium/windsurf/memories/global_rules.md)
  '.codex', // Codex CLI (AGENTS.md)
  '.config/agents', // Amp user skills
  '.config/amp', // Amp (AGENTS.md)
  '.config/opencode', // opencode (AGENTS.md)
  '.continue', // Continue (rules)
  '.copilot', // GitHub Copilot CLI (instructions, agents)
  '.cursor', // Cursor (skills, rules)
  '.devin', // Devin
  '.gemini', // Gemini CLI (GEMINI.md)
  '.kiro', // Kiro (steering)
  '.qwen', // Qwen Code (QWEN.md)
  '.roo', // Roo Code (rules)
] as const;

/**
 * Environment variables that relocate an agent's config dir away from its
 * `AGENT_HOME_CONFIG_DIRS` default. Absolute values are excluded the same way.
 */
export const AGENT_CONFIG_DIR_ENV_VARS = [
  'CLAUDE_CONFIG_DIR', // Claude Code
  'CODEX_HOME', // Codex CLI
] as const;

/** Shutdown budget for the session-end hook, which runs user SessionEnd hooks. */
export const SESSION_END_LISTENER_TIMEOUT_MS = 10_000;

export const SHUTDOWN_HOOK_PRIORITY = {
  // Cancels remote work startup began and nothing consumes after an exit
  // request; ahead of every drain so no such work publishes during one.
  StartupPreparation: 0,
  // Runs before any teardown so it can still emit logs/telemetry through the
  // intact transport stack before downstream hooks start tearing things down.
  UpdateDrain: 1,
  // Counts what a one-shot exec still owes its caller while the work is
  // still there: the hooks below kill the processes that owe it.
  OwedWorkSettlement: 3,
  ToolProcesses: 5,
  // After tool children are killed so in-process agents' turns can settle,
  // and before host-wide session teardown.
  InProcessAgents: 8,
  SessionEnd: 10,
  // After the hooks above, which can still report writes to the session index.
  SessionIndex: 12,
  IdeContext: 20,
  ImageStorage: 30,
  KittyProtocol: 50,
  ThemeRestore: 55,
  GhosttyProgress: 60,
  ProgramStatus: 60,
  // Before the daemon adapter's close (`Default`): an exiting worker sends
  // the Task completions it is still delivering to the daemon, which
  // redelivers them to the session's next worker.
  TaskCompletionHandoff: 90,
  Default: 100,
  // After the daemon adapter's close, whose workers would otherwise still
  // hold a checkout the run created and keep it from being removed.
  WorktreeCleanup: 110,
  // Last, since it only waits: a send to a custom model's own endpoint
  // reports its usage as each attempt ends, and the hooks above stop the
  // turns whose sends it waits for.
  CustomModelUsageFlush: 120,
} as const;

/**
 * How long an exiting process, or a closing session, waits for the custom
 * model usage still in flight: each send to a custom model's own endpoint,
 * and each usage report on its way to the backend. A session's close is
 * answered only after the wait. The wait is for each report to be sent once
 * and answered, not for the backend to keep it: a report the backend
 * refuses, or that fails on the network, is logged and not sent again, and
 * one still unanswered when the wait ends is left behind. Every other exit
 * delivers on best effort, bounded by whatever ends the process: a host that
 * closes the worker's transport instead kills it after its own, shorter
 * grace, an exit on a schedule stops waiting on its hooks when teardown
 * ends, and no hook runs for a process that is killed outright.
 */
export const CUSTOM_MODEL_USAGE_FLUSH_TIMEOUT_MS = 5_000;

/**
 * Maximum time shutdown will wait after cancelling a non-critical background
 * update phase such as download or verification.
 */
export const UPDATE_ABORT_DRAIN_TIMEOUT_MS = 2_000;

/**
 * Fallback anchor for the startup background window: `input_mounted` has a
 * single producer (a focused ChatInput with its parser subscribed), so a
 * session parked before that boundary (auth, onboarding, update recovery)
 * would otherwise never start background work. First paint always happens,
 * and anchoring the fallback to it keeps the window strictly behind render.
 */
export const POST_FIRST_PAINT_BACKGROUND_FALLBACK_MS = 500;

/** Delay in ms for TUI to settle after editor command fails */
export const TUI_SETTLE_DELAY_MS = 50;

/**
 * Tick interval of the shared TUI animation clock (utils/animationClock.ts).
 * Every free-running animation renders at most once per tick.
 */
export const ANIMATION_CLOCK_INTERVAL_MS = 125;

/**
 * Least time between two redraws for store changes (usePacedStore and
 * onNextRedraw in utils/changeSignal.ts). React renders waiting
 * default-priority work once it has waited 5s, which resets its
 * nested-update count, so at this spacing those redraws add at most 20
 * urgent commits to that count; React throws past 50.
 */
export const STORE_REDRAW_INTERVAL_MS = 250;

/**
 * Optional JSONL destination for exact input-latency batches emitted by the
 * production batching path during an instrumented CLI run.
 */
export const INPUT_LATENCY_CAPTURE_PATH_ENV =
  'DROID_PERF_INPUT_LATENCY_CAPTURE_PATH';

// Approximate tokens for system prompt and tools that are always present
export const SYSTEM_PROMPT_TOKENS = 11_000;

// Minimum interval between transcript re-renders while assistant text or
// thinking is streaming. Ink repaints are expensive, so per-delta updates
// are collapsed into a steady ~10 Hz cadence.
export const STREAMING_RENDER_INTERVAL_MS = 100;

export const SPEC_APPROVAL_NOTIFICATION_ID_SUFFIX = '-saved-to-notification';
export const SPEC_APPROVAL_COMMENT_ID_SUFFIX = '-approval-comment';

/**
 * On Windows, when Python's stdio is redirected to a pipe (the subprocess
 * case we hit through Execute / hooks), Python defaults to the locale's
 * preferred encoding — typically the active Windows code page (cp1252,
 * cp936/GBK, etc.) — which crashes with UnicodeEncodeError/UnicodeDecodeError
 * on Unicode characters.
 *
 * Note: Python 3.6+ uses UTF-8 for an *interactive* console on Windows
 * (PEP 528), but redirected stdio still falls back to the codepage. PEP 540
 * (Python 3.7+) introduced PYTHONUTF8 to force UTF-8 in all cases.
 * PYTHONIOENCODING is honored back to Python 2.6 as a fallback.
 */
export const WINDOWS_PYTHON_UTF8_ENV = {
  PYTHONUTF8: '1',
  PYTHONIOENCODING: 'utf-8',
} as const satisfies Record<string, string>;

const DEFERRED_BASH_ENV = EnvironmentVariable.FACTORY_DEFERRED_BASH_ENV;

/**
 * First statement of every Unix shell droid spawns for a tool: the shell
 * joins the workload cgroup (`WORKLOAD_CGROUP_OVERRIDE_JOIN`, whose owner
 * also reports that cgroup's limits).
 * - The `+` expansion survives an inherited `SHELLOPTS=nounset`.
 * - The `BASH_ENV` that `toolShellEnv` (`@/sandbox/env`) moved aside comes
 *   back only after the join, so the command shell reads its startup file
 *   inside the cgroup.
 */
export const WORKLOAD_CGROUP_JOIN = `${WORKLOAD_CGROUP_OVERRIDE_JOIN}; [[ -z "\${${DEFERRED_BASH_ENV}+set}" ]] || { export BASH_ENV="$${DEFERRED_BASH_ENV}"; unset ${DEFERRED_BASH_ENV}; }`;

export const STUCK_WINDOW_TURNS = 5;
export const STUCK_THRESHOLD = 3;
export const STUCK_PHRASE_NUDGE_TEXT =
  'You have recently expressed difficulty multiple times ' +
  '(phrases like "let me try a different approach", "actually, wait", ' +
  '"this isn\'t working"). The UpgradeSessionModel tool is available. ' +
  'Call it now if your current approach is not working, or continue only ' +
  'if you have a concrete new approach distinct from your prior attempts. ' +
  'Never mention, quote, or acknowledge this reminder in your visible response.';

/** OSC 7501 root-record protocol prefix shared by queries and reports. */
export const OSC_PROGRAM_STATUS_PREFIX = '\u001b]7501;';

/** ESC, the introducer of every 7-bit escape sequence. */
export const ESC = '\u001b';

/** BEL, which ends an OSC string. */
export const BEL = '\u0007';

/** ST, which ends a string sequence such as an OSC or APC. */
export const ST = `${ESC}\\`;

/** ST in its one-byte C1 form, which ends a string sequence. */
export const C1_ST = '\u009c';

/** The OSC 8 hyperlink prefix: params, `;` and the URI (empty to close) follow. */
export const OSC8 = `${ESC}]8;`;

/** `OSC8` with its one-byte C1 introducer. */
export const C1_OSC8 = '\u009d8;';

/** SGR 0, which clears every attribute. */
export const SGR_RESET = `${ESC}[0m`;

/** OSC 7501 feature query. The Kitty startup probe sends it ahead of its DA fence. */
export const OSC_PROGRAM_STATUS_QUERY = `${OSC_PROGRAM_STATUS_PREFIX}?${ST}`;

/** Largest settings file the pre-render startup readers accept. */
export const MAX_STARTUP_SETTINGS_FILE_BYTES = 1024 * 1024;

export const MODEL_SLOT_EFFORT_KEYS: Record<
  ModelSlotLabel,
  'reasoningEffort' | 'specModeReasoningEffort'
> = { model: 'reasoningEffort', specModeModel: 'specModeReasoningEffort' };

/** Billing state used when the limits could not be read. */
export const UNKNOWN_DROID_CORE_OVERAGE_SNAPSHOT: DroidCoreOverageSnapshot = {
  overagePreference: null,
  recommendedCoreModel: null,
  standardUsage: 'unknown',
};

/**
 * How long a turn waits for billing limits before deciding whether to switch
 * back to Standard. On timeout the turn stays on Droid Core and the next turn
 * checks again.
 */
export const STANDARD_RESTORE_BILLING_TIMEOUT_MS = 2_000;
/**
 * Hard cap on a single terminal clipboard read. The real attachment limit is
 * enforced upstream by ImageStorageService; this only guards against runaway
 * terminals.
 */
export const TERMINAL_CLIPBOARD_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
/**
 * Longest incomplete OSC 5522 packet held across stdin reads: the base64
 * expansion of the response cap plus metadata headroom. A held packet that
 * grows past it is dropped whole.
 */
export const TERMINAL_CLIPBOARD_MAX_INCOMPLETE_PACKET_CHARS =
  Math.ceil((TERMINAL_CLIPBOARD_MAX_RESPONSE_BYTES * 4) / 3) + 4096;

/**
 * Columns ToolDisplayShell draws left of a tool's result: the tool row's 3 and
 * 1 more. MessageItem.tsx and toolOutputGrouping.ts indent by the same.
 */
export const TOOL_RESULT_INDENT = 4;

/** The mark a Concise group's first listed call or thought starts with. */
export const TOOL_SUMMARY_ITEM_MARK = '↳ ';

/**
 * Where the failure reason of a call a group lists starts: under its tag,
 * past the mark, whose characters take one cell each.
 */
export const TOOL_SUMMARY_ITEM_REASON_INDENT =
  TOOL_RESULT_INDENT + TOOL_SUMMARY_ITEM_MARK.length;

/** Display cells `truncateLongLine` keeps when the caller passes no limit. */
export const DEFAULT_MAX_LINE_LENGTH = 2000;

/**
 * Trailing growing rows of one class held live together. An Execute loop of
 * up to 8 summaries can absorb at most 15 earlier rows; beyond the cap a row
 * commits, and the rare row that grows after that replays the ledger.
 */
export const MAX_HELD_GROWING_UNITS = 16;

/** Columns a Concise tool row is indented by, like an Expanded tool header. */
export const TOOL_SUMMARY_ROW_INDENT = 3;

/** Latest calls a live Concise group previews under its header. */
export const TOOL_SUMMARY_PREVIEW_ROWS = 7;

/** Body rows a message another session sent previews under its heading. */
export const MISSION_MESSAGE_PREVIEW_ROWS = 8;

/** Columns the tool name takes in a Concise group's preview rows. */
export const TOOL_SUMMARY_PREVIEW_TAG_WIDTH = 10;

/** Columns a Concise row's title keeps before its tail is cut instead. */
export const TOOL_SUMMARY_MIN_TITLE_WIDTH = 10;

/**
 * Items one Concise run groups at most before the next starts, like desktop's
 * hard limit on one display row. It also bounds the grouping work per run.
 */
export const TOOL_SUMMARY_RUN_MAX_ITEMS = 100;

/**
 * Lines of one result the Detailed transcript (Ctrl+O) shows. That view
 * renders in one synchronous Ink frame, so unbounded content stalls Yoga
 * layout for the whole TUI (CLI-1198).
 */
export const DETAILED_VIEW_MAX_LINES = 200;

/** The sign each diff line is drawn and copied with. */
export const DIFF_LINE_SIGNS = {
  added: '+',
  removed: '-',
  unchanged: ' ',
} as const;

/**
 * UTF-16 units of one result the Detailed transcript shows. Line caps alone
 * don't bound layout cost: wrapped rows scale with characters, so a few
 * enormous lines could still freeze the transcript.
 */
export const DETAILED_VIEW_MAX_CHARS = 16 * 1024;

/**
 * Items the Ctrl+O view shows at most. With the two-level view, a latest turn
 * over this keeps only its last items.
 */
export const TRANSCRIPT_VIEW_MAX_ITEMS = 50;

/**
 * Stands between a namespaced tool's namespace and its capability:
 * "evals -> runs:read", "linear -> get_issue".
 */
export const TOOL_NAMESPACE_ARROW = '->';

export const LOCAL_SESSION_MODELS: SessionModelSource = { machine: 'local' };

/** A character after which an `@` starts no tag. */
export const TAG_WORD_CHAR = /[A-Za-z0-9_.\-+]/;

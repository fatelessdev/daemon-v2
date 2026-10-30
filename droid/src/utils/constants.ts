import { EnvironmentVariable } from '@factory/environment/constants';

import type { DroidCoreOverageSnapshot, ModelSlotLabel } from '@/utils/types';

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

export const DYNAMIC_GUIDELINES_HEADER =
  'Additional project instructions discovered along the accessed paths:';
export const DYNAMIC_SKILLS_HEADER =
  'New skills discovered along the accessed paths and now available via the Skill tool:';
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

/**
 * How long session end waits for its listeners (e.g. the Local Signals
 * `session_end` pass) before exit, `/new`, or a daemon close continues. Each
 * listener bounds its own work to this; shutdown declares it as the
 * session-end hook's budget.
 */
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
  // Fence durable REPL runs before the shared process tracker terminates their
  // workers, so a graceful exit persists "paused" rather than "failed".
  ReplRuns: 4,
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
  Default: 100,
} as const;

/**
 * Maximum time shutdown will wait after cancelling a non-critical background
 * update phase such as download or verification.
 */
export const UPDATE_ABORT_DRAIN_TIMEOUT_MS = 2_000;

/**
 * Maximum time shutdown will wait once an update has entered the install
 * phase, where aborting could leave the target binary in an unsafe state.
 */
export const UPDATE_INSTALL_DRAIN_TIMEOUT_MS = 10_000;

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

const WORKLOAD_CGROUP = `"\${${EnvironmentVariable.FACTORY_WORKLOAD_CGROUP}:-}"`;
const DEFERRED_BASH_ENV = EnvironmentVariable.FACTORY_DEFERRED_BASH_ENV;

/**
 * First statement of every Unix shell droid spawns for a tool: the shell
 * moves its own pid into the named workload cgroup, and the tree it goes on
 * to create inherits the membership.
 * - Only an absolute path whose `cgroup.procs` already exists is joined, by
 *   append, so the join never creates or truncates a file.
 * - stderr is redirected before `cgroup.procs` is opened, so a failed join
 *   prints nothing into the tool output.
 * - `:-` and `+` expansions survive an inherited `SHELLOPTS=nounset`.
 * - The `BASH_ENV` that `toolShellEnv` (`@/sandbox/env`) moved aside comes
 *   back only after the join, so the command shell reads its startup file
 *   inside the cgroup.
 */
export const WORKLOAD_CGROUP_JOIN = `[[ ${WORKLOAD_CGROUP} == /* && -f ${WORKLOAD_CGROUP}/cgroup.procs ]] && echo $$ 2>/dev/null >> ${WORKLOAD_CGROUP}/cgroup.procs || true; [[ -z "\${${DEFERRED_BASH_ENV}+set}" ]] || { export BASH_ENV="$${DEFERRED_BASH_ENV}"; unset ${DEFERRED_BASH_ENV}; }`;

/** Start time placeholder for processes whose creation time the OS withholds. */
export const UNKNOWN_START_TOKEN = 'unknown';

/** PowerShell creation-time expression shared by Win32_Process readers. */
export const WINDOWS_CREATION_DATE_TOKEN =
  "$_.CreationDate.ToUniversalTime().ToString('o')";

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

/** OSC 7501 feature query. The Kitty startup probe sends it ahead of its DA fence. */
export const OSC_PROGRAM_STATUS_QUERY = `${OSC_PROGRAM_STATUS_PREFIX}?\u001b\\`;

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

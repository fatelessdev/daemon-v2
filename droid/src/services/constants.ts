import {
  DEFAULT_COMMAND_BLOCKLIST as SHARED_COMMAND_BLOCKLIST,
  DEFAULT_COMMAND_DENYLIST as SHARED_COMMAND_DENYLIST,
} from '@factory/common/policy';
import {
  TOOL_LLM_ID_APPLY_PATCH,
  TOOL_LLM_ID_CREATE,
  TOOL_LLM_ID_EDIT,
  TOOL_LLM_ID_EXECUTE,
} from '@factory/droid-sdk-core/protocol/tools';

import { HookEventName } from '@/hooks/enums';

/**
 * Tools a subagent session also resumes after a daemon respawn while their
 * permission prompt is still pending, on top of `RESUMABLE_TOOL_LLM_IDS`.
 */
export const SUBAGENT_RESUMABLE_TOOL_LLM_IDS: readonly string[] = [
  TOOL_LLM_ID_EXECUTE,
  TOOL_LLM_ID_CREATE,
  TOOL_LLM_ID_EDIT,
  TOOL_LLM_ID_APPLY_PATCH,
];

/**
 * How long one background Execute may keep its session awake. Its
 * keep-alive stops here unless a held turn waits on it, and an exec root
 * stops waiting for its completion, so a forgotten command (e.g. a dev server) cannot hold
 * a session or its Computer open indefinitely. Two hours still covers long
 * builds and test runs.
 */
export const BACKGROUND_EXECUTE_KEEP_ALIVE_MAX_MS = 2 * 60 * 60 * 1000;

/** How often a watched background process is polled for its exit. */
export const BACKGROUND_EXIT_POLL_INTERVAL_MS = 1000;

/** Coalesces background-process changes into one client notification. */
export const BACKGROUND_PROCESSES_NOTIFICATION_DEBOUNCE_MS = 100;

/**
 * The Windows liveness fallback shells out to PowerShell, which is expensive
 * and synchronous. getProcesses() runs on a once-a-second liveness poll and
 * for every client snapshot, so probe results are cached per PID for this long, and the probe itself is bounded
 * by a timeout. An exit is seen up to the sum of the two after the fact.
 */
export const WINDOWS_LIVENESS_CACHE_TTL_MS = 10_000;
export const WINDOWS_LIVENESS_PROBE_TIMEOUT_MS = 5_000;

/** Compaction token limit when no setting names one (Daemon: 400K, Factory's
 * 250K raised by the user 2026-12-05). */
export const DEFAULT_COMPACTION_TOKEN_LIMIT = 400_000;

/** The spec save directory's Project Root preset. */
export const PROJECT_SPEC_SAVE_DIR = '.factory/docs';

/** The spec save directory's User Home preset. */
export const USER_HOME_SPEC_SAVE_DIR = '~/.factory/docs';

/**
 * Interval of the keep-alive heartbeat a long-running tool call (Execute,
 * Task) sends while it produces no other session notification.
 */
export const TOOL_EXECUTION_HEARTBEAT_INTERVAL_MS = 30_000;

/**
 * Lowest subagent inactivity bound in effect, whatever the setting says. A
 * quiet but live child proves itself only through heartbeats, so a bound
 * must outlast one missed heartbeat; anything shorter gives up on live work.
 */
export const MIN_SUBAGENT_INACTIVITY_TIMEOUT_MS =
  2 * TOOL_EXECUTION_HEARTBEAT_INTERVAL_MS;

/**
 * Tool input keys a risk classifier may see for tools whose inputs can carry
 * secrets or large payloads (Write/Edit file content, connector credentials):
 * the shell command used by Execute, and file/directory/search locators used
 * by the read-class tools. Every other input key is dropped.
 */
export const TRAJECTORY_SAFE_INPUT_KEYS: ReadonlySet<string> = new Set([
  'command',
  'file_path',
  'directory_path',
  'path',
  'pattern',
]);

export const RISK_CLASSIFICATION_METRIC_OPTIONS = {
  skipDiskLogging: true,
} as const;

export const HOOK_MANAGER_EVENTS: readonly HookEventName[] = [
  HookEventName.PreToolUse,
  HookEventName.PostToolUse,
  HookEventName.UserPromptSubmit,
  HookEventName.Notification,
  HookEventName.Stop,
  HookEventName.SubagentStop,
  HookEventName.PreCompact,
  HookEventName.SessionStart,
  HookEventName.SessionEnd,
];

// Default allowed commands - minimal safe commands
export const DEFAULT_COMMAND_ALLOWLIST = [
  'ls',
  'pwd',
  'dir',
  'git status',
  'git diff',
  'git log',
  'git show',
  'git blame',
  'git ls-files',
];
/**
 * Filter commands that cannot write files or execute anything, in every common
 * variant (GNU, BSD, busybox). Allowlist matching ignores them so a pipeline
 * cannot be blocked by a filter nobody thinks to allowlist. Adding an entry is
 * a security decision: `sed`, `awk`, `find`, `xargs`, `sort`, `tee` and `rg`
 * all execute or write by design and must never be listed here.
 */
export const NEUTRAL_FILTER_COMMANDS = new Set([
  'head',
  'tail',
  'grep',
  'cat',
  'echo',
]);

// Default denied commands - re-exported from droid-core
export const DEFAULT_COMMAND_DENYLIST = [...SHARED_COMMAND_DENYLIST];

// Default blocked commands (hard denylist) - never run, never approvable
export const DEFAULT_COMMAND_BLOCKLIST = [...SHARED_COMMAND_BLOCKLIST];

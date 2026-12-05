import {
  DEFAULT_COMMAND_BLOCKLIST as SHARED_COMMAND_BLOCKLIST,
  DEFAULT_COMMAND_DENYLIST as SHARED_COMMAND_DENYLIST,
} from '@factory/common/policy';
import { ContextMapBlockKind } from '@factory/droid-sdk-core/protocol/droid';
import {
  TOOL_LLM_ID_APPLY_PATCH,
  TOOL_LLM_ID_CREATE,
  TOOL_LLM_ID_EDIT,
  TOOL_LLM_ID_EXECUTE,
} from '@factory/droid-sdk-core/protocol/tools';

import { HookEventName } from '@/hooks/enums';

/** ListSettings and StageSettingsChanges result when no client sent a settings catalog. */
export const SETTINGS_UNAVAILABLE_LLM_ERROR =
  'App settings are only available in messages sent from the Factory desktop or web app. CLI settings are not affected: change them directly, for example by adding or editing keys in ~/.factory/settings.json, and send the user to the app only for app-only settings.';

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
 * How long one background Execute may keep its session awake on its own
 * (see createBackgroundExecuteOwedWorkSource for how the wait ends there),
 * so a forgotten command (e.g. a dev server) cannot hold a session or its
 * Computer open indefinitely. Two hours still covers long builds and test
 * runs.
 */
export const BACKGROUND_EXECUTE_KEEP_ALIVE_MAX_MS = 2 * 60 * 60 * 1000;

/** Closing guidance of a completion whose process the user killed. */
export const BACKGROUND_EXECUTE_USER_STOP_CLOSING =
  'This background process was intentionally stopped by the user, not by the command itself. Do not restart it or treat this as a failure to recover from; briefly acknowledge the stop unless the user asks you to relaunch it.';

/** Closing guidance of a completion whose process ended on its own. */
export const BACKGROUND_EXECUTE_EXIT_CLOSING =
  'This is a new asynchronous completion event, not a repeat of the launch request. Do not repeat the earlier launch acknowledgement. Briefly report the terminal outcome or use its result for any necessary follow-up.';

/**
 * Closing guidance of the completion of a command that was running when
 * Droid stopped to restart on an update. Each sentence holds for every such
 * completion: it says neither that Droid is running again nor what ended
 * this one command, and nothing of what the output file holds, which may be
 * gone or replaced by the time the session loads.
 */
export const BACKGROUND_EXECUTE_UPDATE_STOP_CLOSING =
  'Droid on this machine installed an update and stopped to restart on it. This background command was running at that moment and is no longer running. Its exit status was not recorded. Its output is not included here; its launch result names the file it was writing to. This is a new asynchronous completion event, not a repeat of the launch request. Check what the command left before deciding whether anything still needs to run.';

/**
 * How long the completion of a command that was running when Droid stopped
 * for an update waits for its session to be loaded. Past that it is dropped
 * at the next write of the list and a session loaded later is not told, so
 * the completions of sessions nobody reopens do not accumulate.
 */
export const UPDATE_STOP_COMPLETION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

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

/** First line of the reminder that tells Droid who it can mention. */
export const SESSION_MEMBERS_NOTE_SENTINEL = 'Members of this shared session:';

/** The /context map block holding the instruction files the system prompt carries. */
export const SYSTEM_INSTRUCTIONS_BLOCK_ID = `${ContextMapBlockKind.Instructions}:${ContextMapBlockKind.System}`;

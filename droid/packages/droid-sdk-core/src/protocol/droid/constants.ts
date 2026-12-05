import {
  DroidWorkingState,
  TaskInvocationStatus,
  ToolConfirmationOutcome,
} from './enums';

import type { SettingsUpdatedNotification } from './types';

/** Internal tool id shared by restricted sessions and the CLI skill tool. */
export const SKILL_CLI_TOOL_ID = 'skill';

const seconds = (value: number) => value * 1_000;
const minutes = (value: number) => seconds(value * 60);
const hours = (value: number) => minutes(value * 60);

/**
 * How long a client waits for `initialize_session` or `load_session` to
 * answer. The clock starts before the daemon spawns the worker, so a wait the
 * worker makes while answering has to end well inside it.
 */
export const SESSION_INIT_TIMEOUT = seconds(120);

export const LOOP_INTERVAL_POLICY = {
  minMs: minutes(1),
  maxMs: hours(24),
  displayRange: '1m–24h',
  examples: '5m, 30m, 2h',
} as const;

/**
 * System reminder tag constants used for marking content as hidden from users
 */
export const SYSTEM_REMINDER_START = '<system-reminder>';
export const SYSTEM_REMINDER_END = '</system-reminder>';

/**
 * System notification tag constants used for marking notifications as hidden from users
 */
export const SYSTEM_NOTIFICATION_START = '<system-notification>';
export const SYSTEM_NOTIFICATION_END = '</system-notification>';

export const EXIT_SPEC_MODE_REJECTED_MESSAGE =
  'Plan not approved - remaining in Spec Mode. Provide feedback to refine the spec.';

/**
 * Which working states mean in-flight agent work. Idle has nothing in flight
 * and a tool-confirmation wait is gated on a human decision, so neither
 * counts; a new enum member has to be classified here.
 */
const DROID_WORKING_STATE_IS_RUNNING: Record<DroidWorkingState, boolean> = {
  [DroidWorkingState.Idle]: false,
  [DroidWorkingState.Thinking]: true,
  [DroidWorkingState.Authenticating]: true,
  [DroidWorkingState.StreamingAssistantMessage]: true,
  [DroidWorkingState.WaitingForToolConfirmation]: false,
  [DroidWorkingState.ExecutingTool]: true,
  [DroidWorkingState.CompactingConversation]: true,
};

/**
 * The working states that mean in-flight agent work; a state this build does
 * not know is not one. `DROID_IN_PROGRESS_STATES` also counts a permission
 * wait, as a UI showing a busy agent does.
 */
export const DROID_RUNNING_STATES: ReadonlySet<DroidWorkingState> = new Set(
  Object.values(DroidWorkingState).filter(
    (state) => DROID_WORKING_STATE_IS_RUNNING[state]
  )
);

export const DROID_IN_PROGRESS_STATES = [
  ...DROID_RUNNING_STATES,
  DroidWorkingState.WaitingForToolConfirmation,
];

/**
 * Permission answers a shared-session member may give: each affects only the
 * pending call. "Always" answers persist into the service account's settings
 * for every session, and auto-run or new-session answers widen the session
 * itself, so only the account may give them.
 */
export const SHARED_SESSION_PERMISSION_OUTCOMES: ReadonlySet<ToolConfirmationOutcome> =
  new Set([
    ToolConfirmationOutcome.ProceedOnce,
    ToolConfirmationOutcome.ProceedEdit,
    ToolConfirmationOutcome.Cancel,
  ]);

/** Subagent invocation statuses whose result is fixed and can no longer change. */
export const TERMINAL_TASK_INVOCATION_STATUSES: ReadonlySet<TaskInvocationStatus> =
  new Set([
    TaskInvocationStatus.Completed,
    TaskInvocationStatus.Failed,
    TaskInvocationStatus.Cancelled,
  ]);

/**
 * The settings droid states in every `settings_updated` notification from
 * the session's current state, and leaves out when unset, so a notification
 * that leaves one out clears it. A notification leaving out any other
 * setting says nothing about it. The SDK handle derives which omissions
 * clear from this list; the CLI emitter, daemon-sdk's reader and the CLI's
 * `syncSettingsFromDaemon` still state the set themselves (CLI-5367).
 */
export const SETTINGS_UPDATED_STATED_FIELDS = [
  'fusion',
  'migrationDirectory',
  'missionSettings',
  'routedModelId',
  'routedReasoningEffort',
  'specModeModelId',
  'specModeReasoningEffort',
] as const satisfies readonly (keyof SettingsUpdatedNotification['settings'])[];

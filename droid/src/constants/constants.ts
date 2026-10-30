import {
  TOOL_RESULT_CANCELLED_PREFIX,
  TOOL_RESULT_ERROR_PREFIX,
} from '@factory/common/sessionV2';
import { EXIT_SPEC_MODE_REJECTED_MESSAGE } from '@factory/droid-sdk-core/protocol/droid';

/**
 * Constants for error messages used throughout the application
 */

// Spec mode related error messages
const SPEC_MODE_ERROR_PREFIX = 'Tool cancelled:';
export const SPEC_MODE_ERROR_MESSAGE =
  'Spec mode is active - file edits and other state mutations are not allowed until the spec is approved';
export const SPEC_MODE_FULL_ERROR = `${SPEC_MODE_ERROR_PREFIX} ${SPEC_MODE_ERROR_MESSAGE}`;
export const SPEC_MODE_FULL_ERROR_WITH_PREFIX = `Error: ${SPEC_MODE_FULL_ERROR}`;

// Exit spec mode messages
export const EXIT_SPEC_MODE_REJECTED = EXIT_SPEC_MODE_REJECTED_MESSAGE;
export const EXIT_SPEC_MODE_EMPTY_PLAN_REJECTION =
  'ExitSpecMode was called with an empty `plan`. To propose a specification, call ExitSpecMode again with the full plan in `plan`. If you are not proposing a specification, do not call ExitSpecMode; continue the task, or end your turn without calling a tool.';

// Generic error prefixes
export const ERROR_PREFIX = TOOL_RESULT_ERROR_PREFIX;
export const TOOL_CANCELLED_PREFIX = TOOL_RESULT_CANCELLED_PREFIX;

/**
 * Leading text of the Execute risk-param policy denial reason. The TUI keys
 * off this prefix to render a short muted row for the denied call while the
 * model still receives the full corrective reason.
 */
export const EXECUTE_MISSING_RISK_PARAMS_REJECTION_PREFIX =
  'Execute call rejected: missing required parameter';

/** Rejection reason for an Execute call whose command is missing, empty, or not a string. */
export const EXECUTE_INVALID_COMMAND_REJECTION =
  'command is required and must be a string';

/** Leading text of the denial for a call whose input a PreToolUse hook rewrote into an invalid shape. */
export const HOOK_INVALID_TOOL_INPUT_REJECTION_PREFIX =
  'The call was not run: a PreToolUse hook rewrote its input into an invalid shape';

/**
 * Model-facing tool_result for a call whose arguments never parsed into a
 * JSON object. The UI shows the generic unknown-error text for it instead.
 */
export const INVALID_TOOL_ARGUMENTS_REJECTION =
  'Tool call rejected: arguments were not a valid JSON object. Re-send the call with complete, valid JSON arguments.';

/**
 * Id prefix of the per-turn context messages AgentLoop assembles ahead of
 * each user message. The first-turn context message is the prompt-cache pin
 * anchor, so this prefix is the structural handle for re-finding it in a
 * history rebuilt from disk.
 */
export const CONTEXT_MESSAGE_ID_PREFIX = 'context-';

/**
 * Id prefix for standalone system reminders authored by the CLI. The prefix
 * survives model-facing visibility filtering, so compaction can distinguish
 * trusted internal context from user-authored reminder-shaped text.
 */
export const SYSTEM_REMINDER_MESSAGE_ID_PREFIX =
  '__internal__system-reminder__';

/** Session-routing header attached to every proxied LLM request. */
export const LLM_PROXY_SESSION_ID_HEADER = 'x-session-id';

export const PROXY_ENV_VAR_NAMES = {
  HttpProxy: 'HTTP_PROXY',
  HttpProxyLowercase: 'http_proxy',
  HttpsProxy: 'HTTPS_PROXY',
  HttpsProxyLowercase: 'https_proxy',
  NoProxy: 'NO_PROXY',
  NoProxyLowercase: 'no_proxy',
} as const;

/**
 * Protocol version shared by replay plans and replay-enabled SEA binaries.
 *
 * The replay CI gate reads this exact source path and declaration via
 * `git show`; keep the constant name and file stable.
 */
export const REPLAY_PROTOCOL_VERSION = 1;

/** Braille spinner frames shared by terminal progress output. */
export const SPINNER_FRAMES = [
  '⠋',
  '⠙',
  '⠹',
  '⠸',
  '⠼',
  '⠴',
  '⠦',
  '⠧',
  '⠇',
  '⠏',
];

import {
  TOOL_RESULT_CANCELLED_PREFIX,
  TOOL_RESULT_ERROR_PREFIX,
} from '@factory/common/sessionV2';
import { EXIT_SPEC_MODE_REJECTED_MESSAGE } from '@factory/droid-sdk-core/protocol/droid';
import { SYSTEM_REMINDER_MESSAGE_ID_PREFIX } from '@factory/utils/session';

import { HookEventName } from '@/hooks/enums';

/**
 * Constants for error messages used throughout the application
 */

// Spec mode related error messages
const SPEC_MODE_ERROR_MESSAGE =
  'Spec mode is active - file edits and other state mutations are not allowed until the spec is approved';
export const SPEC_MODE_FULL_ERROR = `${TOOL_RESULT_CANCELLED_PREFIX} ${SPEC_MODE_ERROR_MESSAGE}`;

/** The answer a call is healed with once its claim to still be running can no longer be true. */
export const UNANSWERED_TOOL_RESULT = `${TOOL_RESULT_CANCELLED_PREFIX} no result was received for this tool call`;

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
  'Tool call rejected, nothing was run: its arguments were not a valid JSON object. Re-send the call with complete, valid JSON arguments.';

/**
 * Correction for arguments that stopped mid-value. Short arguments can also
 * stop early, so the size advice is conditional. Splitting is limited to
 * appends because a create or whole-field update sent in parts duplicates
 * records or keeps only the last part.
 */
export const INCOMPLETE_TOOL_ARGUMENTS_GUIDANCE =
  'Long arguments can be cut off in transit, so the same call will fail again. If it was long, shorten its text or move long content to a follow-up call that appends to what this one creates, such as a comment; never split a create or a whole-field update. If it was short, re-send it complete.';

/** Correction for arguments that were complete but not valid JSON. */
export const MALFORMED_TOOL_ARGUMENTS_GUIDANCE =
  'Re-send the call as one JSON object, with quotes, backslashes and line breaks inside string values escaped.';

/** Correction for arguments that parsed as JSON but not as an object. */
export const NON_OBJECT_TOOL_ARGUMENTS_GUIDANCE =
  'Re-send the call with its arguments as one JSON object of named parameters.';

/**
 * Id prefix of the per-turn context messages AgentLoop assembles ahead of
 * each user message. The first-turn context message is the prompt-cache pin
 * anchor, so this prefix is the structural handle for re-finding it in a
 * history rebuilt from disk.
 */
export const CONTEXT_MESSAGE_ID_PREFIX = 'context-';

/**
 * Hook events whose additional context precedes a prompt as its own
 * transcript row, one row per event; the row ids come from
 * `hookContextMessageId`.
 */
export const HOOK_CONTEXT_EVENTS = [
  HookEventName.SessionStart,
  HookEventName.UserPromptSubmit,
] as const;

/**
 * Id prefix of the reminder holding a compaction's SessionStart context; the
 * summary id follows it.
 */
export const COMPACTION_SESSION_START_MESSAGE_ID_PREFIX = `${SYSTEM_REMINDER_MESSAGE_ID_PREFIX}compact-session-start__`;

/**
 * Id prefix of the compaction or provider-switch summary injected into an
 * assembled request. Request assembly and transcript budgeting trust a row
 * under it as the summary boundary, so client ingress refuses the prefix.
 */
export const INJECTED_SUMMARY_MESSAGE_ID_PREFIX = 'injected-summary-';

/**
 * Message ids of the hidden notice that wakes an orchestrator after a machine
 * removal; the rest of the id keys the removals, so a repeat is deduplicated.
 */
export const MACHINE_REMOVAL_WAKE_ID_PREFIX = 'mission-machines-removed:';

/**
 * Message ids of the reminder that tells an orchestrator machines were added
 * back over their removals; the rest of the id keys the removals one edit
 * cancelled, so a repeat is deduplicated.
 */
export const MACHINES_ADDED_BACK_NOTICE_ID_PREFIX = `${SYSTEM_REMINDER_MESSAGE_ID_PREFIX}mission-machines-added-back:`;

/** Session-routing header attached to every proxied LLM request. */
export const LLM_PROXY_SESSION_ID_HEADER = 'x-session-id';

export const PROXY_ENV_VAR_NAMES = {
  AllProxy: 'ALL_PROXY',
  AllProxyLowercase: 'all_proxy',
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
export const REPLAY_PROTOCOL_VERSION = 2;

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

/** What a watch call reports when this deployment has no Prem to keep watch lists. */
export const SESSION_WATCHES_UNAVAILABLE =
  'Watching sessions is not available on this deployment; tell the user.';

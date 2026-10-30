import {
  INBOX_SUMMARY_LINE_MAX_LENGTH,
  MissionPauseReason,
} from '@factory/common/api/inbox';
import {
  AgentTurnCompletionReason,
  DroidErrorType,
  ToolConfirmationType,
} from '@factory/droid-sdk-core/protocol/droid';
import { clampInboxLine, formatInboxSummaryLine } from '@factory/utils/inbox';
import { formatMissionElapsedTime } from '@factory/utils/mission';

import type { SessionErrorContext } from './types';
import type {
  PendingAskUserQuestionSummary,
  PendingToolRequestSummary,
} from '../server/handlers/types';

/**
 * Display text for each inbox item type: the one-line `summary` the queue
 * shows under the lead, and the multi-paragraph `detail` the reader shows.
 * Every function here works only from fields the store and notifications
 * already deem safe to preview (a question, a tool's name and risk, an error
 * line, the first line of the assistant's closing message); never a prompt
 * body, tool argument, path, or file content. Summaries are clamped to
 * `INBOX_SUMMARY_LINE_MAX_LENGTH` here and details to
 * `ATTENTION_DISPLAY_DETAIL_MAX_LENGTH` by the producer. Detail paragraphs
 * are separated by a blank line and the reader preserves line breaks.
 */

const PARAGRAPH_BREAK = '\n\n';

/**
 * One line for the first of several entries, with how many follow. The count
 * suffix is never cut, so the line absorbs the truncation. The entry is
 * plain text (a question, a tool and file name, a risk reason), so it is
 * fitted, not read as Markdown: `__init__.py` and `<Config>` stay as typed.
 * Empty when the entry is blank, so the count never stands alone and the
 * caller falls back.
 */
function summaryLineWithOverflow(first: string, count: number): string {
  const suffix = count > 1 ? ` (+${count - 1} more)` : '';
  const line = clampInboxLine(
    first,
    INBOX_SUMMARY_LINE_MAX_LENGTH - suffix.length
  );
  return line === undefined ? '' : `${line}${suffix}`;
}

function plural(count: number, singular: string, pluralForm: string): string {
  return count === 1 ? singular : pluralForm;
}

function elapsedPhrase(durationMs: number | undefined): string {
  return durationMs === undefined || durationMs <= 0
    ? ''
    : ` after ${formatMissionElapsedTime(durationMs)}`;
}

// ---------------------------------------------------------------------------
// AskUser
// ---------------------------------------------------------------------------

const ASK_USER_SUMMARY_FALLBACK = 'Droid asked a question';

/** The first question itself, so the queue shows what is being asked. */
export function formatAskUserSummary(
  questions: readonly PendingAskUserQuestionSummary[] | undefined
): string {
  const first = questions?.[0];
  if (questions === undefined || first === undefined) {
    return ASK_USER_SUMMARY_FALLBACK;
  }
  const topic = first.topic.trim();
  const text =
    topic.length > 0 ? `${topic}: ${first.question}` : first.question;
  const line = summaryLineWithOverflow(text, questions.length);
  return line.length > 0 ? line : ASK_USER_SUMMARY_FALLBACK;
}

export function formatAskUserDetail(
  questions: readonly PendingAskUserQuestionSummary[] | undefined
): string | undefined {
  if (questions === undefined || questions.length === 0) {
    return undefined;
  }
  const count = questions.length;
  const lead = `Droid asked ${plural(count, 'a question', `${count} questions`)} and is blocked until you answer. The answer choices are only shown in the session.`;
  const lines = questions.map(({ topic, question }, index) => {
    const text =
      topic.trim().length > 0 ? `${topic.trim()}: ${question}` : question;
    return count === 1 ? text : `${index + 1}. ${text}`;
  });
  return `${lead}${PARAGRAPH_BREAK}${lines.join('\n')}`;
}

// ---------------------------------------------------------------------------
// Permission
// ---------------------------------------------------------------------------

function riskSuffix(impactLevel: string | undefined): string {
  return impactLevel === undefined || impactLevel.length === 0
    ? ''
    : ` (${impactLevel.toLowerCase()} risk)`;
}

/** One line naming the tool and the safe part of what it wants to do. */
function describeToolRequest(request: PendingToolRequestSummary): string {
  const {
    toolName,
    confirmationType,
    fileName,
    fileCount,
    impactLevel,
    riskLevelReason,
    serverName,
  } = request;
  switch (confirmationType) {
    case ToolConfirmationType.Execute: {
      const reason =
        riskLevelReason === undefined || riskLevelReason.trim().length === 0
          ? ''
          : `: ${riskLevelReason.trim()}`;
      return `${toolName}${riskSuffix(impactLevel)}${reason}`;
    }
    case ToolConfirmationType.Edit:
    case ToolConfirmationType.Create:
      return fileName === undefined ? toolName : `${toolName} ${fileName}`;
    case ToolConfirmationType.ApplyPatch:
      if (fileName === undefined) {
        return 'Apply a patch';
      }
      return fileCount === undefined
        ? `Apply a patch to ${fileName}`
        : `Apply a patch to ${fileCount} files, starting with ${fileName}`;
    case ToolConfirmationType.McpTool: {
      const owner = serverName === undefined ? '' : ` on ${serverName}`;
      return `${toolName}${owner} (MCP tool${impactLevel === undefined ? '' : `, ${impactLevel.toLowerCase()} risk`})`;
    }
    case ToolConfirmationType.Script:
      return `${toolName}${riskSuffix(impactLevel)}`;
    case ToolConfirmationType.ExitSpecMode:
      return 'Approve the implementation plan';
    case ToolConfirmationType.ProposeMission:
      return 'Approve a Mission proposal';
    case ToolConfirmationType.RecommendMission:
      return 'Review a Mission recommendation';
    case ToolConfirmationType.StartMissionRun:
      return 'Start a Mission run';
    case ToolConfirmationType.SandboxViolation:
      return `${toolName} was blocked by the sandbox`;
    case ToolConfirmationType.DroidShieldViolation:
      return `${toolName} was blocked by Droid Shield`;
    case ToolConfirmationType.AskUser:
      return toolName;
    default:
      return confirmationType satisfies never;
  }
}

const PERMISSION_SUMMARY_FALLBACK = 'Droid needs permission to run a tool';

/**
 * The tool alone, for a list of several: an Execute call's reason stays in
 * the detail, where the reader has room for it.
 */
function nameToolRequest(request: PendingToolRequestSummary): string {
  return request.confirmationType === ToolConfirmationType.Execute
    ? `${request.toolName}${riskSuffix(request.impactLevel)}`
    : describeToolRequest(request);
}

/** Every tool awaiting approval, named the way the reader names it. */
export function formatPermissionSummary(
  toolRequests: readonly PendingToolRequestSummary[] | undefined
): string {
  if (toolRequests === undefined || toolRequests.length === 0) {
    return PERMISSION_SUMMARY_FALLBACK;
  }
  return (
    clampInboxLine(
      toolRequests.map(nameToolRequest).join(', '),
      INBOX_SUMMARY_LINE_MAX_LENGTH
    ) ?? PERMISSION_SUMMARY_FALLBACK
  );
}

export function formatPermissionDetail(
  toolRequests: readonly PendingToolRequestSummary[] | undefined
): string | undefined {
  if (toolRequests === undefined || toolRequests.length === 0) {
    return undefined;
  }
  const count = toolRequests.length;
  const lead = `Droid is waiting for approval to run ${plural(count, 'a tool', `${count} tools`)}. Review the exact command, files, and arguments in the session before approving.`;
  const lines = toolRequests.map((request, index) => {
    const text = describeToolRequest(request);
    return count === 1 ? text : `${index + 1}. ${text}`;
  });
  return `${lead}${PARAGRAPH_BREAK}${lines.join('\n')}`;
}

// ---------------------------------------------------------------------------
// Session completion
// ---------------------------------------------------------------------------

function errorTypeLabel(errorType: DroidErrorType): string {
  switch (errorType) {
    case DroidErrorType.CONNECTION_ERROR:
      return 'Connection error';
    case DroidErrorType.PROTOCOL_ERROR:
      return 'Protocol error';
    case DroidErrorType.SESSION_ERROR:
      return 'Session error';
    case DroidErrorType.TIMEOUT_ERROR:
      return 'Timeout';
    case DroidErrorType.DROID_CLIENT_ERROR:
      return 'Client error';
    case DroidErrorType.PROCESS_EXIT_ERROR:
      return 'Process exited';
    case DroidErrorType.ERROR:
      return 'Error';
    default:
      return errorType satisfies never;
  }
}

/**
 * What a finished turn shows in the queue: the first line of the assistant's
 * closing message when the session streamed one, else how the turn ended.
 * `finalMessage` is the single place the source of that line is chosen.
 */
export function formatSessionCompletionSummary({
  reason,
  durationMs,
  error,
  finalMessage,
}: {
  reason: AgentTurnCompletionReason.Completed | AgentTurnCompletionReason.Error;
  durationMs: number | undefined;
  error: SessionErrorContext | undefined;
  finalMessage: string | undefined;
}): string {
  if (reason === AgentTurnCompletionReason.Completed) {
    return (
      formatInboxSummaryLine(finalMessage) ??
      `Finished${elapsedPhrase(durationMs)}, waiting for your next message`
    );
  }
  if (error === undefined) {
    return 'Stopped with an error; the session has the details';
  }
  const label = errorTypeLabel(error.errorType);
  // An error message is plain text: a path or an HTML body stays as written.
  const message = clampInboxLine(
    error.message,
    INBOX_SUMMARY_LINE_MAX_LENGTH - label.length - 2
  );
  return message === undefined ? label : `${label}: ${message}`;
}

export function formatSessionCompletionDetail({
  reason,
  durationMs,
  error,
}: {
  reason: AgentTurnCompletionReason.Completed | AgentTurnCompletionReason.Error;
  durationMs: number | undefined;
  error: SessionErrorContext | undefined;
}): string {
  if (reason === AgentTurnCompletionReason.Completed) {
    return `Droid finished its turn${elapsedPhrase(durationMs)} and is idle until you send the next message.`;
  }
  const lead = `Droid stopped${elapsedPhrase(durationMs)} because its turn failed.`;
  if (error === undefined) {
    return `${lead} The session has the failure details.`;
  }
  const message = error.message.trim();
  const line =
    message.length === 0
      ? errorTypeLabel(error.errorType)
      : `${errorTypeLabel(error.errorType)}: ${message}`;
  return `${lead}${PARAGRAPH_BREAK}${line}`;
}

// ---------------------------------------------------------------------------
// Missions
// ---------------------------------------------------------------------------

export function formatMissionPausedSummary(reason: MissionPauseReason): string {
  switch (reason) {
    case MissionPauseReason.UsageExhausted:
      return 'Paused: usage limit reached';
    case MissionPauseReason.WorkerRetriesExhausted:
      return 'Paused: a feature used up its worker attempts';
    case MissionPauseReason.ScopeGrowth:
      return 'Paused: scope grew far beyond the plan';
    case MissionPauseReason.AuthBlocked:
      return 'Paused: sign in again to continue';
    case MissionPauseReason.UserPaused:
      return 'Paused by you';
    case MissionPauseReason.Other:
      return 'Paused and waiting for you to resume it';
    default:
      return reason satisfies never;
  }
}

export function formatMissionPausedDetail(reason: MissionPauseReason): string {
  switch (reason) {
    case MissionPauseReason.UsageExhausted:
      return 'The Mission paused itself because a worker hit the usage limit. It stays paused until usage is available again and you resume it.';
    case MissionPauseReason.WorkerRetriesExhausted:
      return 'The Mission paused itself because a feature kept failing and used up its worker attempts. Resuming gives that feature a fresh attempt budget.';
    case MissionPauseReason.ScopeGrowth:
      return 'The Mission paused itself because its implementation scope grew far beyond the original plan. Review the growth before choosing to reduce, split, continue, or end it.';
    case MissionPauseReason.AuthBlocked:
      return 'The Mission paused because it needs you to sign in again before its workers can continue.';
    case MissionPauseReason.UserPaused:
      return 'You paused this Mission. It waits until you resume it.';
    case MissionPauseReason.Other:
      return 'The Mission paused and is waiting for you to resume it.';
    default:
      return reason satisfies never;
  }
}

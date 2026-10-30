import {
  TOOL_EXECUTION_CANCELLED_BY_USER_RESULT_TEXT,
  TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT,
  TOOL_RESULT_CANCELLED_PREFIX,
  TOOL_RESULT_ERROR_PREFIX,
} from '@factory/common/sessionV2';
import { AgentTurnCompletionReason } from '@factory/droid-sdk-core/protocol/droid';
import { TASK_BACKGROUND_LAUNCH_MARKER } from '@factory/utils/session';

import { TASK_INVOCATION_BACKGROUND_COMPLETION_VERSION } from '@/services/task-invocations/constants';
import { TaskCompletionCategory } from '@/services/task-invocations/enums';
import type { TaskInvocationState } from '@/services/task-invocations/types';

export function isTaskCompletionEligibleFromAdmission(
  invocation: TaskInvocationState
): boolean {
  return (
    invocation.runInBackground &&
    (invocation.completionEvidenceVersion ?? 0) >=
      TASK_INVOCATION_BACKGROUND_COMPLETION_VERSION
  );
}

/*
 * Very unlikely to be present since the subagent now is running in json-rpc mode
 */
const EARLY_EXIT_PERMISSION_PATTERN =
  /exec ended early: insufficient permission/i;

export function getCompletionReasonFromFinalOutput(
  finalOutput: string
): AgentTurnCompletionReason {
  const normalized = finalOutput.trimStart();
  if (EARLY_EXIT_PERMISSION_PATTERN.test(normalized)) {
    return AgentTurnCompletionReason.PermissionRejected;
  }
  if (
    normalized.includes(TOOL_EXECUTION_CANCELLED_BY_USER_RESULT_TEXT) ||
    normalized.includes(TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT)
  ) {
    return AgentTurnCompletionReason.Cancelled;
  }
  if (normalized.includes(TOOL_RESULT_CANCELLED_PREFIX)) {
    return AgentTurnCompletionReason.Error;
  }
  return normalized.startsWith(TOOL_RESULT_ERROR_PREFIX)
    ? AgentTurnCompletionReason.Error
    : AgentTurnCompletionReason.Completed;
}

export function resolveTaskCompletionReason(
  reason: AgentTurnCompletionReason | undefined,
  finalOutput: string
): AgentTurnCompletionReason {
  if (reason) {
    return reason;
  }
  return finalOutput.trim()
    ? getCompletionReasonFromFinalOutput(finalOutput)
    : AgentTurnCompletionReason.Error;
}

export function getTaskCompletionCategoryFromReason(
  reason: AgentTurnCompletionReason
): TaskCompletionCategory {
  switch (reason) {
    case AgentTurnCompletionReason.Cancelled:
    case AgentTurnCompletionReason.ProcessExit:
      return TaskCompletionCategory.Cancelled;
    case AgentTurnCompletionReason.Error:
    case AgentTurnCompletionReason.PermissionRejected:
      return TaskCompletionCategory.Failed;
    case AgentTurnCompletionReason.Completed:
    case AgentTurnCompletionReason.SpecHandoff:
      return TaskCompletionCategory.Completed;
    default:
      return TaskCompletionCategory.Failed;
  }
}

export function describeAgentTurnCompletionReason(
  reason: AgentTurnCompletionReason
): string {
  switch (reason) {
    case AgentTurnCompletionReason.Completed:
      return 'The child turn completed.';
    case AgentTurnCompletionReason.Cancelled:
      return 'The child turn was cancelled.';
    case AgentTurnCompletionReason.PermissionRejected:
      return 'A required permission was rejected.';
    case AgentTurnCompletionReason.ProcessExit:
      return 'The child process exited before completing the turn.';
    case AgentTurnCompletionReason.SpecHandoff:
      return 'The child handed the task off to a new session.';
    case AgentTurnCompletionReason.StructuredOutputMissing:
      return 'The child ended without recording its required structured output.';
    case AgentTurnCompletionReason.StructuredOutputInvalid:
      return 'The child recorded invalid structured output.';
    case AgentTurnCompletionReason.StructuredOutputSchemaInvalid:
      return 'The structured output contract is invalid.';
    case AgentTurnCompletionReason.ModelUsageExhausted:
      return 'Usage is exhausted for the model request.';
    case AgentTurnCompletionReason.ModelAuthenticationFailed:
      return 'Authentication failed for the model request.';
    case AgentTurnCompletionReason.ModelRequestRejected:
      return 'The model request was rejected.';
    case AgentTurnCompletionReason.ModelProviderUnreachable:
      return 'The model provider could not be reached from this machine.';
    case AgentTurnCompletionReason.ModelProviderUnavailable:
      return 'The model provider was temporarily unavailable.';
    case AgentTurnCompletionReason.ModelRateLimited:
      return 'The model provider rate limited the request.';
    case AgentTurnCompletionReason.PromptRejected:
      return 'The child prompt was rejected before the turn could run.';
    case AgentTurnCompletionReason.CompletionPersistenceFailed:
      return 'The child completion could not be persisted safely.';
    case AgentTurnCompletionReason.Error:
    default:
      return 'The child turn failed unexpectedly.';
  }
}

const PROMPT_STATUS_BY_CATEGORY: Record<TaskCompletionCategory, string> = {
  [TaskCompletionCategory.Completed]: 'completed',
  [TaskCompletionCategory.Failed]: 'error',
  [TaskCompletionCategory.Cancelled]: 'stopped',
};

const NO_OUTPUT_AVAILABLE = 'No output available';
const COMPLETION_OUTPUT_PREFIX = 'output: ';
const COMPLETION_CLOSING_START = 'Background task "';
const DEFAULT_TASK_LABEL = 'sub-agent';

function getPromptStatus(reason: AgentTurnCompletionReason): string {
  return PROMPT_STATUS_BY_CATEGORY[getTaskCompletionCategoryFromReason(reason)];
}

/**
 * Build the LLM-only completion prompt injected into the already-loaded
 * parent session when one of its background Task subagents finishes.
 */
export function buildBackgroundTaskCompletionPrompt({
  invocation,
  reason,
  finalOutput,
}: {
  invocation: Pick<
    TaskInvocationState,
    'childSessionId' | 'subagentType' | 'description'
  >;
  reason: AgentTurnCompletionReason;
  finalOutput: string;
}): string {
  const status = getPromptStatus(reason);
  const output = finalOutput || NO_OUTPUT_AVAILABLE;
  const lines = [
    `Background task ${status}.`,
    `task_id: ${invocation.childSessionId}`,
    `type: ${invocation.subagentType ?? DEFAULT_TASK_LABEL}`,
    `reason: ${reason}`,
  ];

  if (invocation.description) {
    lines.push(`description: ${invocation.description}`);
  }

  if (
    getTaskCompletionCategoryFromReason(reason) ===
    TaskCompletionCategory.Failed
  ) {
    lines.push(`failure: ${describeAgentTurnCompletionReason(reason)}`);
  }
  lines.push(
    `${COMPLETION_OUTPUT_PREFIX}${output}`,
    '',
    `${COMPLETION_CLOSING_START}${invocation.description || invocation.subagentType || DEFAULT_TASK_LABEL}" (${invocation.childSessionId}) just ${status}. This is a new asynchronous completion event, not a repeat of the launch request. Do not repeat the earlier launch acknowledgement. Briefly report this task's terminal outcome or use its result for any necessary follow-up.`
  );

  return lines.join('\n');
}

/**
 * Read back a prompt {@link buildBackgroundTaskCompletionPrompt} built, in its
 * current or earlier wording, or `undefined` for any other text. A child that
 * left no output reads as {@link NO_OUTPUT_AVAILABLE}, as the parent model
 * sees it; a report with that exact text cannot be told apart.
 */
export function parseBackgroundTaskCompletionPrompt(text: string):
  | {
      childSessionId: string;
      category: TaskCompletionCategory;
      finalOutput: string;
    }
  | undefined {
  // Older prompts have no reason line.
  const header =
    /^Background task (\w+)\.\ntask_id: (.+)\ntype: (.*)\n(?:reason: .*\n)?/.exec(
      text
    );
  const category = Object.values(TaskCompletionCategory).find(
    (candidate) => PROMPT_STATUS_BY_CATEGORY[candidate] === header?.[1]
  );
  const childSessionId = header?.[2];
  if (!header || !category || !childSessionId) return undefined;
  const labelEnd = text.lastIndexOf(`" (${childSessionId}) just ${header[1]}.`);
  // A description can hold any text, including an `output:` line or the
  // closing line's opening. The closing line's label is the description, or
  // the subagent type without one, so the closing line is the one whose label
  // matches, and the description line is skipped by its exact text.
  const closing = `\n\n${COMPLETION_CLOSING_START}`;
  for (
    let closingStart = text.lastIndexOf(closing, labelEnd);
    labelEnd !== -1 && closingStart >= header[0].length;
    closingStart = text.lastIndexOf(closing, closingStart - 1)
  ) {
    const label = text.slice(closingStart + closing.length, labelEnd);
    let outputStart = header[0].length;
    const description = `description: ${label}\n`;
    if (text.startsWith(description, outputStart)) {
      outputStart += description.length;
    } else if (label !== header[3] && label !== DEFAULT_TASK_LABEL) {
      continue;
    }
    if (text.startsWith('failure: ', outputStart)) {
      outputStart = text.indexOf('\n', outputStart) + 1;
    }
    if (
      text.startsWith(COMPLETION_OUTPUT_PREFIX, outputStart) &&
      outputStart + COMPLETION_OUTPUT_PREFIX.length <= closingStart
    ) {
      return {
        childSessionId,
        category,
        finalOutput: text.slice(
          outputStart + COMPLETION_OUTPUT_PREFIX.length,
          closingStart
        ),
      };
    }
  }
  return undefined;
}

/** Model-facing lines that follow a background Task launch's header. */
function taskBackgroundLaunchGuidance(sessionId: string): string[] {
  return [
    'The task is running in a subagent session.',
    'You will be notified automatically when it completes and its report will be delivered to you: do not wait for it or poll for it with TaskOutput.',
    `To inspect progress, open/load session "${sessionId}".`,
    `To peek at progress without waiting: use TaskOutput with task_id "${sessionId}" and block=false`,
    `To resume later with follow-up: use Task with resume="${sessionId}"`,
  ];
}

/** The guidance launches carried before completion reports were delivered. */
function legacyTaskBackgroundLaunchGuidance(sessionId: string): string[] {
  return [
    'The task is running in a subagent session.',
    `To inspect progress, open/load session "${sessionId}".`,
    `To check progress: use TaskOutput with task_id "${sessionId}" and block=false`,
    `To resume later with follow-up: use Task with resume="${sessionId}"`,
  ];
}

/** The Task tool result of a subagent launched in the background. */
export function buildTaskBackgroundLaunchResult({
  sessionId,
  subagentType,
  description,
}: {
  sessionId: string;
  subagentType: string;
  description?: string;
}): string {
  return [
    TASK_BACKGROUND_LAUNCH_MARKER,
    `task_id: ${sessionId}`,
    `session_id: ${sessionId}`,
    `subagent_type: ${subagentType}`,
    ...(description ? [`description: ${description}`] : []),
    ...taskBackgroundLaunchGuidance(sessionId),
  ].join('\n');
}

/**
 * The subagent session of a Task result that is exactly a background launch
 * result, in its current or earlier wording, or `undefined` for any other
 * result. The launch fields between the header and the guidance vary, so only
 * their line prefixes are checked.
 */
export function parseTaskBackgroundLaunchSessionId(
  result: string
): string | undefined {
  const [marker, taskIdLine] = result.split('\n', 2);
  if (marker !== TASK_BACKGROUND_LAUNCH_MARKER) return undefined;
  if (!taskIdLine?.startsWith('task_id: ')) return undefined;
  const sessionId = taskIdLine.slice('task_id: '.length);
  const header = [
    marker,
    taskIdLine,
    `session_id: ${sessionId}`,
    'subagent_type: ',
  ].join('\n');
  if (!result.startsWith(header)) return undefined;
  const isLaunch = [
    taskBackgroundLaunchGuidance,
    legacyTaskBackgroundLaunchGuidance,
  ].some((guidance) => {
    const footer = `\n${guidance(sessionId).join('\n')}`;
    if (
      result.length < header.length + footer.length ||
      !result.endsWith(footer)
    ) {
      return false;
    }
    const fields = result.slice(header.length, -footer.length);
    const lineEnd = fields.indexOf('\n');
    return lineEnd === -1 || fields.startsWith('description: ', lineEnd + 1);
  });
  return isLaunch ? sessionId : undefined;
}

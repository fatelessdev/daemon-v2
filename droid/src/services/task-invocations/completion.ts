import {
  TOOL_EXECUTION_CANCELLED_BY_USER_RESULT_TEXT,
  TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT,
  TOOL_RESULT_CANCELLED_PREFIX,
  TOOL_RESULT_ERROR_PREFIX,
} from '@factory/common/sessionV2';
import {
  AgentTurnCompletionReason,
  AgentTurnStopReason,
} from '@factory/droid-sdk-core/protocol/droid';
import { assertNever } from '@factory/utils/errors';
import { TASK_BACKGROUND_LAUNCH_MARKER } from '@factory/utils/session';

import {
  TASK_COMPLETION_USER_STOP_NOTE,
  TASK_INVOCATION_BACKGROUND_COMPLETION_VERSION,
} from '@/services/task-invocations/constants';
import { TaskCompletionCategory } from '@/services/task-invocations/enums';
import { formatTaskElapsedLine } from '@/services/task-invocations/timeLimit';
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
    case AgentTurnCompletionReason.NoApproverAvailable:
      return 'No client was available to approve a permission or answer a question the child needed.';
    case AgentTurnCompletionReason.HostResourcesExhausted:
      return "The child's computer ran out of disk space, memory or another host resource.";
    case AgentTurnCompletionReason.Error:
    default:
      return 'The child turn failed unexpectedly.';
  }
}

/** Why a turn's process stopped it, as a clause for the parent's text. */
function describeAgentTurnStopReason(stopReason: AgentTurnStopReason): string {
  switch (stopReason) {
    case AgentTurnStopReason.Exit:
      return 'the child process shut down before the turn ended';
    default:
      return assertNever(stopReason);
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
 * What a Task's parent reads about the Script calls its subagent's turn-end
 * close stopped: how many. No tool of the parent takes a subagent's tool-use
 * id, and the subagent's own transcript names the runs. Each is a call the
 * close left cancelled.
 */
export function describeStoppedScriptCalls(
  stoppedScriptCalls: readonly string[]
): string {
  return stoppedScriptCalls.length === 1
    ? "The subagent ended its turn while one of its Script calls was still running: that call did not complete, its nested tool calls may have partially executed, and its result is not in the subagent's report."
    : `The subagent ended its turn while ${stoppedScriptCalls.length} of its Script calls were still running: those calls did not complete, their nested tool calls may have partially executed, and their results are not in the subagent's report.`;
}

/**
 * Build the LLM-only completion prompt injected into the already-loaded
 * parent session when one of its background Task subagents finishes. A stop
 * the user asked for, and then the Script calls the child's close stopped,
 * follow the closing line's opening sentence, which
 * {@link parseBackgroundTaskCompletionPrompt} reads up to.
 */
export function buildBackgroundTaskCompletionPrompt({
  invocation,
  reason,
  stopReason,
  stoppedScriptCalls,
  finalOutput,
  fusionContext = false,
}: {
  invocation: Pick<
    TaskInvocationState,
    'childSessionId' | 'subagentType' | 'description' | 'stoppedByUserAt'
  > &
    Partial<Pick<TaskInvocationState, 'createdAt'>>;
  reason: AgentTurnCompletionReason;
  /** Why the child's process stopped the turn, beside the reason it explains. */
  stopReason?: AgentTurnStopReason;
  stoppedScriptCalls?: readonly string[];
  finalOutput: string;
  /** Whether the parent is in a Fusion context, the only one with an elapsed line. */
  fusionContext?: boolean;
}): string {
  const status = getPromptStatus(reason);
  const category = getTaskCompletionCategoryFromReason(reason);
  const userStop =
    category === TaskCompletionCategory.Cancelled &&
    invocation.stoppedByUserAt !== undefined
      ? ` ${TASK_COMPLETION_USER_STOP_NOTE}`
      : '';
  const stoppedCalls = stoppedScriptCalls
    ? ` ${describeStoppedScriptCalls(stoppedScriptCalls)}`
    : '';
  const output = finalOutput || NO_OUTPUT_AVAILABLE;
  const lines = [
    `Background task ${status}.`,
    `task_id: ${invocation.childSessionId}`,
    `type: ${invocation.subagentType ?? DEFAULT_TASK_LABEL}`,
    // A stop reason rides on the reason line, whose text every parser of
    // this prompt, older builds included, accepts whole.
    `reason: ${reason}${
      stopReason
        ? ` (stop_reason: ${stopReason}, ${describeAgentTurnStopReason(stopReason)})`
        : ''
    }`,
  ];
  if (fusionContext && invocation.createdAt !== undefined) {
    lines.push(
      formatTaskElapsedLine({
        elapsedMs: Date.now() - invocation.createdAt,
        limitMinutes: undefined,
        stoppedAtLimit: false,
      })
    );
  }

  if (invocation.description) {
    lines.push(`description: ${invocation.description}`);
  }

  if (category === TaskCompletionCategory.Failed) {
    lines.push(`failure: ${describeAgentTurnCompletionReason(reason)}`);
  }
  lines.push(
    `${COMPLETION_OUTPUT_PREFIX}${output}`,
    '',
    `${COMPLETION_CLOSING_START}${invocation.description || invocation.subagentType || DEFAULT_TASK_LABEL}" (${invocation.childSessionId}) just ${status}.${userStop}${stoppedCalls} This is a new asynchronous completion event, not a repeat of the launch request. Do not repeat the earlier launch acknowledgement. Briefly report this task's terminal outcome or use its result for any necessary follow-up.`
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
  // Older prompts have no reason line, and older or other builds no elapsed line.
  const header =
    /^Background task (\w+)\.\ntask_id: (.+)\ntype: (.*)\n(?:reason: .*\n)?(?:elapsed: .*\n)?/.exec(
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

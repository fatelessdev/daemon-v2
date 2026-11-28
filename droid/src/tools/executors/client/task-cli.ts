import fs from 'fs';
import path from 'path';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  AgentTurnResultKind,
  SESSION_TAG_LOCAL_ONLY,
  SESSION_TAG_MISSION_V2_SUBAGENT,
  SESSION_TAG_REMOTE_DELEGATIONS,
  SESSION_TAG_SOFTWARE_FACTORY_CHAT,
  SESSION_TAG_SOFTWARE_FACTORY_SKILLS_REGENERATION,
  SESSION_TAG_SOFTWARE_FACTORY_SUBAGENT,
  SESSION_TAG_SOFTWARE_FACTORY_WORKER,
  SESSION_TAG_SOFTWARE_FACTORY_WORKSTREAM_CREATION,
  SESSION_TAG_SUBAGENT,
  ToolExecutionErrorType,
  type AgentTurnOutcomeEvent,
} from '@factory/common/session';
import {
  SubagentAutonomyLevel,
  type CustomDroid,
  type DroidModel,
} from '@factory/common/settings';
import { DroidSubMode } from '@factory/common/shared';
import { SessionNotFoundError } from '@factory/daemon-sdk/session';
import {
  HUMAN_INPUT_TOOL_IDS,
  taskCliTool,
} from '@factory/droid-core/tools/definitions';
import { MISSION_V2_LOCAL_TASK_GUIDANCE } from '@factory/droid-core/tools/definitions/cli/constants';
import {
  DraftToolFeedbackType,
  type ComplexityTier,
} from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import {
  AgentTurnCompletionReason,
  DroidWorkingState,
  SessionNotificationType,
  TaskInvocationStatus,
  type OutputFormat,
  type ToolStreamingUpdate,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  SESSION_TAG_TASK_SUBAGENT_PROCESS,
  type SessionLocation,
  type SessionSource,
  type SessionTag,
  type SystemPromptConfig,
} from '@factory/droid-sdk-core/protocol/session';
import {
  AutonomyLevel,
  DroidInteractionMode,
  type ToolExecutionMode,
} from '@factory/droid-sdk-core/protocol/shared';
import { logException, logInfo, logWarn, Metrics } from '@factory/logging';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import { getFlag } from '@factory/runtime/feature-flags';
import { clampAutonomyLevelToMax } from '@factory/utils/autonomy';
import { getDefaultComputerWorkingDirectory } from '@factory/utils/computers';
import { getFactoryDirName } from '@factory/utils/environment';
import {
  buildSubagentSessionTitle,
  isInMissionV2Session,
  TASK_INVOCATION_PROMPT_HEADING,
  TASK_PROMPT_BEGIN_MARKER,
  TASK_PROMPT_END_MARKER,
  TASK_RESULT_GUIDANCE,
  TASK_RESULT_SESSION_ID_PREFIX,
} from '@factory/utils/session';

import { listComputers } from '@/api/computer';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import { FILE_MOD_TOOL_IDS } from '@/hooks/segmentToolUsesByConcurrency';
import { getI18n } from '@/i18n';
import { getAllowedModelIds } from '@/models/availability';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import {
  HACKBOT_AIRGAP_PROFILE,
  isHackbotAirgapSession,
} from '@/sandbox/hackbotAirgap';
import { TOOL_EXECUTION_HEARTBEAT_INTERVAL_MS } from '@/services/constants';
import { ChildSessionInactivityError } from '@/services/daemon/errors';
import { getRemoteComputerDaemonService } from '@/services/daemon/RemoteComputerDaemonService';
import { SessionBackedChildRunner } from '@/services/daemon/SessionBackedChildRunner';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { READ_ONLY_SESSION_TAG } from '@/services/delegatedSession/constants';
import { hasReadOnlySessionTag } from '@/services/delegatedSession/detection';
import { DelegationCore } from '@/services/delegation/DelegationCore';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import {
  getBuiltInDroidConfigs,
  getBuiltInDroidConfig,
  builtInDroidConfigToCustomDroid,
  type BuiltInDroidConfig,
} from '@/services/droids/BuiltInDroidConfigs';
import { getDroidLoaderSingleton } from '@/services/droids/CustomDroidRegistry';
import { DroidValidator } from '@/services/droids/DroidValidator';
import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';
import { emitSubagentStopHook } from '@/services/hook-utils';
import {
  getDecompSessionTypeFromTags,
  isDroidAvailableInSession,
  isDelegatedTurnExitSession,
} from '@/services/mission/sessionTags';
import { getHackbotChildInheritance } from '@/services/mission-v2/profile';
import { schedulePromptCachePromotion } from '@/services/promptCachePromotion';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { getBackgroundTaskCompletionInjector } from '@/services/task-invocations/BackgroundTaskCompletionInjector';
import {
  buildTaskBackgroundLaunchResult,
  describeAgentTurnCompletionReason,
  getCompletionReasonFromFinalOutput,
} from '@/services/task-invocations/completion';
import { TASK_INVOCATION_BACKGROUND_COMPLETION_VERSION } from '@/services/task-invocations/constants';
import {
  NestedTaskScopeViolation,
  TaskInvocationRejectionReason,
  TaskOutcomeRecoveryPolicy,
} from '@/services/task-invocations/enums';
import {
  evaluateNestedTaskScopeViolation,
  getNestedTaskInvocationLimits,
} from '@/services/task-invocations/nestedTaskPolicy';
import { cancelActiveTaskDescendants } from '@/services/task-invocations/taskCancellation';
import { getTaskInvocationOutcomeService } from '@/services/task-invocations/TaskInvocationOutcomeService';
import {
  closeFailedTaskLaunchIfLatest,
  getTaskInvocationById,
  getTaskInvocationByChildSessionId,
  getTaskInvocation,
  isResumableTaskInvocationStatus,
  markTaskInvocationDaemonReaped,
  markTaskInvocationPromptAccepted,
  markTaskInvocationProcessObserved,
  reconcileTaskInvocationOutcome,
  updateTaskInvocationResultById,
  reserveTaskInvocation,
  upsertTaskInvocation,
} from '@/services/task-invocations/taskInvocationStore';
import type {
  CliClientToolDependencies,
  CliClientSpecificToolDependencies,
} from '@/tools/types';
import { applyComplexityReasoningCeiling } from '@/utils/modelUtils';
import {
  forgetSessionBackedTaskTimes,
  rememberSessionBackedTaskStartTime,
} from '@/utils/sessionBackedTaskState';
import {
  hasSessionMessageInState,
  readSessionFinalTextFromState,
} from '@/utils/sessionStateProgress';
import { generateUUID } from '@/utils/uuid';

import type { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';

const MISSION_V2_REMOTE_TASK_USER_ERROR =
  'Workstreams run Task subagents on this computer only';

interface TaskToolParams {
  subagent_type: string;
  description?: string;
  prompt: string;
  image_paths?: string[];
  complexity?: ComplexityTier;
  resume?: string;
  machine_name?: string;
  /** Internal program-only contract produced from a REPL-authored Zod schema. */
  outputFormat?: OutputFormat;
}

/**
 * Every foreground/background branch derives from this single predicate. A
 * Script decides the mode from how its program used the call. A direct call
 * runs in the background, except in a delegated session (mission worker /
 * subagent exec), which stays foreground: its host process exits as soon as
 * the turn completes (`shouldExitAfterDelegatedTurn`), so a background
 * grandchild would be reaped with the exiting host and its promised
 * completion report could never be delivered. Only a direct call reads the
 * ambient session tags, and it runs inside the session that owns them.
 */
function shouldRunInBackground(
  dependencies: CliClientToolDependencies
): boolean {
  return (
    dependencies.runTaskInBackground ??
    !isDelegatedTurnExitSession(getSessionService().getCurrentSessionTags())
  );
}

/**
 * This tool call's own child while it is still in flight (Pending/Running)
 * with the same input. A replay of the call, e.g. after an inactivity
 * force-kill or a daemon respawn, re-attaches to it instead of starting
 * another child. Terminal invocations (Completed/Failed/Cancelled) are never
 * re-attached: a completed result is already delivered, and a failed or
 * user-cancelled subagent must not be silently restarted. Shares the status
 * predicate with completion injection.
 */
function findReattachableInvocation({
  parentSessionId,
  toolCallId,
  parameters,
  runInBackground,
}: {
  parentSessionId: string;
  toolCallId: string;
  parameters: TaskToolParams;
  runInBackground: boolean;
}): ReturnType<typeof getTaskInvocation> {
  const stored = getTaskInvocation({
    parentSessionId,
    parentToolUseId: toolCallId,
  });
  return stored?.subagentType === parameters.subagent_type &&
    stored.description === parameters.description &&
    stored.runInBackground === runInBackground &&
    (!parameters.resume || stored.childSessionId === parameters.resume) &&
    isResumableTaskInvocationStatus(stored.status)
    ? stored
    : undefined;
}

/**
 * The delegation client and persisted machine identity for a remote child.
 */
interface RemoteChildTarget {
  delegation: DelegationCore;
  machineId: string;
}

/**
 * A resolved remote execution target for a new subagent: the child target
 * plus the identity/cwd needed to build the remote session.
 */
interface RemoteExecutionTarget extends RemoteChildTarget {
  machineName: string;
  cwd: string;
}

// Returned to the parent agent when a subagent finishes successfully but
// produces no textual output. Handing back an empty string can cause the
// parent model to spiral on zero information, so always surface something
// that points at the full transcript for follow-up.
function foregroundEmptyResultFallback(sessionId: string): string {
  return (
    'The subagent session completed but did not return any output. ' +
    `To investigate, inspect the session transcript file ${sessionId}.jsonl ` +
    `under ${getFactoryDirName()}/sessions.`
  );
}

type ImagePathResolutionResult =
  | { imagePaths?: string[] }
  | { llmError: string; userError: string };

type SubagentDefinition =
  | { type: 'built_in'; config: BuiltInDroidConfig }
  | { type: 'custom'; droid: CustomDroid };

interface SubagentModelSelection {
  modelId?: string;
  reasoningEffort?: ReasoningEffort;
  complexity?: ComplexityTier;
}

interface StreamJsonRpcTaskConfig {
  sessionId: string;
  prompt: string;
  /** Absent when resuming: the persisted session settings already carry it. */
  systemPrompt?: SystemPromptConfig;
  modelId?: string;
  reasoningEffort?: ReasoningEffort;
  enabledToolIds?: string[];
  disabledToolIds?: string[];
  /**
   * Restrictive allowlist inherited from the parent session. A subagent must
   * never exceed the parent's tool ceiling, so the parent's restrictToolIds are
   * propagated to the child (pure intersection with the child's own scoping).
   */
  restrictToolIds?: string[];
  /**
   * The parent's explicit tool execution mode, forwarded so a new child
   * follows the same deliberate choice instead of resolving one from its own
   * model. Absent when the parent's mode is model-resolved, and never set for
   * a resumed child, whose saved settings already pin its mode.
   */
  toolExecutionMode?: ToolExecutionMode;
  tags: SessionTag[];
  title?: string;
  parentIsInSpecMode: boolean;
  parentAutonomyLevel: AutonomyLevel;
  isResume: boolean;
  cwd: string;
  machineId?: string;
  subagentSource: 'built_in' | 'custom';
  /** Tier that shaped the child's model and reasoning; built-ins only. */
  complexity?: ComplexityTier;
  imagePaths: string[] | undefined;
  sessionSource?: SessionSource;
  sessionLocation?: SessionLocation;
  structuredOutputFormat?: OutputFormat;
}

// Fallback activity-silence watchdog for foreground subagents. Used only when
// no configured subagent inactivity timeout is available.
const FOREGROUND_SUBAGENT_INACTIVITY_TIMEOUT_MS = 15 * 60 * 1000;
const SUBAGENT_DISABLED_TOOL_IDS = [...HUMAN_INPUT_TOOL_IDS];
const SUBAGENT_STOPPED_BY_USER_RESULT =
  'The subagent was stopped by the user before it finished.';

const SUBAGENT_SESSION_CONTRACT = `Subagent contract:
- Treat parent-supplied context as authoritative; do not repeat completed exploration without a reason.
- Re-read a file when the parent asks for a fresh read, when its contents may have changed, or to validate a result; always read a file fresh before editing it.
- Complete only the assigned work, then stop. Do not pursue tangents.
- If blocked or uncertain, report the concrete gap instead of guessing or expanding scope.
- Return exactly what the caller requested, in the requested format.
- Use absolute paths when reporting paths.
- Make the final response self-sufficient: include the exact code, rules, values, findings, actions, outcomes, paths written, and required follow-ups the caller requested.
- Return findings directly; do not create standalone report, summary, findings, or analysis markdown files unless explicitly requested.
- Avoid emojis.
- Never run destructive rm -rf commands except against paths wholly under /tmp.`;

const INITIAL_IMAGE_GUIDANCE =
  "The parent's image(s) are already attached inline in this message and are visible to you now. Do NOT use Read to load the same image again and waste context. The local path(s) below are provided only for reference in case they are needed for your work.";

const RESUME_IMAGE_GUIDANCE =
  "The parent's image(s) are already attached inline in this message and are visible to you now. Do NOT use Read (or any tool) to open these paths just to view the image - that would load the same image again and waste context. The local path(s) below are provided only for reference (e.g. to cite the file or to re-read at higher fidelity if the inline image is genuinely insufficient):";

function buildSubagentSystemPrompt(
  droidSystemPrompt: string,
  parentIsInSpecMode: boolean,
  remote?: { machineName: string; cwd: string }
): string {
  // Kept free of per-machine/session details so it stays byte-identical and
  // cache-shareable; env comes from the child's own formatSystemReminder.
  return [
    droidSystemPrompt.trim(),
    '',
    SUBAGENT_SESSION_CONTRACT,
    ...(parentIsInSpecMode
      ? [
          '',
          'The parent is in Spec Mode. Use only read-only operations and low-risk shell commands. Do not edit or create files or spawn subagents; return analysis and concrete findings.',
        ]
      : []),
    ...(remote
      ? [
          '',
          `Remote execution: computer=${remote.machineName}; cwd=${remote.cwd}.`,
        ]
      : []),
  ].join('\n');
}

function buildForwardedImageSection(
  imagePaths: string[] | undefined,
  mode: 'initial' | 'resume'
): string[] {
  if (!imagePaths?.length) {
    return [];
  }

  return [
    '',
    '## Forwarded image attachments',
    mode === 'resume' ? RESUME_IMAGE_GUIDANCE : INITIAL_IMAGE_GUIDANCE,
    ...imagePaths.map((imagePath, index) => `${index + 1}. ${imagePath}`),
  ];
}

function buildTaskInvocationPrompt({
  subagentType,
  complexity,
  description,
  imagePaths,
  prompt,
  parentIsInSpecMode,
}: {
  subagentType: string;
  complexity?: ComplexityTier;
  description?: string;
  imagePaths?: string[];
  prompt: string;
  parentIsInSpecMode: boolean;
}): string {
  return [
    TASK_INVOCATION_PROMPT_HEADING,
    '',
    `Subagent type: ${subagentType}`,
    ...(complexity ? [`Task complexity: ${complexity}`] : []),
    ...(description ? [`Task description: ${description}`] : []),
    '',
    '## Context',
    'Use supplied context as authoritative. Do not repeat completed work.',
    'Stay within this assignment; if blocked, report the gap.',
    ...(parentIsInSpecMode
      ? [
          'The parent is in Spec Mode: remain read-only and do not spawn subagents.',
        ]
      : []),
    ...buildForwardedImageSection(imagePaths, 'initial'),
    '',
    '## Task',
    TASK_PROMPT_BEGIN_MARKER,
    prompt,
    TASK_PROMPT_END_MARKER,
  ].join('\n');
}

/**
 * A subagent of a delegated run stays delegated: inherit the parent's
 * `remote-delegations` tag so tag-gated tools (AskUser, ExitSpecMode) stay
 * disabled for the whole delegation tree. A subagent of a local-only session
 * stays local-only, so delegated work is not synced either. Software Factory
 * tasks receive skill context, not the parent's creation role, worker
 * identity, or metadata. A subagent anywhere under a Missions v2 session is
 * marked as such, so its own Task calls stay on this computer too, without
 * the parent's mission role. Other session tags do not propagate.
 */
function withInheritedSubagentTags(
  tags: SessionTag[],
  parentTags: readonly SessionTag[] | undefined
): SessionTag[] {
  const delegationTag = parentTags?.find(
    (tag) => tag.name === SESSION_TAG_REMOTE_DELEGATIONS
  );
  const isLocalOnly = parentTags?.some(
    (tag) => tag.name === SESSION_TAG_LOCAL_ONLY
  );
  const isSoftwareFactoryTask = parentTags?.some(
    (tag) =>
      tag.name === SESSION_TAG_SOFTWARE_FACTORY_WORKSTREAM_CREATION ||
      tag.name === SESSION_TAG_SOFTWARE_FACTORY_CHAT ||
      tag.name === SESSION_TAG_SOFTWARE_FACTORY_WORKER ||
      tag.name === SESSION_TAG_SOFTWARE_FACTORY_SKILLS_REGENERATION ||
      tag.name === SESSION_TAG_SOFTWARE_FACTORY_SUBAGENT
  );
  return [
    ...tags,
    ...(delegationTag ? [delegationTag] : []),
    ...(isLocalOnly ? [{ name: SESSION_TAG_LOCAL_ONLY }] : []),
    ...(isSoftwareFactoryTask
      ? [{ name: SESSION_TAG_SOFTWARE_FACTORY_SUBAGENT }]
      : []),
    ...(isInMissionV2Session(parentTags)
      ? [{ name: SESSION_TAG_MISSION_V2_SUBAGENT }]
      : []),
  ];
}

function withSubagentCallingMetadata({
  tags,
  callingSessionId,
  callingToolUseId,
}: {
  tags: SessionTag[];
  callingSessionId: string;
  callingToolUseId: string;
}): SessionTag[] {
  let foundSubagentTag = false;
  const nextTags = tags.map((tag) => {
    if (tag.name !== SESSION_TAG_SUBAGENT) {
      return tag;
    }

    foundSubagentTag = true;
    return {
      ...tag,
      metadata: {
        ...(tag.metadata ?? {}),
        callingSessionId,
        callingToolUseId,
      },
    };
  });

  if (foundSubagentTag) {
    return nextTags;
  }

  return [
    ...nextTags,
    {
      name: SESSION_TAG_SUBAGENT,
      metadata: { callingSessionId, callingToolUseId },
    },
  ];
}

/**
 * Whether a renderless root answers its subagents' permission prompts itself
 * rather than leaving them unanswered. A one-shot stream-jsonrpc `droid exec`
 * subscribes to its children's prompts and approves them when the run opted
 * out of confirmations, so those children must forward instead of pre-
 * rejecting. Confirmations still apply otherwise, and a plain renderless root
 * has no relay at all, so both keep the subagent's local auto-reject.
 */
function subagentPermissionPromptsAreResolvedByRoot(): boolean {
  return (
    getDroidRuntimeService().getDroidSubMode() === DroidSubMode.JsonRpc &&
    getExecRuntimeConfig().getSkipAllConfirmations()
  );
}

/**
 * Extra time an ordinary foreground Task may spend reading the child's own
 * durable report after its live text failed to arrive. It bounds only the
 * recovery read, never the child's execution, and it is spent before the
 * child is closed so the answer still reaches this call.
 */
const FOREGROUND_DURABLE_RECOVERY_BUDGET_MS = 2000;

/**
 * E2E-only knob that reproduces the failure this feature exists for: a
 * foreground child whose live final text never reaches the parent, while the
 * child's own transcript and turn receipt are written normally. Without it,
 * the durable fallback can only be exercised against a pre-written fixture,
 * never at the real instant a foreground turn ends.
 *
 * The value is a marker string, and the drop happens only when the child's
 * live text contains that exact marker, so one test can target one child
 * without touching any other Task in the same process. Unset — every normal
 * build, session, and test — the live text is returned untouched and the fast
 * path performs no durable read.
 */
const E2E_DROP_FOREGROUND_LIVE_TEXT_ENV =
  'FACTORY_E2E_DROP_FOREGROUND_LIVE_TEXT';

function shouldDropForegroundLiveTextForE2E(liveFinalText: string): boolean {
  const marker = process.env[E2E_DROP_FOREGROUND_LIVE_TEXT_ENV];
  if (!marker) {
    return false;
  }
  return liveFinalText.includes(marker);
}

/**
 * Whether a recovered report could still change this turn's answer.
 *
 * Only the terminations that `resolveForegroundSubagentOutcome` can answer
 * with text qualify. A cancellation, a rejected permission, an explicit error,
 * and the model and structured-output failures below throw regardless of any
 * text, so reading durable evidence for them would cost I/O and could not
 * change the result — and must not, because recovered text may never
 * overwrite an explicit failure or cancellation.
 */
function foregroundRecoveryCanChangeOutcome(
  reason: AgentTurnCompletionReason | undefined
): boolean {
  switch (reason) {
    case AgentTurnCompletionReason.Cancelled:
    case AgentTurnCompletionReason.PermissionRejected:
    case AgentTurnCompletionReason.Error:
    case AgentTurnCompletionReason.StructuredOutputMissing:
    case AgentTurnCompletionReason.StructuredOutputInvalid:
    case AgentTurnCompletionReason.StructuredOutputSchemaInvalid:
    case AgentTurnCompletionReason.ModelUsageExhausted:
    case AgentTurnCompletionReason.ModelAuthenticationFailed:
    case AgentTurnCompletionReason.ModelRequestRejected:
    case AgentTurnCompletionReason.ModelProviderUnreachable:
    case AgentTurnCompletionReason.ModelProviderUnavailable:
    case AgentTurnCompletionReason.ModelRateLimited:
    case AgentTurnCompletionReason.PromptRejected:
    case AgentTurnCompletionReason.CompletionPersistenceFailed:
      return false;
    default:
      return true;
  }
}

/**
 * Decide the final result of a foreground subagent turn once its terminal
 * signal and final text are both known.
 *
 * Returns recovered output (guaranteed non-empty) for successful and
 * output-bearing terminations, or throws the appropriate terminal error.
 * `ProcessExit` prefers any recovered output over failing, so a child that
 * finished before its process exited is not reported as an abort. An explicit
 * `Error` always fails: the child's last text predates the failure (it may
 * be a report whose Script runs were then stopped as lost), so returning it
 * would pass the failure off to the parent as a result.
 *
 * `keepParentOnCancel` turns a child stopped on its own (from the Droids
 * view) into a result for the parent instead of an abort of the parent's
 * turn. Callers pass false when the parent itself was interrupted.
 */
function resolveForegroundSubagentOutcome({
  reason,
  finalText,
  sessionId,
  notificationType,
  diagnosticErrorType,
  keepParentOnCancel = false,
}: {
  reason: AgentTurnCompletionReason | undefined;
  finalText: string;
  sessionId: string;
  notificationType?: SessionNotificationType;
  diagnosticErrorType?: string;
  keepParentOnCancel?: boolean;
}): string {
  const trimmed = finalText.trim();
  const isErrorMarker =
    trimmed.length > 0 &&
    getCompletionReasonFromFinalOutput(trimmed) ===
      AgentTurnCompletionReason.Error;
  const diagnosticSuffix = diagnosticErrorType
    ? ` (${diagnosticErrorType})`
    : '';
  switch (reason) {
    case AgentTurnCompletionReason.Cancelled:
      if (!keepParentOnCancel) {
        throw new ToolAbortError();
      }
      return trimmed && !isErrorMarker
        ? `${SUBAGENT_STOPPED_BY_USER_RESULT}\n\nPartial output:\n${finalText}`
        : SUBAGENT_STOPPED_BY_USER_RESULT;
    case AgentTurnCompletionReason.PermissionRejected:
      throw new MetaError(
        'Subagent session ended early: required tool permission was rejected',
        {
          sessionId,
          ...(notificationType ? { notificationType } : {}),
          reason,
        }
      );
    case AgentTurnCompletionReason.ProcessExit:
      if (trimmed && !isErrorMarker) {
        return finalText;
      }
      throw new MetaError(
        'Subagent process exited before producing any output',
        {
          sessionId,
          ...(notificationType ? { notificationType } : {}),
          reason,
        }
      );
    case AgentTurnCompletionReason.Error:
      throw new MetaError(
        `Subagent session reported an error${diagnosticSuffix}`,
        {
          sessionId,
          ...(notificationType ? { notificationType } : {}),
          reason,
          ...(diagnosticErrorType ? { diagnosticErrorType } : {}),
        }
      );
    case AgentTurnCompletionReason.StructuredOutputMissing:
    case AgentTurnCompletionReason.StructuredOutputInvalid:
    case AgentTurnCompletionReason.StructuredOutputSchemaInvalid:
    case AgentTurnCompletionReason.ModelUsageExhausted:
    case AgentTurnCompletionReason.ModelAuthenticationFailed:
    case AgentTurnCompletionReason.ModelRequestRejected:
    case AgentTurnCompletionReason.ModelProviderUnreachable:
    case AgentTurnCompletionReason.ModelProviderUnavailable:
    case AgentTurnCompletionReason.ModelRateLimited:
    case AgentTurnCompletionReason.PromptRejected:
    case AgentTurnCompletionReason.CompletionPersistenceFailed:
      throw new MetaError(describeAgentTurnCompletionReason(reason), {
        sessionId,
        ...(notificationType ? { notificationType } : {}),
        reason,
        ...(diagnosticErrorType ? { diagnosticErrorType } : {}),
      });
    default:
      if (isErrorMarker) {
        throw new MetaError('Subagent session reported an error', {
          sessionId,
          ...(notificationType ? { notificationType } : {}),
          ...(diagnosticErrorType ? { diagnosticErrorType } : {}),
        });
      }
      return trimmed ? finalText : foregroundEmptyResultFallback(sessionId);
  }
}

type TaskCliResult = string | Record<string, unknown> | ToolStreamingUpdate;

export class TaskCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  TaskCliResult,
  ToolStreamingUpdate,
  TaskToolParams
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: TaskToolParams
  ): AsyncGenerator<DraftToolFeedback<TaskCliResult, ToolStreamingUpdate>> {
    const { prompt, subagent_type: subagentType } = parameters;

    if (!subagentType) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: 'subagent_type is required and must be a string',
        userError: 'Invalid subagent type provided',
      };
      return;
    }
    if (!prompt) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: 'prompt is required and must be a string',
        userError: 'Invalid prompt provided',
      };
      return;
    }

    try {
      if (dependencies.abortSignal?.aborted) {
        throw new ToolAbortError();
      }

      // Reject over-depth calls before image filesystem stats. Applies to
      // resume calls too, so a stale or direct nested invocation cannot bypass
      // the depth-one rollout policy.
      const scopeCheckSessionId =
        dependencies.sessionId ?? getSessionService().getCurrentSessionId();
      if (scopeCheckSessionId) {
        const scopeViolation = evaluateNestedTaskScopeViolation({
          parentSessionId: scopeCheckSessionId,
        });
        if (scopeViolation) {
          const { llmError, userError } =
            TaskCliExecutor.describeNestedScopeViolation(scopeViolation);
          yield {
            type: DraftToolFeedbackType.Result,
            isError: true,
            errorType: ToolExecutionErrorType.InvalidParameterLLMError,
            llmError,
            userError,
          };
          return;
        }
      }

      const resolvedParameters: TaskToolParams = { ...parameters };
      const imagePathResult = TaskCliExecutor.resolveImagePaths(
        resolvedParameters.image_paths
      );
      if ('llmError' in imagePathResult) {
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.InvalidParameterLLMError,
          llmError: imagePathResult.llmError,
          userError: imagePathResult.userError,
        };
        return;
      }
      resolvedParameters.image_paths = imagePathResult.imagePaths;

      const callerTags =
        dependencies.sessionExecutionContext?.sessionTags ??
        getSessionService().getCurrentSessionTags();
      // A replayed call re-attaches to the remote child it already started,
      // which a CLI from before the mission rule may have launched.
      const refusesRemoteTask =
        isInMissionV2Session(callerTags) &&
        !(
          scopeCheckSessionId &&
          dependencies.toolCallId &&
          findReattachableInvocation({
            parentSessionId: scopeCheckSessionId,
            toolCallId: dependencies.toolCallId,
            parameters: resolvedParameters,
            runInBackground: shouldRunInBackground(dependencies),
          })?.machineId
        );
      if (
        resolvedParameters.resume &&
        refusesRemoteTask &&
        (getTaskInvocationByChildSessionId(resolvedParameters.resume)
          ?.machineId ??
          getTuiDaemonAdapter().findRemoteMachineId(resolvedParameters.resume))
      ) {
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.InvalidParameterLLMError,
          llmError: `Task ${resolvedParameters.resume} runs on another computer, so it cannot be resumed here. ${MISSION_V2_LOCAL_TASK_GUIDANCE}.`,
          userError: MISSION_V2_REMOTE_TASK_USER_ERROR,
        };
        return;
      }

      // Resolve the remote target before building the config so the remote
      // cwd flows into both the session settings and the system prompt.
      // Resume ignores machine_name: the session already lives on whichever
      // machine it was created on (recovered from the invocation store).
      let remoteTarget: RemoteExecutionTarget | undefined;
      if (resolvedParameters.machine_name && !resolvedParameters.resume) {
        const remoteResult = await TaskCliExecutor.resolveRemoteExecutionTarget(
          resolvedParameters.machine_name,
          refusesRemoteTask
        );
        if ('llmError' in remoteResult) {
          yield {
            type: DraftToolFeedbackType.Result,
            isError: true,
            errorType: ToolExecutionErrorType.InvalidParameterLLMError,
            llmError: remoteResult.llmError,
            userError: remoteResult.userError,
          };
          return;
        }
        remoteTarget = remoteResult;
      }

      const streamConfig = await TaskCliExecutor.buildStreamJsonRpcTaskConfig(
        resolvedParameters,
        dependencies,
        remoteTarget
      );
      if (!streamConfig) {
        const availableSubagents =
          await TaskCliExecutor.listAvailableSubagents();
        const availableNames = availableSubagents.length
          ? availableSubagents.join(', ')
          : 'none';
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.ToolInternalError,
          llmError: `Droid configuration not found for subagent: ${subagentType}. Available subagents: ${availableNames}`,
          userError: `Droid "${subagentType}" not found. Available subagents: ${availableNames}.`,
        };
        return;
      }

      Metrics.addToCounter(Metric.CUSTOM_DROID_INVOKED_COUNT, 1, {
        source: streamConfig.subagentSource,
        complexityTier:
          streamConfig.subagentSource === 'built_in'
            ? (resolvedParameters.complexity ?? 'default')
            : 'default',
      });

      yield* this.runViaStreamJsonRpc({
        config: streamConfig,
        parameters: resolvedParameters,
        dependencies,
        remoteTarget,
      });
    } catch (error) {
      if (error instanceof ToolAbortError) {
        throw error;
      }
      yield* TaskCliExecutor.failureFeedback(error);
    }
  }

  /**
   * The feedback a failed call hands its caller. A capacity or lineage
   * rejection is expected control flow (the model exceeded a bound), so it
   * gets the localized user message and the model-facing guidance without
   * being logged as an exception; every other failure is logged.
   */
  private static *failureFeedback(
    error: unknown
  ): Generator<DraftToolFeedback<TaskCliResult, ToolStreamingUpdate>> {
    const capacityRejection = TaskCliExecutor.describeCapacityRejection(error);
    if (capacityRejection) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: capacityRejection.llmError,
        userError: capacityRejection.userError,
      };
      return;
    }

    const errorObject =
      error instanceof Error ? error : new Error(String(error));
    const errorMessage = errorObject.message || 'Unknown error';

    logException(errorObject, '[Tool] Task tool execution failed');

    yield {
      type: DraftToolFeedbackType.Result,
      isError: true,
      errorType: ToolExecutionErrorType.ToolInternalError,
      llmError: `Error running task subagent: ${errorMessage}`,
      userError: `Failed to run task: ${errorMessage}`,
    };
  }

  /**
   * Model-facing guidance for a stale/direct over-depth call. Normal catalog
   * generation hides Task at the ceiling; this guard remains defense in depth
   * and uses the generic unavailable copy instead of exposing a normal-path
   * depth error.
   */
  private static describeNestedScopeViolation(
    violation: NestedTaskScopeViolation
  ): { llmError: string; userError: string } {
    const t = getI18n().t;
    switch (violation) {
      case NestedTaskScopeViolation.OverDepth:
      default:
        return {
          llmError:
            'Nested Task delegation has reached its maximum depth. Complete this work in the current subagent instead of delegating further.',
          userError: t('common:taskDelegation.unavailable'),
        };
    }
  }

  /**
   * Map a Task capacity/lineage `MetaError` to model-facing guidance plus a
   * localized user message, or undefined when the error is unrelated. Keeps the
   * fixed reason code and numeric limit for control flow while rendering a
   * translated, content-free message.
   */
  private static describeCapacityRejection(
    error: unknown
  ): { llmError: string; userError: string } | undefined {
    if (!(error instanceof MetaError)) {
      return undefined;
    }
    const reason = error.metadata?.reason;
    const limit =
      typeof error.metadata?.limit === 'number'
        ? error.metadata.limit
        : undefined;
    const t = getI18n().t;
    switch (reason) {
      case TaskInvocationRejectionReason.DepthLimit:
        return {
          llmError: error.message,
          userError: t('common:taskDelegation.depthLimit', { limit }),
        };
      case TaskInvocationRejectionReason.ConcurrencyLimit:
        return {
          llmError: error.message,
          userError: t('common:taskDelegation.concurrencyLimit', { limit }),
        };
      case TaskInvocationRejectionReason.LineageTooDeep:
      case TaskInvocationRejectionReason.LineageCycle:
        return {
          llmError: error.message,
          userError: t('common:taskDelegation.unavailable'),
        };
      default:
        return undefined;
    }
  }

  private async *runViaStreamJsonRpc({
    config,
    parameters,
    dependencies,
    remoteTarget,
  }: {
    config: StreamJsonRpcTaskConfig;
    parameters: TaskToolParams;
    dependencies: CliClientToolDependencies;
    remoteTarget?: RemoteExecutionTarget;
  }): AsyncGenerator<DraftToolFeedback<TaskCliResult, ToolStreamingUpdate>> {
    const adapter = new DelegationCore();
    const completionInjector = getBackgroundTaskCompletionInjector();
    const parentSessionId =
      dependencies.sessionId ?? getSessionService().getCurrentSessionId();
    const toolCallId = dependencies.toolCallId;

    if (!parentSessionId || !toolCallId) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ToolInternalError,
        llmError: 'No active session found for Task execution',
        userError: 'No active session to launch Task from',
      };
      return;
    }

    const sessionService = getSessionService();
    const parentHookContext = {
      sessionId: parentSessionId,
      transcriptPath:
        dependencies.sessionExecutionContext?.transcriptPath ??
        sessionService.getSessionTranscriptPath(parentSessionId) ??
        '',
      cwd: dependencies.workingDirectoryFullPath ?? getAgentWorkingDirectory(),
      autonomyMode:
        dependencies.sessionExecutionContext?.autonomyMode ??
        sessionService.getCurrentAutonomyMode(),
      toolCallId,
      taskName: parameters.description?.trim() || parameters.subagent_type,
    };
    const effectiveConfig = config;
    const runInBackground = shouldRunInBackground(dependencies);
    const resumedInvocation = config.isResume
      ? getTaskInvocationByChildSessionId(config.sessionId)
      : undefined;
    const inFlightResumedInvocation =
      resumedInvocation?.parentSessionId === parentSessionId &&
      isResumableTaskInvocationStatus(resumedInvocation.status) &&
      resumedInvocation.completionReason === undefined &&
      !completionInjector.isTerminalDeliveryPending(
        resumedInvocation.taskInvocationId
      )
        ? resumedInvocation
        : undefined;
    const existingInvocation = findReattachableInvocation({
      parentSessionId,
      toolCallId,
      parameters,
      runInBackground,
    });
    const childSessionId =
      existingInvocation?.childSessionId ?? effectiveConfig.sessionId;
    const promptMessageId =
      existingInvocation?.promptMessageId ??
      inFlightResumedInvocation?.promptMessageId ??
      generateUUID();
    // The child echoes this id on whatever answers the prompt (its recorded
    // message, a refusal notice, a discard), which is how the completion
    // injector tells the prompt's fate from another prompt's with the same
    // text. A retry sends the same message id under a fresh request id.
    const promptRequestId = generateUUID();

    // A session lives on whichever machine it was created on, so resume and
    // re-attach recover the machine from the persisted invocation instead of
    // trusting the current machine_name argument.
    const isReattach =
      effectiveConfig.isResume || existingInvocation !== undefined;
    const storedMachineId = effectiveConfig.isResume
      ? getTaskInvocationByChildSessionId(childSessionId)?.machineId
      : existingInvocation?.machineId;
    let remote: RemoteChildTarget | undefined;
    if (isReattach) {
      remote = storedMachineId
        ? storedMachineId === remoteTarget?.machineId
          ? remoteTarget
          : {
              delegation: new DelegationCore(storedMachineId),
              machineId: storedMachineId,
            }
        : undefined;
    } else {
      remote = remoteTarget;
    }
    const machineId = isReattach ? storedMachineId : remoteTarget?.machineId;

    const childAdapter = remote?.delegation ?? adapter;

    // A subagent auto-rejects permission prompts (instead of forwarding them)
    // when the parent itself auto-rejects, the parent is an ACP session (no
    // permission surface for delegated subagents), or it runs under a
    // renderless `droid exec` root (no client to forward to). The last case is
    // needed because a human top-level `droid exec` is no longer flagged itself,
    // so its in-process subagents can't inherit "no approver" via the flag.
    const subagentAutoRejectPermissionRequests =
      (dependencies.sessionExecutionContext?.autoRejectPermissionRequests ??
        getSessionService().autoRejectPermissionRequests()) ||
      getSessionService().isAcpSession() ||
      (getDroidRuntimeService().isNonInteractiveCLIMode() &&
        !subagentPermissionPromptsAreResolvedByRoot());
    const disableBuiltinSkills =
      dependencies.sessionExecutionContext?.disableBuiltinSkills ??
      (getSessionService().areBuiltinSkillsDisabled() ? true : undefined);

    let invocation = existingInvocation;
    if (!invocation) {
      if (dependencies.abortSignal?.aborted) {
        throw new ToolAbortError();
      }
      const nextInvocation = {
        parentSessionId,
        parentToolUseId: toolCallId,
        childSessionId,
        runInBackground,
        status:
          inFlightResumedInvocation?.status ?? TaskInvocationStatus.Pending,
        subagentType: parameters.subagent_type,
        description: parameters.description,
        cwd: effectiveConfig.cwd,
        parentTranscriptPath: parentHookContext.transcriptPath,
        parentCwd: parentHookContext.cwd,
        parentAutonomyMode: parentHookContext.autonomyMode,
        ...(machineId && { machineId }),
        promptMessageId,
        ...(inFlightResumedInvocation?.daemonReapedAt !== undefined && {
          daemonReapedAt: inFlightResumedInvocation.daemonReapedAt,
        }),
        completionEvidenceVersion: runInBackground
          ? TASK_INVOCATION_BACKGROUND_COMPLETION_VERSION
          : 1,
      };
      if (getFlag(FactoryFeatureFlags.NestedTaskDelegation)) {
        invocation = await reserveTaskInvocation(
          nextInvocation,
          getNestedTaskInvocationLimits()
        );
      } else {
        invocation = await upsertTaskInvocation(nextInvocation);
      }
    } else if (!invocation.promptMessageId) {
      const {
        updatedAt: _updatedAt,
        status,
        completionReason,
        ...existingInput
      } = invocation;
      invocation = await upsertTaskInvocation({
        ...existingInput,
        status,
        ...(completionReason && {
          completionReason,
        }),
        promptMessageId,
      });
    }
    if (dependencies.abortSignal?.aborted) {
      await reconcileTaskInvocationOutcome({
        taskInvocationId: invocation.taskInvocationId,
        completionReason: AgentTurnCompletionReason.Cancelled,
      });
      throw new ToolAbortError();
    }

    // A remote load records the session's ownership under the remote machine
    // id in the shared state manager (the controller marks it), which routes
    // subsequent session-id-only calls back to that computer.
    const loadChild = () =>
      childAdapter.loadSession({
        sessionId: childSessionId,
        autoRejectPermissionRequests: subagentAutoRejectPermissionRequests,
        ...(effectiveConfig.structuredOutputFormat !== undefined && {
          structuredOutputFormat: effectiveConfig.structuredOutputFormat,
        }),
        ...(disableBuiltinSkills !== undefined && {
          disableBuiltinSkills,
        }),
        ...(remote && { sessionOriginHint: undefined }),
        sessionSource: effectiveConfig.sessionSource,
        sessionLocation: effectiveConfig.sessionLocation,
        ...(remote && { taskSubagentProcess: true }),
      });
    const initializeChild = () => {
      // A remote child session lives on the target computer, where the
      // spawning parent session does not exist. Initialize it as a standalone
      // session on that machine: no subagent tag (which would filter it out of
      // that machine's session list and switch its runtime into delegated
      // mode) and no calling-session metadata, which the remote daemon would
      // otherwise persist as a link to a session it cannot resolve. Policy
      // tags and skill-only Software Factory context still travel with it.
      const initParams = {
        sessionId: childSessionId,
        cwd: effectiveConfig.cwd,
        modelId: effectiveConfig.modelId,
        reasoningEffort: effectiveConfig.reasoningEffort,
        systemPrompt: effectiveConfig.systemPrompt,
        interactionMode: effectiveConfig.parentIsInSpecMode
          ? DroidInteractionMode.Spec
          : DroidInteractionMode.Auto,
        autonomyLevel: effectiveConfig.parentAutonomyLevel,
        enabledToolIds: effectiveConfig.parentIsInSpecMode
          ? undefined
          : effectiveConfig.enabledToolIds,
        disabledToolIds: remote
          ? [
              ...new Set([
                ...(effectiveConfig.disabledToolIds ?? []),
                taskCliTool.id,
              ]),
            ]
          : effectiveConfig.disabledToolIds,
        restrictToolIds: effectiveConfig.restrictToolIds,
        ...(effectiveConfig.toolExecutionMode !== undefined && {
          toolExecutionMode: effectiveConfig.toolExecutionMode,
        }),
        tags: remote
          ? [
              { name: SESSION_TAG_TASK_SUBAGENT_PROCESS },
              ...(hasReadOnlySessionTag(effectiveConfig.tags)
                ? [{ name: READ_ONLY_SESSION_TAG }]
                : []),
              ...effectiveConfig.tags.filter(
                (tag) => tag.name === SESSION_TAG_SOFTWARE_FACTORY_SUBAGENT
              ),
            ]
          : withSubagentCallingMetadata({
              tags: effectiveConfig.tags,
              callingSessionId: parentSessionId,
              callingToolUseId: toolCallId,
            }),
        title: remote ? undefined : effectiveConfig.title,
        autoRejectPermissionRequests: subagentAutoRejectPermissionRequests,
        structuredOutputFormat: effectiveConfig.structuredOutputFormat,
        sessionSource: effectiveConfig.sessionSource,
        sessionLocation: effectiveConfig.sessionLocation,
        ...(disableBuiltinSkills !== undefined && { disableBuiltinSkills }),
        // Daemon (Hackbot ADR-0003): a subagent of an airgapped run is
        // airgapped too.
        ...(isHackbotAirgapSession() && {
          sandboxProfile: HACKBOT_AIRGAP_PROFILE,
          hbCapToken: getSessionService().getHbCapToken(),
          hbSandbox: getSessionService().getHbSandbox(),
          ...(getSessionService().getHbPreCompactHook() !== undefined && {
            hbPreCompactHook: getSessionService().getHbPreCompactHook(),
          }),
        }),
        ...getHackbotChildInheritance('task'),
      };
      return childAdapter.initializeSession({
        ...initParams,
        sessionOriginHint: undefined,
        ...(remote && {
          callingMetadata: {
            callingSessionId: parentSessionId,
            callingToolUseId: toolCallId,
          },
        }),
      });
    };

    let loadResult: Awaited<ReturnType<typeof adapter.loadSession>> | undefined;
    // The call holds the child from before its session exists until the
    // caller has taken the result, or the failure, below, or until a
    // background launch's own tracking takes over, so a parent idle meanwhile
    // (a background Script awaiting or launching this call) keeps reading as
    // working through the child's initialization too.
    let releaseAwaitedChild = completionInjector.trackAwaitedChild({
      parentSessionId,
      childSessionId,
    });
    try {
      try {
        if (!existingInvocation && !effectiveConfig.isResume) {
          const initStartedAt = Date.now();
          await initializeChild();
          Metrics.recordHistogram(
            Metric.TASK_INVOCATION_INIT_LATENCY_MS,
            Date.now() - initStartedAt
          );
        } else {
          try {
            loadResult = await loadChild();
          } catch (error) {
            if (
              existingInvocation?.status === TaskInvocationStatus.Pending &&
              !effectiveConfig.isResume &&
              error instanceof SessionNotFoundError
            ) {
              await initializeChild();
            } else {
              throw error;
            }
          }
        }
      } catch (error) {
        await closeFailedTaskLaunchIfLatest({
          taskInvocationId: invocation.taskInvocationId,
          childSessionId,
          closeChild: () => childAdapter.closeSession(childSessionId),
        }).catch((statusError) => {
          logWarn('[Tool] Failed to close child initialization failure', {
            sessionId: childSessionId,
            cause: statusError,
          });
        });
        throw error;
      }
      if (loadResult?.workingState !== undefined) {
        // A re-attached child already parked on a permission prompt reads as
        // waiting. Tracking it again replaces the record taken before the load,
        // whose release is a no-op from then on.
        releaseAwaitedChild = completionInjector.trackAwaitedChild({
          parentSessionId,
          childSessionId,
          workingState: loadResult.workingState,
        });
      }
      if (
        inFlightResumedInvocation &&
        inFlightResumedInvocation.taskInvocationId !==
          invocation.taskInvocationId
      ) {
        const supersededInvocation =
          getTaskInvocationById(inFlightResumedInvocation.taskInvocationId) ??
          inFlightResumedInvocation;
        if (supersededInvocation.completionReason !== undefined) {
          await updateTaskInvocationResultById({
            taskInvocationId: invocation.taskInvocationId,
            completionReason: supersededInvocation.completionReason,
            toolUseCount: supersededInvocation.toolUseCount,
            durationMs: supersededInvocation.durationMs,
            finalOutput: supersededInvocation.finalOutput,
          });
        }
        await reconcileTaskInvocationOutcome({
          taskInvocationId: inFlightResumedInvocation.taskInvocationId,
          completionReason: AgentTurnCompletionReason.Cancelled,
        });
      }

      if (dependencies.abortSignal?.aborted) {
        try {
          await childAdapter.closeSession(childSessionId);
        } finally {
          await reconcileTaskInvocationOutcome({
            taskInvocationId: invocation.taskInvocationId,
            completionReason: AgentTurnCompletionReason.Cancelled,
          });
        }
        throw new ToolAbortError();
      }

      // Reconcile policy and missing task skill context before the next prompt.
      // Preserve saved tags and tool execution mode, but enforce the parent's
      // Spec Mode before the child can accept another prompt.
      if (loadResult) {
        const persistedTags = loadResult.settings.tags ?? [];
        const hasPersistedReadOnlyTag = hasReadOnlySessionTag(persistedTags);
        const usesReadOnlyPolicy =
          hasPersistedReadOnlyTag ||
          hasReadOnlySessionTag(effectiveConfig.tags);
        const autonomyLevel = usesReadOnlyPolicy
          ? clampAutonomyLevelToMax(
              effectiveConfig.parentAutonomyLevel,
              AutonomyLevel.Low
            )
          : effectiveConfig.parentAutonomyLevel;
        const additionalTags = [
          ...(usesReadOnlyPolicy && !hasPersistedReadOnlyTag
            ? [{ name: READ_ONLY_SESSION_TAG }]
            : []),
          ...effectiveConfig.tags.filter(
            (tag) =>
              (tag.name === SESSION_TAG_SOFTWARE_FACTORY_SUBAGENT ||
                tag.name === SESSION_TAG_MISSION_V2_SUBAGENT) &&
              !persistedTags.some(
                (persistedTag) => persistedTag.name === tag.name
              )
          ),
        ];
        const settings = {
          ...(effectiveConfig.parentIsInSpecMode &&
            loadResult.settings.interactionMode !==
              DroidInteractionMode.Spec && {
              interactionMode: DroidInteractionMode.Spec,
            }),
          ...(loadResult.settings.autonomyLevel !== autonomyLevel && {
            autonomyLevel,
          }),
          ...(additionalTags.length > 0
            ? { tags: [...persistedTags, ...additionalTags] }
            : {}),
        };
        if (Object.keys(settings).length > 0) {
          await childAdapter.updateSessionSettings({
            sessionId: childSessionId,
            ...settings,
          });
        }
      }
      const promptAlreadyAccepted = hasSessionMessageInState({
        sessionId: childSessionId,
        sessionStateManager: adapter.getSessionStateManager(),
        messageId: promptMessageId,
      });
      const shouldSendPrompt =
        invocation.status === TaskInvocationStatus.Pending &&
        !promptAlreadyAccepted;
      if (
        invocation.status === TaskInvocationStatus.Pending &&
        promptAlreadyAccepted &&
        invocation.completionReason === undefined
      ) {
        await markTaskInvocationPromptAccepted(
          invocation.taskInvocationId,
          childAdapter.getHostingDaemonPid()
        );
      }

      agentEventBus.emit(AgentEvent.ChildSessionAvailable, {
        parentSessionId,
        childSessionId,
        toolUseId: toolCallId,
        subagentType: parameters.subagent_type,
        description: parameters.description,
      });

      if (runInBackground) {
        const startTime = Date.now();
        rememberSessionBackedTaskStartTime({
          sessionStateManager: adapter.getSessionStateManager(),
          taskId: childSessionId,
          startTime,
        });

        // A prompt about to be sent makes a loaded Idle stale.
        const loadedWorkingState =
          shouldSendPrompt &&
          loadResult?.workingState === DroidWorkingState.Idle
            ? undefined
            : loadResult?.workingState;

        // This process hosts the live parent session for the child's whole
        // lifetime, so it owns injecting the child's completion into the parent.
        // Subscribe before sending the prompt so a fast child cannot finish
        // between launch and subscription. The prompt about to be sent goes
        // with that first tracking only: tracking the child again once the
        // prompt is accepted renews its lease, and must not reopen a prompt
        // the child has answered meanwhile.
        const trackBackgroundChild = ({
          renewProcessLease,
          pendingPrompt,
        }: {
          renewProcessLease: boolean;
          pendingPrompt?: { requestId: string; text: string };
        }): void => {
          completionInjector.trackBackgroundChild({
            parentSessionId,
            childSessionId,
            parentToolUseId: toolCallId,
            taskInvocationId: invocation.taskInvocationId,
            deliveryEligible: true,
            renewProcessLease,
            workingState: loadedWorkingState,
            ...(pendingPrompt && { pendingPrompt }),
          });
        };
        trackBackgroundChild({
          renewProcessLease:
            (getTaskInvocationById(invocation.taskInvocationId) ?? invocation)
              .status === TaskInvocationStatus.Running,
          ...(shouldSendPrompt && {
            pendingPrompt: {
              requestId: promptRequestId,
              text: effectiveConfig.prompt,
            },
          }),
        });
        // The launch's own tracking holds the child from here; the hold taken
        // before its initialization goes with the launch result below.

        if (shouldSendPrompt) {
          void childAdapter
            .addUserMessage({
              sessionId: childSessionId,
              messageId: promptMessageId,
              requestId: promptRequestId,
              text: effectiveConfig.prompt,
              imagePaths: effectiveConfig.imagePaths,
            })
            .then(async () => {
              try {
                await markTaskInvocationPromptAccepted(
                  invocation.taskInvocationId,
                  childAdapter.getHostingDaemonPid()
                );
                trackBackgroundChild({ renewProcessLease: true });
                completionInjector.reconcileBackgroundChild({
                  parentSessionId,
                  childSessionId,
                  taskInvocationId: invocation.taskInvocationId,
                });
              } catch (error) {
                // The prompt was accepted, so keep the live subscription. Its
                // durable terminal result can still drive parent notification.
                logException(
                  error,
                  '[Tool] Failed to persist background child start',
                  { sessionId: childSessionId }
                );
              }
            })
            .catch((error) => {
              // A child whose process died with the prompt in flight rejects
              // the prompt too, but its subscription has already observed the
              // exit. That exit is the child's outcome; treating the rejection
              // as a launch failure would cancel its pending delivery.
              if (
                completionInjector.isTerminalDeliveryPending(
                  invocation.taskInvocationId
                )
              ) {
                logWarn(
                  '[Tool] Background subagent exited before accepting its prompt',
                  {
                    taskId: childSessionId,
                    baseSessionId: parentSessionId,
                    cause: error,
                  }
                );
                return;
              }
              logWarn('[Tool] Failed to start background subagent', {
                taskId: childSessionId,
                baseSessionId: parentSessionId,
                cause: error,
              });
              void TaskCliExecutor.markBackgroundLaunchFailed({
                completionInjector,
                sessionId: childSessionId,
                parentSessionId,
                taskInvocationId: invocation.taskInvocationId,
                deliveryEligible: true,
                closeChild: () => childAdapter.closeSession(childSessionId),
              });
            });
        }

        yield {
          type: DraftToolFeedbackType.Result,
          isError: false,
          value: buildTaskBackgroundLaunchResult({
            sessionId: childSessionId,
            subagentType: parameters.subagent_type,
            description: parameters.description,
          }),
        };
        return;
      }

      schedulePromptCachePromotion(parentSessionId, { subagentRunning: true });

      const runner = new SessionBackedChildRunner({
        adapter: childAdapter,
        sessionId: childSessionId,
        inactivityTimeoutMs:
          getSettingsService().getSubagentInactivityTimeout() ??
          FOREGROUND_SUBAGENT_INACTIVITY_TIMEOUT_MS,
        hasPriorTurns:
          effectiveConfig.isResume || existingInvocation !== undefined,
        onDaemonReap: () => {
          void markTaskInvocationDaemonReaped(
            invocation.taskInvocationId
          ).catch((error) => {
            logException(
              error,
              '[Tool] Task tool failed to persist child daemon reap',
              { sessionId: childSessionId }
            );
          });
        },
        heartbeat: {
          intervalMs: TOOL_EXECUTION_HEARTBEAT_INTERVAL_MS,
          emit: () => {
            void markTaskInvocationProcessObserved(
              invocation.taskInvocationId
            ).catch((error) => {
              logException(
                error,
                '[Tool] Failed to renew foreground child process lease',
                { sessionId: childSessionId }
              );
            });
            agentEventBus.emit(AgentEvent.ToolExecutionHeartbeat, {
              toolUseId: toolCallId,
              toolName: 'Task',
              sessionId: parentSessionId,
            });
          },
        },
      });
      let finalText = '';
      let structuredOutput: Record<string, unknown> | null | undefined;
      let exactProgramOutcome: AgentTurnOutcomeEvent | null = null;
      let exactOutcomeReconciled = false;
      let completionReason: AgentTurnCompletionReason | undefined;
      let childCloseConfirmed = false;
      try {
        try {
          // A remote child's terminal notification can be lost for good when the
          // relay drops it across an agent-side reconnect, which would otherwise
          // block this foreground call forever. Reconcile the exact turn against
          // its durable outcome while waiting.
          const reconcileOwedTurn = () =>
            getTaskInvocationOutcomeService().reconcileOwedTurn(
              getTaskInvocationById(invocation.taskInvocationId) ?? invocation
            );
          const outcome = await runner.runTurn(
            shouldSendPrompt
              ? {
                  kind: 'send',
                  text: effectiveConfig.prompt,
                  imagePaths: effectiveConfig.imagePaths,
                  messageId: promptMessageId,
                  requestId: promptRequestId,
                  onPromptAccepted: () =>
                    markTaskInvocationPromptAccepted(
                      invocation.taskInvocationId,
                      childAdapter.getHostingDaemonPid()
                    ),
                  signal: dependencies.abortSignal,
                  reconcileOwedTurn,
                }
              : {
                  kind: 'observe',
                  signal: dependencies.abortSignal,
                  reconcileOwedTurn,
                  readObservedCompletionReason: () => {
                    const observedInvocation = getTaskInvocationById(
                      invocation.taskInvocationId
                    );
                    if (
                      observedInvocation?.completionReason &&
                      !(
                        observedInvocation.completionReason ===
                          AgentTurnCompletionReason.ProcessExit &&
                        observedInvocation.daemonReapedAt !== undefined
                      )
                    ) {
                      return observedInvocation.completionReason;
                    }
                    if (
                      !observedInvocation ||
                      observedInvocation.completionEvidenceVersion !== undefined
                    ) {
                      return undefined;
                    }

                    // Records written before durable completion evidence was
                    // introduced have no completion reason. Preserve their old
                    // reattach behavior, but only after the runner has installed
                    // its notification subscription and only for idle sessions.
                    const sessionStateManager =
                      adapter.getSessionStateManager();
                    const workingState = sessionStateManager
                      .getSessionManager(childSessionId)
                      ?.getDroidWorkingState();
                    if (workingState !== DroidWorkingState.Idle) {
                      return undefined;
                    }
                    const persistedFinalText = readSessionFinalTextFromState({
                      sessionId: childSessionId,
                      sessionStateManager,
                    });
                    return persistedFinalText.trim()
                      ? getCompletionReasonFromFinalOutput(persistedFinalText)
                      : undefined;
                  },
                }
          );
          completionReason = outcome.reason;
          if (
            outcome.kind === 'terminal' &&
            outcome.notification.type ===
              SessionNotificationType.AGENT_TURN_COMPLETED
          ) {
            await reconcileTaskInvocationOutcome({
              taskInvocationId: invocation.taskInvocationId,
              completionReason,
              exact: true,
            });
            exactOutcomeReconciled = true;
          }
          structuredOutput = outcome.structuredOutput;
          let outcomeFinalText =
            !dependencies.programmaticExecution &&
            shouldDropForegroundLiveTextForE2E(outcome.finalText)
              ? ''
              : outcome.finalText;
          if (dependencies.programmaticExecution) {
            const recovered = await getTaskInvocationOutcomeService().recover({
              invocation,
              requiresStructuredOutcome:
                config.structuredOutputFormat !== undefined,
            });
            exactProgramOutcome = recovered.outcome;
            if (exactProgramOutcome) {
              completionReason = exactProgramOutcome.reason;
              structuredOutput =
                exactProgramOutcome.resultKind ===
                AgentTurnResultKind.Structured
                  ? exactProgramOutcome.result
                  : undefined;
              outcomeFinalText = recovered.finalOutput || outcomeFinalText;
            }
          } else if (
            !outcomeFinalText.trim() &&
            foregroundRecoveryCanChangeOutcome(completionReason)
          ) {
            // The live text is the fast path and is never second-guessed. Only
            // when this turn produced none is the child's own transcript asked
            // for an exactly attributed report — before the child is closed
            // below, and before this call concludes that nothing was produced.
            // Strictly passive: a local read, or a computer this client already
            // holds a connection to. Nothing here connects, wakes, loads,
            // resumes, prompts, interrupts, or closes the child.
            const durable = await getTaskInvocationOutcomeService()
              .recoverDurableTurnOutcome({
                parentSessionId,
                taskInvocationId: invocation.taskInvocationId,
                childSessionId,
                promptMessageId,
                ...(invocation.machineId && {
                  machineId: invocation.machineId,
                }),
                policy: TaskOutcomeRecoveryPolicy.PassiveRemote,
                deadlineAtMs:
                  Date.now() + FOREGROUND_DURABLE_RECOVERY_BUDGET_MS,
                ...(dependencies.abortSignal && {
                  signal: dependencies.abortSignal,
                }),
              })
              .catch((error) => {
                // Recovery answers `unavailable` for every failure it owns, so
                // a throw is a defect. It must not turn a turn that merely lost
                // its text into a failed tool call.
                logWarn('[Tool] Durable turn recovery threw', {
                  sessionId: childSessionId,
                  parentId: parentSessionId,
                  taskId: invocation.taskInvocationId,
                  messageId: promptMessageId,
                  ...(invocation.machineId && {
                    machineId: invocation.machineId,
                  }),
                  cause: error,
                });
                return undefined;
              });
            if (durable?.status === 'recovered') {
              // The ledger's reason after the guarded write is authoritative: it
              // keeps a recorded failure and replaces only an inferred exit, so
              // recovered text is judged against it rather than the live reason.
              completionReason = durable.completionReason;
              outcomeFinalText = durable.finalOutput || outcomeFinalText;
              logInfo(
                '[Tool] Foreground report recovered from durable evidence',
                {
                  sessionId: childSessionId,
                  parentId: parentSessionId,
                  taskId: invocation.taskInvocationId,
                  reason: completionReason,
                }
              );
            }
          }
          finalText = resolveForegroundSubagentOutcome({
            reason: completionReason,
            finalText: outcomeFinalText,
            sessionId: childSessionId,
            notificationType:
              outcome.kind === 'terminal'
                ? outcome.notification.type
                : undefined,
            diagnosticErrorType:
              outcome.kind === 'terminal'
                ? outcome.precedingError?.errorType
                : undefined,
            keepParentOnCancel:
              getFlag(FactoryFeatureFlags.DroidsView) &&
              !dependencies.abortSignal?.aborted,
          });
        } finally {
          childCloseConfirmed = await TaskCliExecutor.closeForegroundRunner({
            runner,
            sessionId: childSessionId,
          });
          if (childCloseConfirmed) {
            forgetSessionBackedTaskTimes({
              sessionStateManager: adapter.getSessionStateManager(),
              taskId: childSessionId,
            });
          }
        }
        if (!exactProgramOutcome && !exactOutcomeReconciled) {
          await reconcileTaskInvocationOutcome({
            taskInvocationId: invocation.taskInvocationId,
            completionReason:
              completionReason ?? AgentTurnCompletionReason.Completed,
          });
        }
      } catch (error) {
        const childMayStillBeRunning =
          error instanceof ToolAbortError && !childCloseConfirmed;
        if (
          !childMayStillBeRunning &&
          !exactProgramOutcome &&
          !exactOutcomeReconciled
        ) {
          let failureReason =
            completionReason ?? AgentTurnCompletionReason.Error;
          if (error instanceof ToolAbortError) {
            failureReason = AgentTurnCompletionReason.Cancelled;
          } else if (error instanceof ChildSessionInactivityError) {
            failureReason = AgentTurnCompletionReason.Error;
          }
          await reconcileTaskInvocationOutcome({
            taskInvocationId: invocation.taskInvocationId,
            completionReason: failureReason,
          });
        }
        if (!childMayStillBeRunning) {
          await emitSubagentStopHook({
            ...parentHookContext,
            taskError: TaskCliExecutor.getErrorMessage(error),
          });
        }
        throw error;
      }
      sessionService.applyChildInclusiveTokenUsageFromSession(
        childSessionId,
        parentSessionId
      );
      const taskResult =
        dependencies.programmaticExecution &&
        structuredOutput !== undefined &&
        structuredOutput !== null
          ? structuredOutput
          : finalText.trim();
      await emitSubagentStopHook({
        ...parentHookContext,
        taskResult,
      });

      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        value: dependencies.programmaticExecution
          ? taskResult
          : `${TASK_RESULT_SESSION_ID_PREFIX}${childSessionId}\n${TASK_RESULT_GUIDANCE}\n${finalText.trim()}`,
      };
    } catch (error) {
      // A failure is handed over here rather than thrown to `execute`, whose
      // catch would yield it only after the hold below was released.
      if (error instanceof ToolAbortError) {
        throw error;
      }
      yield* TaskCliExecutor.failureFeedback(error);
    } finally {
      releaseAwaitedChild();
    }
  }

  private static async closeForegroundRunner({
    runner,
    sessionId,
  }: {
    runner: SessionBackedChildRunner;
    sessionId: string;
  }): Promise<boolean> {
    // Leaf-first descendant teardown is shared with TaskStop so both paths
    // interrupt, close, and terminalize the graph identically. The runner
    // owns closing this (root) session immediately below.
    await cancelActiveTaskDescendants(sessionId);
    const maxAttempts = 2;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await runner.close();
        return true;
      } catch (error) {
        if (attempt < maxAttempts) {
          logWarn('[Tool] Retrying foreground child close', {
            sessionId,
            attempt,
            cause: error,
          });
          continue;
        }
        logException(
          error,
          '[Tool] Failed to close foreground child after retry',
          { sessionId, attempt }
        );
      }
    }
    return false;
  }

  private static getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  /**
   * Resolve a `machine_name` argument to a connected remote execution target.
   * Returns an error payload (instead of throwing) for the expected failure
   * modes so the parent model gets actionable guidance: a Missions v2 caller
   * starting a new remote child, the feature being disabled, or no computer
   * matching the requested name.
   */
  private static async resolveRemoteExecutionTarget(
    machineName: string,
    refusesRemoteTask: boolean
  ): Promise<RemoteExecutionTarget | { llmError: string; userError: string }> {
    if (refusesRemoteTask) {
      return {
        llmError: `machine_name is not available here. ${MISSION_V2_LOCAL_TASK_GUIDANCE}. Omit machine_name to run the subagent here.`,
        userError: MISSION_V2_REMOTE_TASK_USER_ERROR,
      };
    }
    if (!getExecRuntimeConfig().isSubagentsRemoteExecutionEnabled()) {
      return {
        llmError:
          'machine_name is not supported: remote subagent execution is not enabled. Omit machine_name to run the subagent locally.',
        userError: 'Remote subagent execution is not enabled',
      };
    }

    const service = getRemoteComputerDaemonService();
    const computer = await service.resolveComputer(machineName);
    if (!computer) {
      const availableNames = await TaskCliExecutor.listComputerNames();
      const hint = availableNames.length
        ? ` Available computers: ${availableNames.join(', ')}`
        : ' No cloud computers are available.';
      return {
        llmError: `No cloud computer found with name: ${machineName}.${hint}`,
        userError: `Cloud computer "${machineName}" not found`,
      };
    }

    const delegation = new DelegationCore(computer);
    await delegation.connect();
    return {
      delegation,
      machineId: computer.id,
      machineName: computer.name,
      cwd: getDefaultComputerWorkingDirectory(computer),
    };
  }

  private static async listComputerNames(): Promise<string[]> {
    try {
      const { computers } = await listComputers();
      return computers.map((computer) => computer.name);
    } catch (error) {
      logWarn('[Tool] Failed to list computers', { cause: error });
      return [];
    }
  }

  private static resolveImagePaths(
    imagePaths: string[] | undefined
  ): ImagePathResolutionResult {
    if (imagePaths === undefined) {
      return {};
    }

    const resolvedPaths: string[] = [];
    for (const imagePath of imagePaths) {
      if (imagePath.trim().length === 0) {
        return {
          llmError: 'image_paths must contain only non-empty strings',
          userError: 'Invalid image path provided',
        };
      }

      const normalizedPath = imagePath.trim();
      if (!path.isAbsolute(normalizedPath)) {
        return {
          llmError: `image_paths must contain absolute file paths. Invalid path: ${normalizedPath}`,
          userError: 'Image paths must be absolute file paths',
        };
      }

      try {
        if (!fs.statSync(normalizedPath).isFile()) {
          return {
            llmError: `image_paths entries must point to existing files. Invalid path: ${normalizedPath}`,
            userError: 'Image path does not point to a file',
          };
        }
      } catch {
        return {
          llmError: `image_paths entries must point to existing files. Invalid path: ${normalizedPath}`,
          userError: 'Image path does not exist or cannot be read',
        };
      }

      resolvedPaths.push(normalizedPath);
    }

    return { imagePaths: resolvedPaths.length > 0 ? resolvedPaths : undefined };
  }

  private static async markBackgroundLaunchFailed({
    completionInjector,
    sessionId,
    parentSessionId,
    taskInvocationId,
    deliveryEligible,
    closeChild,
  }: {
    completionInjector: ReturnType<typeof getBackgroundTaskCompletionInjector>;
    sessionId: string;
    parentSessionId: string;
    taskInvocationId: string;
    deliveryEligible: boolean;
    closeChild: () => Promise<void>;
  }): Promise<void> {
    let closedFailedGeneration = false;
    let cleanupFailed = false;
    try {
      closedFailedGeneration = await closeFailedTaskLaunchIfLatest({
        taskInvocationId,
        childSessionId: sessionId,
        closeChild,
      });
    } catch (persistError) {
      cleanupFailed = true;
      logWarn('[Tool] Failed to close background launch generation', {
        sessionId,
        cause: persistError,
      });
    }
    if (!closedFailedGeneration && !cleanupFailed) {
      try {
        await updateTaskInvocationResultById({
          taskInvocationId,
          completionReason: AgentTurnCompletionReason.Error,
        });
      } catch (persistError) {
        logWarn('[Tool] Failed to persist background launch failure', {
          sessionId,
          cause: persistError,
        });
      }
    }
    if (cleanupFailed) {
      completionInjector.untrackBackgroundChild({
        childSessionId: sessionId,
        taskInvocationId,
      });
      return;
    }

    // Queue the exact failed generation without replacing a newer subscription
    // that may already be running on the same resumed child session, then
    // stop listening to a child that is closed.
    completionInjector.reconcileTerminalOutcome({
      parentSessionId,
      childSessionId: sessionId,
      taskInvocationId,
      completionReason: AgentTurnCompletionReason.Error,
      deliveryEligible,
    });
    completionInjector.releaseBackgroundChildSubscription({
      childSessionId: sessionId,
      taskInvocationId,
    });
  }

  /**
   * Complexity tiers belong to built-in subagents. A custom droid's own
   * configuration is its whole contract: a caller-supplied tier never reroutes
   * its model or caps its reasoning.
   */
  private static resolveSubagentModelSelection({
    subagent,
    requestedComplexity,
    droidModel,
    dependencies,
  }: {
    subagent: SubagentDefinition;
    requestedComplexity: ComplexityTier | undefined;
    droidModel: DroidModel | undefined;
    dependencies: CliClientToolDependencies | undefined;
  }): SubagentModelSelection {
    const inheritFromParent = (): SubagentModelSelection => {
      const selection = dependencies?.sessionExecutionContext
        ? undefined
        : getSessionService().getInheritableActiveModelSelection();
      const modelId = selection?.modelId ?? dependencies?.topLevelModel?.id;
      if (!modelId) {
        return {};
      }
      return {
        modelId,
        reasoningEffort: (selection?.reasoningEffort ??
          dependencies?.topLevelModel?.reasoningEffort) as
          | ReasoningEffort
          | undefined,
      };
    };

    if (subagent.type === 'custom') {
      return droidModel && droidModel !== 'inherit'
        ? {
            modelId: droidModel,
            reasoningEffort: subagent.droid.metadata.reasoningEffort as
              | ReasoningEffort
              | undefined,
          }
        : inheritFromParent();
    }

    const complexity = requestedComplexity ?? subagent.config.defaultComplexity;
    const parent = inheritFromParent();
    const settingsService = getSettingsService();
    if (settingsService.hasExplicitSubagentModelForComplexity(complexity)) {
      const routedModel =
        settingsService.getSubagentModelForComplexity(complexity);
      // Routing to the parent's own model keeps the parent's effort unless the
      // tier pins one.
      const keepParentEffort =
        parent.modelId === routedModel &&
        parent.reasoningEffort !== undefined &&
        !settingsService.hasSubagentReasoningEffortOverrideForComplexity(
          complexity
        );
      return {
        modelId: routedModel,
        reasoningEffort: keepParentEffort
          ? parent.reasoningEffort
          : settingsService.getSubagentReasoningEffortForComplexity(complexity),
        complexity,
      };
    }

    return {
      ...parent,
      reasoningEffort: parent.modelId
        ? applyComplexityReasoningCeiling({
            modelId: parent.modelId,
            complexity,
            inherited: parent.reasoningEffort,
          })
        : undefined,
      complexity,
    };
  }

  /**
   * Resolve the autonomy level for a Subagents V2 subagent. Honors the
   * `subagentAutonomyLevel` setting (off/low/medium/high) when configured,
   * otherwise inherits the parent session's level. Mission sessions
   * give spawned subagents High to preserve unattended mission capabilities.
   * Org caps apply, and read-only sessions are capped at Low.
   */
  private static resolveSubagentAutonomyLevel(
    dependencies?: CliClientToolDependencies,
    usesReadOnlyPolicy = false
  ): AutonomyLevel {
    const settingsService = getSettingsService();
    const sessionService = getSessionService();
    const sessionExecutionContext = dependencies?.sessionExecutionContext;
    const configured = settingsService.getSubagentAutonomyLevel();
    const isMissionSession = sessionExecutionContext
      ? sessionExecutionContext.isMissionMode ||
        getDecompSessionTypeFromTags(sessionExecutionContext.sessionTags) !==
          undefined
      : sessionService.getDecompSessionType() !== undefined;
    const baseLevel = isMissionSession
      ? AutonomyLevel.High
      : configured && configured !== SubagentAutonomyLevel.Inherit
        ? (configured as unknown as AutonomyLevel)
        : (sessionExecutionContext?.autonomyLevel ??
          sessionService.getAutonomyLevel());
    const level = clampAutonomyLevelToMax(
      baseLevel,
      settingsService.getMaxAutonomyLevel()
    );
    return usesReadOnlyPolicy
      ? clampAutonomyLevelToMax(level, AutonomyLevel.Low)
      : level;
  }

  private static usesReadOnlyPolicy(
    subagentType: string | undefined,
    droids: CustomDroid[]
  ): boolean {
    if (subagentType === undefined) {
      return false;
    }
    const customDroid = droids.find(
      (droid) => droid.metadata.name === subagentType
    );
    const tools = customDroid
      ? customDroid.metadata.tools
      : getBuiltInDroidConfig(subagentType)?.tools;
    return DroidValidator.usesReadOnlyPolicy(tools);
  }

  private static buildResumePrompt(
    parameters: TaskToolParams,
    dependencies: CliClientToolDependencies | undefined,
    usesReadOnlyPolicy: boolean
  ): {
    prompt: string;
    parentIsInSpecMode: boolean;
    parentAutonomyLevel: AutonomyLevel;
  } {
    const sessionService = getSessionService();
    const parentIsInSpecMode =
      dependencies?.sessionExecutionContext?.isSpecMode ??
      sessionService.isSpecMode();
    const parentAutonomyLevel = TaskCliExecutor.resolveSubagentAutonomyLevel(
      dependencies,
      usesReadOnlyPolicy
    );

    return {
      parentIsInSpecMode,
      parentAutonomyLevel,
      prompt: [
        '# Follow-up Instructions',
        '',
        parameters.prompt,
        ...(parentIsInSpecMode
          ? ['', 'The parent is in Spec Mode: do not spawn subagents.']
          : []),
        ...buildForwardedImageSection(parameters.image_paths, 'resume'),
        '',
        '## Reporting',
        '- Return the requested result and summarize actions and outcomes.',
        '- List absolute paths for files created or modified.',
      ].join('\n'),
    };
  }

  private static async buildStreamJsonRpcTaskConfig(
    parameters: TaskToolParams,
    dependencies?: CliClientToolDependencies,
    remoteTarget?: RemoteExecutionTarget
  ): Promise<StreamJsonRpcTaskConfig | null> {
    if (parameters.resume) {
      const droids = await getDroidLoaderSingleton().loadAllDroids();
      const recordedSubagentType = getTaskInvocationByChildSessionId(
        parameters.resume
      )?.subagentType;
      const usesReadOnlyPolicy =
        TaskCliExecutor.usesReadOnlyPolicy(recordedSubagentType, droids) ||
        TaskCliExecutor.usesReadOnlyPolicy(parameters.subagent_type, droids);
      const { prompt, parentIsInSpecMode, parentAutonomyLevel } =
        TaskCliExecutor.buildResumePrompt(
          parameters,
          dependencies,
          usesReadOnlyPolicy
        );
      const sessionService = getSessionService();
      const sessionExecutionContext = dependencies?.sessionExecutionContext;
      return {
        sessionId: parameters.resume,
        prompt,
        parentIsInSpecMode,
        parentAutonomyLevel,
        isResume: true,
        tags: withInheritedSubagentTags(
          [
            { name: SESSION_TAG_SUBAGENT },
            ...(usesReadOnlyPolicy ? [{ name: READ_ONLY_SESSION_TAG }] : []),
          ],
          sessionExecutionContext?.sessionTags ??
            sessionService.getCurrentSessionTags()
        ),
        cwd:
          dependencies?.workingDirectoryFullPath ?? getAgentWorkingDirectory(),
        subagentSource: 'custom',
        imagePaths: parameters.image_paths,
        sessionSource: sessionExecutionContext
          ? sessionExecutionContext.sessionSource
          : sessionService.getSessionSource(),
        sessionLocation: sessionExecutionContext
          ? sessionExecutionContext.sessionLocation
          : sessionService.getSessionLocation(),
        structuredOutputFormat: parameters.outputFormat,
      };
    }

    const {
      subagent_type: subagentType,
      description,
      prompt,
      image_paths: imagePaths,
    } = parameters;

    const droidLoader = getDroidLoaderSingleton();
    const droids = await droidLoader.loadAllDroids();
    // Droids the catalog hides must not be spawnable either, so a droid that
    // is invalid or unavailable in this session resolves exactly like an
    // unknown subagent_type. Prefer the launch-time execution context's tags
    // over ambient session state: a durable program's Task call can run after
    // the ambient session has changed.
    const sessionTags =
      dependencies?.sessionExecutionContext?.sessionTags ??
      getSessionService().getCurrentSessionTags();
    const customDroid = droids.find(
      (d) =>
        d.metadata.name === subagentType &&
        d.validationResult.valid &&
        isDroidAvailableInSession(d.metadata.name, sessionTags)
    );
    const builtInConfig = customDroid
      ? undefined
      : getBuiltInDroidConfig(subagentType);
    const subagent: SubagentDefinition | undefined = customDroid
      ? { type: 'custom', droid: customDroid }
      : builtInConfig && { type: 'built_in', config: builtInConfig };
    if (!subagent) {
      return null;
    }
    const droidConfig =
      subagent.type === 'custom'
        ? subagent.droid
        : builtInDroidConfigToCustomDroid(subagent.config);

    // Resolve the effective model first
    // If the pinned model is not allowed, applies a fallback if defined
    // If that is still invalid, falls back to the parent's model
    const allowedModels = [...getAllowedModelIds()];
    const isModelAllowed = (modelId: DroidModel) =>
      DroidValidator.validateModel(modelId, allowedModels).valid;
    const model = getSettingsService().resolveModelWithFallback(
      droidConfig.metadata.model,
      isModelAllowed
    );
    // A version wildcard runs the concrete model it names now; the child
    // session never sees the alias.
    const droidModel =
      model && model !== 'inherit' && !isModelAllowed(model)
        ? 'inherit'
        : (DroidValidator.resolveLatestModel(model, allowedModels) ??
          'inherit');

    const expandedTools = DroidValidator.expandTools({
      tools: droidConfig.metadata.tools,
      model: droidModel || 'inherit',
    });
    const { modelId, reasoningEffort, complexity } =
      TaskCliExecutor.resolveSubagentModelSelection({
        subagent,
        requestedComplexity: parameters.complexity,
        droidModel,
        dependencies,
      });
    const sessionService = getSessionService();
    const sessionExecutionContext = dependencies?.sessionExecutionContext;
    const parentIsInSpecMode =
      sessionExecutionContext?.isSpecMode ?? sessionService.isSpecMode();
    const usesReadOnlyPolicy = DroidValidator.usesReadOnlyPolicy(
      droidConfig.metadata.tools
    );
    const parentAutonomyLevel = TaskCliExecutor.resolveSubagentAutonomyLevel(
      dependencies,
      usesReadOnlyPolicy
    );
    const taskPrompt = buildTaskInvocationPrompt({
      subagentType,
      complexity,
      description,
      imagePaths,
      prompt,
      parentIsInSpecMode,
    });

    const parentRestrictToolIds =
      sessionExecutionContext?.restrictToolIds ??
      sessionService.getRestrictToolIds();
    const parentDisabledToolIds =
      sessionExecutionContext?.disabledToolIds ??
      sessionService.getDisabledToolIds();

    // When the droid scopes tools, translate its allowlist into the restrictive
    // complement: the child session enforces scoping only via `disabledToolIds`
    // (session `enabledToolIds` is additive opt-in, never an allowlist), so the
    // expanded allowlist must be expressed as the set of tools to disable.
    const droidScopesTools =
      droidConfig.metadata.tools !== undefined && expandedTools.length > 0;
    // Deny file modifiers explicitly as defense in depth.
    const disabledToolIds = Array.from(
      new Set([
        ...SUBAGENT_DISABLED_TOOL_IDS,
        ...(usesReadOnlyPolicy ? FILE_MOD_TOOL_IDS : []),
        ...parentDisabledToolIds,
        ...(droidScopesTools
          ? DroidValidator.getDisabledToolIdComplement(expandedTools)
          : []),
      ])
    );

    return {
      sessionId: generateUUID(),
      prompt: taskPrompt,
      // Persist the composed prompt so a resumed subagent keeps its droid
      // persona. Cloud sync strips the prompt from the backend projection.
      systemPrompt: buildSubagentSystemPrompt(
        droidConfig.systemPrompt,
        parentIsInSpecMode,
        remoteTarget && {
          machineName: remoteTarget.machineName,
          cwd: remoteTarget.cwd,
        }
      ),
      modelId,
      reasoningEffort,
      enabledToolIds: droidScopesTools ? expandedTools : undefined,
      disabledToolIds,
      // Inherit the parent's restrictive allowlist as the child's ceiling.
      restrictToolIds: parentRestrictToolIds.length
        ? parentRestrictToolIds
        : undefined,
      // Context presence decides the source: a Script-launched Task uses the
      // override captured at launch even when that is "none", never the
      // ambient session's.
      toolExecutionMode: sessionExecutionContext
        ? sessionExecutionContext.toolExecutionModeOverride
        : sessionService.getToolExecutionModeOverride(),
      tags: withInheritedSubagentTags(
        [
          { name: SESSION_TAG_SUBAGENT },
          ...(usesReadOnlyPolicy ? [{ name: READ_ONLY_SESSION_TAG }] : []),
        ],
        sessionExecutionContext?.sessionTags ??
          sessionService.getCurrentSessionTags()
      ),
      title: buildSubagentSessionTitle({
        subagentType,
        taskTitle: description,
      }),
      parentIsInSpecMode,
      parentAutonomyLevel,
      isResume: false,
      cwd:
        remoteTarget?.cwd ??
        dependencies?.workingDirectoryFullPath ??
        getAgentWorkingDirectory(),
      machineId: remoteTarget?.machineId,
      subagentSource: subagent.type,
      complexity,
      imagePaths,
      sessionSource: sessionExecutionContext
        ? sessionExecutionContext.sessionSource
        : sessionService.getSessionSource(),
      sessionLocation: sessionExecutionContext
        ? sessionExecutionContext.sessionLocation
        : sessionService.getSessionLocation(),
      structuredOutputFormat: parameters.outputFormat,
    };
  }

  private static async listAvailableSubagents(): Promise<string[]> {
    try {
      const builtInNames = getBuiltInDroidConfigs().map((d) => d.name);
      const droidLoader = getDroidLoaderSingleton();
      const droids = await droidLoader.loadAllDroids();
      const sessionTags = getSessionService().getCurrentSessionTags();
      const customNames = droids
        .filter(
          (droid) =>
            droid.validationResult.valid &&
            isDroidAvailableInSession(droid.metadata.name, sessionTags)
        )
        .map((droid) => droid.metadata.name)
        .filter((name): name is string => Boolean(name && name.trim().length));
      return [...new Set([...builtInNames, ...customNames])];
    } catch (error) {
      logException(error, '[Tool] Failed to list available subagents');
      return [];
    }
  }
}

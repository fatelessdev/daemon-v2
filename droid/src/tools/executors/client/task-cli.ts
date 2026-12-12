import fs from 'fs';
import path from 'path';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  AgentTurnResultKind,
  SESSION_TAG_AUTOMATION_RUN_CONTEXT,
  SESSION_TAG_LOCAL_ONLY,
  SESSION_TAG_MISSION_V2_SUBAGENT,
  SESSION_TAG_REMOTE_DELEGATIONS,
  SESSION_TAG_READ_ONLY,
  SESSION_TAG_REVIEW_GUIDELINES_CONTEXT,
  SESSION_TAG_SUBAGENT,
  ToolExecutionErrorType,
  type AgentTurnOutcomeEvent,
} from '@factory/common/session';
import {
  SubagentAutonomyLevel,
  type CustomDroid,
  type DroidModel,
} from '@factory/common/settings';
import { JsonRpcRequestError } from '@factory/daemon-sdk';
import { SessionNotFoundError } from '@factory/daemon-sdk/session';
import {
  AUTOMATION_WRITE_TOOL_IDS,
  connectAppTool,
  HUMAN_INPUT_TOOL_IDS,
} from '@factory/droid-core/tools/definitions';
import {
  DraftToolFeedbackType,
  type ComplexityTier,
} from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import {
  type DaemonInitializeSessionRequestParams,
  type DaemonLoadSessionRequestParams,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  AgentTurnCompletionReason,
  DroidWorkingState,
  SessionNotificationType,
  TaskInvocationStatus,
  type OutputFormat,
  type ToolStreamingUpdate,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  type SessionLocation,
  type SessionSource,
  type SessionTag,
  type SessionTagPatch,
  type SystemPromptConfig,
} from '@factory/droid-sdk-core/protocol/session';
import {
  AutonomyLevel,
  DroidInteractionMode,
  InternalErrorDataSchema,
  JsonRpcErrorCode,
  JsonRpcInternalErrorReason,
  type ToolExecutionMode,
} from '@factory/droid-sdk-core/protocol/shared';
import { logException, logInfo, logWarn, Metrics } from '@factory/logging';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import { getFlag } from '@factory/runtime/feature-flags';
import { clampAutonomyLevelToMax } from '@factory/utils/autonomy';
import { getFactoryDirName } from '@factory/utils/environment';
import {
  buildAutomationRunContextTag,
  buildSubagentSessionTitle,
  FUSION_BRIEF_BEGIN_MARKER,
  FUSION_BRIEF_END_MARKER,
  getAutomationRunContext,
  getSessionWorkstreamId,
  isDaemonSessionLimitRefusal,
  isInMissionV2Session,
  TASK_INVOCATION_PROMPT_HEADING,
  TASK_PROMPT_BEGIN_MARKER,
  TASK_PROMPT_END_MARKER,
  TASK_RESULT_GUIDANCE,
  TASK_RESULT_SESSION_ID_PREFIX,
} from '@factory/utils/session';

import { getClientRequestAttribution } from '@/api/config';
import { requiresOrgPolicy } from '@/environment';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import type { TurnCompletion } from '@/exec/types';
import { resolveSubagentSystemPromptAppend } from '@/hooks/buildSystemMessageBlocks';
import {
  FUSION_CHECK_LINE_PRECEDENCE_NOTE,
  FUSION_SIDEKICK_RULES_WAIT_BY_REPLY,
  FUSION_SIDEKICK_RULES_WAIT_IN_FOREGROUND,
  FUSION_TASK_RESULT_TRAILER,
  FUSION_WORKER_BRIEF_NOTE,
  FUSION_WORKER_CONTRACT,
  SKILL_FIRST_GUIDANCE,
} from '@/hooks/constants';
import { FILE_MOD_TOOL_IDS } from '@/hooks/segmentToolUsesByConcurrency';
import { getI18n } from '@/i18n';
import { settleUnlessAborted } from '@/mcp/utils';
import { getRunnableModelIds } from '@/models/availability';
import { isOwnerFusionActive } from '@/models/fusion';
import {
  getFusionHelperModelId,
  getFusionHelperSelection,
  isFusionHelperSystemPrompt,
  isOwnerFusionContext,
} from '@/models/fusionSidekick';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import {
  airgapChildSettings,
  isHackbotAirgapSession,
} from '@/sandbox/hackbotAirgap';
import { DISK_CLEANUP_ADVICE } from '@/runtime/agent/constants';
import { TOOL_EXECUTION_HEARTBEAT_INTERVAL_MS } from '@/services/constants';
import { getHostResourceFailureMessage } from '@/services/daemon/daemonErrorMessages';
import {
  ChildSessionInactivityError,
  SubagentTurnFailedError,
  TaskModelRefusalError,
} from '@/services/daemon/errors';
import { SessionBackedChildRunner } from '@/services/daemon/SessionBackedChildRunner';
import type { ChildTurnResult } from '@/services/daemon/types';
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
import { emitSubagentStopHook } from '@/services/hook-utils';
import { getMcpServiceIfCreated } from '@/services/mcp/McpService';
import {
  getDecompSessionTypeFromTags,
  isDroidAvailableInSession,
  isDelegatedTurnExitSession,
} from '@/services/mission/sessionTags';
import { getHackbotChildInheritance } from '@/services/mission-v2/profile';
import { holdIdlePromptCachePrefix } from '@/services/promptCacheLifetime';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { getBackgroundTaskCompletionInjector } from '@/services/task-invocations/BackgroundTaskCompletionInjector';
import {
  buildTaskBackgroundLaunchResult,
  describeAgentTurnCompletionReason,
  describeStoppedScriptCalls,
  getCompletionReasonFromFinalOutput,
} from '@/services/task-invocations/completion';
import {
  FUSION_WORKER_DEFAULT_TIME_LIMIT_MINUTES,
  TASK_INVOCATION_BACKGROUND_COMPLETION_VERSION,
  TASK_INVOCATION_HANDOFF_GRACE_MS,
  TASK_TIME_LIMIT_GRACE_MS,
} from '@/services/task-invocations/constants';
import { TaskInvocationRejectionReason } from '@/services/task-invocations/enums';
import { cancelActiveTaskDescendants } from '@/services/task-invocations/taskCancellation';
import { getTaskInvocationOutcomeService } from '@/services/task-invocations/TaskInvocationOutcomeService';
import {
  announceTaskChildSettled,
  assertTaskDepthLimit,
  closeFailedTaskLaunchIfLatest,
  getTaskInvocationById,
  getTaskInvocationByChildSessionId,
  getTaskInvocationForChildTurn,
  getTaskInvocation,
  isResumableTaskInvocationStatus,
  markTaskInvocationDaemonReaped,
  markTaskInvocationPromptAccepted,
  markTaskInvocationProcessObserved,
  endTaskInvocation,
  upsertTaskInvocation,
} from '@/services/task-invocations/taskInvocationStore';
import {
  describeInvalidTaskTimeLimit,
  formatTaskElapsedLine,
  getTaskTimeLimitMetadataPatch,
  withTaskTimeLimitMetadata,
} from '@/services/task-invocations/timeLimit';
import type {
  TaskInvocationAdmissionContext,
  TaskInvocationState,
} from '@/services/task-invocations/types';
import { loadLeadConversationSection } from '@/tools/executors/client/taskForkContext';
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

import type { SessionToolLists } from '@factory/common/session/settings';
import type { SessionTagsUpdate } from '@factory/daemon-sdk';
import type { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';

/**
 * The Task call each child session is running in this process. A second call
 * on a running child would cancel the first, so it is refused instead.
 */
const runningTaskCallIdByChildSession = new Map<string, string>();

interface TaskToolParams {
  subagent_type: string;
  description?: string;
  prompt: string;
  image_paths?: string[];
  complexity?: ComplexityTier;
  resume?: string;
  time_limit_minutes?: number;
  /** Internal program-only contract produced from a REPL-authored Zod schema. */
  outputFormat?: OutputFormat;
}

const FUSION_BACKGROUND_WORKER_ERROR =
  'In Fusion, a worker Task must be awaited: its time limit, elapsed line and report check apply only to an awaited worker. Inside a Script, use await tools.Task(...).';

/**
 * Every foreground/background branch derives from this single predicate. A
 * Script decides the mode from how its program used the call. A direct call
 * runs in the background, except in a delegated session (mission worker /
 * subagent exec), which stays foreground: its host process exits as soon as
 * the turn completes (`shouldExitAfterDelegatedTurn`), so a background
 * grandchild would be reaped with the exiting host and its promised
 * completion report could never be delivered. Only a direct call reads the
 * ambient session tags, and it runs inside the session that owns them.
 *
 * A Fusion lead's direct worker call also runs in the foreground: its time
 * limit, elapsed line and report trailer exist only there.
 */
function shouldRunInBackground(
  dependencies: CliClientToolDependencies,
  fusionWorker: boolean
): boolean {
  if (dependencies.runTaskInBackground !== undefined) {
    return dependencies.runTaskInBackground;
  }
  if (fusionWorker) return false;
  return !isDelegatedTurnExitSession(
    getSessionService().getCurrentSessionTags()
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

type ModelRefusal = TaskModelRefusalError['refusal'];

interface SubagentModelSelection {
  modelId?: string;
  reasoningEffort?: ReasoningEffort;
  complexity?: ComplexityTier;
}

interface StreamJsonRpcTaskConfig {
  sessionId: string;
  /** Whether the child is a worker for an owner session in Fusion. */
  fusionWorker: boolean;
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
   * The resuming parent's current tool lists, set only on a resume: they
   * bring the child's saved lists under the parent's before it runs.
   */
  parentToolLists?: Required<SessionToolLists>;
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
  /**
   * Whether the child runs with confirmations skipped. Sent on both init and
   * load so a resumed child follows the parent's current run, not the run
   * that created it.
   */
  skipPermissionsUnsafe: boolean;
  isResume: boolean;
  cwd: string;
  subagentSource: 'built_in' | 'custom';
  /** Tier that shaped the child's model and reasoning; built-ins only. */
  complexity?: ComplexityTier;
  imagePaths: string[] | undefined;
  sessionSource?: SessionSource;
  sessionLocation?: SessionLocation;
  structuredOutputFormat?: OutputFormat;
  /**
   * Why no child may be created for this launch: the droid's pinned model and
   * its configured fallback are both unavailable. A replay re-attaching to its
   * child keeps the model the child launched on, so it is not refused.
   */
  modelRefusal?: ModelRefusal;
  /**
   * The droid's pinned model, when a child created for this launch runs on
   * the pin's configured fallback instead.
   */
  replacedPinnedModel?: string;
}

// Fallback activity-silence watchdog for foreground subagents. Used only when
// no configured subagent inactivity timeout is available.
const FOREGROUND_SUBAGENT_INACTIVITY_TIMEOUT_MS = 15 * 60 * 1000;
const SUBAGENT_DISABLED_TOOL_IDS = [...HUMAN_INPUT_TOOL_IDS];
const SUBAGENT_STOPPED_BY_USER_RESULT =
  'The subagent was stopped by the user before it finished.';
const SUBAGENT_STOPPED_AT_LIMIT_NO_REPORT =
  'The subagent was stopped at its time limit before it wrote a report.';

const SUBAGENT_SESSION_CONTRACT = `Subagent contract:
- Treat parent-supplied context as authoritative; do not repeat completed exploration without a reason.
- Re-read a file when the parent asks for a fresh read, when its contents may have changed, or to validate a result; always read a file fresh before editing it.
- Complete only the assigned work, then stop. Do not pursue tangents.
- ${SKILL_FIRST_GUIDANCE}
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
  contract: string,
  parentIsInSpecMode: boolean,
  parentAppend: string | undefined
): string {
  // Per-machine and per-turn details stay in the child's own
  // formatSystemReminder, so identical inputs produce identical,
  // cache-shareable prompts across siblings.
  const childPrompt = [
    droidSystemPrompt.trim(),
    '',
    contract,
    ...(parentIsInSpecMode
      ? [
          '',
          'The parent is in Spec Mode. Use only read-only operations and low-risk shell commands. Do not edit or create files or spawn subagents; return analysis and concrete findings.',
        ]
      : []),
  ].join('\n');
  // The CLI append is left to the child's runtime, which applies it per turn.
  return parentAppend ? `${childPrompt}\n\n${parentAppend}` : childPrompt;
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
  fusionWorker,
  leadConversation = [],
}: {
  subagentType: string;
  complexity?: ComplexityTier;
  description?: string;
  imagePaths?: string[];
  prompt: string;
  parentIsInSpecMode: boolean;
  fusionWorker: boolean;
  /** Prompt lines carrying the lead's conversation, placed before the task. */
  leadConversation?: readonly string[];
}): string {
  return [
    TASK_INVOCATION_PROMPT_HEADING,
    '',
    ...(fusionWorker
      ? []
      : [
          `Subagent type: ${subagentType}`,
          ...(complexity ? [`Task complexity: ${complexity}`] : []),
        ]),
    ...(description ? [`Task description: ${description}`] : []),
    // A Fusion worker's system prompt covers what these lines say.
    ...(fusionWorker
      ? []
      : [
          '',
          '## Context',
          'Use supplied context as authoritative. Do not repeat completed work.',
          'Stay within this assignment; if blocked, report the gap.',
        ]),
    ...(parentIsInSpecMode
      ? [
          ...(fusionWorker ? [''] : []),
          'The parent is in Spec Mode: remain read-only and do not spawn subagents.',
        ]
      : []),
    ...buildForwardedImageSection(imagePaths, 'initial'),
    ...leadConversation,
    '',
    '## Task',
    fusionWorker ? FUSION_BRIEF_BEGIN_MARKER : TASK_PROMPT_BEGIN_MARKER,
    prompt,
    fusionWorker ? FUSION_BRIEF_END_MARKER : TASK_PROMPT_END_MARKER,
    ...(fusionWorker ? ['', FUSION_WORKER_BRIEF_NOTE] : []),
  ].join('\n');
}

/**
 * The marker a Task subagent under a Missions v2 session carries, with the
 * workstream it spends from when the parent has one.
 */
function buildMissionV2SubagentTag(
  workstreamId: string | undefined
): SessionTag {
  return {
    name: SESSION_TAG_MISSION_V2_SUBAGENT,
    ...(workstreamId && { metadata: { missionId: workstreamId } }),
  };
}

/**
 * A subagent of a delegated run stays delegated: inherit the parent's
 * `remote-delegations` tag so tag-gated tools (AskUser, ExitSpecMode) stay
 * disabled for the whole delegation tree. A subagent of a local-only session
 * stays local-only, so delegated work is not synced either. A subagent anywhere under a Missions v2 session is
 * marked as such, so it keeps the workstream guidance without the parent's
 * mission role but with its workstream, so its usage counts toward the
 * workstream's budget. A subagent of an automation run (or of such a
 * subagent) carries the run-context marker, never the run tag itself, so its
 * memory edits count as the run's without the session being listed as a
 * run. Other session tags do not propagate.
 */
function withInheritedSubagentTags(
  tags: SessionTag[],
  parentTags: readonly SessionTag[] | undefined,
  parentSessionId: string | undefined
): SessionTag[] {
  const delegationTag = parentTags?.find(
    (tag) => tag.name === SESSION_TAG_REMOTE_DELEGATIONS
  );
  const runContext = getAutomationRunContext(parentTags, parentSessionId);
  const isLocalOnly = parentTags?.some(
    (tag) => tag.name === SESSION_TAG_LOCAL_ONLY
  );
  const hasReviewGuidelinesContext =
    parentTags?.some(
      (tag) => tag.name === SESSION_TAG_REVIEW_GUIDELINES_CONTEXT
    ) === true &&
    !tags.some((tag) => tag.name === SESSION_TAG_REVIEW_GUIDELINES_CONTEXT);
  return [
    ...tags,
    ...(delegationTag ? [delegationTag] : []),
    ...(isLocalOnly ? [{ name: SESSION_TAG_LOCAL_ONLY }] : []),
    ...(isInMissionV2Session(parentTags)
      ? [
          buildMissionV2SubagentTag(
            getSessionWorkstreamId(parentTags, parentSessionId)
          ),
        ]
      : []),
    ...(hasReviewGuidelinesContext
      ? [{ name: SESSION_TAG_REVIEW_GUIDELINES_CONTEXT }]
      : []),
    ...(runContext ? [buildAutomationRunContextTag(runContext)] : []),
  ];
}

function isAutomationRunContextTag(tag: Pick<SessionTag, 'name'>): boolean {
  return tag.name === SESSION_TAG_AUTOMATION_RUN_CONTEXT;
}

/** Whether two optional tags carry the same name and metadata (both absent counts as same). */
function isSameTag(
  left: SessionTag | undefined,
  right: SessionTag | undefined
): boolean {
  if (left === undefined || right === undefined) {
    return left === right;
  }
  const leftEntries = Object.entries(left.metadata ?? {});
  const rightMetadata = right.metadata ?? {};
  return (
    left.name === right.name &&
    leftEntries.length === Object.keys(rightMetadata).length &&
    leftEntries.every(([key, value]) => rightMetadata[key] === value)
  );
}

const isSameToolIdList = (left: string[], right: string[]) =>
  left.length === right.length &&
  left.every((id, index) => id === right[index]);

/**
 * The tool-list settings that put a resumed child under its resuming parent's
 * current lists the way a new child is put under them, holding only the lists
 * that change. The child takes the parent's restrict list as its own, and its
 * opt-in grants are derived again from the parent's grant for the tools its
 * droid lists. Disabled lists are unioned instead: the child's list carries
 * its droid's own scoping, which a resume has no droid definition to rebuild.
 */
function getResumedChildToolListUpdates({
  child,
  parent,
}: {
  child: SessionToolLists;
  parent: Required<SessionToolLists>;
}): SessionToolLists {
  const childDisabled = child.disabledToolIds ?? [];
  const addedDisabled = [...new Set(parent.disabledToolIds)].filter(
    (id) => !childDisabled.includes(id)
  );
  const childEnabled = child.enabledToolIds ?? [];
  const listedTools = DroidValidator.withoutListedGrantedToolIds(childEnabled);
  const nextEnabled = [
    ...listedTools,
    ...DroidValidator.getListedGrantedToolIds(
      listedTools,
      parent.enabledToolIds
    ),
  ];
  return {
    ...(addedDisabled.length > 0 && {
      disabledToolIds: [...childDisabled, ...addedDisabled],
    }),
    ...(!isSameToolIdList(
      child.restrictToolIds ?? [],
      parent.restrictToolIds
    ) && {
      restrictToolIds: parent.restrictToolIds,
    }),
    ...(!isSameToolIdList(childEnabled, nextEnabled) && {
      enabledToolIds: nextEnabled,
    }),
  };
}

function withSubagentCallingMetadata({
  tags,
  callingSessionId,
  callingToolUseId,
  rootTurnId,
}: {
  tags: SessionTag[];
  callingSessionId: string;
  callingToolUseId: string;
  /** The turn the child reports as its root for usage analytics, when known. */
  rootTurnId: string | undefined;
}): SessionTag[] {
  const callingMetadata = {
    callingSessionId,
    callingToolUseId,
    ...(rootTurnId && { rootTurnId }),
  };
  let foundSubagentTag = false;
  const nextTags = tags.map((tag) => {
    if (tag.name !== SESSION_TAG_SUBAGENT) {
      return tag;
    }

    foundSubagentTag = true;
    return {
      ...tag,
      metadata: { ...(tag.metadata ?? {}), ...callingMetadata },
    };
  });

  if (foundSubagentTag) {
    return nextTags;
  }

  return [
    ...nextTags,
    { name: SESSION_TAG_SUBAGENT, metadata: callingMetadata },
  ];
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
 * with text qualify. A cancellation, a permission denial, an explicit error,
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
    case AgentTurnCompletionReason.NoApproverAvailable:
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
    case AgentTurnCompletionReason.HostResourcesExhausted:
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
 * output-bearing terminations. A failed turn throws `SubagentTurnFailedError`
 * so the executor relays it as the Task result; a cancellation throws
 * `ToolAbortError`.
 * `ProcessExit` prefers any recovered output over failing, so a child that
 * finished before its process exited is not reported as an abort. An explicit
 * `Error` always fails: the child's last text predates the failure (it may
 * be a report whose Script runs were then stopped as lost), so returning it
 * would pass the failure off to the parent as a result.
 *
 * `keepParentOnCancel` turns a child stopped on its own (from the Droids
 * view or a session's roster) into a result for the parent instead of an
 * abort of the parent's turn. Callers pass false when the parent itself was
 * interrupted.
 */
function resolveForegroundSubagentOutcome({
  reason,
  finalText,
  sessionId,
  notificationType,
  diagnosticErrorType,
  keepParentOnCancel = false,
  stoppedAtLimit = false,
}: {
  reason: AgentTurnCompletionReason | undefined;
  finalText: string;
  sessionId: string;
  notificationType?: SessionNotificationType;
  diagnosticErrorType?: string;
  keepParentOnCancel?: boolean;
  stoppedAtLimit?: boolean;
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
      if (stoppedAtLimit) {
        return trimmed && !isErrorMarker
          ? finalText
          : SUBAGENT_STOPPED_AT_LIMIT_NO_REPORT;
      }
      if (!keepParentOnCancel) {
        throw new ToolAbortError();
      }
      return trimmed && !isErrorMarker
        ? `${SUBAGENT_STOPPED_BY_USER_RESULT}\n\nPartial output:\n${finalText}`
        : SUBAGENT_STOPPED_BY_USER_RESULT;
    case AgentTurnCompletionReason.PermissionRejected:
      throw new SubagentTurnFailedError(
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
      throw new SubagentTurnFailedError(
        'Subagent process exited before producing any output',
        {
          sessionId,
          ...(notificationType ? { notificationType } : {}),
          reason,
        }
      );
    case AgentTurnCompletionReason.Error:
      throw new SubagentTurnFailedError(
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
    case AgentTurnCompletionReason.NoApproverAvailable:
    case AgentTurnCompletionReason.HostResourcesExhausted:
      throw new SubagentTurnFailedError(
        describeAgentTurnCompletionReason(reason),
        {
          sessionId,
          ...(notificationType ? { notificationType } : {}),
          reason,
          ...(diagnosticErrorType ? { diagnosticErrorType } : {}),
        }
      );
    default:
      if (isErrorMarker) {
        throw new SubagentTurnFailedError(
          'Subagent session reported an error',
          {
            sessionId,
            ...(notificationType ? { notificationType } : {}),
            ...(diagnosticErrorType ? { diagnosticErrorType } : {}),
          }
        );
      }
      return trimmed ? finalText : foregroundEmptyResultFallback(sessionId);
  }
}

/**
 * The delegation message for a daemon's refusal to start a Task child without
 * its organization's policy, or undefined for any other failure. A credential
 * the policy request rejected is refused with the code of the daemon's own
 * authentication failures, and told apart by the refusal's reason.
 */
function orgPolicyRefusalOf(
  error: JsonRpcRequestError
): 'orgPolicyUnconfirmed' | 'credentialRejected' | undefined {
  if (
    InternalErrorDataSchema.safeParse(error.error.data).data?.reason !==
    JsonRpcInternalErrorReason.OrgPolicyUnconfirmed
  ) {
    return undefined;
  }
  return error.error.code === JsonRpcErrorCode.AUTHENTICATION_ERROR
    ? 'credentialRejected'
    : 'orgPolicyUnconfirmed';
}

type TaskCliResult = string | Record<string, unknown> | ToolStreamingUpdate;

/** The fields every open of a Task child carries, in both daemon opens. */
type ChildOpen = Pick<
  DaemonInitializeSessionRequestParams & DaemonLoadSessionRequestParams,
  'sessionId' | 'requireOrgPolicy'
>;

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
    // Input validation accepts unknown keys, so a model replaying history from
    // when Task could run remotely would otherwise run the subagent here.
    if ('machine_name' in parameters) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError:
          'machine_name is no longer supported: Task subagents always run on this machine. Omit machine_name to run the subagent here; to run an agent on another computer, use SpawnAgent where it is available.',
        userError: 'Task subagents can no longer run on another computer',
      };
      return;
    }

    try {
      if (dependencies.abortSignal?.aborted) {
        throw new ToolAbortError();
      }

      const callerSessionId =
        dependencies.sessionId ?? getSessionService().getCurrentSessionId();
      // Before image filesystem stats, and for resume calls too: a Task call
      // from a subagent that escapes the catalog rule is still refused.
      if (callerSessionId) {
        assertTaskDepthLimit(callerSessionId);
      }

      const ownerFusionActive = isOwnerFusionActive(dependencies);
      const previousInvocation = parameters.resume
        ? getTaskInvocationByChildSessionId(parameters.resume)
        : undefined;
      if (
        isHackbotAirgapSession() &&
        parameters.resume &&
        (!callerSessionId ||
          previousInvocation?.parentSessionId !== callerSessionId)
      ) {
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.InvalidParameterLLMError,
          llmError: 'an airgapped Task can only resume its own subagent',
          userError: 'an airgapped Task can only resume its own subagent',
        };
        return;
      }
      // A resume keeps the worker type its first call recorded.
      const fusionWorker =
        ownerFusionActive &&
        (previousInvocation?.subagentType ?? parameters.subagent_type) ===
          'worker';
      const runInBackground = shouldRunInBackground(dependencies, fusionWorker);
      if (fusionWorker && runInBackground) {
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.InvalidParameterLLMError,
          llmError: FUSION_BACKGROUND_WORKER_ERROR,
          userError: 'A Fusion worker Task must be awaited',
        };
        return;
      }

      // Only a Fusion context has Task time limits; elsewhere the field is
      // ignored like any other input the schema does not declare.
      const fusionContext = isOwnerFusionContext(dependencies);
      const timeLimitError =
        !fusionContext || parameters.time_limit_minutes === undefined
          ? undefined
          : describeInvalidTaskTimeLimit(
              parameters.time_limit_minutes,
              runInBackground
            );
      if (timeLimitError) {
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.InvalidParameterLLMError,
          llmError: timeLimitError,
          userError: 'Invalid Task time limit',
        };
        return;
      }

      const { time_limit_minutes: _timeLimitMinutes, ...withoutTimeLimit } =
        parameters;
      const resolvedParameters: TaskToolParams = fusionContext
        ? { ...parameters }
        : withoutTimeLimit;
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

      const streamConfig = await TaskCliExecutor.buildStreamJsonRpcTaskConfig(
        resolvedParameters,
        dependencies,
        { ownerFusionActive, fusionWorker, previousInvocation }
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
      if ('llmError' in streamConfig) {
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.InvalidParameterLLMError,
          llmError: streamConfig.llmError,
          userError: streamConfig.userError,
        };
        return;
      }

      const childSessionId = streamConfig.sessionId;
      const runningCallId = runningTaskCallIdByChildSession.get(childSessionId);
      const callId = dependencies.toolCallId ?? generateUUID();
      if (runningCallId !== undefined && runningCallId !== callId) {
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.InvalidParameterLLMError,
          llmError: `Subagent session ${childSessionId} is still running in Task call ${runningCallId}. Wait for that call to return, then resume the subagent again.`,
          userError: 'This subagent is still running in another Task call',
        };
        return;
      }
      const registersCall = runningCallId === undefined;
      if (registersCall) {
        runningTaskCallIdByChildSession.set(childSessionId, callId);
      }

      Metrics.addToCounter(Metric.CUSTOM_DROID_INVOKED_COUNT, 1, {
        source: streamConfig.subagentSource,
        complexityTier:
          streamConfig.subagentSource === 'built_in'
            ? (resolvedParameters.complexity ?? 'default')
            : 'default',
      });

      try {
        yield* this.runViaStreamJsonRpc({
          config: streamConfig,
          parameters: resolvedParameters,
          dependencies,
        });
      } finally {
        if (registersCall) {
          runningTaskCallIdByChildSession.delete(childSessionId);
        }
      }
    } catch (error) {
      if (error instanceof ToolAbortError) {
        throw error;
      }
      yield* TaskCliExecutor.failureFeedback(error);
    }
  }

  /**
   * The feedback a failed call hands its caller. A depth or lineage
   * rejection, or a refused model, is expected control flow, so it gets the
   * localized user message and the model-facing guidance without being logged
   * as an exception. Every other failure is logged, except a
   * `SubagentTurnFailedError`, which is the child turn's own terminal outcome
   * already carried by the Task result, and a host failure, which the daemon
   * already logged. The Script calls the child's close stopped follow the
   * failure they came with.
   */
  private static *failureFeedback(
    error: unknown,
    stoppedScriptCalls?: readonly string[]
  ): Generator<DraftToolFeedback<TaskCliResult, ToolStreamingUpdate>> {
    const delegationRejection =
      TaskCliExecutor.describeDelegationRejection(error);
    if (delegationRejection) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: delegationRejection.errorType,
        llmError: delegationRejection.llmError,
        userError: delegationRejection.userError,
      };
      return;
    }

    const errorObject =
      error instanceof Error ? error : new Error(String(error));
    // Any daemon request of the call can fail for lack of host resources (a
    // full disk, a read-only filesystem, no memory), not only starting the
    // child, so the daemon's diagnosis names no operation.
    const hostFailure = getHostResourceFailureMessage(error);
    const errorMessage = hostFailure || errorObject.message || 'Unknown error';

    // A child turn's own terminal outcome is relayed below as the Task
    // result; only failures of this executor's machinery are exceptions.
    if (!hostFailure && !(error instanceof SubagentTurnFailedError)) {
      logException(errorObject, '[Tool] Task tool execution failed');
    }

    yield {
      type: DraftToolFeedbackType.Result,
      isError: true,
      errorType: hostFailure
        ? ToolExecutionErrorType.EnvironmentStateError
        : ToolExecutionErrorType.ToolInternalError,
      // A full disk's refusal advises a person to free space; the model's
      // cleanup stays within the advice a low disk already gives it.
      llmError: `Error running task subagent: ${errorMessage}${
        hostFailure ? `\nFor a full disk: ${DISK_CLEANUP_ADVICE}` : ''
      }${
        stoppedScriptCalls
          ? `\n${describeStoppedScriptCalls(stoppedScriptCalls)}`
          : ''
      }`,
      userError: `Failed to run task: ${errorMessage}`,
    };
  }

  /**
   * Map a Task depth/lineage `MetaError`, or a daemon's refusal to start the
   * child (at its session limit, or for want of the organization's policy or
   * a credential it accepts) to model-facing guidance, a localized user
   * message and the type the failure is reported under, or undefined when the
   * error is unrelated. Keeps the fixed reason code for control flow while
   * rendering a translated, content-free message.
   */
  private static describeDelegationRejection(error: unknown):
    | {
        llmError: string;
        userError: string;
        errorType: ToolExecutionErrorType;
      }
    | undefined {
    const t = getI18n().t;
    if (error instanceof TaskModelRefusalError) {
      return {
        ...error.refusal,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
      };
    }
    if (isDaemonSessionLimitRefusal(error)) {
      // The daemon's own message tells the model when to retry. The user
      // message quotes no number: the refusal's `limit` is the daemon's total
      // ceiling, and a Task is refused below it.
      return {
        llmError: error.error.message,
        userError: t('common:taskDelegation.sessionLimit'),
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
      };
    }
    if (error instanceof JsonRpcRequestError) {
      const refusal = orgPolicyRefusalOf(error);
      if (refusal !== undefined) {
        return {
          llmError: error.error.message,
          userError: t(`common:taskDelegation.${refusal}`),
          errorType: ToolExecutionErrorType.EnvironmentStateError,
        };
      }
    }
    if (!(error instanceof MetaError)) {
      return undefined;
    }
    switch (error.metadata?.reason) {
      case TaskInvocationRejectionReason.DepthLimit:
      case TaskInvocationRejectionReason.LineageTooDeep:
      case TaskInvocationRejectionReason.LineageCycle:
        return {
          llmError: error.message,
          userError: t('common:taskDelegation.unavailable'),
          errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        };
      default:
        return undefined;
    }
  }

  private async *runViaStreamJsonRpc({
    config,
    parameters,
    dependencies,
  }: {
    config: StreamJsonRpcTaskConfig;
    parameters: TaskToolParams;
    dependencies: CliClientToolDependencies;
  }): AsyncGenerator<DraftToolFeedback<TaskCliResult, ToolStreamingUpdate>> {
    const startedAt = Date.now();
    const adapter = new DelegationCore();
    const completionInjector = getBackgroundTaskCompletionInjector();
    const parentSessionId =
      dependencies.sessionId ?? getSessionService().getCurrentSessionId();
    const toolCallId = dependencies.toolCallId;
    const rootTurnId = dependencies.attribution?.rootTurnId;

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
        sessionService.getSessionAutonomyMode(),
      toolCallId,
      taskName: parameters.description?.trim() || parameters.subagent_type,
    };
    const effectiveConfig = config;
    const runInBackground = shouldRunInBackground(
      dependencies,
      config.fusionWorker
    );
    const resumedInvocation = config.isResume
      ? getTaskInvocationByChildSessionId(config.sessionId)
      : undefined;
    // A Fusion worker piece the lead launched without a limit still gets one,
    // so a single oversized handoff cannot run unbounded.
    const timeLimitMinutes =
      parameters.time_limit_minutes ??
      (!runInBackground && config.fusionWorker
        ? FUSION_WORKER_DEFAULT_TIME_LIMIT_MINUTES
        : undefined);
    const timeLimit =
      timeLimitMinutes === undefined
        ? undefined
        : {
            minutes: timeLimitMinutes,
            deadlineAt: startedAt + timeLimitMinutes * 60_000,
            isDefault: parameters.time_limit_minutes === undefined,
          };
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
    // Refused before anything is recorded. A re-attached child keeps the
    // model it launched on.
    if (!existingInvocation && config.modelRefusal) {
      throw new TaskModelRefusalError(config.modelRefusal);
    }
    const childSessionId =
      existingInvocation?.childSessionId ?? effectiveConfig.sessionId;
    // Any of these opens can launch the child's worker, which then holds the
    // child's work for the organization's policy as this worker's launch did.
    const childOpen = requiresOrgPolicy()
      ? ({
          sessionId: childSessionId,
          requireOrgPolicy: true,
        } satisfies ChildOpen)
      : ({ sessionId: childSessionId } satisfies ChildOpen);
    const promptMessageId =
      existingInvocation?.promptMessageId ??
      inFlightResumedInvocation?.promptMessageId ??
      generateUUID();
    // The child echoes this id on whatever answers the prompt (its recorded
    // message, a refusal notice, a discard), which is how the completion
    // injector tells the prompt's fate from another prompt's with the same
    // text. A retry sends the same message id under a fresh request id.
    const promptRequestId = generateUUID();

    // A subagent auto-rejects permission prompts (instead of forwarding them)
    // when the parent itself auto-rejects, the parent is an ACP session (no
    // permission surface for delegated subagents), or it runs under a
    // one-shot `droid exec` root (no client to forward to), whatever its output
    // format. The last case is needed because a human top-level `droid exec`
    // is no longer flagged itself, so its in-process subagents can't inherit
    // "no approver" via the flag. A subagent that may skip confirmations never
    // prompts; one kept gated by resolveSubagentSkipPermissionsUnsafe must be
    // rejected, not approved by a root that skips its own confirmations.
    const subagentAutoRejectPermissionRequests =
      (dependencies.sessionExecutionContext?.autoRejectPermissionRequests ??
        getSessionService().autoRejectPermissionRequests()) ||
      getSessionService().isAcpSession() ||
      getDroidRuntimeService().isNonInteractiveCLIMode();
    const disableBuiltinSkills =
      dependencies.sessionExecutionContext?.disableBuiltinSkills ??
      (getSessionService().areBuiltinSkillsDisabled() ? true : undefined);

    // Loads the child without this parent's policy: auto-rejection and
    // disabled skills latch on an active session, and structured output is
    // a per-parent contract, so none of it may touch a child this parent is
    // not admitted to yet. The organization's policy is not this parent's,
    // so the probe carries it too.
    const probeChild = () => adapter.loadSession(childOpen);
    const loadChild = () =>
      adapter.loadSession({
        ...childOpen,
        autoRejectPermissionRequests: subagentAutoRejectPermissionRequests,
        skipPermissionsUnsafe: effectiveConfig.skipPermissionsUnsafe,
        ...(effectiveConfig.structuredOutputFormat !== undefined && {
          structuredOutputFormat: effectiveConfig.structuredOutputFormat,
        }),
        ...(disableBuiltinSkills !== undefined && {
          disableBuiltinSkills,
        }),
        sessionSource: effectiveConfig.sessionSource,
        sessionLocation: effectiveConfig.sessionLocation,
      });
    // Set when a child this call creates runs on its droid's configured
    // fallback. A re-attached child keeps the model it launched on, so it
    // sets nothing.
    let modelFallbackReminder: string | undefined;
    const initializeChild = async () => {
      // A replayed Pending row whose child was never created reaches here
      // past the refusal above, which only a new launch meets.
      if (effectiveConfig.modelRefusal) {
        throw new TaskModelRefusalError(effectiveConfig.modelRefusal);
      }
      const { settings } = await adapter.initializeSession({
        ...childOpen,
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
        disabledToolIds: effectiveConfig.disabledToolIds,
        restrictToolIds: effectiveConfig.restrictToolIds,
        ...(effectiveConfig.toolExecutionMode !== undefined && {
          toolExecutionMode: effectiveConfig.toolExecutionMode,
        }),
        tags: withTaskTimeLimitMetadata(
          withSubagentCallingMetadata({
            tags: effectiveConfig.tags,
            callingSessionId: parentSessionId,
            callingToolUseId: toolCallId,
            rootTurnId,
          }),
          timeLimit
        ),
        title: effectiveConfig.title,
        autoRejectPermissionRequests: subagentAutoRejectPermissionRequests,
        skipPermissionsUnsafe: effectiveConfig.skipPermissionsUnsafe,
        structuredOutputFormat: effectiveConfig.structuredOutputFormat,
        sessionSource: effectiveConfig.sessionSource,
        sessionLocation: effectiveConfig.sessionLocation,
        ...(disableBuiltinSkills !== undefined && { disableBuiltinSkills }),
        // Daemon (Hackbot ADR-0003): a subagent of an airgapped run is
        // airgapped too.
        ...airgapChildSettings(),
        ...getHackbotChildInheritance('task'),
        sessionOriginHint: undefined,
      });
      const pinned = effectiveConfig.replacedPinnedModel;
      if (pinned === undefined) return;
      // The child settles its own model (a legacy fallback starts on its
      // replacement), so both notices name the one it started with: a Spec
      // Mode child runs its spec slot when it has one.
      const fallback =
        (effectiveConfig.parentIsInSpecMode && settings.specModeModelId) ||
        settings.modelId;
      const droid = parameters.subagent_type;
      modelFallbackReminder = `Droid ${droid} is running on ${fallback}: its model ${pinned} is not available in this session.`;
      // The child exists by now, and its launch does not depend on the
      // user's notice: one that cannot be written is logged, not thrown.
      try {
        await sessionService.appendUserOnlySystemMessage(
          getI18n().t('common:taskDelegation.droidModelFallback', {
            droid,
            pinned,
            fallback,
          }),
          { sessionId: parentSessionId }
        );
      } catch (error) {
        logException(
          error,
          '[Tool] Failed to write the Task model fallback notice',
          { sessionId: parentSessionId }
        );
      }
    };

    const parentRunContextTag = effectiveConfig.tags.find(
      isAutomationRunContextTag
    );
    const parentAutomationRunSessionId =
      parentRunContextTag?.metadata?.runSessionId;
    let loadResult: Awaited<ReturnType<typeof adapter.loadSession>> | undefined;
    // While the child is still working a turn for its earlier parent, its
    // run-context marker cannot change under it: a memory-tool call later in
    // that turn would be attributed to this parent's run (or treated as the
    // user's edit when this parent is outside a run). Decided under the
    // child's generation lock together with publishing this invocation, so
    // two parents resuming an idle child at once cannot both get through:
    // the first to publish holds the child (its Pending invocation counts as
    // live while its process lease holds) and the second is refused, with
    // nothing published, so the live invocation stays the child's latest and
    // a retry still sees it. Refused, not deferred, so the resuming parent
    // learns why its prompt did not land. The marker only matters to the
    // automation file tools (their writer attribution and the run's
    // file-write guard read it), so with them off the resume behaves as it
    // always has.
    // The ledger alone does not settle whether a turn is live: a Running
    // invocation outlives its turn after a daemon reap, and a reaped child
    // can be working again once its parent re-attached, while a Pending one
    // whose lease lapsed can still be mid-turn when the acceptance was never
    // persisted. So the child's own working state decides, which needs the
    // child loaded, and a Pending generation's held lease counts as live on
    // top of it. A child this process cannot observe counts as working.
    const runContextFenced = getFlag(FactoryFeatureFlags.AutomationMemoryTools);
    const isLiveGeneration = (
      generation: TaskInvocationState | undefined
    ): generation is TaskInvocationState =>
      generation !== undefined &&
      isResumableTaskInvocationStatus(generation.status) &&
      generation.completionReason === undefined;
    const worksForAnotherRun = (
      generation: TaskInvocationState | undefined
    ): generation is TaskInvocationState =>
      isLiveGeneration(generation) &&
      generation.parentSessionId !== parentSessionId &&
      generation.automationRunSessionId !== parentAutomationRunSessionId;
    // A re-attach has no resumedInvocation, but its child may be held by
    // another run's generation just the same.
    const latestChildGeneration =
      resumedInvocation ??
      (existingInvocation
        ? getTaskInvocationByChildSessionId(childSessionId)
        : undefined);
    // Whether two ledger reads saw the same publish of a generation: a
    // re-attach republishes a row under its id with a new publish time, and
    // a record an older CLI wrote has only its last write to go by.
    const isSamePublish = (
      left: TaskInvocationState | undefined,
      right: TaskInvocationState | undefined
    ): boolean =>
      left?.taskInvocationId === right?.taskInvocationId &&
      (left?.publishedAt ?? left?.updatedAt) ===
        (right?.publishedAt ?? right?.updatedAt);
    // The ledger only holds the generations published on this computer, and
    // a child is driven from whichever computer last resumed it: one launched
    // here from elsewhere has no generation here, and one this computer
    // finished with can be working again for a parent over there behind a
    // terminal row. So the child's persisted marker says which run it works
    // for, and a live generation here yields to it: a parent outside any run
    // that took the child over there removes the marker, so its absence is
    // no proof that this parent's own generation still owns the child, and
    // a Running row of another run here can be stale the same way, left by
    // a daemon reap after a computer over there resumed the child for the
    // run now resuming it from here, which the marker names. A pending or
    // just-written foreign generation keeps its fence whatever the marker
    // says: its marker is still to be written. The marker only fences while
    // the child is working, so a child that merely predates the marker is
    // admitted once idle.
    let persistedMarkerNamesAnotherRun = false;
    if (
      runContextFenced &&
      (effectiveConfig.isResume || existingInvocation !== undefined)
    ) {
      // Read through the same parser as the memory guard and the writer
      // resolver, so a marker they treat as none (an empty run id) is none
      // here too. A Pending invocation whose child was never initialized
      // (its parent went away between publishing and initializing it) has
      // no session to probe: nobody can be working it, so nothing fences,
      // and the load below initializes it.
      let childExists = true;
      let probedTags: readonly SessionTag[] | undefined;
      try {
        probedTags = (await probeChild()).settings.tags;
      } catch (error) {
        if (
          !(
            existingInvocation?.status === TaskInvocationStatus.Pending &&
            !effectiveConfig.isResume &&
            error instanceof SessionNotFoundError
          )
        ) {
          throw error;
        }
        childExists = false;
      }
      const persistedRunSessionId = getAutomationRunContext(
        probedTags,
        childSessionId
      )?.runSessionId;
      persistedMarkerNamesAnotherRun =
        childExists && persistedRunSessionId !== parentAutomationRunSessionId;
    }
    const admitRunContextHandoff = ({
      latestChildInvocation,
      latestChildInvocationLeaseHeld,
    }: TaskInvocationAdmissionContext): void => {
      if (!runContextFenced) {
        return;
      }
      const foreignGeneration = worksForAnotherRun(latestChildInvocation)
        ? latestChildInvocation
        : undefined;
      // A generation published moments ago is mid-handoff: its parent is
      // between publishing and the settings and prompt that start the turn,
      // during which the child still reads idle. The grace runs from the
      // publish, not from the row's last write: a reap's provenance and a
      // lease renewal move `updatedAt` with no handoff behind them. A record
      // an older CLI wrote has only `updatedAt`.
      const handingOff =
        foreignGeneration !== undefined &&
        Date.now() -
          (foreignGeneration.publishedAt ?? foreignGeneration.updatedAt) <
          TASK_INVOCATION_HANDOFF_GRACE_MS;
      const publishing =
        foreignGeneration?.status === TaskInvocationStatus.Pending &&
        latestChildInvocationLeaseHeld;
      // The marker was probed against the generation the ledger showed
      // before the lock. A foreign generation the lock shows in its place,
      // published or republished since, may have written its own marker
      // after the probe, so the snapshot says nothing about it: the child's
      // working state decides, as for a marker that names another run.
      const markerSnapshotStale =
        foreignGeneration !== undefined &&
        !isSamePublish(latestChildGeneration, foreignGeneration);
      // A foreign generation past its handoff whose child's marker names
      // this parent's run is a stale row (see above): the child works for
      // this run, from wherever it was last resumed.
      const foreignGenerationHoldsChild =
        foreignGeneration !== undefined &&
        (handingOff ||
          publishing ||
          markerSnapshotStale ||
          persistedMarkerNamesAnotherRun);
      if (!foreignGenerationHoldsChild && !persistedMarkerNamesAnotherRun) {
        return;
      }
      const childWorking =
        adapter
          .getSessionStateManager()
          .getSessionManager(childSessionId)
          ?.getDroidWorkingState() !== DroidWorkingState.Idle;
      const turnInFlight = childWorking || handingOff || publishing;
      if (turnInFlight) {
        throw new MetaError(
          'Cannot resume this subagent under a different automation run context while it is still working for its previous parent; wait for its current turn to finish, then resume it again',
          {
            sessionId: childSessionId,
            reason: 'automation_run_context_busy',
            displayToUser: true,
          }
        );
      }
    };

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
        ...(parentAutomationRunSessionId !== undefined && {
          automationRunSessionId: parentAutomationRunSessionId,
        }),
        promptMessageId,
        ...(inFlightResumedInvocation?.daemonReapedAt !== undefined && {
          daemonReapedAt: inFlightResumedInvocation.daemonReapedAt,
        }),
        completionEvidenceVersion: runInBackground
          ? TASK_INVOCATION_BACKGROUND_COMPLETION_VERSION
          : 1,
      };
      invocation = await upsertTaskInvocation(nextInvocation, {
        admit: admitRunContextHandoff,
      });
    } else {
      // A re-attach republishes its own generation so the same admission
      // runs under the fence: while this parent was away (its lease lapsed)
      // another parent may have taken the child, and the marker must not
      // move under that parent's live turn. Once admitted, the generation
      // becomes the child's latest again, so later publishers are admitted
      // against this parent's turn and not against the one that finished in
      // between, and it records the run this parent now works for, or none
      // (a parent resumed outside its run, or a record from an older CLI).
      // The republish also records the prompt id on a record from before
      // prompt replay.
      const {
        publishedAt: _publishedAt,
        updatedAt: _updatedAt,
        status,
        completionReason,
        ...existingInput
      } = invocation;
      invocation = await upsertTaskInvocation(
        {
          ...existingInput,
          status,
          ...(completionReason && {
            completionReason,
          }),
          // Set even when undefined: the store merges over the persisted
          // record, so leaving the field out would keep the old run.
          automationRunSessionId: parentAutomationRunSessionId,
          promptMessageId,
        },
        { admit: admitRunContextHandoff, asLatestGeneration: true }
      );
    }
    if (dependencies.abortSignal?.aborted) {
      await endTaskInvocation({
        taskInvocationId: invocation.taskInvocationId,
        completion: { reason: AgentTurnCompletionReason.Cancelled },
      });
      throw new ToolAbortError();
    }

    // The call holds the child from before its session exists until the
    // caller has taken the result, or the failure, below, or until a
    // background launch's own tracking takes over, so a parent idle meanwhile
    // (a background Script awaiting or launching this call) keeps reading as
    // working through the child's initialization too.
    let releaseAwaitedChild = completionInjector.trackAwaitedChild({
      parentSessionId,
      childSessionId,
    });
    // The ending this call holds for the child's turn.
    let completion: TurnCompletion | undefined;
    // An exit tells of the calls the ending in hand names and, when it names
    // none, of the calls the Task's row holds for this call's turn. A row the
    // exit cannot read names no call: the result or the failure is what the
    // call owes its caller, and the sentence only rides beside it.
    const stoppedScriptCallsAtExit = (): string[] | undefined => {
      try {
        return (
          completion?.stoppedScriptCalls ??
          getTaskInvocationForChildTurn({ childSessionId, promptMessageId })
            ?.stoppedScriptCalls
        );
      } catch (error) {
        logWarn(
          '[Tool] Failed to read the Task row for its stopped Script calls',
          {
            sessionId: childSessionId,
            parentId: parentSessionId,
            taskId: invocation.taskInvocationId,
            cause: error,
          }
        );
        return undefined;
      }
    };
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
          // Loaded here, after the publish, even when the busy check loaded
          // the child already: settings read ahead of the fence could predate
          // another parent's generation that has since finished.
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
          closeChild: () => adapter.closeSession(childSessionId),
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
          await endTaskInvocation({
            taskInvocationId: invocation.taskInvocationId,
            promptMessageId: supersededInvocation.promptMessageId,
            completion: {
              reason: supersededInvocation.completionReason,
              stopReason: supersededInvocation.stopReason,
              stoppedScriptCalls: supersededInvocation.stoppedScriptCalls,
            },
            toolUseCount: supersededInvocation.toolUseCount,
            durationMs: supersededInvocation.durationMs,
          });
        }
        await endTaskInvocation({
          taskInvocationId: inFlightResumedInvocation.taskInvocationId,
          completion: { reason: AgentTurnCompletionReason.Cancelled },
        });
      }

      if (dependencies.abortSignal?.aborted) {
        try {
          await adapter.closeSession(childSessionId);
        } finally {
          await endTaskInvocation({
            taskInvocationId: invocation.taskInvocationId,
            completion: { reason: AgentTurnCompletionReason.Cancelled },
          });
        }
        throw new ToolAbortError();
      }

      // Reconcile policy, missing task skill context and the automation run
      // context before the next prompt. Preserve saved tags and tool execution
      // mode, but enforce the parent's Spec Mode before the child can accept
      // another prompt.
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
        // The workstream follows the parent resuming the child, like the run
        // context below: a child from before workstream attribution, or from
        // another workstream, takes this parent's id, and a child resumed
        // outside any workstream stops billing the one it last worked for.
        // The marker itself stays, so the child keeps its mission guidance.
        const missingSubagentTags = effectiveConfig.tags.filter(
          (tag) =>
            (tag.name === SESSION_TAG_MISSION_V2_SUBAGENT ||
              tag.name === SESSION_TAG_REVIEW_GUIDELINES_CONTEXT) &&
            !persistedTags.some(
              (persistedTag) =>
                persistedTag.name === tag.name &&
                (!tag.metadata?.missionId ||
                  persistedTag.metadata?.missionId === tag.metadata.missionId)
            )
        );
        const clearsSubagentWorkstream =
          !getSessionWorkstreamId(effectiveConfig.tags, undefined) &&
          persistedTags.some(
            (tag) =>
              tag.name === SESSION_TAG_MISSION_V2_SUBAGENT &&
              !!tag.metadata?.missionId
          );
        // The run context follows the parent resuming the child, not the one
        // that spawned it: a run resuming an unmarked child guards it, and a
        // child resumed outside a run (or by a later run) stops attributing
        // its memory edits to the old run. A child still working for another
        // parent was refused above, before anything was published.
        const persistedRunContextTag = persistedTags.find(
          isAutomationRunContextTag
        );
        const runContextChanged = !isSameTag(
          persistedRunContextTag,
          parentRunContextTag
        );
        // A resumed child works for the turn resuming it, so its usage names
        // that turn's root from here on. A call that only observes a prompt
        // the child is still working on sends it nothing, and the child keeps
        // the root of the turn that sent that prompt.
        const persistedSubagentTag = persistedTags.find(
          (tag) => tag.name === SESSION_TAG_SUBAGENT
        );
        const rootTurnChanged =
          invocation.status === TaskInvocationStatus.Pending &&
          rootTurnId !== undefined &&
          persistedSubagentTag !== undefined &&
          persistedSubagentTag.metadata?.rootTurnId !== rootTurnId;
        const tagPatch: SessionTagPatch = {
          ...(usesReadOnlyPolicy &&
            !hasPersistedReadOnlyTag && { [SESSION_TAG_READ_ONLY]: {} }),
          ...(rootTurnChanged && { [SESSION_TAG_SUBAGENT]: { rootTurnId } }),
          ...Object.fromEntries(
            missingSubagentTags.map((tag) => [tag.name, tag.metadata ?? {}])
          ),
          ...(clearsSubagentWorkstream && {
            [SESSION_TAG_MISSION_V2_SUBAGENT]: { missionId: null },
          }),
          ...(runContextChanged && {
            // The parent's marker replaces the child's, keys and all.
            [SESSION_TAG_AUTOMATION_RUN_CONTEXT]: parentRunContextTag
              ? {
                  ...Object.fromEntries(
                    Object.keys(persistedRunContextTag?.metadata ?? {}).map(
                      (key) => [key, null]
                    )
                  ),
                  ...parentRunContextTag.metadata,
                }
              : null,
          }),
        };
        const timeLimitPatch = getTaskTimeLimitMetadataPatch(
          [...persistedTags, ...missingSubagentTags],
          timeLimit
        );
        if (timeLimitPatch) {
          tagPatch[SESSION_TAG_SUBAGENT] = {
            ...tagPatch[SESSION_TAG_SUBAGENT],
            ...timeLimitPatch,
          };
        }
        const tagsUpdate: SessionTagsUpdate =
          Object.keys(tagPatch).length > 0
            ? { tagPatch, tagPatchBase: persistedTags }
            : {};
        const policySettings = {
          ...(effectiveConfig.parentToolLists &&
            getResumedChildToolListUpdates({
              child: loadResult.settings,
              parent: effectiveConfig.parentToolLists,
            })),
          ...(effectiveConfig.parentIsInSpecMode &&
            loadResult.settings.interactionMode !==
              DroidInteractionMode.Spec && {
              interactionMode: DroidInteractionMode.Spec,
            }),
          ...(loadResult.settings.autonomyLevel !== autonomyLevel && {
            autonomyLevel,
          }),
        };
        const settings = { ...policySettings, ...tagsUpdate };
        if (Object.keys(settings).length > 0) {
          try {
            await adapter.updateSessionSettings({
              sessionId: childSessionId,
              ...settings,
            });
          } catch (error) {
            // A call that was stopped ends as stopped: it sends nothing more.
            if (
              !rootTurnChanged ||
              error instanceof ToolAbortError ||
              dependencies.abortSignal?.aborted
            ) {
              throw error;
            }
            // The root only labels the child's usage, so failing to move it
            // must not cost the caller its prompt: the child keeps the root it
            // has. Everything else in the update is policy the child needs
            // before it accepts a prompt, so that goes again without the root,
            // and a failure of it still fails the call.
            logWarn(
              '[Tool] Failed to name the resuming turn as a subagent root',
              {
                sessionId: childSessionId,
                parentId: parentSessionId,
                cause: error,
              }
            );
            const { [SESSION_TAG_SUBAGENT]: _rootPatch, ...policyTagPatch } =
              tagPatch;
            const policyTagsUpdate: SessionTagsUpdate =
              Object.keys(policyTagPatch).length > 0
                ? { tagPatch: policyTagPatch, tagPatchBase: persistedTags }
                : {};
            const policyUpdate = { ...policySettings, ...policyTagsUpdate };
            if (Object.keys(policyUpdate).length > 0) {
              await adapter.updateSessionSettings({
                sessionId: childSessionId,
                ...policyUpdate,
              });
            }
          }
        }
      }
      // A resumed child reports the prompt it was created with, which marks a
      // Fusion helper even after its owner has left Fusion.
      const childIsFusionHelper =
        getFlag(FactoryFeatureFlags.SubagentOpus55Fusion) &&
        isFusionHelperSystemPrompt(
          loadResult?.settings.systemPrompt ?? effectiveConfig.systemPrompt
        );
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
          adapter.getHostingDaemonPid()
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
        // Passive recovery/lease renewal did not cause this child's work, so a
        // recovered child stays unowned until an actual launch names its caller.
        const producer = shouldSendPrompt
          ? { requestAttribution: getClientRequestAttribution() }
          : undefined;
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
            producer,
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
          void adapter
            .addUserMessage({
              sessionId: childSessionId,
              messageId: promptMessageId,
              requestId: promptRequestId,
              text: effectiveConfig.prompt,
              imagePaths: effectiveConfig.imagePaths,
              // The child's tool calls act for whoever asked the parent turn.
              ...(dependencies.attribution?.author && {
                author: dependencies.attribution.author,
              }),
            })
            .then(async () => {
              try {
                await markTaskInvocationPromptAccepted(
                  invocation.taskInvocationId,
                  adapter.getHostingDaemonPid()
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
                closeChild: () => adapter.closeSession(childSessionId),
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
          ...(modelFallbackReminder && {
            llmReminders: [modelFallbackReminder],
          }),
        };
        return;
      }

      holdIdlePromptCachePrefix(parentSessionId, {
        subagentsRunning: () =>
          completionInjector.hasRunningChildren(parentSessionId),
      });

      const runner = new SessionBackedChildRunner({
        adapter,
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
      let childCloseConfirmed = false;
      let outcomeFinalText = '';
      let notificationType: SessionNotificationType | undefined;
      let diagnosticErrorType: string | undefined;
      let keepParentOnCancel = false;
      let limitFired = false;
      let stoppedAtLimit = false;
      const limitController = new AbortController();
      const limitTimer = timeLimit
        ? setTimeout(
            () => {
              limitFired = true;
              logInfo('[Tool] Task time limit reached; stopping subagent', {
                sessionId: childSessionId,
                taskId: invocation.taskInvocationId,
                limit: timeLimit.minutes,
                timeout: TASK_TIME_LIMIT_GRACE_MS,
              });
              limitController.abort();
            },
            Math.max(
              0,
              timeLimit.deadlineAt + TASK_TIME_LIMIT_GRACE_MS - Date.now()
            )
          )
        : undefined;
      const turnSignal = !timeLimit
        ? dependencies.abortSignal
        : dependencies.abortSignal
          ? AbortSignal.any([dependencies.abortSignal, limitController.signal])
          : limitController.signal;
      try {
        try {
          // The child's terminal notification can be lost, which would
          // otherwise block this foreground call forever. Reconcile the exact
          // turn against its durable outcome while waiting.
          const reconcileOwedTurn = () =>
            getTaskInvocationOutcomeService().reconcileOwedTurn(
              getTaskInvocationById(invocation.taskInvocationId) ?? invocation
            );
          const outcome = await runner
            .runTurn(
              shouldSendPrompt
                ? {
                    kind: 'send',
                    text: effectiveConfig.prompt,
                    imagePaths: effectiveConfig.imagePaths,
                    messageId: promptMessageId,
                    requestId: promptRequestId,
                    // The child's tool calls act for whoever asked the parent turn.
                    ...(dependencies.attribution?.author && {
                      author: dependencies.attribution.author,
                    }),
                    onPromptAccepted: () =>
                      markTaskInvocationPromptAccepted(
                        invocation.taskInvocationId,
                        adapter.getHostingDaemonPid()
                      ),
                    signal: turnSignal,
                    reconcileOwedTurn,
                  }
                : {
                    kind: 'observe',
                    signal: turnSignal,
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
                        observedInvocation.completionEvidenceVersion !==
                          undefined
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
            )
            // Once the turn settles, a late limit must not relabel its result.
            .finally(() => clearTimeout(limitTimer))
            .catch((error: unknown): ChildTurnResult => {
              // The limit's stop arrives as the runner's abort; it ends this
              // piece with the report written so far instead of failing the
              // call.
              if (
                limitFired &&
                error instanceof ToolAbortError &&
                !dependencies.abortSignal?.aborted
              ) {
                stoppedAtLimit = true;
                return {
                  kind: 'observed',
                  reason: AgentTurnCompletionReason.Cancelled,
                  finalText: readSessionFinalTextFromState({
                    sessionId: childSessionId,
                    sessionStateManager: adapter.getSessionStateManager(),
                    afterMessageId: promptMessageId,
                  }),
                };
              }
              throw error;
            });
          const terminalCompletion =
            outcome.kind === 'terminal' &&
            outcome.notification.type ===
              SessionNotificationType.AGENT_TURN_COMPLETED
              ? outcome.notification
              : undefined;
          completion = {
            reason: outcome.reason,
            // A stop reason explains the child's own reason only; the calls
            // its close stopped stand whatever reason the turn is given.
            stopReason:
              terminalCompletion?.reason === outcome.reason
                ? terminalCompletion.stopReason
                : undefined,
            stoppedScriptCalls: terminalCompletion?.stoppedScriptCalls,
          };
          if (terminalCompletion) {
            const settled = await endTaskInvocation({
              taskInvocationId: invocation.taskInvocationId,
              promptMessageId,
              completion,
            });
            // The row's pair is the ending. Its list is whichever turn's the
            // row holds by now; this turn's is the one in hand.
            completion = {
              ...(settled ?? completion),
              stoppedScriptCalls: completion.stoppedScriptCalls,
            };
            exactOutcomeReconciled = true;
          }
          structuredOutput = outcome.structuredOutput;
          outcomeFinalText =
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
              // recover() ended the row with this receipt; its pair is the
              // ending the row stands on.
              completion = {
                reason:
                  recovered.completionReason ?? exactProgramOutcome.reason,
                stopReason: recovered.stopReason,
                stoppedScriptCalls: completion.stoppedScriptCalls,
              };
              structuredOutput =
                exactProgramOutcome.resultKind ===
                AgentTurnResultKind.Structured
                  ? exactProgramOutcome.result
                  : undefined;
              outcomeFinalText = recovered.finalOutput || outcomeFinalText;
            }
          } else if (
            !outcomeFinalText.trim() &&
            foregroundRecoveryCanChangeOutcome(completion.reason)
          ) {
            // The live text is the fast path and is never second-guessed. Only
            // when this turn produced none is the child's own transcript asked
            // for an exactly attributed report — before the child is closed
            // below, and before this call concludes that nothing was produced.
            // Strictly passive: a local read. Nothing here loads, resumes,
            // prompts, interrupts, or closes the child.
            const durable = await getTaskInvocationOutcomeService()
              .recoverDurableTurnOutcome({
                parentSessionId,
                taskInvocationId: invocation.taskInvocationId,
                childSessionId,
                promptMessageId,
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
                  cause: error,
                });
                return undefined;
              });
            if (durable?.status === 'recovered') {
              // The ledger's pair after the guarded write is authoritative: a
              // finished turn outranks a stop, a stop outranks a lost child, and
              // ties keep the first, so recovered text is judged against it
              // rather than the live reason.
              completion = {
                reason: durable.completionReason,
                stopReason: durable.invocation.stopReason,
                stoppedScriptCalls: completion.stoppedScriptCalls,
              };
              outcomeFinalText = durable.finalOutput || outcomeFinalText;
              logInfo(
                '[Tool] Foreground report recovered from durable evidence',
                {
                  sessionId: childSessionId,
                  parentId: parentSessionId,
                  taskId: invocation.taskInvocationId,
                  reason: completion.reason,
                }
              );
            }
          }
          notificationType =
            outcome.kind === 'terminal' ? outcome.notification.type : undefined;
          diagnosticErrorType =
            outcome.kind === 'terminal'
              ? outcome.precedingError?.errorType
              : undefined;
          // Read before the child closes: an interrupt that lands while it
          // closes does not turn a result the child already stopped on into
          // an abort.
          keepParentOnCancel = !dependencies.abortSignal?.aborted;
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
        // Written after the child closed, so the pair read back is whatever the
        // row stands on now, including a stronger ending another writer
        // recorded while the child closed. An exact ending written above ties
        // with itself here and changes nothing on the row.
        const standing = await endTaskInvocation({
          taskInvocationId: invocation.taskInvocationId,
          promptMessageId,
          completion,
        });
        // A child that ended without a usable result throws here, and the
        // catch announces the ending it records.
        finalText = resolveForegroundSubagentOutcome({
          reason: (standing ?? completion).reason,
          finalText: outcomeFinalText,
          sessionId: childSessionId,
          notificationType,
          diagnosticErrorType,
          keepParentOnCancel,
          // A parent interrupt during recovery still aborts the call.
          stoppedAtLimit: stoppedAtLimit && !dependencies.abortSignal?.aborted,
        });
        announceTaskChildSettled({
          invocation: getTaskInvocationById(invocation.taskInvocationId),
        });
      } catch (error) {
        const childMayStillBeRunning =
          error instanceof ToolAbortError && !childCloseConfirmed;
        if (
          !childMayStillBeRunning &&
          !exactProgramOutcome &&
          !exactOutcomeReconciled
        ) {
          const failure: TurnCompletion =
            error instanceof ToolAbortError
              ? { reason: AgentTurnCompletionReason.Cancelled }
              : error instanceof ChildSessionInactivityError
                ? { reason: AgentTurnCompletionReason.Error }
                : (completion ?? { reason: AgentTurnCompletionReason.Error });
          await endTaskInvocation({
            taskInvocationId: invocation.taskInvocationId,
            promptMessageId,
            completion: failure,
          });
        }
        if (!childMayStillBeRunning) {
          announceTaskChildSettled({
            invocation: getTaskInvocationById(invocation.taskInvocationId),
          });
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
      const elapsedLine = formatTaskElapsedLine({
        elapsedMs: Date.now() - startedAt,
        limitMinutes: timeLimit?.minutes,
        stoppedAtLimit,
      });

      const stoppedScriptCalls = stoppedScriptCallsAtExit();
      // Read again: the owner may have left Fusion while the child ran.
      const fusionOwner = isOwnerFusionActive(dependencies);
      // A helper child keeps its Fusion report format (and its "Check this
      // first:" line) after its owner leaves Fusion, so its result still needs
      // the elapsed line and the note on that line.
      const fusionResult =
        isOwnerFusionContext(dependencies) || childIsFusionHelper;
      // A Script program may parse the report or pass it on to another Task,
      // so the notes for the lead stay out of its value.
      const leadNote = dependencies.programmaticExecution
        ? undefined
        : // The Fusion lead prompt has the lead check each report's evidence,
          // so the generic source-of-record preface would contradict it.
          fusionOwner
          ? FUSION_TASK_RESULT_TRAILER
          : fusionResult && /^Check this first:/m.test(finalText)
            ? FUSION_CHECK_LINE_PRECEDENCE_NOTE
            : undefined;
      // Beside the value, which a program reads as data.
      const llmReminders = [
        ...(modelFallbackReminder ? [modelFallbackReminder] : []),
        ...(stoppedScriptCalls
          ? [describeStoppedScriptCalls(stoppedScriptCalls)]
          : []),
        ...(leadNote ? [leadNote] : []),
      ];
      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        // A Script program receives the report after one elapsed line.
        value: dependencies.programmaticExecution
          ? fusionResult && typeof taskResult === 'string'
            ? `${elapsedLine}\n\n${taskResult}`
            : taskResult
          : fusionOwner
            ? `${TASK_RESULT_SESSION_ID_PREFIX}${childSessionId}\n${elapsedLine}\n${finalText.trim()}`
            : fusionResult
              ? `${TASK_RESULT_SESSION_ID_PREFIX}${childSessionId}\n${elapsedLine}\n${TASK_RESULT_GUIDANCE}\n${finalText.trim()}`
              : `${TASK_RESULT_SESSION_ID_PREFIX}${childSessionId}\n${TASK_RESULT_GUIDANCE}\n${finalText.trim()}`,
        ...(llmReminders.length > 0 && { llmReminders }),
      };
    } catch (error) {
      // A failure is handed over here rather than thrown to `execute`, whose
      // catch would yield it only after the hold below was released.
      if (error instanceof ToolAbortError) {
        throw error;
      }
      yield* TaskCliExecutor.failureFeedback(error, stoppedScriptCallsAtExit());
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
    try {
      await closeFailedTaskLaunchIfLatest({
        taskInvocationId,
        childSessionId: sessionId,
        closeChild,
      });
    } catch (persistError) {
      logWarn('[Tool] Failed to close background launch generation', {
        sessionId,
        cause: persistError,
      });
      completionInjector.untrackBackgroundChild({
        childSessionId: sessionId,
        taskInvocationId,
      });
      return;
    }

    // The store owns the terminal reason: a child that finished before or
    // while the close ran keeps that completion. Queue the exact generation's
    // reason without replacing a newer subscription that may already be
    // running on the same resumed child session, then stop listening to a
    // child that is closed.
    const completionReason =
      getTaskInvocationById(taskInvocationId)?.completionReason;
    if (completionReason !== undefined) {
      completionInjector.reconcileTerminalOutcome({
        parentSessionId,
        childSessionId: sessionId,
        taskInvocationId,
        completionReason,
        deliveryEligible,
      });
    }
    completionInjector.releaseBackgroundChildSubscription({
      childSessionId: sessionId,
      taskInvocationId,
    });
  }

  /**
   * Complexity tiers belong to tiered built-in subagents. A custom droid's own
   * configuration is its whole contract, and an untiered built-in inherits
   * like a `model: inherit` custom droid: for both, a caller-supplied tier
   * never reroutes the model or caps its reasoning.
   */
  private static resolveSubagentModelSelection({
    subagent,
    requestedComplexity,
    droidModel,
    dependencies,
    ownerFusionActive,
  }: {
    subagent: SubagentDefinition;
    requestedComplexity: ComplexityTier | undefined;
    droidModel: DroidModel | undefined;
    dependencies: CliClientToolDependencies | undefined;
    ownerFusionActive: boolean;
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

    if (subagent.config.defaultComplexity === undefined) {
      return inheritFromParent();
    }

    const complexity = requestedComplexity ?? subagent.config.defaultComplexity;
    const fusionHelper = ownerFusionActive
      ? getFusionHelperSelection(complexity)
      : undefined;
    if (fusionHelper) {
      return { ...fusionHelper, complexity };
    }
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
        : (sessionExecutionContext?.requestedAutonomyLevel ??
          sessionService.getRequestedAutonomyLevel());
    const level = clampAutonomyLevelToMax(
      baseLevel,
      settingsService.getMaxAutonomyLevel()
    );
    return usesReadOnlyPolicy
      ? clampAutonomyLevelToMax(level, AutonomyLevel.Low)
      : level;
  }

  /**
   * Whether a subagent skips confirmations. Only a run that skips its own
   * (`--skip-permissions-unsafe` on the root, or inherited from a parent, and
   * admitted by the organization's maximum) turns it on, so the opt-in flows
   * down the Task tree and never starts anywhere else. Read-only droids, Spec
   * Mode parents, and a `subagentAutonomyLevel` below High keep their
   * confirmation gates, which skipping would bypass.
   */
  private static resolveSubagentSkipPermissionsUnsafe({
    usesReadOnlyPolicy,
    parentIsInSpecMode,
  }: {
    usesReadOnlyPolicy: boolean;
    parentIsInSpecMode: boolean;
  }): boolean {
    if (
      !getSessionService().skipsConfirmations() ||
      usesReadOnlyPolicy ||
      parentIsInSpecMode
    ) {
      return false;
    }
    const configured = getSettingsService().getSubagentAutonomyLevel();
    return (
      configured === SubagentAutonomyLevel.Inherit ||
      configured === SubagentAutonomyLevel.High
    );
  }

  private static usesReadOnlyPolicy(
    subagentType: string | undefined,
    droids: CustomDroid[],
    sessionTags: SessionTag[] | undefined
  ): boolean {
    if (subagentType === undefined) {
      return false;
    }
    const customDroid = droids.find(
      (droid) => droid.metadata.name === subagentType
    );
    const tools = customDroid
      ? customDroid.metadata.tools
      : getBuiltInDroidConfig(subagentType, sessionTags)?.tools;
    return DroidValidator.usesReadOnlyPolicy(tools);
  }

  /**
   * The model a Fusion worker runs on, which sizes the lead conversation it
   * receives. New and resumed workers use the same rule, so a resume is sized
   * for the model the worker was started on.
   */
  private static fusionWorkerModelId(
    complexity: ComplexityTier | undefined
  ): string {
    const tier =
      complexity ??
      getBuiltInDroidConfig('worker', undefined)?.defaultComplexity;
    if (!tier) {
      throw new MetaError('The worker droid has no default complexity');
    }
    return getFusionHelperModelId(tier);
  }

  private static buildResumePrompt(
    parameters: TaskToolParams,
    dependencies: CliClientToolDependencies | undefined,
    usesReadOnlyPolicy: boolean,
    fusionWorker: boolean,
    leadConversation: readonly string[] = []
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
        // The lead's newer turns go first, as long context above the
        // instructions that act on it.
        ...(leadConversation.length > 0
          ? [...leadConversation.slice(1), '']
          : []),
        '# Follow-up Instructions',
        '',
        parameters.prompt,
        ...(parentIsInSpecMode
          ? ['', 'The parent is in Spec Mode: do not spawn subagents.']
          : []),
        ...buildForwardedImageSection(parameters.image_paths, 'resume'),
        // A Fusion worker's rules own its report shape, paths included.
        ...(fusionWorker
          ? ['', FUSION_WORKER_BRIEF_NOTE]
          : [
              '',
              '## Reporting',
              '- Return the requested result and summarize actions and outcomes.',
              '- List absolute paths for files created or modified.',
            ]),
      ].join('\n'),
    };
  }

  /**
   * The calling session's tool lists as that session has them now, which
   * bound the child. A Script's Task asks for the Script's own session, which
   * another session may have replaced as the current one since launch.
   */
  private static getParentToolLists(
    dependencies: CliClientToolDependencies | undefined
  ): Required<SessionToolLists> {
    const sessionService = getSessionService();
    const sessionId =
      dependencies?.sessionId ?? sessionService.getCurrentSessionId();
    const read = sessionService.getSessionToolLists(sessionId);
    if (!read.readable) {
      throw new MetaError(
        "The calling session's saved tool lists cannot be read, so no child can be bounded by them",
        { sessionId: sessionId ?? undefined }
      );
    }
    return read.lists;
  }

  private static async buildStreamJsonRpcTaskConfig(
    parameters: TaskToolParams,
    dependencies: CliClientToolDependencies | undefined,
    {
      ownerFusionActive,
      fusionWorker,
      previousInvocation,
    }: {
      ownerFusionActive: boolean;
      fusionWorker: boolean;
      /** The resumed child's latest invocation, on a resume. */
      previousInvocation: ReturnType<typeof getTaskInvocationByChildSessionId>;
    }
  ): Promise<
    StreamJsonRpcTaskConfig | { llmError: string; userError: string } | null
  > {
    if (parameters.resume) {
      const droids = await getDroidLoaderSingleton().loadAllDroids();
      const sessionService = getSessionService();
      const sessionExecutionContext = dependencies?.sessionExecutionContext;
      const sessionTags =
        sessionExecutionContext?.sessionTags ??
        sessionService.getCurrentSessionTags();
      const recordedSubagentType = previousInvocation?.subagentType;
      const usesReadOnlyPolicy =
        TaskCliExecutor.usesReadOnlyPolicy(
          recordedSubagentType,
          droids,
          sessionTags
        ) ||
        TaskCliExecutor.usesReadOnlyPolicy(
          parameters.subagent_type,
          droids,
          sessionTags
        );
      const leadSessionId =
        dependencies?.sessionId ?? sessionService.getCurrentSessionId();
      const leadConversation =
        fusionWorker && previousInvocation?.parentSessionId === leadSessionId
          ? await loadLeadConversationSection({
              leadSessionId,
              previousToolUseId: previousInvocation.parentToolUseId,
              // A call's complexity cannot change a resumed worker's model, so
              // it must not resize the lead conversation either.
              childModelId: TaskCliExecutor.fusionWorkerModelId(undefined),
            })
          : [];
      const { prompt, parentIsInSpecMode, parentAutonomyLevel } =
        TaskCliExecutor.buildResumePrompt(
          parameters,
          dependencies,
          usesReadOnlyPolicy,
          fusionWorker,
          leadConversation
        );
      return {
        sessionId: parameters.resume,
        fusionWorker,
        prompt,
        parentIsInSpecMode,
        parentAutonomyLevel,
        parentToolLists: TaskCliExecutor.getParentToolLists(dependencies),
        skipPermissionsUnsafe:
          TaskCliExecutor.resolveSubagentSkipPermissionsUnsafe({
            usesReadOnlyPolicy,
            parentIsInSpecMode,
          }),
        isResume: true,
        tags: withInheritedSubagentTags(
          [
            { name: SESSION_TAG_SUBAGENT },
            ...(usesReadOnlyPolicy ? [{ name: SESSION_TAG_READ_ONLY }] : []),
          ],
          sessionTags,
          dependencies?.sessionId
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
      : getBuiltInDroidConfig(subagentType, sessionTags);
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

    // A pinned model the session cannot run gives way only to its configured
    // fallback; a droid never silently runs on another model.
    const allowedModels = getRunnableModelIds();
    const isModelAllowed = (modelId: DroidModel) =>
      DroidValidator.validateModel(modelId, allowedModels).valid;
    const pinnedModel = droidConfig.metadata.model;
    const model = getSettingsService().resolveModelWithFallback(
      pinnedModel,
      isModelAllowed
    );
    // A version wildcard runs the concrete model it names now; the child
    // session never sees the alias.
    const droidModel =
      DroidValidator.resolveLatestModel(model, allowedModels) ?? 'inherit';
    const pinnedModelRefusal =
      pinnedModel && model && model !== 'inherit' && !isModelAllowed(model)
        ? TaskCliExecutor.describeUnavailableDroidModel({
            droid: subagentType,
            model: pinnedModel,
            fallback: model === pinnedModel ? undefined : model,
          })
        : undefined;

    const resolveTools = () =>
      DroidValidator.expandTools({
        tools: droidConfig.metadata.tools,
        model: droidModel || 'inherit',
      });
    let toolSelection = resolveTools();
    // A name missing during MCP startup may belong to a server still
    // connecting or still serving last session's catalog, so it is judged once
    // startup has settled.
    if (toolSelection.errors.length > 0) {
      const settlement = getMcpServiceIfCreated()?.whenStartupSettles();
      if (settlement) {
        await settleUnlessAborted(settlement, dependencies?.abortSignal).catch(
          () => {
            throw new ToolAbortError();
          }
        );
        toolSelection = resolveTools();
      }
      if (toolSelection.errors.length > 0) {
        const reason = toolSelection.errors.join(' ');
        return {
          llmError: `Droid ${subagentType} cannot run because its saved tools selection does not resolve: ${reason}`,
          userError: `Droid "${subagentType}" cannot run: ${reason}`,
        };
      }
    }
    const expandedTools = toolSelection.resolved;
    const { modelId, reasoningEffort, complexity } =
      TaskCliExecutor.resolveSubagentModelSelection({
        subagent,
        requestedComplexity: parameters.complexity,
        droidModel,
        dependencies,
        ownerFusionActive,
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
    // A Fusion worker starts as a fork of its lead: it reads the lead's
    // conversation, so the lead's instruction can stay short.
    const leadConversation = fusionWorker
      ? await loadLeadConversationSection({
          leadSessionId:
            dependencies?.sessionId ?? sessionService.getCurrentSessionId(),
          childModelId: TaskCliExecutor.fusionWorkerModelId(complexity),
        })
      : [];
    const taskPrompt = buildTaskInvocationPrompt({
      subagentType,
      complexity,
      description,
      imagePaths,
      prompt,
      parentIsInSpecMode,
      fusionWorker,
      leadConversation,
    });

    const {
      restrictToolIds: parentRestrictToolIds,
      disabledToolIds: parentDisabledToolIds,
      enabledToolIds: parentEnabledToolIds,
    } = TaskCliExecutor.getParentToolLists(dependencies);

    // When the droid scopes tools, translate its allowlist into the restrictive
    // complement: the child session enforces scoping only via `disabledToolIds`
    // (session `enabledToolIds` is additive opt-in, never an allowlist), so the
    // expanded allowlist must be expressed as the set of tools to disable.
    const droidScopesTools =
      droidConfig.metadata.tools !== undefined && expandedTools.length > 0;
    // Deny file modifiers explicitly as defense in depth; the automation
    // write tools change what a run reads or is reported as, so a read-only
    // policy denies them too.
    const disabledToolIds = Array.from(
      new Set([
        ...SUBAGENT_DISABLED_TOOL_IDS,
        // A Fusion worker reports to its lead and cannot reach the user to
        // hand over a connect link.
        ...(fusionWorker ? [connectAppTool.id] : []),
        ...(usesReadOnlyPolicy
          ? [...FILE_MOD_TOOL_IDS, ...AUTOMATION_WRITE_TOOL_IDS]
          : []),
        ...parentDisabledToolIds,
        ...(droidScopesTools
          ? DroidValidator.getDisabledToolIdComplement(expandedTools)
          : []),
      ])
    );

    return {
      sessionId: generateUUID(),
      fusionWorker,
      prompt: taskPrompt,
      // Persist the composed prompt so a resumed subagent keeps its droid
      // persona and any inherited parent prompt it launched with. Cloud sync
      // strips the prompt from the backend projection.
      systemPrompt: buildSubagentSystemPrompt(
        // The sidekick rules assume a worker that runs code and writes files,
        // so read-only droids such as the explorer keep their own prompt.
        // The sidekick rules open with the worker's role line, which replaces
        // the built-in worker's generic one.
        fusionWorker
          ? [
              ...(subagent.type === 'custom' ? [droidConfig.systemPrompt] : []),
              getFlag(FactoryFeatureFlags.ExecuteBackgroundCompletionWake)
                ? FUSION_SIDEKICK_RULES_WAIT_BY_REPLY
                : FUSION_SIDEKICK_RULES_WAIT_IN_FOREGROUND,
            ].join('\n\n')
          : droidConfig.systemPrompt,
        fusionWorker ? FUSION_WORKER_CONTRACT : SUBAGENT_SESSION_CONTRACT,
        parentIsInSpecMode,
        // Context presence decides the source: a Script-launched Task uses the
        // prompt append captured at launch even when none was, never the
        // ambient session's.
        sessionExecutionContext
          ? sessionExecutionContext.subagentSystemPromptAppend
          : resolveSubagentSystemPromptAppend(sessionService)
      ),
      modelId,
      reasoningEffort,
      enabledToolIds: droidScopesTools
        ? [
            ...expandedTools,
            ...DroidValidator.getListedGrantedToolIds(
              expandedTools,
              parentEnabledToolIds
            ),
          ]
        : undefined,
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
      // Context presence decides whose tags the child inherits: a
      // Script-launched Task uses the tags captured at launch even when none
      // were captured, never the ambient session's, which may since have
      // become an automation run the Script's session is not part of.
      tags: withInheritedSubagentTags(
        [
          { name: SESSION_TAG_SUBAGENT },
          ...(usesReadOnlyPolicy ? [{ name: SESSION_TAG_READ_ONLY }] : []),
        ],
        sessionExecutionContext
          ? sessionExecutionContext.sessionTags
          : sessionService.getCurrentSessionTags(),
        dependencies?.sessionId
      ),
      title: buildSubagentSessionTitle({
        subagentType,
        taskTitle: description,
      }),
      parentIsInSpecMode,
      parentAutonomyLevel,
      skipPermissionsUnsafe:
        TaskCliExecutor.resolveSubagentSkipPermissionsUnsafe({
          usesReadOnlyPolicy,
          parentIsInSpecMode,
        }),
      isResume: false,
      cwd: dependencies?.workingDirectoryFullPath ?? getAgentWorkingDirectory(),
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
      ...(pinnedModelRefusal && { modelRefusal: pinnedModelRefusal }),
      ...(pinnedModel &&
        model !== pinnedModel &&
        !pinnedModelRefusal && { replacedPinnedModel: pinnedModel }),
    };
  }

  private static describeUnavailableDroidModel({
    droid,
    model,
    fallback,
  }: {
    droid: string;
    model: string;
    fallback: string | undefined;
  }): ModelRefusal {
    const unavailable = fallback
      ? `its model ${model} and its configured fallback ${fallback} are`
      : `its model ${model} is`;
    return {
      llmError: `Droid ${droid} cannot run: ${unavailable} not available in this session, and a droid never runs on another model. Retrying will not help. If the model became available after this session started, a new session can run the droid; otherwise tell the user to fix it with Edit Model in /droids: the model line in the droid's file must be the exact id of a model this session can run, or that model must have an available fallback configured.`,
      userError: getI18n().t(
        fallback
          ? 'common:taskDelegation.droidModelAndFallbackUnavailable'
          : 'common:taskDelegation.droidModelUnavailable',
        { droid, model, fallback }
      ),
    };
  }

  private static async listAvailableSubagents(): Promise<string[]> {
    try {
      const sessionTags = getSessionService().getCurrentSessionTags();
      const builtInNames = getBuiltInDroidConfigs(sessionTags).map(
        (d) => d.name
      );
      const droidLoader = getDroidLoaderSingleton();
      const droids = await droidLoader.loadAllDroids();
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

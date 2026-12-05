import {
  SessionSidebarKind,
  SessionsTableTypeFilter,
  SessionTypeFilter,
} from '@factory/common/api/sessions';
import {
  AutomationRunContextTagMetadataSchema,
  BACKGROUND_EXECUTE_COMPLETION_TURN_ID_PREFIX,
  BTW_FORK_PRIOR_EXCHANGE_ANSWER_MAX_CHARS,
  BTW_FORK_PRIOR_EXCHANGE_QUESTION_MAX_CHARS,
  BTW_FORK_PRIOR_EXCHANGES_MAX_COUNT,
  BTW_FORK_PRIOR_EXCHANGES_METADATA_KEY,
  DaemonSessionInUseRefusalSchema,
  DaemonSessionLimitRefusalSchema,
  MISSION_SESSION_TAG,
  MISSION_V2_SESSION_TAG,
  MissionV2SessionKind,
  MissionV2SessionTagMetadataSchema,
  MissionV2UserMessaging,
  SESSION_TAG_AMBIENT_MODE,
  SESSION_TAG_AUTOMATION,
  SESSION_TAG_AUTOMATION_RUN_CONTEXT,
  SESSION_TAG_BTW_FORK,
  SESSION_TAG_EXEC,
  SESSION_TAG_LOCAL_ONLY,
  SESSION_TAG_MISSION_ORCHESTRATOR,
  SESSION_TAG_MISSION_V2_SUBAGENT,
  SESSION_TAG_MISSION_WORKER,
  SESSION_TAG_NOTIFICATION_POLICY,
  SESSION_TAG_PULL_REQUEST_REVIEW,
  SESSION_TAG_READINESS_REMEDIATION,
  SESSION_TAG_REMOTE_DELEGATIONS,
  SESSION_TAG_SANDBOX_ENVIRONMENT,
  SESSION_TAG_SUBAGENT,
  SCRIPT_DELIVERY_ID_PREFIX,
  TASK_COMPLETION_TURN_MESSAGE_ID_PREFIX,
  WORKSTREAM_WAKE_DEADLINE_MESSAGE_ID_PREFIX,
  IMPORTED_MESSAGE_ID_HASH_CHARS,
  IMPORTED_MESSAGE_ID_PREFIX,
  SessionAmbientMode,
  SessionNotificationPolicy,
} from '@factory/common/session';
import {
  getSubagentCallingMetadata,
  hasSubagentSessionTag,
  JsonRpcRequestError,
} from '@factory/daemon-sdk';
import {
  ConnectionState,
  SessionLoadState,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  DecompSessionType,
  DroidIdleActivity,
  DroidWorkingState,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  encodeMissionV2OrchestratorSettings,
  getMissionV2SessionTagPointer,
  getStartedByTopLevelSessionId,
  isMissionPointerConsistentWithSession,
  isMissionV2Lead,
  isMissionV2TopLevelSession,
  missionV2OrchestratorSettingsPatch,
  StrictMissionMachineListsSchema,
  parseMissionV2SessionTag,
  PullRequestLayerManifestActor,
  SESSION_TAG_PULL_REQUEST_LAYER_MANIFEST,
  SESSION_TAG_TASK_SUBAGENT_PROCESS,
} from '@factory/droid-sdk-core/protocol/session';
import {
  formatMessageSenderHeader,
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
  STORED_TOP_LEVEL_SENDER_HEADER,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  parseAskUserAnswerMessageId,
  parseAskUserReceiptMessageId,
  parseQueuedAskUserAlreadyPending,
} from '@factory/droid-sdk-core/protocol/tools';
import { logWarn } from '@factory/logging';

import { buildAutomationSlug } from '../automations/slug';
import { assertNever } from '../errors';
import { stripSystemReminders } from '../messages';
import {
  isPendingToolResultMarker,
  isToolResultError,
  toolResultText,
} from '../messages/contentBlocks';
import { isPersistedHookMessage } from '../messages/visibility';
import {
  EMBEDDED_DRAFT_SESSION_TAG_NAMES,
  EVALUATION_SESSION_TAG_NAMES,
  MISSION_V2_MACHINE_METADATA_KEYS,
  SESSION_LAUNCH_OPERATION_ID_PREFIX,
  SESSION_LAUNCH_OPERATION_ORDER,
  SESSION_SIDEBAR_KIND_TAGS,
  SPACE_MIRROR_DIR_NAMES,
  WORKSTREAM_SHARED_FOLDER_DIR_NAMES,
  SESSIONS_TABLE_MISSION_ROLE_TYPES,
  TOP_LEVEL_MISSION_V2_MARKER,
} from './constants';
import { isUnattributedOwnerMessage } from './sharing';

import type {
  ChatThreadPlacement,
  SessionLaunchOperation,
  SessionMissionLinkage,
} from './types';
import type {
  AutomationChainSource,
  AutomationRunTriggerSource,
  AutomationTemplateId,
} from '@factory/common/automations';
import type { DelegationSurface } from '@factory/common/integrations-delegations';
import type {
  AutomationRunContextTagMetadata,
  BtwForkPriorExchange,
  DaemonSessionInUseRefusal,
  DroidSessionEvent,
  FactorySessionData,
  MissionV2SessionTagMetadata,
} from '@factory/common/session';
import type {
  AppendMessagesParams,
  DroidDisplayState,
} from '@factory/droid-sdk-core/protocol/droid';
import type {
  MissionMachine,
  MissionRemovedMachine,
  MissionSessionTagMetadata,
  MissionV2AgentModelSettings,
  MissionV2OrchestratorSettings,
  SessionTag,
  SessionTagPatch,
} from '@factory/droid-sdk-core/protocol/session';
import type {
  FactoryDroidMessage,
  ToolResultBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';

export { getPermissionToolInputForDisplay } from './permissionToolInput';

export { getSubagentCallingMetadata };
export {
  isMissionV2AgentSession,
  isMissionV2OrchestratorSession,
} from '@factory/droid-sdk-core/protocol/session';
export { getMissionV2SessionTagPointer };
export { hasSubagentSessionTag };
export {
  GENERATED_SESSION_SOURCES,
  HARNESS_AUTHORED_REMINDER_MESSAGE_ID_PREFIX,
  OWNER_TYPED_USER_MESSAGE_SOURCES,
  SESSION_LAUNCH_OPERATION_ORDER,
  SYSTEM_REMINDER_MESSAGE_ID_PREFIX,
  TOP_LEVEL_MISSION_V2_MARKER,
  WORKSTREAM_SHARED_FOLDER_DIR_NAMES,
} from './constants';
export {
  getAutomationRunTitle,
  getPullRequestReviewTitleFormatter,
  isSessionPlaceholderTitle,
  sanitizeSessionTitle,
  sanitizeManualSessionTitle,
} from './title';
export {
  buildProfileInstructionsMessage,
  buildWorkstreamInstructionsPath,
  formatRemoteDelegationInstructions,
  getRemoteDelegationSurface,
  getSessionSurfaceHint,
  getSessionSurfaceSyncStatus,
  isLinkJoinableSession,
  isSessionSurfaceSyncOn,
  isLiveServiceSession,
  isLiveServiceSharedSession,
  isReadOnlySessionRole,
  isSessionEditorRole,
  isUnattributedOwnerMessage,
} from './sharing';
export {
  buildMovedSessionAuthorsProgram,
  compareTranscriptCopies,
  getSessionIndexPath,
  withoutMovedSessionAuthor,
} from './movedSessionAuthors';
export type {
  ChatThreadPlacement,
  MovedSessionAttribution,
  OwnerMessageFields,
  ProfileInstructionsMessage,
  SessionLaunchOperation,
  SessionMissionLinkage,
  SharedSessionAccessFields,
  SurfaceSyncSessionFields,
} from './types';

/**
 * The refusal a daemon answered with because another process on its machine
 * hosts the session, or undefined for any other error. Each client words it
 * in its own language.
 */
export function getSessionInUseRefusal(
  error: unknown
): DaemonSessionInUseRefusal | undefined {
  if (!(error instanceof JsonRpcRequestError)) {
    return undefined;
  }
  const refusal = DaemonSessionInUseRefusalSchema.safeParse(error.error.data);
  return refusal.success ? refusal.data : undefined;
}

/** Keep session-only tags, preferring current settings for matching names. */
export function getEffectiveSessionTags(
  session: Pick<FactorySessionData, 'sessionSettings' | 'tags'>
): FactorySessionData['tags'] {
  const settingsTags = session.sessionSettings?.tags ?? [];
  const settingsTagNames = new Set(settingsTags.map((tag) => tag.name));
  const tags = [
    ...(session.tags?.filter((tag) => !settingsTagNames.has(tag.name)) ?? []),
    ...settingsTags,
  ];
  return tags.length > 0 ? tags : undefined;
}

/**
 * Returns whether a local session belongs to the active organization or to
 * one the user has additionally opted to see. Airgapped deployments bypass
 * organization scoping. Untagged legacy sessions remain visible until an
 * organization claims them on the first new message.
 */
export function isSessionVisibleForActiveOrg({
  sessionOrganizationId,
  activeOrganizationId,
  additionalOrganizationIds,
  airgapEnabled,
}: {
  sessionOrganizationId: string | undefined;
  activeOrganizationId: string | undefined;
  additionalOrganizationIds?: readonly string[];
  airgapEnabled?: boolean;
}): boolean {
  if (airgapEnabled) {
    return true;
  }
  if (sessionOrganizationId === undefined) {
    return true;
  }
  return (
    sessionOrganizationId === activeOrganizationId ||
    (additionalOrganizationIds?.includes(sessionOrganizationId) ?? false)
  );
}

/**
 * Returns whether the session tags identify a Task subagent process, i.e. a
 * generic subagent or a session explicitly tagged as a Task-spawned process.
 * Used by the daemon to decide which sessions consume a per-machine Task slot.
 */
export function hasTaskSubagentSessionTag(
  tags: readonly Pick<SessionTag, 'name'>[] | undefined
): boolean {
  return (
    hasSubagentSessionTag(tags) ||
    (tags?.some((tag) => tag.name === SESSION_TAG_TASK_SUBAGENT_PROCESS) ??
      false)
  );
}

/**
 * The session a client tool call acts for. A subagent's session ends with its
 * Task: a loop scoped to it would never fire, and it has no members for a
 * message to reach. So a subagent's loops and messages act for the session
 * that called it, whose host registers and fires them. A restored tag can
 * carry an empty calling session; the call then acts for its own session.
 */
export function getActingSessionId(
  tags: Parameters<typeof getSubagentCallingMetadata>[0],
  sessionId: string | undefined
): string | undefined {
  return getSubagentCallingMetadata(tags).callingSessionId || sessionId;
}

/**
 * Returns the request ID shared by an optimistic launch command and its
 * authoritative persisted tool exchange.
 */
export function getSessionLaunchOperationRequestId(
  operation: SessionLaunchOperation,
  sessionId: string
): string {
  return `${SESSION_LAUNCH_OPERATION_ID_PREFIX}${operation}:${sessionId}`;
}

/**
 * The launch step a tool-use id was minted for, or null for any other tool
 * call. Launch steps render as standard Execute exchanges, so their tool-use
 * id is the only thing that tells them apart.
 */
export function getSessionLaunchOperationFromToolUseId(
  toolUseId: string | undefined
): SessionLaunchOperation | null {
  if (!toolUseId?.endsWith(':tool')) {
    return null;
  }

  for (const operation of SESSION_LAUNCH_OPERATION_ORDER) {
    if (
      toolUseId.startsWith(`${SESSION_LAUNCH_OPERATION_ID_PREFIX}${operation}:`)
    ) {
      return operation;
    }
  }

  return null;
}

/**
 * The stable message/turn id under which a background Task completion is
 * delivered to (and made durable in) the parent session. Injection retries,
 * the durable-completion dedupe in the CLI's turn delivery, and the
 * renderless exec drain all correlate on this exact id.
 */
export function buildTaskCompletionTurnMessageId(
  taskInvocationId: string
): string {
  return `${TASK_COMPLETION_TURN_MESSAGE_ID_PREFIX}${taskInvocationId}`;
}

/**
 * Whether a message id names a background Task completion turn. An
 * assistant message whose `parentId` matches was produced by the parent
 * integrating a child's result, not by a new user message.
 */
export function isTaskCompletionTurnMessageId(
  messageId: string | null | undefined
): boolean {
  return (
    typeof messageId === 'string' &&
    messageId.startsWith(TASK_COMPLETION_TURN_MESSAGE_ID_PREFIX)
  );
}

const IMPORTED_MESSAGE_ID_PATTERN = new RegExp(
  `^${IMPORTED_MESSAGE_ID_PREFIX}(?:rec-)?[a-z2-7]{${IMPORTED_MESSAGE_ID_HASH_CHARS}}$`
);

/**
 * Whether a message row was copied in by the external import. Such a row is
 * another tool's history: rewind and fork refuse a cut at it, compaction keeps
 * it out of a kept tail, and statistics do not count it as Factory work. Only
 * the exact shape the import writes counts, since a native client can send
 * any id with the prefix.
 */
export function isImportedMessageId(
  messageId: string | null | undefined
): boolean {
  return (
    typeof messageId === 'string' && IMPORTED_MESSAGE_ID_PATTERN.test(messageId)
  );
}

/**
 * Whether a message id has the shape of a Script terminal delivery, for one
 * run or a batch. Use it to route such a message, not to trust it: JSON-RPC
 * accepts a caller-supplied id of this shape so another process can forward
 * its result, so a match does not show which process produced the message,
 * that the run reached a terminal state, or that delivery succeeded.
 */
export function isScriptCompletionTurnMessageId(
  messageId: string | null | undefined
): boolean {
  return (
    typeof messageId === 'string' &&
    (messageId.startsWith(`${SCRIPT_DELIVERY_ID_PREFIX}:`) ||
      messageId.startsWith(`${SCRIPT_DELIVERY_ID_PREFIX}-batch:`))
  );
}

/**
 * Whether a turn id is one a producer builds for a terminal background
 * completion: a Task's, a background Execute's, or a Script run's (single or
 * batched), or for the wake an orchestrator owes deferred agent messages.
 * Such a turn is owed to its session rather than steered by the user, so its
 * reply continues the request that started the work. Other wakes (such as
 * tool-catalog wakes), reminders, and Script notices carry other ids.
 *
 * A client can put any id on a message, so a match routes a turn without
 * proving who delivered it; a host admitting a turn also weighs its sender.
 */
export function isBackgroundCompletionTurnMessageId(
  messageId: string | null | undefined
): boolean {
  return (
    typeof messageId === 'string' &&
    (isTaskCompletionTurnMessageId(messageId) ||
      messageId.startsWith(BACKGROUND_EXECUTE_COMPLETION_TURN_ID_PREFIX) ||
      isScriptCompletionTurnMessageId(messageId) ||
      messageId.startsWith(WORKSTREAM_WAKE_DEADLINE_MESSAGE_ID_PREFIX))
  );
}

export function getSessionLaunchOperationIdentity(
  operation: SessionLaunchOperation,
  sessionId: string
): { leadingOrder: number; requestId: string } {
  return {
    leadingOrder: SESSION_LAUNCH_OPERATION_ORDER.indexOf(operation),
    requestId: getSessionLaunchOperationRequestId(operation, sessionId),
  };
}

type UserOnlyDroidMessage = AppendMessagesParams['messages'][number];

function getUserOnlyExecuteMessageIds(requestId: string): {
  assistantMessageId: string;
  toolResultMessageId: string;
  toolUseId: string;
} {
  return {
    assistantMessageId: `${requestId}:assistant`,
    toolResultMessageId: `${requestId}:result`,
    toolUseId: `${requestId}:tool`,
  };
}

export function buildUserOnlyExecuteToolUseMessage({
  command,
  createdAt,
  requestId,
  summary,
}: {
  command: string;
  createdAt: number;
  requestId: string;
  summary: string;
}): UserOnlyDroidMessage {
  const { assistantMessageId, toolUseId } =
    getUserOnlyExecuteMessageIds(requestId);
  return {
    id: assistantMessageId,
    role: MessageRole.Assistant,
    visibility: MessageVisibility.UserOnly,
    content: [
      {
        type: MessageContentBlockType.ToolUse,
        id: toolUseId,
        name: 'Execute',
        input: { command, summary },
      },
    ],
    createdAt,
    updatedAt: createdAt,
  };
}

export function buildUserOnlyExecuteToolResultMessage({
  createdAt,
  isError,
  output,
  requestId,
}: {
  createdAt: number;
  isError?: boolean;
  output?: string;
  requestId: string;
}): UserOnlyDroidMessage {
  const { assistantMessageId, toolResultMessageId, toolUseId } =
    getUserOnlyExecuteMessageIds(requestId);
  return {
    id: toolResultMessageId,
    role: MessageRole.Tool,
    visibility: MessageVisibility.UserOnly,
    parentId: assistantMessageId,
    content: [
      {
        type: MessageContentBlockType.ToolResult,
        toolUseId,
        content: output ?? '',
        ...(isError ? { isError: true } : {}),
      },
    ],
    createdAt,
    updatedAt: createdAt,
  };
}

/**
 * The display state a parent session takes from its direct children, without
 * changing the parent's own working state. A child waiting for tool
 * confirmation wins even over a running parent so the permission prompt stays
 * visible. Otherwise a parent that is Idle, unknown or waiting on background
 * work shows the first of `children` that runs a turn, so it reads Waiting
 * only while none of those children runs one; an Idle or unknown parent with
 * no such child shows a child's Waiting.
 */
export function rollUpChildWorkingState(
  parent: DroidDisplayState | undefined,
  children: Iterable<DroidDisplayState | undefined>
): DroidDisplayState | undefined {
  let firstChildInTurn: DroidDisplayState | undefined;
  let childWaits = false;
  for (const child of children) {
    if (child === DroidWorkingState.WaitingForToolConfirmation) {
      return child;
    }
    if (child === DroidIdleActivity.AwaitingBackgroundWork) {
      childWaits = true;
    } else if (child !== undefined && child !== DroidWorkingState.Idle) {
      firstChildInTurn ??= child;
    }
  }
  if (parent === undefined || parent === DroidWorkingState.Idle) {
    return (
      firstChildInTurn ??
      (childWaits ? DroidIdleActivity.AwaitingBackgroundWork : parent)
    );
  }
  if (parent === DroidIdleActivity.AwaitingBackgroundWork) {
    return firstChildInTurn ?? parent;
  }
  return parent;
}

function hasSessionTag(
  tags: readonly Pick<SessionTag, 'name'>[] | undefined,
  tagName: string
): boolean {
  return tags?.some((tag) => tag.name === tagName) ?? false;
}

/** Returns whether the session tags identify an automation (scheduled/QA) session. */
export function hasAutomationSessionTag(
  tags: readonly Pick<SessionTag, 'name'>[] | undefined
): boolean {
  return hasSessionTag(tags, SESSION_TAG_AUTOMATION);
}

/** Returns whether the session tags identify a hidden /btw side-chat fork. */
export function hasBtwForkSessionTag(
  tags: readonly Pick<SessionTag, 'name'>[] | undefined
): boolean {
  return hasSessionTag(tags, SESSION_TAG_BTW_FORK);
}

const BTW_FORK_PRIOR_EXCHANGE_TRUNCATION_MARKER = '\n[truncated]';

function truncateBtwForkPriorExchangeText(
  text: string,
  maxChars: number
): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - BTW_FORK_PRIOR_EXCHANGE_TRUNCATION_MARKER.length)}${BTW_FORK_PRIOR_EXCHANGE_TRUNCATION_MARKER}`;
}

/**
 * `btw-fork` tag metadata carrying a side chat's latest exchanges, oldest
 * first, into a new fork, trimmed to the limits the droid accepts. Undefined
 * when there are none.
 */
export function buildBtwPriorExchangesMetadata(
  exchanges: readonly BtwForkPriorExchange[]
): Record<string, string> | undefined {
  if (exchanges.length === 0) return undefined;
  const trimmed = exchanges
    .slice(-BTW_FORK_PRIOR_EXCHANGES_MAX_COUNT)
    .map(({ question, answer }) => ({
      question: truncateBtwForkPriorExchangeText(
        question,
        BTW_FORK_PRIOR_EXCHANGE_QUESTION_MAX_CHARS
      ),
      answer: truncateBtwForkPriorExchangeText(
        answer,
        BTW_FORK_PRIOR_EXCHANGE_ANSWER_MAX_CHARS
      ),
    }));
  return { [BTW_FORK_PRIOR_EXCHANGES_METADATA_KEY]: JSON.stringify(trimmed) };
}

/**
 * Whether a session is excluded from cloud session sync and Local Signals,
 * whatever the user's Cloud Sync setting: hidden `btw-fork` sessions (the /btw
 * side chat and every other purpose that reuses its tag) and `local-only`
 * sessions. It does not govern model requests.
 */
export function isSessionCloudSyncExcluded(
  tags: readonly Pick<SessionTag, 'name'>[] | undefined
): boolean {
  return (
    hasSessionTag(tags, SESSION_TAG_BTW_FORK) ||
    hasSessionTag(tags, SESSION_TAG_LOCAL_ONLY)
  );
}

/** Returns whether the session tags identify a remote-delegated session. */
export function hasRemoteDelegationsSessionTag(
  tags: readonly Pick<SessionTag, 'name'>[] | undefined
): boolean {
  return hasSessionTag(tags, SESSION_TAG_REMOTE_DELEGATIONS);
}

interface ReadinessRemediationTarget {
  repoUrl: string;
  criterionId: string;
}

/** Tag recording which readiness signal a remediation session was started for. */
export function buildReadinessRemediationSessionTag({
  repoUrl,
  criterionId,
  reportId,
}: ReadinessRemediationTarget & { reportId: string }): SessionTag {
  return {
    name: SESSION_TAG_READINESS_REMEDIATION,
    metadata: { repoUrl, criterionId, reportId },
  };
}

/** The readiness signal a session was started to fix, if it carries the tag. */
export function getReadinessRemediationTarget(
  tags: readonly SessionTag[] | undefined
): ReadinessRemediationTarget | undefined {
  const metadata = tags?.find(
    (tag) => tag.name === SESSION_TAG_READINESS_REMEDIATION
  )?.metadata;
  const repoUrl = metadata?.repoUrl;
  const criterionId = metadata?.criterionId;
  return repoUrl && criterionId ? { repoUrl, criterionId } : undefined;
}

/**
 * Returns the tags with `environmentId` as their only Environment tag, or with
 * no Environment tag when it is undefined.
 */
export function replaceSandboxEnvironmentSessionTag(
  tags: SessionTag[] | undefined,
  environmentId: string | undefined
): SessionTag[] | undefined {
  const otherTags = tags?.filter(
    (tag) => tag.name !== SESSION_TAG_SANDBOX_ENVIRONMENT
  );
  return environmentId
    ? [
        ...(otherTags ?? []),
        { name: SESSION_TAG_SANDBOX_ENVIRONMENT, metadata: { environmentId } },
      ]
    : otherTags;
}

/** The Environment a session was started on, if it carries the tag. */
export function getSessionSandboxEnvironmentId(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined
): string | undefined {
  const environmentId = tags?.find(
    (tag) => tag.name === SESSION_TAG_SANDBOX_ENVIRONMENT
  )?.metadata?.environmentId;
  return environmentId || undefined;
}

/** Returns whether the session tags identify a non-interactive `droid exec` session. */
export function hasExecSessionTag(
  tags: readonly Pick<SessionTag, 'name'>[] | undefined
): boolean {
  return hasSessionTag(tags, SESSION_TAG_EXEC);
}

/** Returns the supplied tags with the non-interactive exec tag present. */
export function ensureExecSessionTag(
  tags: SessionTag[] | undefined
): SessionTag[] {
  const resolvedTags = tags ?? [];
  return hasExecSessionTag(resolvedTags)
    ? resolvedTags
    : [{ name: SESSION_TAG_EXEC }, ...resolvedTags];
}

/** Notification policy is explicit, independent of exec, mission, or feature tags. */
export function getSessionNotificationPolicy(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined
): SessionNotificationPolicy {
  return tags?.some(
    (tag) =>
      tag.name === SESSION_TAG_NOTIFICATION_POLICY &&
      tag.metadata?.policy === SessionNotificationPolicy.Silent
  )
    ? SessionNotificationPolicy.Silent
    : SessionNotificationPolicy.Default;
}

/** Whether the session's creator turned ambient mode off for it. */
export function isAmbientModeOffForSession(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined
): boolean {
  return (
    tags?.some(
      (tag) =>
        tag.name === SESSION_TAG_AMBIENT_MODE &&
        tag.metadata?.mode === SessionAmbientMode.Off
    ) ?? false
  );
}

/**
 * The tags that record an ambient mode default on a new session: none while
 * it is on (or unknown), so the org config decides, and an `off` tag otherwise.
 */
export function getAmbientModeSessionTags(
  ambientModeEnabled: boolean | undefined
): SessionTag[] {
  return ambientModeEnabled === false
    ? [
        {
          name: SESSION_TAG_AMBIENT_MODE,
          metadata: { mode: SessionAmbientMode.Off },
        },
      ]
    : [];
}

/**
 * Returns whether the session tags identify a chat whose embedded composer
 * keeps its draft under the session's own ID: dataset authoring and pull
 * request review.
 */
export function hasEmbeddedDraftSessionTag(
  tags: readonly Pick<SessionTag, 'name'>[] | undefined
): boolean {
  return (
    tags?.some((tag) => EMBEDDED_DRAFT_SESSION_TAG_NAMES.has(tag.name)) ?? false
  );
}

/** Returns whether the session tags identify an evaluation session. */
export function hasEvaluationSessionTag(
  tags: readonly Pick<SessionTag, 'name'>[] | undefined
): boolean {
  return (
    tags?.some((tag) => EVALUATION_SESSION_TAG_NAMES.has(tag.name)) ?? false
  );
}

/** Returns whether the session tags carry a tag of this sidebar kind. */
export function hasSessionSidebarKindTag(
  kind: Exclude<SessionSidebarKind, SessionSidebarKind.Regular>,
  tags: readonly Pick<SessionTag, 'name'>[] | undefined
): boolean {
  const tagNames = SESSION_SIDEBAR_KIND_TAGS.find(
    (entry) => entry.kind === kind
  )?.tagNames;
  return tags?.some((tag) => tagNames?.has(tag.name)) ?? false;
}

/** Returns whether the session tags identify a Code Review chat session. */
export function hasPullRequestReviewSessionTag(
  tags: readonly Pick<SessionTag, 'name'>[] | undefined
): boolean {
  return hasSessionTag(tags, SESSION_TAG_PULL_REQUEST_REVIEW);
}

/** Returns the actor recorded on a pull-request layer-manifest session. */
export function getPullRequestLayerManifestActor(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined
): PullRequestLayerManifestActor | undefined {
  const actor = tags?.find(
    (tag) => tag.name === SESSION_TAG_PULL_REQUEST_LAYER_MANIFEST
  )?.metadata?.actor;
  return actor === PullRequestLayerManifestActor.Reviewer ||
    actor === PullRequestLayerManifestActor.Worker
    ? actor
    : undefined;
}

/** Returns whether a session belongs in the requested session-management type bucket. */
export function matchesSessionManagementTypeFilter({
  callingSessionId,
  evaluationSessionsEnabled,
  sessionType,
  tags,
}: {
  callingSessionId: string | null | undefined;
  /** AutoEvalPipeline gate; off keeps evaluation sessions in their legacy buckets. */
  evaluationSessionsEnabled: boolean;
  sessionType: SessionTypeFilter | undefined;
  tags: readonly Pick<SessionTag, 'name'>[] | undefined;
}): boolean {
  switch (sessionType) {
    case undefined:
    case SessionTypeFilter.All:
      return true;
    case SessionTypeFilter.Automation:
      return hasSessionTag(tags, SESSION_TAG_AUTOMATION);
    case SessionTypeFilter.Evaluation:
      return evaluationSessionsEnabled && hasEvaluationSessionTag(tags);
    case SessionTypeFilter.Exec:
      return hasExecSessionTag(tags);
    case SessionTypeFilter.Subagent:
      return (
        Boolean(callingSessionId) ||
        hasSessionTag(tags, SESSION_TAG_SUBAGENT) ||
        hasSessionTag(tags, SESSION_TAG_MISSION_WORKER)
      );
    case SessionTypeFilter.Sessions:
      return (
        !callingSessionId &&
        !hasSessionTag(tags, SESSION_TAG_AUTOMATION) &&
        !hasExecSessionTag(tags) &&
        !hasSessionTag(tags, SESSION_TAG_SUBAGENT) &&
        !hasSessionTag(tags, SESSION_TAG_MISSION_WORKER) &&
        !hasSessionTag(tags, SESSION_TAG_BTW_FORK) &&
        !hasSessionSidebarKindTag(SessionSidebarKind.SoftwareFactory, tags) &&
        !(evaluationSessionsEnabled && hasEvaluationSessionTag(tags))
      );
    default:
      return false;
  }
}

/**
 * Resolves the title of the subagent a pending permission belongs to, or
 * undefined for a main-session permission. Pure and browser-safe so both the
 * CLI and the frontend can share a single source of truth.
 */
export function resolveSubagentSessionTitle(params: {
  permissionSessionId: string | undefined;
  associatedSessionIds: readonly string[] | undefined;
  mainSessionId: string | null;
  getTitleForSession: (sessionId: string) => string | undefined;
  getActiveForegroundChildSessionId?: (
    parentSessionId: string
  ) => string | undefined;
}): string | undefined {
  const {
    permissionSessionId,
    associatedSessionIds,
    mainSessionId,
    getTitleForSession,
    getActiveForegroundChildSessionId,
  } = params;

  if (permissionSessionId && permissionSessionId !== mainSessionId) {
    const title = getTitleForSession(permissionSessionId);
    if (title) return title;
  }

  const associatedSubagentId = associatedSessionIds?.find(
    (id) => id !== permissionSessionId && id !== mainSessionId
  );
  if (associatedSubagentId) {
    const title = getTitleForSession(associatedSubagentId);
    if (title) return title;
  }

  const parentSessionId = permissionSessionId ?? mainSessionId ?? undefined;
  if (parentSessionId && getActiveForegroundChildSessionId) {
    const childSessionId = getActiveForegroundChildSessionId(parentSessionId);
    if (childSessionId) return getTitleForSession(childSessionId);
  }

  return undefined;
}

export function formatSubagentTypeForTitle(subagentType: string): string {
  if (!subagentType) return 'Subagent';
  return `${subagentType.charAt(0).toUpperCase()}${subagentType.slice(1)}`;
}

/**
 * Builds the canonical display title for a Task-spawned subagent session.
 * Use for UI/session labels derived from Task metadata rather than store state.
 */
export function buildSubagentSessionTitle({
  subagentType,
  taskTitle,
}: {
  subagentType: string;
  taskTitle: string | undefined;
}): string {
  const formattedSubagentType = formatSubagentTypeForTitle(subagentType);
  return taskTitle
    ? `${formattedSubagentType}: ${taskTitle}`
    : formattedSubagentType;
}

/**
 * The task part of a subagent session title, without the subagent type
 * {@link buildSubagentSessionTitle} put before it. A title the user renamed
 * keeps its text; a title that is only the type has no task part.
 */
export function getSubagentSessionTaskTitle({
  title,
  subagentType,
}: {
  title: string;
  subagentType: string;
}): string {
  const formattedSubagentType = formatSubagentTypeForTitle(subagentType);
  if (title === formattedSubagentType) return '';
  const prefix = `${formattedSubagentType}: `;
  return title.startsWith(prefix) ? title.slice(prefix.length) : title;
}

/**
 * Recovers a child session's title from the parent Task call when live daemon
 * session metadata is not available yet.
 */
export function getSubagentSessionTitleFromTaskMessages({
  childSessionId,
  messages,
  subagentSessionMap,
}: {
  childSessionId: string;
  messages: readonly FactoryDroidMessage[];
  subagentSessionMap: ReadonlyMap<string, string>;
}): string | undefined {
  let callingToolUseId: string | undefined;
  for (const [toolUseId, sessionId] of subagentSessionMap) {
    if (sessionId === childSessionId) {
      callingToolUseId = toolUseId;
      break;
    }
  }
  if (!callingToolUseId) return undefined;

  for (
    let messageIndex = messages.length - 1;
    messageIndex >= 0;
    messageIndex--
  ) {
    const content = messages[messageIndex]?.content;
    if (!Array.isArray(content)) continue;

    const taskCall = content.find(
      (block) =>
        block.type === MessageContentBlockType.ToolUse &&
        block.id === callingToolUseId &&
        block.name === 'Task'
    );
    if (
      !taskCall ||
      taskCall.type !== MessageContentBlockType.ToolUse ||
      typeof taskCall.input.subagent_type !== 'string'
    ) {
      continue;
    }

    return buildSubagentSessionTitle({
      subagentType: taskCall.input.subagent_type,
      taskTitle:
        typeof taskCall.input.description === 'string'
          ? taskCall.input.description
          : undefined,
    });
  }

  return undefined;
}

/**
 * Checks if the connection/session is in a loading state.
 * Used for determining loading UI states across components.
 */
export function isLoadingState(
  connectionState: ConnectionState,
  sessionLoadState: SessionLoadState
): boolean {
  return (
    connectionState === ConnectionState.Connecting ||
    connectionState === ConnectionState.LookingUpMachine ||
    connectionState === ConnectionState.StartingMachine ||
    connectionState === ConnectionState.LoadingSession ||
    sessionLoadState === SessionLoadState.Loading
  );
}

/**
 * Whether a daemon refused to start or load a session because it is at its
 * session limit. Its message is the daemon's own reason, written for the user.
 */
export function isDaemonSessionLimitRefusal(
  error: unknown
): error is JsonRpcRequestError {
  return (
    error instanceof JsonRpcRequestError &&
    DaemonSessionLimitRefusalSchema.safeParse(error.error.data).success
  );
}

/** Tags that mark a session as directly mission-related, across both generations. */
export const MISSION_SESSION_TAG_NAMES: ReadonlySet<string> = new Set([
  MISSION_SESSION_TAG,
  MISSION_V2_SESSION_TAG,
  SESSION_TAG_MISSION_ORCHESTRATOR,
  SESSION_TAG_MISSION_WORKER,
]);

export function isMissionSessionTag(tag: Pick<SessionTag, 'name'>): boolean {
  return MISSION_SESSION_TAG_NAMES.has(tag.name);
}

function isMissionV2SessionTag(tag: Pick<SessionTag, 'name'>): boolean {
  return tag.name === MISSION_V2_SESSION_TAG;
}

export function hasMissionV2SessionTag(
  tags: readonly Pick<SessionTag, 'name'>[] | undefined
): boolean {
  return tags?.some(isMissionV2SessionTag) ?? false;
}

/**
 * Whether the session is a Missions v2 session or a Task subagent under one,
 * at any depth.
 */
export function isInMissionV2Session(
  tags: readonly Pick<SessionTag, 'name'>[] | undefined
): boolean {
  return (
    hasMissionV2SessionTag(tags) ||
    hasSessionTag(tags, SESSION_TAG_MISSION_V2_SUBAGENT)
  );
}

/**
 * The workstream a session spends from: its orchestrator's session id. A bare
 * `mission-v2` tag is an orchestrator not yet initialized, so it names the
 * session itself. A top-level session points at itself but belongs to no
 * workstream. A Task subagent has no mission role and carries the id on its
 * marker tag instead.
 */
export function getSessionWorkstreamId(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined,
  sessionId: string | undefined
): string | undefined {
  const pointer = getMissionV2SessionTagPointer(tags);
  if (pointer) {
    return pointer.kind === MissionV2SessionKind.TopLevel
      ? undefined
      : pointer.missionId;
  }
  if (hasMissionV2SessionTag(tags)) return sessionId;
  return tags?.find(
    (tag) =>
      tag.name === SESSION_TAG_MISSION_V2_SUBAGENT && tag.metadata?.missionId
  )?.metadata?.missionId;
}

/**
 * The mission identity on the session's `mission-v2` tag, or undefined when
 * the tag is absent or still bare. Clients may create the tag without an
 * identity; the CLI fills in `kind`/`missionId` when it initializes the
 * session, so a bare tag only exists before that first init.
 */
export function getMissionV2SessionTagMetadata(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined
): MissionV2SessionTagMetadata | undefined {
  return parseMissionV2SessionTag(tags, MissionV2SessionTagMetadataSchema);
}

/** Whether the tags name `sessionId` as the orchestrator of its own mission. */
export function isOwnMissionV2Orchestrator(
  sessionId: string,
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined
): boolean {
  const identity = getMissionV2SessionTagMetadata(tags);
  return (
    identity?.kind === MissionV2SessionKind.Orchestrator &&
    identity.missionId === sessionId
  );
}

/**
 * The Missions 2.0 role a session's tags name, or undefined outside a
 * mission. A bare tag is an orchestrator the CLI has not initialized yet:
 * agents are always created with their identity.
 */
export function getMissionV2SessionKind(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined
): MissionV2SessionKind | undefined {
  return (
    getMissionV2SessionTagPointer(tags)?.kind ??
    (hasMissionV2SessionTag(tags)
      ? MissionV2SessionKind.Orchestrator
      : undefined)
  );
}

type SessionsTableTypeSource = {
  callingSessionId?: string | null;
  tags?: readonly Pick<SessionTag, 'name' | 'metadata'>[];
};

/**
 * The sidebar's type buckets in its precedence: Software Factory workers and
 * reviewers first (they carry other tags too), then evaluations, automation,
 * exec, and subagents; whatever remains is an interactive session.
 */
function getSessionsTableSessionBucket({
  isEvaluationFilterEnabled,
  session,
}: {
  isEvaluationFilterEnabled: boolean;
  session: SessionsTableTypeSource;
}): SessionsTableTypeFilter {
  const tags = session.tags ?? [];
  if (hasSessionSidebarKindTag(SessionSidebarKind.SoftwareFactory, tags)) {
    return SessionsTableTypeFilter.SoftwareFactory;
  }
  const matches = (sessionType: SessionTypeFilter) =>
    matchesSessionManagementTypeFilter({
      callingSessionId: session.callingSessionId,
      evaluationSessionsEnabled: isEvaluationFilterEnabled,
      sessionType,
      tags,
    });
  if (matches(SessionTypeFilter.Evaluation)) {
    return SessionsTableTypeFilter.Evaluation;
  }
  if (matches(SessionTypeFilter.Automation)) {
    return SessionsTableTypeFilter.Automation;
  }
  if (matches(SessionTypeFilter.Exec)) return SessionsTableTypeFilter.Exec;
  if (matches(SessionTypeFilter.Subagent)) {
    return SessionsTableTypeFilter.Subagent;
  }
  return SessionsTableTypeFilter.Interactive;
}

/**
 * Every All Sessions Type value a session matches: its sidebar bucket, plus
 * the Missions 2.0 role read off its `mission-v2` tag. The role comes on top
 * of the bucket rather than replacing it, so an orchestrator stays among the
 * interactive sessions the table opens on (it is the session the user drives)
 * and an agent among the subagents, while either can also be picked out on
 * its own. Prem search applies the same classification in SQL.
 */
export function getSessionsTableSessionTypes({
  isEvaluationFilterEnabled,
  session,
}: {
  isEvaluationFilterEnabled: boolean;
  session: SessionsTableTypeSource;
}): SessionsTableTypeFilter[] {
  const bucket = getSessionsTableSessionBucket({
    isEvaluationFilterEnabled,
    session,
  });
  const missionRole = getMissionV2SessionTagMetadata(session.tags)?.kind;
  const roleType =
    missionRole === undefined
      ? undefined
      : SESSIONS_TABLE_MISSION_ROLE_TYPES[missionRole];
  return roleType === undefined ? [bucket] : [bucket, roleType];
}

/**
 * The `automation` tag that marks an automation's interactive session: its
 * setup (`create`) session, or its "Edit with session" (`improve`) review.
 * The daemon tracks both (kept open across turns, files synced back on each
 * idle); for a create it also scaffolds the automation into the
 * `automationSlug` directory, keeps a pending-setup marker keyed by
 * `automationUuid`, and reports the setup state on sync. Every producer
 * builds the tag here so those readers see one shape.
 */
export function buildAutomationSessionTag({
  type,
  automationId,
  automationName,
  templateId,
}: {
  type: 'create' | 'improve';
  automationId: string;
  automationName: string;
  templateId?: AutomationTemplateId;
}): SessionTag {
  return {
    name: SESSION_TAG_AUTOMATION,
    metadata: {
      type,
      automationId,
      automationUuid: automationId,
      automationName,
      ...(type === 'create'
        ? { automationSlug: buildAutomationSlug(automationName, automationId) }
        : {}),
      ...(templateId ? { templateId } : {}),
    },
  };
}

/**
 * The `automation` tag that marks one automation run's session; every
 * writer of a run tag builds it here. A local automation's `automationId`
 * is its local id and `automationUuid` its cloud id, when it has one; a
 * hosted automation uses one id for both. An empty id or name is left out,
 * while a `reservationId` the daemon was handed is kept even when empty.
 */
export function buildAutomationRunTag({
  triggerSource,
  automationId,
  automationUuid,
  automationName,
  templateId,
  chainSource,
  reservationId,
}: {
  /**
   * The surface the session was delegated from, or for a run the platform
   * dispatched, what triggered the run.
   */
  triggerSource: DelegationSurface | AutomationRunTriggerSource;
  automationId?: string;
  automationUuid?: string;
  automationName?: string;
  templateId?: AutomationTemplateId;
  /**
   * For a chain-started run, the run that started it: the lineage the
   * droid-status webhook reads back when it records the run's transitions.
   */
  chainSource?: AutomationChainSource;
  /**
   * For a run whose dispatcher reserved the target, its reservation receipt:
   * the droid-status webhook releases the target with it when its write
   * creates the run's record.
   */
  reservationId?: string;
}): SessionTag {
  return {
    name: SESSION_TAG_AUTOMATION,
    metadata: {
      type: 'run',
      triggerSource,
      ...(automationId ? { automationId } : {}),
      ...(automationUuid ? { automationUuid } : {}),
      ...(automationName ? { automationName } : {}),
      ...(templateId ? { templateId } : {}),
      ...(chainSource ?? {}),
      ...(reservationId !== undefined ? { reservationId } : {}),
    },
  };
}

/**
 * The run tag of a hosted automation's session, shared by every delegation
 * surface that can be triggered from an automation and by the platform's
 * own automation runs. Returns an empty array when no automation fields are
 * present.
 */
export function buildAutomationSessionTags({
  triggerSource,
  automationId,
  automationName,
  automationTemplateId,
  chainSource,
}: Omit<
  Parameters<typeof buildAutomationRunTag>[0],
  'automationUuid' | 'templateId' | 'reservationId'
> & { automationTemplateId?: AutomationTemplateId }): SessionTag[] {
  if (!automationId && !automationName && !automationTemplateId) {
    return [];
  }
  return [
    buildAutomationRunTag({
      triggerSource,
      automationId,
      automationUuid: automationId,
      automationName,
      templateId: automationTemplateId,
      chainSource,
    }),
  ];
}
type AutomationSessionType = 'create' | 'run' | 'improve' | 'unknown';

interface AutomationSessionInfo {
  automationId: string;
  /**
   * Stable automation UUID (the synced `config.id`). Preferred for navigation
   * since backend/owned/shared automation cards are keyed by UUID, while the
   * local daemon id (`automationId`) is the on-disk directory slug.
   */
  automationUuid?: string;
  automationName?: string;
  type: AutomationSessionType;
}

function toAutomationSessionType(value: unknown): AutomationSessionType {
  if (value === 'create' || value === 'run' || value === 'improve') {
    return value;
  }
  return 'unknown';
}

/**
 * Returns automation linkage info for a session whose tags include the
 * `automation` tag (set on automation creation, run, and improve sessions).
 * `fallbackAutomationId` supports historical tags whose identity was stored
 * only on `sessionSource`. Returns undefined when no usable automation tag or
 * identity is present.
 *
 * Consumers must check the tag's type before the broad session source: run
 * counts include only `run`; history includes `create` and `run`, never `improve`
 * or `unknown`. Handle every type explicitly rather than subtracting one from
 * a total. Only untagged legacy Automation/Slack sessions may fall back to a
 * matching sessionSource.automationId. Test those cases, other automation IDs,
 * and pagination so excluded rows affect neither the page limit nor its cursor.
 */
export function getAutomationSessionInfo(
  tags: readonly SessionTag[] | undefined,
  fallbackAutomationId?: string
): AutomationSessionInfo | undefined {
  const automationTag = tags?.find(
    (tag) => tag.name === SESSION_TAG_AUTOMATION
  );
  if (!automationTag) return undefined;
  const rawAutomationId = automationTag.metadata?.automationId;
  const rawAutomationUuid = automationTag.metadata?.automationUuid;
  const automationId =
    typeof rawAutomationId === 'string' && rawAutomationId.length > 0
      ? rawAutomationId
      : typeof rawAutomationUuid === 'string' && rawAutomationUuid.length > 0
        ? rawAutomationUuid
        : fallbackAutomationId;
  if (!automationId) {
    return undefined;
  }
  const automationName = automationTag.metadata?.automationName;
  return {
    automationId,
    ...(typeof rawAutomationUuid === 'string' && rawAutomationUuid.length > 0
      ? { automationUuid: rawAutomationUuid }
      : {}),
    ...(typeof automationName === 'string' && automationName.length > 0
      ? { automationName }
      : {}),
    type: toAutomationSessionType(automationTag.metadata?.type),
  };
}

/**
 * Whether the session tags identify an automation run, with or without an
 * automation id (integration delegations tag their runs without one), as
 * opposed to an automation's setup or improve session.
 */
export function isAutomationRunSession(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined
): boolean {
  return (
    tags?.some(
      (tag) =>
        tag.name === SESSION_TAG_AUTOMATION &&
        toAutomationSessionType(tag.metadata?.type) === 'run'
    ) ?? false
  );
}

function nonEmptyString(value: string | undefined): string | undefined {
  return value === '' ? undefined : value;
}

/**
 * A run context from ids that may be empty: an empty optional cloud id is
 * dropped, an empty required id makes the context unattributable, so there
 * is none. The read schema carries no such limits (persisted data must stay
 * readable), so this is where they apply, for both the run tag and the
 * marker.
 */
function toAutomationRunContext({
  automationId,
  automationUuid,
  runSessionId,
}: {
  automationId: string | undefined;
  automationUuid?: string | undefined;
  runSessionId: string | undefined;
}): AutomationRunContextTagMetadata | undefined {
  const id = nonEmptyString(automationId);
  const runId = nonEmptyString(runSessionId);
  if (id === undefined || runId === undefined) return undefined;
  const uuid = nonEmptyString(automationUuid);
  return {
    automationId: id,
    ...(uuid === undefined ? {} : { automationUuid: uuid }),
    runSessionId: runId,
  };
}

/**
 * The automation run a session works for: the run itself (the `automation`
 * tag with `type: 'run'`, attributed to `sessionId`) or a session a run
 * spawned (the `automation-run-context` marker, attributed to the run named
 * in the marker). Undefined for the setup session (`type: 'create'`), an
 * Improve session, and every ordinary session, and for a run whose own
 * session id is unknown, since its work could not be attributed.
 */
export function getAutomationRunContext(
  tags: readonly SessionTag[] | undefined,
  sessionId: string | undefined
): AutomationRunContextTagMetadata | undefined {
  if (!tags) return undefined;
  const info = getAutomationSessionInfo(tags);
  if (info?.type === 'run') {
    return toAutomationRunContext({
      automationId: info.automationId,
      automationUuid: info.automationUuid,
      runSessionId: sessionId,
    });
  }
  const marker = tags.find(
    (tag) => tag.name === SESSION_TAG_AUTOMATION_RUN_CONTEXT
  );
  if (!marker) return undefined;
  const parsed = AutomationRunContextTagMetadataSchema.safeParse(
    marker.metadata ?? {}
  );
  return parsed.success ? toAutomationRunContext(parsed.data) : undefined;
}

/**
 * The marker tag a run (or a session working for one) stamps on a session
 * it spawns. An empty cloud id is left off the tag, as a reader would drop
 * it anyway; the required ids come from `getAutomationRunContext`, which
 * never yields an empty one.
 */
export function buildAutomationRunContextTag(
  context: AutomationRunContextTagMetadata
): SessionTag {
  const automationUuid = nonEmptyString(context.automationUuid);
  return {
    name: SESSION_TAG_AUTOMATION_RUN_CONTEXT,
    metadata: {
      automationId: context.automationId,
      ...(automationUuid === undefined ? {} : { automationUuid }),
      runSessionId: context.runSessionId,
    },
  };
}

function toDecompSessionType(role: unknown): DecompSessionType | undefined {
  if (role === DecompSessionType.Orchestrator) {
    return DecompSessionType.Orchestrator;
  }
  if (role === DecompSessionType.Worker) {
    return DecompSessionType.Worker;
  }
  return undefined;
}

/**
 * Parse the structured mission tag into its role and mission id, or
 * `undefined` when the tag is absent or malformed. Does not read the legacy
 * orchestrator/worker tags; use {@link getMissionSessionRoleFromTags} when
 * only the role is needed and legacy sessions must still be recognized.
 */
export function getMissionSessionTagMetadata(
  tags: SessionTag[] | undefined
): MissionSessionTagMetadata | undefined {
  const missionTag = tags?.find((tag) => tag.name === MISSION_SESSION_TAG);
  const role = toDecompSessionType(missionTag?.metadata?.role);
  const missionId = missionTag?.metadata?.missionId;
  if (!role || typeof missionId !== 'string' || missionId.length === 0) {
    return undefined;
  }
  return { role, missionId };
}

export function getMissionSessionRoleFromTags(
  tags: SessionTag[] | undefined
): DecompSessionType | undefined {
  const missionTagRole = getMissionSessionTagMetadata(tags)?.role;
  if (missionTagRole) {
    return missionTagRole;
  }

  const legacyOrchestratorTag = tags?.find(
    (tag) => tag.name === SESSION_TAG_MISSION_ORCHESTRATOR
  );
  const legacyWorkerTag = tags?.find(
    (tag) => tag.name === SESSION_TAG_MISSION_WORKER
  );
  const legacyMissionId =
    legacyOrchestratorTag?.metadata?.missionId ??
    legacyWorkerTag?.metadata?.missionId;

  if (typeof legacyMissionId !== 'string' || legacyMissionId.length === 0) {
    return undefined;
  }

  if (legacyOrchestratorTag) {
    return DecompSessionType.Orchestrator;
  }

  if (legacyWorkerTag) {
    return DecompSessionType.Worker;
  }

  return undefined;
}

export function isMissionSessionMetadata({
  decompSessionType,
  tags,
}: {
  decompSessionType?: DecompSessionType;
  tags?: SessionTag[];
}): boolean {
  return Boolean(decompSessionType || tags?.some(isMissionSessionTag));
}

export function isMissionV1SessionMetadata({
  decompSessionType,
  tags,
}: {
  decompSessionType?: DecompSessionType;
  tags?: SessionTag[];
}): boolean {
  return (
    !hasMissionV2SessionTag(tags) &&
    Boolean(decompSessionType || tags?.some(isMissionSessionTag))
  );
}

export function isMissionV2SessionMetadata({
  tags,
}: {
  tags?: SessionTag[];
}): boolean {
  return hasMissionV2SessionTag(tags);
}

/**
 * Direct mission-session check for one Missions generation, or either
 * generation when unversioned. Lets a list filter hide Missions 1.0 while
 * Missions 2.0 sessions stay in the ordinary session feed.
 */
export function isMissionSessionMetadataForVersion(
  metadata: {
    decompSessionType?: DecompSessionType;
    tags?: SessionTag[];
  },
  missionVersion: 'v1' | 'v2' | undefined
): boolean {
  switch (missionVersion) {
    case 'v1':
      return isMissionV1SessionMetadata(metadata);
    case 'v2':
      return isMissionV2SessionMetadata(metadata);
    default:
      return isMissionSessionMetadata(metadata);
  }
}

export function upsertMissionSessionTag(
  tags: SessionTag[] | undefined,
  sessionId: string
): SessionTag[] {
  const remainingTags = tags?.filter((tag) => !isMissionSessionTag(tag));
  return [
    ...(remainingTags ?? []),
    {
      name: MISSION_SESSION_TAG,
      metadata: {
        role: DecompSessionType.Orchestrator,
        missionId: sessionId,
      },
    },
  ];
}

/**
 * The shared context space the Mission's orchestrator recorded on its tag. It
 * anchors the Mission's shared documents and transcripts.
 */
export function getMissionV2SpaceId(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined
): string | undefined {
  return tags?.find(isMissionV2SessionTag)?.metadata?.spaceId || undefined;
}

/**
 * Whether the Mission's orchestrator syncs session contents, as recorded on
 * its tag and copied to each agent's at spawn. Its agents follow it, and off
 * wins. Undefined when nothing is recorded.
 */
export function getMissionV2CloudSync(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined
): boolean | undefined {
  switch (tags?.find(isMissionV2SessionTag)?.metadata?.cloudSync) {
    case 'on':
      return true;
    case 'off':
      return false;
    default:
      return undefined;
  }
}

/** A context space id, as the mirror names its folder. */
const CONTEXT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The part of a cited file path inside a shared folder whose root the three
 * segments at `index` name: the file's path, '' for
 * the folder itself, or undefined when no root names this folder. The
 * outermost root decides whose folder the path is in, since a file's own
 * path may contain segments that look like another one. Separators of either
 * kind are accepted, and repeated separators and `.` segments count for
 * nothing; a `:line` suffix is the caller's to strip.
 */
function getSharedFolderRelativePath({
  filePath,
  isRoot,
  isThisFolder,
}: {
  filePath: string;
  /** Whether the segments at `index` have the shape of any folder's root. */
  isRoot: (segments: readonly string[], index: number) => boolean;
  /** Whether the root at `index` is this folder's. */
  isThisFolder: (segments: readonly string[], index: number) => boolean;
}): string | undefined {
  const segments = filePath
    .trim()
    .replaceAll('\\', '/')
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.');
  const root = segments.findIndex((_segment, index) => isRoot(segments, index));
  if (root === -1 || !isThisFolder(segments, root)) return undefined;
  const documentSegments = segments.slice(root + 3);
  // A path that climbs out of the folder names nothing in it.
  if (documentSegments.includes('..')) return undefined;
  return documentSegments.join('/');
}

/** A path relative to a folder, or undefined when it is absolute. */
function getRelativeFolderPath(documentPath: string): string | undefined {
  // A leading space is part of a document's name; shared folders refuse names
  // that end with one.
  const relativePath = documentPath.trimEnd();
  return /^(?:[/\\~]|[A-Za-z]:)/.test(relativePath) ? undefined : relativePath;
}
/**
 * Where a cited file path points inside the mission's shared folder: the
 * document's path, '' for the folder itself, or undefined when it points
 * elsewhere. Agents cite their machine's copy of the folder
 * (`SPACE_MIRROR_DIR_NAMES`), so the space id marks the folder whatever
 * precedes it: another computer's home, a `~`, a Windows drive. Separators
 * of either kind are accepted; a `:line` suffix is the caller's to strip.
 */
export function getMissionSharedFolderDocumentPath({
  filePath,
  spaceId,
}: {
  filePath: string;
  spaceId: string | undefined;
}): string | undefined {
  if (!spaceId) return undefined;
  return getSharedFolderRelativePath({
    filePath,
    isRoot: (segments, index) =>
      segments[index] === SPACE_MIRROR_DIR_NAMES.spaces &&
      CONTEXT_ID_PATTERN.test(segments[index + 1] ?? '') &&
      segments[index + 2] === SPACE_MIRROR_DIR_NAMES.docs,
    isThisFolder: (segments, index) =>
      segments[index + 1]?.toLowerCase() === spaceId.toLowerCase(),
  });
}

/**
 * A path inside the mission's shared folder copy for a document agents cite
 * by its path in the folder (`areas/plan.md`), which
 * `getMissionSharedFolderDocumentPath` reads back as that document wherever
 * the copy is. Undefined without a space, for an absolute path, and for a
 * path that names no file in the folder.
 */
export function getMissionSharedFolderFilePath({
  documentPath,
  spaceId,
}: {
  documentPath: string;
  spaceId: string | undefined;
}): string | undefined {
  const relativePath = getRelativeFolderPath(documentPath);
  if (!spaceId || relativePath === undefined) return undefined;
  const filePath = [
    SPACE_MIRROR_DIR_NAMES.spaces,
    spaceId,
    SPACE_MIRROR_DIR_NAMES.docs,
    relativePath,
  ].join('/');
  return getMissionSharedFolderDocumentPath({ filePath, spaceId })
    ? filePath
    : undefined;
}

/**
 * Where a cited file path points inside a workstream's local shared folder,
 * `<factory dir>/workstreams/<orchestrator session id>/shared-folder`: the
 * file's path, '' for the folder itself, or undefined when it points
 * elsewhere. The orchestrator's id marks the folder whatever precedes it, as
 * the space id does for a Prem folder's copy.
 */
export function getWorkstreamSharedFolderDocumentPath({
  filePath,
  orchestratorSessionId,
}: {
  filePath: string;
  orchestratorSessionId: string | undefined;
}): string | undefined {
  if (!orchestratorSessionId) return undefined;
  return getSharedFolderRelativePath({
    filePath,
    isRoot: (segments, index) =>
      segments[index] === WORKSTREAM_SHARED_FOLDER_DIR_NAMES.workstreams &&
      segments[index + 1] !== undefined &&
      segments[index + 2] === WORKSTREAM_SHARED_FOLDER_DIR_NAMES.sharedFolder,
    isThisFolder: (segments, index) =>
      segments[index + 1]?.toLowerCase() ===
      orchestratorSessionId.toLowerCase(),
  });
}

/**
 * A path inside a workstream's local shared folder for a file agents cite by
 * its path in the folder, which `getWorkstreamSharedFolderDocumentPath`
 * reads back as that file wherever the folder is. Undefined for an absolute
 * path and for a path that names no file in the folder.
 */
export function getWorkstreamSharedFolderFilePath({
  documentPath,
  orchestratorSessionId,
}: {
  documentPath: string;
  orchestratorSessionId: string;
}): string | undefined {
  const relativePath = getRelativeFolderPath(documentPath);
  if (relativePath === undefined) return undefined;
  const filePath = [
    WORKSTREAM_SHARED_FOLDER_DIR_NAMES.workstreams,
    orchestratorSessionId,
    WORKSTREAM_SHARED_FOLDER_DIR_NAMES.sharedFolder,
    relativePath,
  ].join('/');
  return getWorkstreamSharedFolderDocumentPath({
    filePath,
    orchestratorSessionId,
  })
    ? filePath
    : undefined;
}
/**
 * The Missions 2.0 mission a session belongs to: its `mission-v2` pointer's
 * mission, but only when the pointer agrees with the record (an agent's
 * caller is its orchestrator, an orchestrator has no caller and points at
 * itself), so a tag copied onto an unrelated session places it nowhere. A
 * top-level session points at itself too but belongs to no mission.
 */
export function getSessionMissionId(
  session: SessionMissionLinkage
): string | undefined {
  const pointer = getMissionV2SessionTagPointer(session.tags);
  if (pointer?.kind === MissionV2SessionKind.TopLevel) return undefined;
  return isMissionPointerConsistentWithSession({
    id: session.id,
    callingSessionId: session.callingSessionId ?? undefined,
    pointer,
  })
    ? pointer?.missionId
    : undefined;
}

/**
 * The mission a session works in, through its own pointer or, for a Task
 * subagent (which carries no mission tag), its caller's. Only one hop is
 * followed. `readSession` resolves a session id to its record, or undefined
 * when the reader may not see it; every lookup goes through it, so a caller
 * that may not see the parent gets no mission from it.
 *
 * An agent's pointer and `callingSessionId` are both client-registered, so a
 * session can name any orchestrator. The agent's mission is trusted only when
 * `readSession` also returns that orchestrator and it places itself in the
 * same mission.
 */
export async function resolveSessionMissionId({
  session,
  readSession,
}: {
  session: SessionMissionLinkage;
  readSession: (
    sessionId: string
  ) => Promise<SessionMissionLinkage | undefined>;
}): Promise<string | undefined> {
  const verifiedMissionId = async (
    linkage: SessionMissionLinkage
  ): Promise<string | undefined> => {
    const missionId = getSessionMissionId(linkage);
    if (!missionId || missionId === linkage.id) return missionId;
    const orchestrator = await readSession(missionId);
    return orchestrator && getSessionMissionId(orchestrator) === missionId
      ? missionId
      : undefined;
  };
  if (getSessionMissionId(session) || !session.callingSessionId) {
    return await verifiedMissionId(session);
  }
  const caller = await readSession(session.callingSessionId);
  return caller ? await verifiedMissionId(caller) : undefined;
}

/**
 * The create-only provenance an automation keeps from the session that
 * created it, the one policy both servers apply: `creationSessionId` only when
 * `readOwnedSession` returns it, and `creationWorkstreamId` only when
 * `resolveSessionMissionId` verifies a mission through the same reader. A
 * verified creator is kept even when its mission cannot be resolved.
 * `readOwnedSession` is the host's owner-scoped reader; it must resolve
 * undefined rather than throw for a session it cannot read, so provenance
 * never blocks a create.
 */
export async function resolveSessionCreationProvenance({
  creationSessionId,
  readOwnedSession,
}: {
  creationSessionId: string;
  readOwnedSession: (
    sessionId: string
  ) => Promise<SessionMissionLinkage | undefined>;
}): Promise<{ creationSessionId?: string; creationWorkstreamId?: string }> {
  const session = await readOwnedSession(creationSessionId);
  if (!session) return {};
  const creationWorkstreamId = await resolveSessionMissionId({
    session,
    readSession: readOwnedSession,
  });
  return {
    creationSessionId,
    ...(creationWorkstreamId ? { creationWorkstreamId } : {}),
  };
}

function isTopLevelMarkedTag(tag: Pick<SessionTag, 'name' | 'metadata'>) {
  return (
    isMissionV2SessionTag(tag) &&
    tag.metadata?.[TOP_LEVEL_MISSION_V2_MARKER] === 'true'
  );
}

/** Whether any `mission-v2` tag carries the top-level marker. */
export function hasTopLevelMissionV2Marker(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined
): boolean {
  return tags?.some(isTopLevelMarkedTag) ?? false;
}

/**
 * The tags with every marked `mission-v2` tag's kind set back to top-level,
 * or the same array when none needs it.
 */
export function restoreTopLevelMissionV2Kind(
  tags: SessionTag[] | undefined
): SessionTag[] | undefined {
  if (
    !tags?.some(
      (tag) =>
        isTopLevelMarkedTag(tag) &&
        tag.metadata?.kind !== MissionV2SessionKind.TopLevel
    )
  ) {
    return tags;
  }
  return tags.map((tag) =>
    isTopLevelMarkedTag(tag)
      ? {
          ...tag,
          metadata: { ...tag.metadata, kind: MissionV2SessionKind.TopLevel },
        }
      : tag
  );
}

/**
 * Whether the tags mark the user's top-level session, including a record
 * whose kind an older client rewrote but that kept the top-level marker.
 */
export function isTopLevelSession(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined
): boolean {
  return hasTopLevelMissionV2Marker(tags) || isMissionV2TopLevelSession(tags);
}

function flattenMissionV2SessionTagMetadata(
  metadata: MissionV2SessionTagMetadata
): Record<string, string> {
  switch (metadata.kind) {
    case MissionV2SessionKind.Orchestrator: {
      const {
        kind,
        missionId,
        ledger,
        cveRemediation,
        evidence,
        continuedFromMissionId,
        userMessaging,
        workstreamProfile,
        ...settings
      } = metadata;
      return {
        kind,
        missionId,
        ...encodeMissionV2OrchestratorSettings(settings),
        ...(ledger ? { ledger: 'true' } : {}),
        ...(cveRemediation ? { cveRemediation: 'true' } : {}),
        ...(evidence ? { evidence: 'true' } : {}),
        ...(continuedFromMissionId ? { continuedFromMissionId } : {}),
        ...(userMessaging ? { userMessaging } : {}),
        ...(workstreamProfile ? { workstreamProfile } : {}),
      };
    }
    case MissionV2SessionKind.Agent:
      return {
        kind: metadata.kind,
        missionId: metadata.missionId,
        ...(metadata.orchestratorComputerId
          ? { orchestratorComputerId: metadata.orchestratorComputerId }
          : {}),
        ...(metadata.templateId ? { templateId: metadata.templateId } : {}),
        ...(metadata.machineLabel
          ? { machineLabel: metadata.machineLabel }
          : {}),
        ...(metadata.detachedSpace ? { detachedSpace: 'true' } : {}),
        ...(metadata.agentModel ? { agentModel: metadata.agentModel } : {}),
        ...(metadata.agentReasoningEffort
          ? { agentReasoningEffort: metadata.agentReasoningEffort }
          : {}),
        ...(metadata.evidence ? { evidence: 'true' } : {}),
      };
    case MissionV2SessionKind.TopLevel: {
      const { kind, missionId, machinesSeeded, ...settings } = metadata;
      return {
        kind,
        missionId,
        ...encodeMissionV2OrchestratorSettings(settings),
        ...(machinesSeeded ? { machinesSeeded: 'true' } : {}),
        [TOP_LEVEL_MISSION_V2_MARKER]: 'true',
      };
    }
    default:
      return assertNever(metadata);
  }
}

function missionV2TagForUpdate(
  tags: SessionTag[] | undefined
): SessionTag | undefined {
  // A bare creation tag must not shadow the identity the reader accepts.
  return (
    tags?.find((tag) => getMissionV2SessionTagMetadata([tag]) !== undefined) ??
    tags?.find(isMissionV2SessionTag)
  );
}

/**
 * Replaces the session's mission tags with a single mission-v2 tag. Metadata
 * holds latest-value facts, so each option overlays the keys it owns and
 * leaves the rest of the existing tag metadata in place.
 */
export function upsertMissionV2SessionTag(
  tags: SessionTag[] | undefined,
  options?: {
    /** The session's place in the mission. Omit to keep what the tag has. */
    metadata?: MissionV2SessionTagMetadata;
    /** The Mission's shared context space. Omit to keep what the tag has. */
    spaceId?: string;
    /**
     * Whether the orchestrator syncs session contents (see
     * `getMissionV2CloudSync`). Omit to keep what the tag has.
     */
    cloudSync?: boolean;
  }
): SessionTag[] {
  const missionTags = (tags ?? []).filter(isMissionV2SessionTag);
  // Readers take the identity from the first tag that parses. That tag keeps
  // its stored strings (re-encoding them would drop fields a newer writer
  // added), and any other tag that names an identity is dropped rather than
  // merged into it. The bare tag a client created the session with carries
  // no identity, so its metadata still joins.
  const selected = missionTags.find((tag) =>
    getMissionV2SessionTagMetadata([tag])
  );
  const kept = selected
    ? [...missionTags.filter((tag) => !tag.metadata?.kind), selected]
    : missionTags;
  const metadata: Record<string, string> = {
    ...Object.fromEntries(
      kept.flatMap((tag) => Object.entries(tag.metadata ?? {}))
    ),
    ...(options?.metadata
      ? flattenMissionV2SessionTagMetadata(options.metadata)
      : {}),
    ...(options?.spaceId ? { spaceId: options.spaceId } : {}),
    ...(options?.cloudSync !== undefined && {
      cloudSync: options.cloudSync ? 'on' : 'off',
    }),
  };
  return [
    ...(tags ?? []).filter((tag) => !isMissionSessionTag(tag)),
    {
      name: MISSION_V2_SESSION_TAG,
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    },
  ];
}

type MissionV2OrchestratorTagMetadata = Extract<
  MissionV2SessionTagMetadata,
  { kind: MissionV2SessionKind.Orchestrator }
>;

/**
 * The tags a new workstream's orchestrator starts with: `baseTags` plus its
 * `mission-v2` identity, whose mission id is its own session id. The
 * frontend and the CLI both build them here, so they start the same kind of
 * orchestrator.
 */
export function buildMissionOrchestratorTags(
  {
    sessionId,
    machines,
    defaultMachineLabel,
    orchestratorMachineName,
    symbol,
    ledger,
    continuedFromMissionId,
  }: Pick<
    MissionV2OrchestratorTagMetadata,
    | 'machines'
    | 'defaultMachineLabel'
    | 'orchestratorMachineName'
    | 'symbol'
    | 'continuedFromMissionId'
  > & { sessionId: string; ledger?: boolean },
  baseTags?: SessionTag[]
): SessionTag[] {
  return upsertMissionV2SessionTag(baseTags, {
    metadata: {
      kind: MissionV2SessionKind.Orchestrator,
      missionId: sessionId,
      ...(machines ? { machines } : {}),
      ...(defaultMachineLabel ? { defaultMachineLabel } : {}),
      ...(orchestratorMachineName ? { orchestratorMachineName } : {}),
      symbol,
      ...(ledger ? { ledger: true } : {}),
      ...(continuedFromMissionId ? { continuedFromMissionId } : {}),
    },
  });
}

/**
 * Sets the machine keys on the mission tag readers take the identity from and
 * clears them from bare creation tags. Any other mission tag stays as stored:
 * changing a duplicate the reader rejects could make it win that lookup.
 */
function withMissionV2IdentityMachineMetadata(
  tags: SessionTag[] | undefined,
  machineMetadata: Record<string, string>
): SessionTag[] | undefined {
  const selected = missionV2TagForUpdate(tags);
  return tags?.map((tag) =>
    tag === selected || (isMissionV2SessionTag(tag) && !tag.metadata?.kind)
      ? {
          ...tag,
          metadata: {
            ...Object.fromEntries(
              Object.entries(tag.metadata ?? {}).filter(
                ([key]) => !MISSION_V2_MACHINE_METADATA_KEYS.includes(key)
              )
            ),
            ...(tag === selected ? machineMetadata : {}),
          },
        }
      : tag
  );
}

/**
 * Keeps CLI-owned machine state when an older client replaces the same
 * mission's tags to change another setting. Typed edits bypass this merge.
 */
export function keepMissionV2MachineMetadata({
  currentTags,
  incomingTags,
}: {
  currentTags: SessionTag[] | undefined;
  incomingTags: SessionTag[] | undefined;
}): SessionTag[] | undefined {
  const current = getMissionV2SessionTagMetadata(currentTags);
  const incoming = getMissionV2SessionTagMetadata(incomingTags);
  if (
    !isMissionV2Lead(current) ||
    incoming?.kind !== current.kind ||
    current.missionId !== incoming.missionId
  ) {
    return incomingTags;
  }
  return withMissionV2IdentityMachineMetadata(
    incomingTags,
    Object.fromEntries(
      Object.entries(missionV2TagForUpdate(currentTags)?.metadata ?? {}).filter(
        ([key]) => MISSION_V2_MACHINE_METADATA_KEYS.includes(key)
      )
    )
  );
}

/**
 * The orchestrator tag's machine lists, read strictly: undefined when either
 * stored list has an entry this version can't read, so an edit never writes
 * a list back with entries the lenient reader dropped.
 */
export function readMissionV2MachineListsStrict(
  tags: SessionTag[] | undefined
):
  | { machines: MissionMachine[]; removedMachines: MissionRemovedMachine[] }
  | undefined {
  const lists = StrictMissionMachineListsSchema.safeParse(
    missionV2TagForUpdate(tags)?.metadata ?? {}
  );
  return lists.success
    ? {
        machines: lists.data.machines ?? [],
        removedMachines: lists.data.removedMachines ?? [],
      }
    : undefined;
}

/**
 * Replaces the orchestrator tag's machine state. Machine keys the new state
 * leaves out are cleared; every other key keeps its stored string.
 */
export function withMissionV2MachineMetadata(
  tags: SessionTag[] | undefined,
  machineState: Pick<
    MissionV2OrchestratorSettings,
    'machines' | 'removedMachines' | 'defaultMachineLabel'
  >
): SessionTag[] {
  return upsertMissionV2SessionTag(
    withMissionV2IdentityMachineMetadata(
      tags,
      encodeMissionV2OrchestratorSettings(machineState)
    )
  );
}

/**
 * The tags with any `userMessaging` value dropped from their mission-v2 tags,
 * for the droid that decides it. `upsertMissionV2SessionTag` keeps keys it is
 * not given, so it cannot remove one.
 */
export function withoutMissionV2UserMessaging(
  tags: SessionTag[] | undefined
): SessionTag[] | undefined {
  return tags?.map((tag) => {
    if (
      !isMissionV2SessionTag(tag) ||
      tag.metadata?.userMessaging === undefined
    ) {
      return tag;
    }
    const { userMessaging: _dropped, ...metadata } = tag.metadata;
    return { ...tag, metadata };
  });
}

/**
 * The patch that sets the symbol on an orchestrator's mission-v2 tag, or
 * clears it for an empty symbol. Undefined without an orchestrator identity.
 */
export function missionV2SymbolPatch(
  tags: readonly SessionTag[] | undefined,
  symbol: string
): SessionTagPatch | undefined {
  if (
    getMissionV2SessionTagMetadata(tags)?.kind !==
    MissionV2SessionKind.Orchestrator
  ) {
    return undefined;
  }
  return missionV2OrchestratorSettingsPatch(['symbol'], { symbol });
}

/**
 * The patch that sets the color of the symbol on an orchestrator's
 * mission-v2 tag, or clears it, back to the default color, for `undefined`
 * and for anything that is not lowercase `#rrggbb`. Undefined without an
 * orchestrator identity.
 */
export function missionV2SymbolColorPatch(
  tags: readonly SessionTag[] | undefined,
  symbolColor: string | undefined
): SessionTagPatch | undefined {
  if (
    getMissionV2SessionTagMetadata(tags)?.kind !==
    MissionV2SessionKind.Orchestrator
  ) {
    return undefined;
  }
  return missionV2OrchestratorSettingsPatch(['symbolColor'], { symbolColor });
}

/**
 * The patch that sets or clears the mission's agent model and reasoning
 * effort: on an orchestrator, the settings its agents run on; on an agent,
 * the ones it last took up. Both fields are replaced: one missing from
 * `settings` is removed, and `undefined` clears both. Undefined without a
 * mission-v2 identity.
 */
export function missionV2AgentModelSettingsPatch(
  tags: readonly SessionTag[] | undefined,
  settings: MissionV2AgentModelSettings | undefined
): SessionTagPatch | undefined {
  if (!getMissionV2SessionTagMetadata(tags)) return undefined;
  return missionV2OrchestratorSettingsPatch(
    ['agentModel', 'agentReasoningEffort'],
    {
      agentModel: settings?.agentModel?.trim(),
      agentReasoningEffort: settings?.agentReasoningEffort,
    }
  );
}

/** Whether a mission's orchestrator runs with Ledger on. */
export function isMissionV2LedgerOn(
  metadata: MissionV2SessionTagMetadata | undefined
): boolean {
  return (
    metadata?.kind === MissionV2SessionKind.Orchestrator &&
    metadata.ledger === true
  );
}

/** Whether a workstream session's prompt asks for outcome evidence. */
export function isMissionV2EvidenceOn(
  metadata: MissionV2SessionTagMetadata | undefined
): boolean {
  return (
    (metadata?.kind === MissionV2SessionKind.Orchestrator ||
      metadata?.kind === MissionV2SessionKind.Agent) &&
    metadata.evidence === true
  );
}

/** Whether a mission's orchestrator reaches the human only through MessageUser. */
export function isMissionV2ToolMessagingOn(
  metadata: MissionV2SessionTagMetadata | undefined
): boolean {
  return (
    metadata?.kind === MissionV2SessionKind.Orchestrator &&
    metadata.userMessaging === MissionV2UserMessaging.Tool
  );
}

// Clients choose message ids, and a shared-session member may send one, so a
// chat message names only ids that cannot break out of the request header
// that carries them, and a bounded number of them.
const CHAT_MESSAGE_ID_PATTERN = /^[\w-]{1,128}$/;
const MAX_CHAT_REPLY_TO_IDS = 8;

/** Whether `id` is one a chat message's request header may name. */
export function isChatMessageId(id: string): boolean {
  return CHAT_MESSAGE_ID_PATTERN.test(id);
}

/** The ids of `replyTo` a chat message keeps, or undefined when none. */
export function sanitizeChatReplyTo(
  replyTo: readonly string[] | undefined
): string[] | undefined {
  const kept = (replyTo ?? [])
    .filter(isChatMessageId)
    .slice(0, MAX_CHAT_REPLY_TO_IDS);
  return kept.length > 0 ? kept : undefined;
}

/**
 * Whether `message` is one a person sent to a MessageUser chat, the only
 * user message that starts or joins a thread: not a mission peer's message,
 * an LLM-only or user-only notice, a tool result, a hook run, a queued
 * AskUser answer, or an automation's event, which nobody typed.
 */
export function isChatThreadHumanMessage(
  message: Pick<
    FactoryDroidMessage,
    | 'id'
    | 'role'
    | 'visibility'
    | 'sender'
    | 'hookEventName'
    | 'hookCommands'
    | 'hookStatus'
    | 'literalText'
  > & { content: readonly { type: string }[] }
): boolean {
  return (
    message.role === MessageRole.User &&
    message.sender === undefined &&
    message.literalText !== true &&
    (message.visibility === undefined ||
      message.visibility === MessageVisibility.Both) &&
    !message.content.some(
      (block) => block.type === MessageContentBlockType.ToolResult
    ) &&
    !isPersistedHookMessage(message) &&
    parseAskUserAnswerMessageId(message.id) === undefined &&
    parseAskUserReceiptMessageId(message.id) === undefined
  );
}

/** The thread root a readable MessageUser result names. */
function readMessageUserResultThreadId(
  result: ToolResultBlock
): string | undefined {
  if (isPendingToolResultMarker(result)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(toolResultText(result.content));
  } catch (error) {
    logWarn('Skipped an unreadable MessageUser result', {
      toolUseId: result.toolUseId,
      cause: error,
    });
    return undefined;
  }
  return typeof parsed === 'object' &&
    parsed !== null &&
    'threadId' in parsed &&
    typeof parsed.threadId === 'string' &&
    parsed.threadId.length > 0
    ? parsed.threadId
    : undefined;
}

/**
 * The thread a MessageUser, AskUser or RequestAttention call names, as its
 * `threadId`: the id of the thread or of any message in it.
 */
export function readToolThreadIdInput(
  input: Readonly<Record<string, unknown>>
): string | undefined {
  const { threadId } = input;
  return typeof threadId === 'string' && threadId.trim() !== ''
    ? threadId.trim()
    : undefined;
}

/**
 * The thread a MessageUser call's post is in, or null when the call failed
 * and posted nothing. `quotedId` is the id the call named: the thread's id,
 * or a message in that thread from a call that still names one. It is not
 * a message the post quotes; the field keeps the name the transcript
 * readers know it by. Its result names the thread's root; until a result is
 * read, `quotedId` stands in.
 */
export function readMessageUserPostThread({
  input,
  result,
}: {
  input: Readonly<Record<string, unknown>>;
  result: ToolResultBlock | undefined;
}): { threadId?: string; quotedId?: string } | null {
  if (result && isToolResultError(result)) return null;
  const quotedId = readToolThreadIdInput(input);
  const threadId =
    (result ? readMessageUserResultThreadId(result) : undefined) ?? quotedId;
  return {
    ...(threadId ? { threadId } : {}),
    ...(quotedId ? { quotedId } : {}),
  };
}

/**
 * The thread an AskUser call's question is in, as `quotedId`, the id the
 * call named: the question is a member of that thread under the call's id,
 * as a MessageUser post is under its own, and its answer follows it there.
 * A question naming no thread is in none. Null when the call asked nothing:
 * it failed, or its questions were already pending as another call, which
 * stays where it was asked. A call still waiting on its answer has no
 * result yet and is in its thread all the same.
 */
export function readAskUserQuestionThread({
  input,
  result,
}: {
  input: Readonly<Record<string, unknown>>;
  result: ToolResultBlock | undefined;
}): { quotedId?: string } | null {
  if (result && isToolResultError(result)) return null;
  if (
    result &&
    !isPendingToolResultMarker(result) &&
    parseQueuedAskUserAlreadyPending(toolResultText(result.content)) !==
      undefined
  ) {
    return null;
  }
  const quotedId = readToolThreadIdInput(input);
  return quotedId ? { quotedId } : {};
}

/**
 * The thread a RequestAttention call's request is in, as `quotedId`, the
 * id the call named: the request is a member of that thread under the
 * call's id, as an AskUser question is. A request naming no thread is in
 * none. Null when nothing was requested: the call failed, or it has no
 * result, as one an interruption cut off.
 */
export function readRequestAttentionThread({
  input,
  result,
}: {
  input: Readonly<Record<string, unknown>>;
  result: ToolResultBlock | undefined;
}): { quotedId?: string } | null {
  if (!result || isToolResultError(result)) return null;
  const quotedId = readToolThreadIdInput(input);
  return quotedId ? { quotedId } : {};
}

/**
 * Which thread each message of a MessageUser chat is in, the one rule the
 * CLI and every client place messages by. Messages are placed in transcript
 * order with the ids they answer: a human message's `replyTo`, a post's
 * thread. One answering nothing is a root. One answering a placed message
 * joins its thread, preferring the first id whose thread is resolved. One
 * answering only ids not placed is unresolved, and so is a reply to an
 * unresolved message; a chain of them shares the thread id of its first
 * message. A transcript window that lacks a reply's root shows it unresolved
 * the same way. An id keeps its first placement, so a later message reusing
 * it cannot move it to another thread.
 */
export class ChatThreadIndex {
  private readonly threads = new Map<
    string,
    { threadId: string; resolved: boolean }
  >();

  place(id: string, answers: readonly string[]): ChatThreadPlacement {
    if (this.threads.has(id)) return { kind: 'duplicate' };
    if (answers.length === 0) {
      this.threads.set(id, { threadId: id, resolved: true });
      return { kind: 'root' };
    }
    const placed = answers.flatMap((quotedId) => {
      const thread = this.threads.get(quotedId);
      return thread ? [{ quotedId, ...thread }] : [];
    });
    const parent = placed.find((thread) => thread.resolved) ?? placed[0];
    if (parent?.resolved) {
      this.threads.set(id, { threadId: parent.threadId, resolved: true });
      return {
        kind: 'reply',
        rootId: parent.threadId,
        quotedId: parent.quotedId,
      };
    }
    this.threads.set(id, {
      threadId: parent?.threadId ?? id,
      resolved: false,
    });
    return { kind: 'unresolved' };
  }

  /**
   * The thread `id` is in: its root, or for an unresolved message the first
   * message of its unresolved chain. Undefined for an id never placed.
   */
  threadOf(id: string): string | undefined {
    return this.threads.get(id)?.threadId;
  }
}

/**
 * The patch that turns Ledger on in an orchestrator's mission-v2 tag. There
 * is deliberately no way back: once on, Ledger stays on. Undefined without an
 * orchestrator identity.
 */
export function missionV2LedgerPatch(
  tags: readonly SessionTag[] | undefined
): SessionTagPatch | undefined {
  if (
    getMissionV2SessionTagMetadata(tags)?.kind !==
    MissionV2SessionKind.Orchestrator
  ) {
    return undefined;
  }
  return { [MISSION_V2_SESSION_TAG]: { ledger: 'true' } };
}

/**
 * The patch that turns outcome evidence on for a workstream orchestrator or
 * agent, or undefined for any other session.
 */
export function missionV2EvidencePatch(
  tags: readonly SessionTag[] | undefined
): SessionTagPatch | undefined {
  const kind = getMissionV2SessionTagMetadata(tags)?.kind;
  if (
    kind !== MissionV2SessionKind.Orchestrator &&
    kind !== MissionV2SessionKind.Agent
  ) {
    return undefined;
  }
  return { [MISSION_V2_SESSION_TAG]: { evidence: 'true' } };
}

/** Whether a mission's orchestrator runs CVE remediation. */
export function isMissionV2CveRemediationOn(
  metadata: MissionV2SessionTagMetadata | undefined
): boolean {
  return (
    metadata?.kind === MissionV2SessionKind.Orchestrator &&
    metadata.cveRemediation === true
  );
}

/**
 * The patch that turns CVE remediation on in an orchestrator's mission-v2
 * tag. Like Ledger, there is deliberately no way back. Undefined without an
 * orchestrator identity.
 */
export function missionV2CveRemediationPatch(
  tags: readonly SessionTag[] | undefined
): SessionTagPatch | undefined {
  if (
    getMissionV2SessionTagMetadata(tags)?.kind !==
    MissionV2SessionKind.Orchestrator
  ) {
    return undefined;
  }
  return { [MISSION_V2_SESSION_TAG]: { cveRemediation: 'true' } };
}

export function removeMissionSessionTag(
  tags: SessionTag[] | undefined
): SessionTag[] {
  return tags?.filter((tag) => !isMissionSessionTag(tag)) ?? [];
}

type MaybePromise<T> = T | Promise<T>;

/**
 * The top-level session `session` descends from through `callingSessionId`:
 * its farthest ancestor in `sessionById`, else `session` itself. The result
 * still has a `callingSessionId` when an ancestor is not in `sessionById` or
 * the chain cycles.
 */
export function getRootSession<
  TSession extends { sessionId: string; callingSessionId?: string | null },
>(session: TSession, sessionById: ReadonlyMap<string, TSession>): TSession {
  let rootSession = session;
  const visitedSessionIds = new Set<string>();
  while (
    rootSession.callingSessionId &&
    !visitedSessionIds.has(rootSession.sessionId)
  ) {
    visitedSessionIds.add(rootSession.sessionId);
    const parent = sessionById.get(rootSession.callingSessionId);
    if (!parent) {
      break;
    }
    rootSession = parent;
  }
  return rootSession;
}
export async function isMissionSessionOrDescendant<TSession>({
  session,
  getSessionId,
  getCallingSessionId,
  getParentSession,
  isDirectMissionSession,
}: {
  session: TSession;
  getSessionId: (candidate: TSession) => string;
  getCallingSessionId: (candidate: TSession) => string | null | undefined;
  getParentSession: (
    sessionId: string
  ) => MaybePromise<TSession | null | undefined>;
  isDirectMissionSession: (candidate: TSession) => MaybePromise<boolean>;
}): Promise<boolean> {
  const visitedSessionIds = new Set<string>();
  let currentSession: TSession | null | undefined = session;

  while (currentSession) {
    const sessionId = getSessionId(currentSession);
    if (visitedSessionIds.has(sessionId)) {
      return false;
    }
    visitedSessionIds.add(sessionId);

    if (await isDirectMissionSession(currentSession)) {
      return true;
    }

    const callingSessionId = getCallingSessionId(currentSession);
    if (!callingSessionId) {
      return false;
    }

    currentSession = await getParentSession(callingSessionId);
  }

  return false;
}

export {
  EVALUATION_SESSION_TAG_NAMES,
  FUSION_BRIEF_BEGIN_MARKER,
  FUSION_BRIEF_END_MARKER,
  MALFORMED_JSONL_LINE_WARNING,
  SESSION_ACTIVITY_MESSAGE_LOOKBACK,
  SESSION_SIDEBAR_KIND_TAGS,
  SOFTWARE_FACTORY_SESSION_TAG_NAMES,
  SPACE_MIRROR_DIR_NAMES,
  TASK_BACKGROUND_LAUNCH_MARKER,
  TASK_INVOCATION_PROMPT_HEADING,
  TASK_PROMPT_BEGIN_MARKER,
  TASK_PROMPT_END_MARKER,
  TASK_RESULT_ELAPSED_PREFIX,
  TASK_RESULT_GUIDANCE,
  TASK_RESULT_SESSION_ID_PREFIX,
  TODO_PLAN_UP_TO_DATE_REPLY,
} from './constants';

const LEGACY_SESSION_TITLE_FIELD = 'sessionTitle';

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

export function hasLegacySessionTitle(value: unknown): boolean {
  return (
    isObjectRecord(value) &&
    Object.prototype.hasOwnProperty.call(value, LEGACY_SESSION_TITLE_FIELD)
  );
}

export function parseSessionJsonlLine(line: string): {
  event: DroidSessionEvent | null;
  error: Error | null;
} {
  try {
    const event: unknown = JSON.parse(line);
    return { event: event as DroidSessionEvent, error: null };
  } catch (error) {
    logWarn('Failed to parse session JSONL line', { cause: error });
    return {
      event: null,
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
}

export {
  buildSessionToolProgressUpdates,
  buildTaskToolProgressEntries,
  formatToolProgressDetails,
  getLatestSessionActivityLabel,
  getLatestSessionActivitySummary,
  getLatestSessionAssistantText,
  getLatestStatusUpdateWithText,
  getSessionTurnFinalOutput,
  getStreamingOutputText,
  isBackgroundTaskLaunchResult,
  isExplorationToolName,
  isSessionTurnUserMessage,
  extractTaskInvocationAssignment,
  splitTaskResultPreamble,
  isToolExecutionInProgress,
  newestFirstMessages,
  summarizeSessionToolUsage,
  summarizeSubagentToolUsage,
} from './toolStreaming';
export { isStandaloneSystemReminderText } from '../messages/contentBlocks';

export type {
  LatestSessionActivitySummary,
  NewestFirstMessages,
} from './types';
export {
  computeSessionChildTokenUsage,
  computeSessionInclusiveTokenUsage,
  createEmptyTokenUsage,
  getSessionUsageSummary,
  mayHoldManagedTokenCounts,
  mergeSessionTokenUsage,
  normalizeSessionTokenUsage,
  pickMissionSessionUsage,
  sumTokenUsage,
  toViewerTokenUsage,
} from './tokenUsage';

/**
 * Whether a session is driven directly: a person, not the user's top-level
 * session, sent its latest human message. `messages` are its user messages,
 * newest first. Messages from mission peers and update notes say nothing
 * either way, and neither does the opening prompt of work a top-level
 * session started (its message id is the session id). Undefined when none of
 * `messages` decides.
 */
export function isSessionDrivenDirectly(
  messages: readonly Pick<
    FactoryDroidMessage,
    | 'id'
    | 'role'
    | 'content'
    | 'author'
    | 'sender'
    | 'hookEventName'
    | 'visibility'
    | 'userMessageSource'
  >[],
  session: { id: string; tags?: readonly SessionTag[] }
): boolean | undefined {
  const startedByTopLevel =
    getStartedByTopLevelSessionId(session.tags) !== undefined;
  for (const message of messages) {
    if (message.role !== MessageRole.User) continue;
    if (message.sender?.kind === MissionV2SessionKind.TopLevel) return false;
    const fromPerson =
      isUnattributedOwnerMessage(message) ||
      (Boolean(message.author) &&
        !message.sender &&
        (!message.visibility || message.visibility === MessageVisibility.Both));
    if (!fromPerson) continue;
    if (startedByTopLevel && message.id === session.id) return false;
    const firstText = message.content.find(
      (block) => block.type === MessageContentBlockType.Text
    );
    const text =
      firstText?.type === MessageContentBlockType.Text
        ? stripSystemReminders(firstText.text).trimStart()
        : undefined;
    if (
      !message.author &&
      text !== undefined &&
      // The header a top-level session's message carries in its text when it
      // went to a daemon too old to store the sender. Accept both the legacy
      // header and the Personal Partner header (standalone block or followed
      // by the blank-line delimiter) ahead of DLG-796.
      (text.startsWith(STORED_TOP_LEVEL_SENDER_HEADER) ||
        text.split('\n\n', 1)[0] ===
          formatMessageSenderHeader({
            kind: MissionV2SessionKind.TopLevel,
            sessionId: '',
          }))
    ) {
      return false;
    }
    return true;
  }
  return undefined;
}

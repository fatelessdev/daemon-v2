import {
  SessionSidebarKind,
  SessionsTableTypeFilter,
  SessionTypeFilter,
} from '@factory/common/api/sessions';
import {
  MISSION_SESSION_TAG,
  MISSION_V2_SESSION_TAG,
  MissionV2SessionKind,
  MissionV2SessionTagMetadataSchema,
  SESSION_TAG_AUTOMATION,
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
  SESSION_TAG_SOFTWARE_FACTORY_WORKER,
  SESSION_TAG_SUBAGENT,
  TASK_COMPLETION_TURN_MESSAGE_ID_PREFIX,
  SessionNotificationPolicy,
  LISTENER_CONFIG_FILE,
  LISTENERS_DIRECTORY,
  ListenerConfigSchema,
} from '@factory/common/session';
import { hasSubagentSessionTag } from '@factory/daemon-sdk';
import {
  ConnectionState,
  SessionLoadState,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  DecompSessionType,
  DroidWorkingState,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  getMissionV2SessionTagPointer,
  parseMissionV2SessionTag,
  PullRequestLayerManifestActor,
  SESSION_TAG_PULL_REQUEST_LAYER_MANIFEST,
  SESSION_TAG_TASK_SUBAGENT_PROCESS,
} from '@factory/droid-sdk-core/protocol/session';
import {
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logWarn } from '@factory/logging';

import { buildAutomationSlug } from '../automations/slug';
import { assertNever } from '../errors';
import {
  EMBEDDED_DRAFT_SESSION_TAG_NAMES,
  EVALUATION_SESSION_TAG_NAMES,
  SESSION_LAUNCH_OPERATION_ID_PREFIX,
  SESSION_LAUNCH_OPERATION_ORDER,
  SESSION_SIDEBAR_KIND_TAGS,
  SPACE_MIRROR_DIR_NAMES,
  SESSIONS_TABLE_MISSION_ROLE_TYPES,
} from './constants';

import type { SessionLaunchOperation } from './types';
import type { AutomationTemplateId } from '@factory/common/automations';
import type {
  DroidSessionEvent,
  FirestoreSession,
  MissionV2AgentModelSettings,
  MissionV2SessionTagMetadata,
  ListenerConfig,
  ListenerItem,
} from '@factory/common/session';
import type { AppendMessagesParams } from '@factory/droid-sdk-core/protocol/droid';
import type {
  MissionSessionTagMetadata,
  SessionTag,
} from '@factory/droid-sdk-core/protocol/session';
import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

export { getPermissionToolInputForDisplay } from './permissionToolInput';

export { getSubagentCallingMetadata } from '@factory/daemon-sdk';
export {
  isMissionV2AgentSession,
  isMissionV2OrchestratorSession,
} from '@factory/droid-sdk-core/protocol/session';
export { getMissionV2SessionTagPointer };
export { hasSubagentSessionTag };
export { SESSION_LAUNCH_OPERATION_ORDER } from './constants';
export {
  getAutomationRunTitle,
  isSessionPlaceholderTitle,
  sanitizeSessionTitle,
} from './title';
export { isLinkJoinableSession, isLiveServiceSharedSession } from './sharing';
export type {
  SessionLaunchOperation,
  SharedSessionAccessFields,
} from './types';

/** Keep document-only tags, preferring current settings for matching names. */
export function getEffectiveSessionTags(
  session: Pick<FirestoreSession, 'sessionSettings' | 'tags'>
): FirestoreSession['tags'] {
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
 * visible; otherwise an Idle or unknown parent shows its first non-Idle
 * child's state.
 */
export function rollUpChildWorkingState(
  parent: DroidWorkingState | undefined,
  children: Iterable<DroidWorkingState | undefined>
): DroidWorkingState | undefined {
  let firstActiveChild: DroidWorkingState | undefined;
  for (const child of children) {
    if (child === DroidWorkingState.WaitingForToolConfirmation) {
      return child;
    }
    if (
      firstActiveChild === undefined &&
      child !== undefined &&
      child !== DroidWorkingState.Idle
    ) {
      firstActiveChild = child;
    }
  }
  if (parent === undefined || parent === DroidWorkingState.Idle) {
    return firstActiveChild ?? parent;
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

/** Returns whether the session tags identify a headless Software Factory worker session. */
export function hasSoftwareFactoryWorkerSessionTag(
  tags: readonly Pick<SessionTag, 'name'>[] | undefined
): boolean {
  return hasSessionTag(tags, SESSION_TAG_SOFTWARE_FACTORY_WORKER);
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
  return missionRole === undefined
    ? [bucket]
    : [bucket, SESSIONS_TABLE_MISSION_ROLE_TYPES[missionRole]];
}

export function withAutomationTemplateMetadata(
  tags: SessionTag[] | undefined,
  templateId: AutomationTemplateId | undefined
): SessionTag[] {
  if (!templateId) {
    return tags ?? [];
  }
  return (tags ?? []).map((tag) => {
    if (tag.name !== SESSION_TAG_AUTOMATION) {
      return tag;
    }
    return {
      ...tag,
      metadata: {
        ...tag.metadata,
        templateId,
      },
    };
  });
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
  tags: SessionTag[] | undefined,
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
  // Repeated separators and `.` segments count for nothing on either side
  // of the folder root.
  const segments = filePath
    .trim()
    .replaceAll('\\', '/')
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.');
  // The outermost mirror root decides whose folder the path is in: a
  // document's own path may contain segments that look like another one.
  const root = segments.findIndex(
    (segment, index) =>
      segment === SPACE_MIRROR_DIR_NAMES.spaces &&
      CONTEXT_ID_PATTERN.test(segments[index + 1] ?? '') &&
      segments[index + 2] === SPACE_MIRROR_DIR_NAMES.docs
  );
  if (
    root === -1 ||
    segments[root + 1]?.toLowerCase() !== spaceId.toLowerCase()
  ) {
    return undefined;
  }
  const documentSegments = segments.slice(root + 3);
  // A path that climbs out of the folder names nothing in it.
  if (documentSegments.includes('..')) return undefined;
  return documentSegments.join('/');
}

/**
 * The listener a Missions 2.0 agent belongs to. A listener's id is its own
 * session id, mirroring how a mission's id is its orchestrator's.
 */
export function getListenerId(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined
): string | undefined {
  const pointer = getMissionV2SessionTagPointer(tags);
  return pointer?.kind === MissionV2SessionKind.Agent
    ? pointer.listenerId
    : undefined;
}

/** Space-relative path of a listener's configuration file. */
export function getListenerConfigPath(slug: string): string {
  return `${LISTENERS_DIRECTORY}/${slug}/${LISTENER_CONFIG_FILE}`;
}

/**
 * The listener slug when `path` is a listener configuration file
 * (`listeners/<slug>/listener.json`), otherwise undefined.
 */
export function getListenerSlugFromConfigPath(
  path: string
): string | undefined {
  const segments = path.replace(/^\/+/, '').split('/');
  if (
    segments.length !== 3 ||
    segments[0] !== LISTENERS_DIRECTORY ||
    segments[2] !== LISTENER_CONFIG_FILE ||
    !segments[1]
  ) {
    return undefined;
  }
  return segments[1];
}

/**
 * Parses a listener configuration file's text, returning undefined when it
 * is not valid JSON or does not match the schema.
 */
export function parseListenerConfig(
  content: string
): ListenerConfig | undefined {
  let value: unknown;
  try {
    value = JSON.parse(content);
    // eslint-disable-next-line factory/require-catch-handling -- listener.json is user-editable; malformed content means "no readable config"
  } catch {
    return undefined;
  }
  const parsed = ListenerConfigSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** Whether the session is a listener: its tag names itself as its listener. */
export function isListenerSession(
  sessionId: string,
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined
): boolean {
  return getListenerId(tags) === sessionId;
}

function flattenMissionV2SessionTagMetadata(
  metadata: MissionV2SessionTagMetadata
): Record<string, string> {
  switch (metadata.kind) {
    case MissionV2SessionKind.Orchestrator:
      return {
        kind: metadata.kind,
        missionId: metadata.missionId,
        // Tag metadata values are strings on the wire; the schema decodes this.
        ...(metadata.machines && metadata.machines.length > 0
          ? { machines: JSON.stringify(metadata.machines) }
          : {}),
        ...(metadata.defaultMachineLabel
          ? { defaultMachineLabel: metadata.defaultMachineLabel }
          : {}),
        ...(metadata.teamId ? { teamId: metadata.teamId } : {}),
        ...(metadata.symbol ? { symbol: metadata.symbol } : {}),
        ...(metadata.agentModel ? { agentModel: metadata.agentModel } : {}),
        ...(metadata.agentReasoningEffort
          ? { agentReasoningEffort: metadata.agentReasoningEffort }
          : {}),
        ...(metadata.ledger ? { ledger: 'true' } : {}),
        ...(metadata.workstreamProfile
          ? { workstreamProfile: metadata.workstreamProfile }
          : {}),
      };
    case MissionV2SessionKind.Agent:
      return {
        kind: metadata.kind,
        missionId: metadata.missionId,
        ...(metadata.orchestratorComputerId
          ? { orchestratorComputerId: metadata.orchestratorComputerId }
          : {}),
        ...(metadata.templateId ? { templateId: metadata.templateId } : {}),
        ...(metadata.listenerId ? { listenerId: metadata.listenerId } : {}),
        ...(metadata.listenerItem
          ? { listenerItem: JSON.stringify(metadata.listenerItem) }
          : {}),
        ...(metadata.detachedSpace ? { detachedSpace: 'true' } : {}),
        ...(metadata.agentModel ? { agentModel: metadata.agentModel } : {}),
        ...(metadata.agentReasoningEffort
          ? { agentReasoningEffort: metadata.agentReasoningEffort }
          : {}),
      };
    default:
      return assertNever(metadata);
  }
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
  const metadata: Record<string, string> = {
    ...tags?.find(isMissionV2SessionTag)?.metadata,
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

/**
 * The tags with `keys` removed from the mission-v2 tag's metadata, so a
 * following upsert, which only overlays keys, can clear them while metadata
 * it does not own (such as the space) stays in place.
 */
function withoutMissionV2SessionTagMetadata(
  tags: SessionTag[] | undefined,
  keys: readonly string[]
): SessionTag[] | undefined {
  return tags?.map((tag) =>
    isMissionV2SessionTag(tag) && tag.metadata
      ? {
          ...tag,
          metadata: Object.fromEntries(
            Object.entries(tag.metadata).filter(([key]) => !keys.includes(key))
          ),
        }
      : tag
  );
}

/**
 * Sets or clears the team on an orchestrator's mission-v2 tag. Unlike
 * `upsertMissionV2SessionTag`, which only overlays keys, passing `undefined`
 * removes the team so a mission can go back to having none. Tags without an
 * orchestrator identity are returned unchanged.
 */
export function setMissionV2TeamId(
  tags: SessionTag[] | undefined,
  teamId: string | undefined
): SessionTag[] | undefined {
  const metadata = getMissionV2SessionTagMetadata(tags);
  if (metadata?.kind !== MissionV2SessionKind.Orchestrator) return tags;
  const { teamId: _previous, ...identity } = metadata;
  return upsertMissionV2SessionTag(
    withoutMissionV2SessionTagMetadata(tags, ['teamId']),
    { metadata: { ...identity, ...(teamId ? { teamId } : {}) } }
  );
}

/**
 * Sets the symbol on an orchestrator's mission-v2 tag. The upsert overlays
 * the tag's own metadata, so keys this setter does not own (such as the
 * space) stay in place. Tags without an orchestrator identity are returned
 * unchanged.
 */
export function setMissionV2Symbol(
  tags: SessionTag[] | undefined,
  symbol: string
): SessionTag[] | undefined {
  const metadata = getMissionV2SessionTagMetadata(tags);
  if (metadata?.kind !== MissionV2SessionKind.Orchestrator) return tags;
  return upsertMissionV2SessionTag(tags, { metadata: { ...metadata, symbol } });
}

/**
 * The source item an agent was spawned for by its listener, read from its
 * tags. Undefined for the listener itself, for agents outside any listener,
 * and for agents spawned before items were recorded.
 */
export function getListenerItem(
  tags: readonly Pick<SessionTag, 'name' | 'metadata'>[] | undefined
): ListenerItem | undefined {
  const metadata = getMissionV2SessionTagMetadata(tags);
  return metadata?.kind === MissionV2SessionKind.Agent && metadata.listenerId
    ? metadata.listenerItem
    : undefined;
}

/**
 * Sets or clears the mission's agent model and reasoning effort: on an
 * orchestrator, the settings its agents run on; on an agent, the ones it
 * last took up. Both fields are replaced: one missing from `settings` is
 * removed, and `undefined` clears both. Tags without a mission-v2 identity
 * are returned unchanged.
 */
export function setMissionV2AgentModelSettings(
  tags: SessionTag[] | undefined,
  settings: MissionV2AgentModelSettings | undefined
): SessionTag[] | undefined {
  const metadata = getMissionV2SessionTagMetadata(tags);
  if (!metadata) return tags;
  const {
    agentModel: _previousModel,
    agentReasoningEffort: _previousEffort,
    ...identity
  } = metadata;
  const agentModel = settings?.agentModel?.trim();
  return upsertMissionV2SessionTag(
    withoutMissionV2SessionTagMetadata(tags, [
      'agentModel',
      'agentReasoningEffort',
    ]),
    {
      metadata: {
        ...identity,
        ...(agentModel ? { agentModel } : {}),
        ...(settings?.agentReasoningEffort
          ? { agentReasoningEffort: settings.agentReasoningEffort }
          : {}),
      },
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

/**
 * Turns Ledger on in an orchestrator's mission-v2 tag. There is deliberately
 * no way back: once on, Ledger stays on. Tags without an orchestrator
 * identity are returned unchanged.
 */
export function enableMissionV2Ledger(
  tags: SessionTag[] | undefined
): SessionTag[] | undefined {
  const metadata = getMissionV2SessionTagMetadata(tags);
  if (metadata?.kind !== MissionV2SessionKind.Orchestrator) return tags;
  return upsertMissionV2SessionTag(tags, {
    metadata: { ...metadata, ledger: true },
  });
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
  MALFORMED_JSONL_LINE_WARNING,
  SESSION_ACTIVITY_MESSAGE_LOOKBACK,
  SESSION_SIDEBAR_KIND_TAGS,
  SOFTWARE_FACTORY_SESSION_TAG_NAMES,
  SPACE_MIRROR_DIR_NAMES,
  TASK_BACKGROUND_LAUNCH_MARKER,
  TASK_INVOCATION_PROMPT_HEADING,
  TASK_PROMPT_BEGIN_MARKER,
  TASK_PROMPT_END_MARKER,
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
  getSessionTurnFinalText,
  getStreamingOutputText,
  isBackgroundTaskLaunchResult,
  isExplorationToolName,
  isSessionTurnUserMessage,
  isStandaloneSystemReminderText,
  extractTaskInvocationAssignment,
  splitTaskResultPreamble,
  isToolExecutionInProgress,
  summarizeSessionToolUsage,
  summarizeSubagentToolUsage,
} from './toolStreaming';

export type { LatestSessionActivitySummary } from './types';

export {
  computeSessionChildTokenUsage,
  computeSessionInclusiveTokenUsage,
  createEmptyTokenUsage,
  getSessionUsageSummary,
  mergeSessionTokenUsage,
  normalizeSessionTokenUsage,
  sumTokenUsage,
} from './tokenUsage';

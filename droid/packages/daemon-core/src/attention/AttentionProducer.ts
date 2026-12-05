import { randomUUID } from 'crypto';
import * as path from 'path';

import {
  ATTENTION_EVENT_SCHEMA_VERSION,
  ATTENTION_SNAPSHOT_MAX_PENDING,
  AttentionEventKind,
  AttentionEventSchema,
  AttentionRequestKind,
  AttentionResolutionOutcome,
  ATTENTION_DISPLAY_DETAIL_MAX_LENGTH,
  INBOX_ACTOR_NAME_MAX_LENGTH,
  INBOX_ORIGIN_LABEL_MAX_LENGTH,
  INBOX_TITLE_MAX_LENGTH,
  MissionAttentionState,
  MissionGeneration,
  MissionPauseReason,
} from '@factory/common/api/inbox';
import { MissionV2SessionKind } from '@factory/common/session';
import { DaemonDroidEvent } from '@factory/droid-sdk-core/protocol/daemon';
import {
  ACTIVE_ORGANIZATION_HEADER,
  AgentTurnCompletionReason,
  DecompSessionType,
  DroidWorkingState,
  MissionPauseReason as ProtocolMissionPauseReason,
  MissionState,
  ProgressLogEntryType,
  SessionNotificationType,
} from '@factory/droid-sdk-core/protocol/droid';
import { logInfo, logWarn, Metric, Metrics } from '@factory/logging';
import { getAuthedUser } from '@factory/runtime/auth';
import { getFactoryDirName } from '@factory/utils/environment';
import {
  buildAttentionSnapshotPath,
  buildInboxDedupeKey,
  truncateInboxText,
} from '@factory/utils/inbox';
import {
  getMissionSessionTagMetadata,
  getMissionV2SessionTagPointer,
  hasAutomationSessionTag,
  hasExecSessionTag,
  hasMissionV2SessionTag,
  hasTaskSubagentSessionTag,
  isMissionSessionTag,
} from '@factory/utils/session';

import { ActiveListenerLifecycleEventType } from '../droid/enums';
import {
  CloudSessionSyncIneligibility,
  PendingDaemonRequestRejectReason,
  PendingDaemonRequestTransitionKind,
} from '../server/handlers/enums';
import { isApiRequestPreconditionFailure } from '../services/ApiClient';
import { AttentionOutbox } from './AttentionOutbox';
import { AttentionPublisher } from './AttentionPublisher';
import { AttentionRouteResolver } from './AttentionRouteResolver';
import {
  ATTENTION_INGEST_ARRAY_BUDGET_BYTES,
  ATTENTION_OUTBOX_DIR_NAME,
  ATTENTION_OUTBOX_FILE_NAME,
  ATTENTION_PUBLISH_AUTH_PAUSE_MS,
  ATTENTION_SNAPSHOT_RETRY_DELAY_MS,
  ATTENTION_RECIPIENT_DISABLED_PAUSE_MAX_MS,
  ATTENTION_RECIPIENT_DISABLED_PAUSE_MS,
  ATTENTION_REQUEST_BURST_LIMIT,
  ATTENTION_REQUEST_BURST_WINDOW_MS,
  ATTENTION_FINAL_MESSAGE_CAPTURE_CHARS,
  ATTENTION_SNAPSHOT_DEBOUNCE_MS,
  MISSION_AWAITING_INPUT_DETAIL,
  MISSION_AWAITING_INPUT_SUMMARY,
  MISSION_COMPLETED_DETAIL,
  MISSION_COMPLETED_SUMMARY,
} from './constants';
import {
  formatAskUserDetail,
  formatAskUserSummary,
  formatMissionPausedDetail,
  formatMissionPausedSummary,
  formatPermissionDetail,
  formatPermissionSummary,
  formatSessionCompletionDetail,
  formatSessionCompletionSummary,
} from './detail';
import { AttentionEventDropReason, AttentionPublishPauseReason } from './enums';
import { AttentionSnapshotResponseClientSchema } from './schemas';
import {
  getHttpStatus,
  isRetryableStatus,
  resolveActiveOrganizationId,
  takeWithinByteBudget,
} from './utils';

import type { DaemonSessionState } from '../droid/types';
import type { PendingDaemonRequestStore } from '../server/handlers/pending-daemon-request-store';
import type {
  PendingDaemonRequestSummary,
  PendingDaemonRequestTransition,
} from '../server/handlers/types';
import type {
  AttentionBackendTargetResolver,
  AttentionEventDraft,
  AttentionPrincipal,
  AttentionProducerDeps,
  AttentionProducerRegistry,
  AttentionSessionIndexEntry,
  MissionV1Track,
  SessionAssistantTextTrack,
  SessionErrorContext,
} from './types';
import type {
  AttentionDisplay,
  AttentionEvent,
  AttentionMissionRef,
  AttentionPendingRequest,
  AttentionSnapshotRequest,
  AttentionSnapshotResponse,
  InboxActor,
} from '@factory/common/api/inbox';
import type {
  ProgressLogEntry,
  SessionNotification,
} from '@factory/droid-sdk-core/protocol/droid';
import type { MessageAuthor } from '@factory/droid-sdk-core/protocol/sessionV2';
import type { RuntimeAuthConfig } from '@factory/runtime/auth';

/** Bound on `callingSessionId` hops when looking for a Mission root. */
const MAX_PARENT_CHAIN_DEPTH = 8;

async function resolvePrincipalFromAuth(
  runtimeAuthConfig: RuntimeAuthConfig
): Promise<AttentionPrincipal | undefined> {
  const user = await getAuthedUser(runtimeAuthConfig);
  if (!user) {
    return undefined;
  }
  const organizationId = await resolveActiveOrganizationId(runtimeAuthConfig);
  if (!organizationId) {
    return undefined;
  }
  return {
    organizationId,
    userId: user.userId,
    isHuman: user.principalKind === 'human',
  };
}

/**
 * The inbox's view of who answered: the id, and the display name clamped to
 * the inbox contract. The relay source is not carried; the inbox names the
 * person, not the surface they wrote from.
 */
function toAttentionActor(author: MessageAuthor): InboxActor {
  const name = author.name?.trim().slice(0, INBOX_ACTOR_NAME_MAX_LENGTH);
  return { userId: author.userId, ...(name ? { name } : {}) };
}

/**
 * Last segment of a working directory, so the inbox can name the checkout
 * without carrying the full path off the machine.
 */
function folderNameFor(cwd: string): string | undefined {
  const base = path.basename(cwd);
  return base.length > 0 ? base : undefined;
}

function toPathSegment(id: string): string {
  const encoded = encodeURIComponent(id);
  return encoded === '.' || encoded === '..' ? `_${encoded}` : encoded;
}

/**
 * Pickers (`daemon.pick_options`) are questions to the user, not tool
 * approvals, so the inbox files them with AskUser.
 */
function isUserQuestionMethod(
  method: PendingDaemonRequestSummary['method']
): boolean {
  return (
    method === DaemonDroidEvent.ASK_USER ||
    method === DaemonDroidEvent.PICK_OPTIONS
  );
}

function requestKindForMethod(
  method: PendingDaemonRequestSummary['method']
): AttentionRequestKind {
  return isUserQuestionMethod(method)
    ? AttentionRequestKind.AskUser
    : AttentionRequestKind.Permission;
}

function requestToolCallId(
  summary: PendingDaemonRequestSummary
): string | undefined {
  return summary.toolCallId ?? summary.toolUseIds?.[0];
}

/**
 * The newest filing of each question or approval, in store order. The
 * backend files every filing of one tool call as one item that follows the
 * newest, so older filings would only crowd the snapshot's cap.
 */
function newestFilingPerToolCall(
  summaries: readonly PendingDaemonRequestSummary[]
): PendingDaemonRequestSummary[] {
  const newestByKey = new Map<string, PendingDaemonRequestSummary>();
  for (const summary of summaries) {
    const key = buildInboxDedupeKey({
      sessionId: summary.sessionId,
      requestKind: requestKindForMethod(summary.method),
      requestId: summary.requestId,
      toolCallId: requestToolCallId(summary),
    });
    const newest = newestByKey.get(key);
    if (!newest || summary.createdAt >= newest.createdAt) {
      newestByKey.set(key, summary);
    }
  }
  const kept = new Set(newestByKey.values());
  return summaries.filter((summary) => kept.has(summary));
}

/** Summary and detail for a pending request; shared by live events and snapshots. */
function requestDisplay(
  summary: PendingDaemonRequestSummary
): AttentionDisplay {
  const isAskUser = isUserQuestionMethod(summary.method);
  const detail = isAskUser
    ? formatAskUserDetail(summary.questions)
    : formatPermissionDetail(summary.toolRequests);
  return {
    summary: isAskUser
      ? formatAskUserSummary(summary.questions)
      : formatPermissionSummary(summary.toolRequests),
    ...(detail !== undefined ? { detail } : {}),
  };
}

function outcomeForRejectReason(
  reason: PendingDaemonRequestRejectReason | undefined
): AttentionResolutionOutcome {
  switch (reason) {
    case PendingDaemonRequestRejectReason.TimedOut:
      return AttentionResolutionOutcome.TimedOut;
    case PendingDaemonRequestRejectReason.Interrupted:
    case PendingDaemonRequestRejectReason.Closed:
    case PendingDaemonRequestRejectReason.Killed:
    case PendingDaemonRequestRejectReason.InitializationFailed:
    case PendingDaemonRequestRejectReason.LoadFailed:
    case PendingDaemonRequestRejectReason.RetryExhausted:
    case PendingDaemonRequestRejectReason.StoreCleared:
    case PendingDaemonRequestRejectReason.Unknown:
    case undefined:
      return AttentionResolutionOutcome.Cancelled;
    default:
      return reason satisfies never;
  }
}

/**
 * Maps a structured V1 pause cause to the user-remediable inbox reason.
 * Returns `undefined` for pauses the user chose, which need no attention.
 */
function mapPauseReason(
  reason: ProtocolMissionPauseReason | undefined
): MissionPauseReason | undefined {
  switch (reason) {
    case ProtocolMissionPauseReason.UnrecoverableUsage402:
      return MissionPauseReason.UsageExhausted;
    case ProtocolMissionPauseReason.FeatureRetryLimitExceeded:
      return MissionPauseReason.WorkerRetriesExhausted;
    case ProtocolMissionPauseReason.ScopeGrowthLimitExceeded:
      return MissionPauseReason.ScopeGrowth;
    case undefined:
      return undefined;
    default:
      return reason satisfies never;
  }
}

/**
 * The pause entry that is still in force: the last `MissionPaused` entry with
 * no later resume or run start. Progress notifications may carry the whole
 * log, so a historical pause must not be mistaken for a live one.
 */
function findLivePauseEntry(
  progressLog: readonly ProgressLogEntry[]
):
  | Extract<ProgressLogEntry, { type: ProgressLogEntryType.MissionPaused }>
  | undefined {
  for (let index = progressLog.length - 1; index >= 0; index -= 1) {
    const entry = progressLog[index]!;
    if (entry.type === ProgressLogEntryType.MissionPaused) {
      return entry;
    }
    if (
      entry.type === ProgressLogEntryType.MissionResumed ||
      entry.type === ProgressLogEntryType.MissionRunStarted
    ) {
      return undefined;
    }
  }
  return undefined;
}

/** What a session contributes to the Mission lookup: its tags and its parent. */
type MissionChainNode = Pick<DaemonSessionState, 'tags' | 'callingSessionId'>;

/** The Mission `currentId` names, if its tags name one; `sessionId` is the session being classified. */
function missionRefForNode(
  node: MissionChainNode | undefined,
  currentId: string,
  sessionId: string
): AttentionMissionRef | undefined {
  const isSelf = currentId === sessionId;
  if (hasMissionV2SessionTag(node?.tags)) {
    // The orchestrator's `missionId` is its own session id; an agent's
    // points at the orchestrator, which may run on another machine.
    const pointer = getMissionV2SessionTagPointer(node?.tags);
    const orchestratorSessionId = pointer?.missionId ?? currentId;
    return {
      generation: MissionGeneration.V2,
      missionId: orchestratorSessionId,
      orchestratorSessionId,
      role:
        isSelf && pointer?.kind !== MissionV2SessionKind.Agent
          ? 'orchestrator'
          : 'worker',
    };
  }
  const v1 = getMissionSessionTagMetadata(node?.tags);
  if (v1) {
    const isOrchestrator = isSelf && v1.role === DecompSessionType.Orchestrator;
    return {
      generation: MissionGeneration.V1,
      missionId: v1.missionId,
      ...(isOrchestrator ? { orchestratorSessionId: currentId } : {}),
      role: isOrchestrator ? 'orchestrator' : 'worker',
    };
  }
  return undefined;
}

function nextMissionChainId(
  node: MissionChainNode | undefined,
  currentId: string
): string | undefined {
  const parentId = node?.callingSessionId;
  return parentId && parentId !== currentId ? parentId : undefined;
}

/**
 * Turns daemon-observed request and session lifecycle into Global Inbox
 * attention events and hands them to a durable outbox for publishing.
 *
 * Every entry point is synchronous and cheap: it only enqueues work on an
 * internal serial queue, so AskUser/permission handling is never blocked on
 * auth lookups, disk, or the network.
 */
export class AttentionProducer {
  private readonly pendingRequests: PendingDaemonRequestStore;

  private readonly registry: AttentionProducerRegistry;

  private readonly publisher: AttentionPublisher;

  private readonly apiClient: AttentionProducerDeps['apiClient'];

  private readonly homeDir: string;

  private readonly hostId: string;

  private readonly machineName: string | undefined;

  private readonly resolveSessionIndexEntry:
    | ((sessionId: string) => Promise<AttentionSessionIndexEntry | undefined>)
    | undefined;

  private readonly resolveSessionOrganizationId:
    | ((sessionId: string) => Promise<string | undefined>)
    | undefined;

  /**
   * The organization each session was found to belong to. A session never
   * changes organization, so one lookup serves its whole life here; a
   * session whose organization no source knew yet is not recorded, so the
   * next event looks again.
   */
  private readonly sessionOrganizations = new Map<string, string>();

  private readonly createOutbox: (storePath: string) => AttentionOutbox;

  private readonly resolvePrincipal: () => Promise<
    AttentionPrincipal | undefined
  >;

  private readonly isPublishingDisabled: () => Promise<boolean>;

  /**
   * Why a session's attention stays on this machine, or `undefined` when it
   * may be published: the rule the transcript sync applies to the session's
   * contents, so the inbox never shows a question or a command's risk reason
   * from a session whose transcript stays local (Cloud Sync off for the user
   * or the organization, a `local-only` session, a btw fork). Asked per
   * event, per snapshot, and again by the publisher for each queued batch as
   * it is sent (the tag check is per call; the setting read answers for a
   * short window, see `resolveCloudSessionSyncIneligibility`), so a setting
   * switched off mid-session takes effect within that window: what the
   * backend has already acknowledged stays, as an uploaded message
   * stays in the synced transcript, and everything not yet acknowledged is
   * dropped, as the transcript sync drops a queued write once consent is
   * revoked. The inbox items the acknowledged events opened stay as they
   * were, no later resolution or archive reaching them (the archive mirror
   * is under the same rule), until the user archives them from the inbox.
   */
  private readonly resolveSessionCloudSyncIneligibility: (
    sessionId: string
  ) => Promise<CloudSessionSyncIneligibility | undefined>;

  private readonly resolveTarget: AttentionBackendTargetResolver;

  private readonly forgetTarget: (organizationId?: string) => void;

  /** Organizations whose unrouted snapshot skip has been logged this episode. */
  private readonly loggedUnroutedSnapshot = new Set<string>();

  private readonly now: () => Date;

  private readonly outboxes = new Map<string, AttentionOutbox>();

  /** Requests each session raised in its current burst window; see `tripsRequestBurst`. */
  private readonly requestBursts = new Map<
    string,
    {
      windowStartMs: number;
      count: number;
      trippedUntilMs: number;
      /** Snapshots what the session still has pending once the trip ends. */
      recoveryTimer: ReturnType<typeof setTimeout> | undefined;
    }
  >();

  private readonly sessionTitles = new Map<string, string>();

  /**
   * Last error each session reported during its current turn. The `ERROR`
   * notification precedes the turn's `AGENT_TURN_COMPLETED`, which consumes
   * it; a new turn starting clears anything left over.
   */
  private readonly sessionErrors = new Map<string, SessionErrorContext>();

  /**
   * The closing assistant text of each session's current turn, for the
   * turn-complete summary. Consumed by `AGENT_TURN_COMPLETED`; a tool call
   * drops it (text followed by a tool call was a progress note, not the
   * closing message), and a new turn starting clears anything left over.
   */
  private readonly sessionAssistantText = new Map<
    string,
    SessionAssistantTextTrack
  >();

  /**
   * Last working state each session published. A turn starts when a session
   * leaves idle; the states it moves through while working (compaction after
   * its closing message, say) are not new turns and keep what the turn has
   * reported so far. `DaemonSessionState.workingState` holds the same value,
   * but only because the request handler hands the notification here before
   * `broadcastForSession` records it; the producer keeps its own record so
   * turn detection does not rest on that call order.
   */
  private readonly sessionWorkingStates = new Map<string, DroidWorkingState>();

  private readonly missionV1Tracks = new Map<string, MissionV1Track>();

  /** Orchestrators whose legacy "input needed" item this process has closed. */
  private readonly settledLegacyMissionV2 = new Set<string>();

  /**
   * Sessions whose attention was last kept on this machine (skipped here or
   * dropped by the publisher), with the reason logged for them: a sync-off
   * user raises prompts all day, so the skip is logged once per session and
   * reason, and again only after the session was eligible in between.
   */
  private readonly keptOnMachineLogged = new Map<
    string,
    CloudSessionSyncIneligibility
  >();

  /**
   * Sessions that skipped or dropped attention while they could not sync and
   * have not had a snapshot reconcile the inbox since. Each gets a catch-up
   * snapshot with its next eligible event, and stays here until one is
   * delivered: a snapshot that returns early (paused, unrouted, failed) has
   * not caught up.
   */
  private readonly catchUpPending = new Set<string>();

  private readonly snapshotTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();

  /**
   * Epoch ms until which the backend has told us the recipient is disabled,
   * per organization: one organization turning its inbox off must not
   * silence the sessions filed under another.
   */
  private readonly recipientDisabledUntil = new Map<string, number>();

  /** Re-arms an organization's snapshots when its recipient-disabled pause ends. */
  private readonly recipientDisabledTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();

  /**
   * Epoch ms until which snapshot posts stay paused after the backend
   * rejected the credential: a logged-out daemon must not re-attempt on
   * every reconnect. Mirrors the publisher's auth pause on the events lane.
   */
  private snapshotAuthPausedUntil = 0;

  private readonly unsubscribeStore: () => void;

  private readonly unsubscribeLifecycle: () => void;

  private readonly unsubscribeRegistration: () => void;

  private queue: Promise<void> = Promise.resolve();

  private disposed = false;

  private loggedMissingPrincipal = false;

  /** The principal the current outbox belongs to, as last resolved. */
  private principal: AttentionPrincipal | undefined;

  constructor(deps: AttentionProducerDeps) {
    this.pendingRequests = deps.pendingRequests;
    this.registry = deps.registry;
    this.apiClient = deps.apiClient;
    this.homeDir = deps.homeDir;
    this.hostId = deps.hostId;
    this.machineName = deps.machineName;
    this.resolveSessionIndexEntry = deps.resolveSessionIndexEntry;
    this.resolveSessionOrganizationId = deps.resolveSessionOrganizationId;
    this.createOutbox =
      deps.createOutbox ?? ((storePath) => new AttentionOutbox(storePath));
    this.resolvePrincipal =
      deps.resolvePrincipal ??
      (() => resolvePrincipalFromAuth(deps.runtimeAuthConfig));
    /**
     * Publishing targets hosted or Prem, per organization (see
     * `AttentionRouteResolver`); an airgapped daemon reaches neither
     * backend, so it never publishes, and neither does one configured out
     * of attention publishing
     * (FACTORY_DISABLE_ATTENTION_PUBLISHING), which test harnesses set so
     * unauthenticated daemons never hammer the ingest routes.
     */
    this.isPublishingDisabled =
      deps.isPublishingDisabled ??
      (() =>
        Promise.resolve(
          deps.runtimeAuthConfig.airgapEnabled === true ||
            deps.runtimeAuthConfig.attentionPublishingDisabled === true
        ));
    const routes = new AttentionRouteResolver({
      runtimeAuthConfig: deps.runtimeAuthConfig,
    });
    // A test harness's daemon (E2E_MOCK_LLM) keeps every session's attention
    // on the machine before any tag or setting is consulted: its prompts are
    // nobody's to answer, and it is torn down before anyone could. The
    // publisher is handed the same rule so the two never disagree.
    this.resolveSessionCloudSyncIneligibility =
      deps.runtimeAuthConfig.attentionTestHarness === true
        ? () => Promise.resolve(CloudSessionSyncIneligibility.TestHarness)
        : deps.resolveSessionCloudSyncIneligibility;
    this.resolveTarget =
      deps.resolveTarget ??
      ((organizationId) => routes.resolve(organizationId));
    this.forgetTarget =
      deps.forgetTarget ?? ((organizationId) => routes.forget(organizationId));
    this.now = deps.now ?? (() => new Date());
    this.publisher =
      deps.publisher ??
      new AttentionPublisher({
        apiClient: deps.apiClient,
        resolveTarget: this.resolveTarget,
        forgetTarget: this.forgetTarget,
        onRecovered: () => this.snapshotSessionsWithPendingRequests(),
        onRecipientDisabled: (_sessionId, organizationId, retryAfterMs) =>
          this.pauseForDisabledRecipient(organizationId, retryAfterMs),
        resolveSessionCloudSyncIneligibility:
          this.resolveSessionCloudSyncIneligibility,
        // A drop in the publisher is a skip too: the session's next eligible
        // event must bring the catch-up snapshot the dropped request needs.
        onDroppedForSync: (sessionId, reason) => {
          this.keptOnMachineLogged.set(sessionId, reason);
          this.catchUpPending.add(sessionId);
        },
      });

    this.unsubscribeStore = deps.pendingRequests.subscribeToTransitions(
      (transition) => this.handleTransition(transition)
    );
    this.unsubscribeLifecycle =
      deps.registry.subscribeToActiveListenerLifecycle((event) => {
        switch (event.type) {
          case ActiveListenerLifecycleEventType.Connected:
            this.scheduleSnapshot(event.sessionId);
            return;
          case ActiveListenerLifecycleEventType.SessionClosed:
            this.forgetSession(event.sessionId);
            return;
          case ActiveListenerLifecycleEventType.Disconnected:
            return;
          default:
            return event satisfies never;
        }
      });
    this.unsubscribeRegistration = deps.registry.subscribeToClientRegistration(
      (sessionId) => this.noteSessionReady(sessionId)
    );
  }

  /**
   * Releases per-session bookkeeping once the registry has removed the
   * session. Mission V1 tracks are keyed by mission id, so they go when their
   * orchestrator session closes; the pending snapshot for the session is
   * dropped too because `sendSnapshot` would skip an unregistered session.
   */
  private forgetSession(sessionId: string): void {
    this.sessionTitles.delete(sessionId);
    this.clearRequestBurst(sessionId);
    this.sessionErrors.delete(sessionId);
    this.sessionAssistantText.delete(sessionId);
    this.sessionWorkingStates.delete(sessionId);
    this.settledLegacyMissionV2.delete(sessionId);
    this.keptOnMachineLogged.delete(sessionId);
    this.catchUpPending.delete(sessionId);
    for (const [missionId, track] of this.missionV1Tracks) {
      if (track.orchestratorSessionId === sessionId) {
        this.missionV1Tracks.delete(missionId);
      }
    }
    const timer = this.snapshotTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.snapshotTimers.delete(sessionId);
    }
  }

  /**
   * Whether the session's attention stays on this machine right now (see
   * `resolveSessionCloudSyncIneligibility`), logging the first skip per
   * session and reason.
   */
  private async keepsAttentionOnMachine(sessionId: string): Promise<boolean> {
    const ineligibility =
      await this.resolveSessionCloudSyncIneligibility(sessionId);
    if (ineligibility === undefined) {
      this.keptOnMachineLogged.delete(sessionId);
      return false;
    }
    this.catchUpPending.add(sessionId);
    if (this.keptOnMachineLogged.get(sessionId) !== ineligibility) {
      this.keptOnMachineLogged.set(sessionId, ineligibility);
      logInfo('[Daemon] Keeping attention on this machine', {
        sessionId,
        reason: ineligibility,
      });
    }
    return true;
  }

  /** Feed every validated session notification the daemon forwards. */
  observeSessionNotification(
    sessionId: string,
    notification: SessionNotification
  ): void {
    if (this.disposed) {
      return;
    }
    switch (notification.type) {
      case SessionNotificationType.SESSION_TITLE_UPDATED:
        this.sessionTitles.set(sessionId, notification.title);
        break;
      case SessionNotificationType.ERROR:
        this.sessionErrors.set(sessionId, {
          errorType: notification.errorType,
          message: notification.message,
        });
        break;
      case SessionNotificationType.ASSISTANT_TEXT_DELTA:
        this.appendAssistantText(sessionId, notification);
        break;
      case SessionNotificationType.ASSISTANT_TEXT_COMPLETE: {
        const track = this.sessionAssistantText.get(sessionId);
        if (
          track?.messageId === notification.messageId &&
          track.blockIndex === notification.blockIndex
        ) {
          track.complete = true;
        }
        break;
      }
      case SessionNotificationType.ASSISTANT_MESSAGE_RETRACTED:
        if (
          this.sessionAssistantText.get(sessionId)?.messageId ===
          notification.messageId
        ) {
          this.sessionAssistantText.delete(sessionId);
        }
        break;
      case SessionNotificationType.TOOL_CALL:
        this.sessionAssistantText.delete(sessionId);
        break;
      case SessionNotificationType.AGENT_TURN_COMPLETED:
        this.handleTurnCompleted(
          sessionId,
          notification.reason,
          notification.durationMs
        );
        break;
      case SessionNotificationType.DROID_WORKING_STATE_CHANGED: {
        const previousState =
          this.sessionWorkingStates.get(sessionId) ?? DroidWorkingState.Idle;
        this.sessionWorkingStates.set(sessionId, notification.newState);
        if (
          notification.newState !== DroidWorkingState.Idle &&
          previousState === DroidWorkingState.Idle
        ) {
          this.sessionErrors.delete(sessionId);
          this.sessionAssistantText.delete(sessionId);
        }
        break;
      }
      case SessionNotificationType.MISSION_STATE_CHANGED:
        this.handleMissionV1State(sessionId, notification.state);
        break;
      case SessionNotificationType.MISSION_PROGRESS_ENTRY:
        this.handleMissionV1Progress(sessionId, notification.progressLog);
        break;
      default:
        break;
    }
  }

  /**
   * Keeps the latest text block of the turn, bounded: the summary needs only
   * its first prose line, and a turn can stream far more than that. A delta
   * for a different block starts over, so the last block streamed wins.
   */
  private appendAssistantText(
    sessionId: string,
    delta: { messageId: string; blockIndex: number; textDelta: string }
  ): void {
    const track = this.sessionAssistantText.get(sessionId);
    if (
      track?.messageId === delta.messageId &&
      track.blockIndex === delta.blockIndex
    ) {
      if (track.text.length < ATTENTION_FINAL_MESSAGE_CAPTURE_CHARS) {
        track.text += delta.textDelta.slice(
          0,
          ATTENTION_FINAL_MESSAGE_CAPTURE_CHARS - track.text.length
        );
      }
      return;
    }
    this.sessionAssistantText.set(sessionId, {
      messageId: delta.messageId,
      blockIndex: delta.blockIndex,
      text: delta.textDelta.slice(0, ATTENTION_FINAL_MESSAGE_CAPTURE_CHARS),
      complete: false,
    });
  }

  /**
   * A session finished initializing or loading under this daemon, so the
   * backend's projection of its pending requests may be stale. Heard from
   * the registry once the registration is complete (worker, tags, calling
   * chain), for every kind of connection, so the snapshot it schedules can
   * place the session; a snapshot scheduled earlier in the load (a listener
   * connecting) may have had to skip it.
   */
  noteSessionReady(sessionId: string): void {
    this.scheduleSnapshot(sessionId);
  }

  /**
   * The session was archived under this daemon. Its requests stay pending
   * locally, but the inbox must stop asking for them, and the backend only
   * hears about the archive when the session's cloud record is synced. Each
   * pending request, the session's completion item and a V1 mission's open
   * attention item are terminated from here instead; the server treats a
   * second resolution of a settled item as a no-op, so this and the
   * server-side archive can both run. New requests the session raises while
   * it stays archived are held back by `emit` until it is restored.
   */
  noteSessionArchived(sessionId: string): void {
    const state = this.registry.getSessionState(sessionId);
    for (const summary of this.pendingRequests.getPendingRequestSummariesForSession(
      sessionId
    )) {
      this.emit({
        sessionId,
        requestKind: requestKindForMethod(summary.method),
        requestId: summary.requestId,
        ...this.requestContext(summary, this.resolveMissionRef(sessionId)),
        kind: AttentionEventKind.SourceTerminated,
        outcome: AttentionResolutionOutcome.SessionTerminated,
      });
    }
    // A session this daemon no longer holds (unloaded by inactivity or a
    // restart) cannot be classified, so its completion key is settled
    // regardless; the server skips a termination for an item that was never
    // filed.
    if (!state || this.isTopLevelStandaloneSession(sessionId, state)) {
      this.emit({
        sessionId,
        requestKind: AttentionRequestKind.SessionCompletion,
        requestId: sessionId,
        kind: AttentionEventKind.SourceTerminated,
        outcome: AttentionResolutionOutcome.SessionTerminated,
      });
    }
    const orchestrator = this.resolveMissionV1Orchestrator(sessionId);
    if (!orchestrator) {
      return;
    }
    const openMissionRequest = this.missionV1Tracks.get(
      orchestrator.missionId
    )?.openRequest;
    if (openMissionRequest) {
      this.emit({
        ...openMissionRequest,
        kind: AttentionEventKind.SourceTerminated,
        outcome: AttentionResolutionOutcome.SessionTerminated,
      });
    }
    this.emit({
      sessionId,
      requestKind: AttentionRequestKind.MissionCompletion,
      requestId: orchestrator.missionId,
      kind: AttentionEventKind.SourceTerminated,
      outcome: AttentionResolutionOutcome.SessionTerminated,
      mission: orchestrator,
    });
  }

  /**
   * The session was restored under this daemon and its backend record is no
   * longer archived (the backend drops traffic for an archived one). Every
   * request still pending, and a V1 mission's attention item still open, is
   * raised again at a fresh revision, which reopens the item its archive
   * settled; nothing is sent for a session with nothing pending.
   */
  noteSessionUnarchived(sessionId: string): void {
    if (!this.registry.getSessionState(sessionId)) {
      return;
    }
    for (const summary of this.pendingRequests.getPendingRequestSummariesForSession(
      sessionId
    )) {
      this.emit({
        sessionId,
        requestKind: requestKindForMethod(summary.method),
        requestId: summary.requestId,
        ...this.requestContext(summary, this.resolveMissionRef(sessionId)),
        kind: AttentionEventKind.AttentionRequested,
        display: requestDisplay(summary),
      });
    }
    const openMissionRequest = this.openMissionV1Request(sessionId);
    if (openMissionRequest) {
      this.emit(openMissionRequest);
    }
  }

  /** The mission-attention request open for a V1 orchestrator session, if any. */
  private openMissionV1Request(
    sessionId: string
  ): AttentionEventDraft | undefined {
    const orchestrator = this.resolveMissionV1Orchestrator(sessionId);
    return orchestrator
      ? this.missionV1Tracks.get(orchestrator.missionId)?.openRequest
      : undefined;
  }

  /**
   * Settles queued emissions, then gives the publisher one drain attempt. The
   * whole call is bounded by `timeoutMs`: the queue can be sitting on a
   * snapshot POST with no socket timeout, and daemon shutdown awaits this.
   */
  async flush(timeoutMs: number): Promise<void> {
    const startedAt = Date.now();
    const queueSettled = await this.awaitWithTimeout(this.queue, timeoutMs);
    if (!queueSettled) {
      logWarn('[Daemon] Attention flush timed out waiting for queued work', {
        durationMs: timeoutMs,
      });
      return;
    }
    const remainingMs = Math.max(0, timeoutMs - (Date.now() - startedAt));
    await this.publisher.flush(remainingMs);
  }

  /** Resolves true once `promise` settles, false if `timeoutMs` elapses first. */
  private async awaitWithTimeout(
    promise: Promise<void>,
    timeoutMs: number
  ): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribeStore();
    this.unsubscribeLifecycle();
    this.unsubscribeRegistration();
    for (const timer of this.snapshotTimers.values()) {
      clearTimeout(timer);
    }
    this.snapshotTimers.clear();
    for (const timer of this.recipientDisabledTimers.values()) {
      clearTimeout(timer);
    }
    this.recipientDisabledTimers.clear();
    for (const sessionId of [...this.requestBursts.keys()]) {
      this.clearRequestBurst(sessionId);
    }
    this.publisher.stop();
  }

  // ---------------------------------------------------------------------------
  // AskUser / permission
  // ---------------------------------------------------------------------------

  private handleTransition(transition: PendingDaemonRequestTransition): void {
    if (this.disposed) {
      return;
    }
    const requestKind = requestKindForMethod(transition.method);
    const base = {
      sessionId: transition.sessionId,
      requestKind,
      requestId: transition.requestId,
      ...this.requestContext(
        transition,
        this.resolveMissionRef(transition.sessionId)
      ),
    };

    switch (transition.kind) {
      case PendingDaemonRequestTransitionKind.Created:
        this.emit({
          ...base,
          kind: AttentionEventKind.AttentionRequested,
          display: requestDisplay(transition),
        });
        return;
      case PendingDaemonRequestTransitionKind.Resolved:
        this.emit(
          {
            ...base,
            kind: AttentionEventKind.AttentionResolved,
            outcome: AttentionResolutionOutcome.Answered,
            ...(transition.resolvedBy
              ? { actor: toAttentionActor(transition.resolvedBy) }
              : {}),
          },
          { answeredByAgent: transition.deliveredByAgent === true }
        );
        return;
      case PendingDaemonRequestTransitionKind.Rejected:
        this.emit({
          ...base,
          kind: AttentionEventKind.AttentionResolved,
          outcome: outcomeForRejectReason(transition.rejectReason),
        });
        return;
      case PendingDaemonRequestTransitionKind.Withdrawn:
        this.emit({
          ...base,
          kind: AttentionEventKind.AttentionResolved,
          outcome: AttentionResolutionOutcome.Cancelled,
        });
        return;
      case PendingDaemonRequestTransitionKind.Dropped:
        this.emit({
          ...base,
          kind: AttentionEventKind.SourceTerminated,
          outcome: AttentionResolutionOutcome.SessionTerminated,
        });
        return;
      default:
        return transition.kind satisfies never;
    }
  }

  /**
   * Optional linkage fields shared by request events and snapshot entries.
   * An event takes the registry's Mission and has `emit` fill the gap from
   * the index; a snapshot entry takes the Mission its session was placed
   * under once, for the whole snapshot (`sendSnapshot`).
   */
  private requestContext(
    summary: PendingDaemonRequestSummary,
    mission: AttentionMissionRef | undefined
  ): Pick<AttentionEvent, 'toolCallId' | 'parentSessionId' | 'mission'> {
    const toolCallId = requestToolCallId(summary);
    return {
      ...(toolCallId !== undefined ? { toolCallId } : {}),
      ...(summary.listenerSessionId !== summary.sessionId
        ? { parentSessionId: summary.listenerSessionId }
        : {}),
      ...(mission !== undefined ? { mission } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Session completion
  // ---------------------------------------------------------------------------

  private handleTurnCompleted(
    sessionId: string,
    reason: AgentTurnCompletionReason,
    durationMs: number | undefined
  ): void {
    // The turn is over either way; an error left behind must not describe
    // a later, unrelated failure.
    const error = this.sessionErrors.get(sessionId);
    this.sessionErrors.delete(sessionId);
    const assistantText = this.sessionAssistantText.get(sessionId);
    this.sessionAssistantText.delete(sessionId);

    const state = this.registry.getSessionState(sessionId);
    const tags = state?.tags;

    // A Missions 2.0 session never reports turn completion: agents report to
    // the orchestrator, and the orchestrator idles between agent turns and
    // while waiting on the user, so its idle is not a cue. Its AskUser and
    // permission requests are the signals that need the user.
    if (hasMissionV2SessionTag(tags)) {
      this.settleLegacyMissionV2Attention(sessionId);
      return;
    }

    if (
      reason !== AgentTurnCompletionReason.Completed &&
      reason !== AgentTurnCompletionReason.Error
    ) {
      return;
    }
    if (!this.isTopLevelStandaloneSession(sessionId, state)) {
      return;
    }

    this.emit({
      sessionId,
      requestKind: AttentionRequestKind.SessionCompletion,
      requestId: sessionId,
      kind: AttentionEventKind.AttentionRequested,
      display: {
        // The closing message is the one piece of model output the inbox
        // carries: it is what the user would read first on opening the
        // session.
        summary: formatSessionCompletionSummary({
          reason,
          durationMs,
          error: reason === AgentTurnCompletionReason.Error ? error : undefined,
          finalMessage: assistantText?.complete
            ? assistantText.text
            : undefined,
        }),
        detail: formatSessionCompletionDetail({
          reason,
          durationMs,
          error: reason === AgentTurnCompletionReason.Error ? error : undefined,
        }),
      },
    });
  }

  /**
   * Earlier daemons filed an "input needed" item, keyed by the orchestrator's
   * own session id, each time a Missions 2.0 orchestrator idled, and closed
   * it once the orchestrator worked again. Nothing files it any more, so an
   * item one of them left open has only this to close it from the daemon
   * side (the server also settles it on the next complete snapshot). Once
   * per orchestrator per process: the server acknowledges a resolution for
   * an item it never held without writing anything.
   */
  private settleLegacyMissionV2Attention(sessionId: string): void {
    if (this.settledLegacyMissionV2.has(sessionId)) {
      return;
    }
    const mission = this.resolveMissionRef(sessionId);
    if (mission?.role !== 'orchestrator') {
      return;
    }
    this.settledLegacyMissionV2.add(sessionId);
    this.emit({
      sessionId,
      requestKind: AttentionRequestKind.MissionAttention,
      requestId: sessionId,
      kind: AttentionEventKind.AttentionResolved,
      outcome: AttentionResolutionOutcome.Reconciled,
      mission,
    });
  }

  // ---------------------------------------------------------------------------
  // Mission V1 orchestrator
  // ---------------------------------------------------------------------------

  private handleMissionV1State(sessionId: string, state: MissionState): void {
    const orchestrator = this.resolveMissionV1Orchestrator(sessionId);
    if (!orchestrator) {
      return;
    }
    const track = this.missionV1Track(orchestrator);

    switch (state) {
      case MissionState.Initializing:
      case MissionState.Running:
      case MissionState.OrchestratorTurn:
        track.runStarted = true;
        this.resolveMissionV1Attention(sessionId, orchestrator, track);
        return;
      case MissionState.AwaitingInput:
        if (!track.runStarted) {
          return;
        }
        this.requestMissionV1Attention(sessionId, orchestrator, track, {
          missionState: { state: MissionAttentionState.AwaitingInput },
          display: {
            summary: MISSION_AWAITING_INPUT_SUMMARY,
            detail: MISSION_AWAITING_INPUT_DETAIL,
          },
        });
        return;
      case MissionState.Paused:
        // The structured cause arrives on the MissionPaused progress entry.
        track.runStarted = true;
        return;
      case MissionState.Completed:
        track.runStarted = true;
        this.resolveMissionV1Attention(sessionId, orchestrator, track);
        this.emit({
          sessionId,
          requestKind: AttentionRequestKind.MissionCompletion,
          requestId: orchestrator.missionId,
          kind: AttentionEventKind.AttentionRequested,
          mission: orchestrator,
          missionState: { state: MissionAttentionState.Completed },
          display: {
            summary: MISSION_COMPLETED_SUMMARY,
            detail: MISSION_COMPLETED_DETAIL,
          },
        });
        return;
      case MissionState.Planning:
        return;
      default:
        return state satisfies never;
    }
  }

  private handleMissionV1Progress(
    sessionId: string,
    progressLog: readonly ProgressLogEntry[]
  ): void {
    const orchestrator = this.resolveMissionV1Orchestrator(sessionId);
    if (!orchestrator) {
      return;
    }
    const paused = findLivePauseEntry(progressLog);
    if (!paused) {
      return;
    }
    const track = this.missionV1Track(orchestrator);
    if (track.lastPausedEntryTimestamp === paused.timestamp) {
      return;
    }
    track.lastPausedEntryTimestamp = paused.timestamp;
    track.runStarted = true;

    const pauseReason = mapPauseReason(paused.pauseReason);
    if (!pauseReason) {
      return;
    }
    this.requestMissionV1Attention(sessionId, orchestrator, track, {
      missionState: { state: MissionAttentionState.Paused, pauseReason },
      display: {
        summary: formatMissionPausedSummary(pauseReason),
        detail: formatMissionPausedDetail(pauseReason),
      },
    });
  }

  private requestMissionV1Attention(
    sessionId: string,
    orchestrator: AttentionMissionRef,
    track: MissionV1Track,
    attention: Pick<AttentionEventDraft, 'missionState' | 'display'>
  ): void {
    const draft: AttentionEventDraft = {
      sessionId,
      requestKind: AttentionRequestKind.MissionAttention,
      requestId: orchestrator.missionId,
      kind: AttentionEventKind.AttentionRequested,
      mission: orchestrator,
      ...attention,
    };
    track.openRequest = draft;
    this.emit(draft);
  }

  private resolveMissionV1Attention(
    sessionId: string,
    orchestrator: AttentionMissionRef,
    track: MissionV1Track
  ): void {
    if (!track.openRequest) {
      return;
    }
    track.openRequest = undefined;
    this.emit({
      sessionId,
      requestKind: AttentionRequestKind.MissionAttention,
      requestId: orchestrator.missionId,
      kind: AttentionEventKind.AttentionResolved,
      outcome: AttentionResolutionOutcome.Answered,
      mission: orchestrator,
    });
  }

  private missionV1Track(orchestrator: AttentionMissionRef): MissionV1Track {
    let track = this.missionV1Tracks.get(orchestrator.missionId);
    if (!track) {
      track = {
        orchestratorSessionId:
          orchestrator.orchestratorSessionId ?? orchestrator.missionId,
        runStarted: false,
      };
      this.missionV1Tracks.set(orchestrator.missionId, track);
    }
    return track;
  }

  private resolveMissionV1Orchestrator(
    sessionId: string
  ): AttentionMissionRef | undefined {
    const state = this.registry.getSessionState(sessionId);
    if (!state || hasMissionV2SessionTag(state.tags)) {
      return undefined;
    }
    const tagMetadata = getMissionSessionTagMetadata(state.tags);
    const isOrchestrator =
      tagMetadata?.role === DecompSessionType.Orchestrator ||
      (tagMetadata === undefined &&
        state.decompSessionType === DecompSessionType.Orchestrator);
    if (!isOrchestrator) {
      return undefined;
    }
    return {
      generation: MissionGeneration.V1,
      missionId: tagMetadata?.missionId ?? sessionId,
      orchestratorSessionId: sessionId,
      role: 'orchestrator',
    };
  }

  // ---------------------------------------------------------------------------
  // Session classification
  // ---------------------------------------------------------------------------

  private isTopLevelStandaloneSession(
    sessionId: string,
    state: DaemonSessionState | undefined
  ): boolean {
    if (!state) {
      return false;
    }
    if (state.callingSessionId && state.callingSessionId !== sessionId) {
      return false;
    }
    const tags = state.tags;
    if (
      hasTaskSubagentSessionTag(tags) ||
      hasAutomationSessionTag(tags) ||
      hasExecSessionTag(tags)
    ) {
      return false;
    }
    if (state.decompSessionType !== undefined) {
      return false;
    }
    return !(tags?.some(isMissionSessionTag) ?? false);
  }

  /**
   * Mission the session belongs to, either through its own tags or through the
   * `callingSessionId` chain (subagents spawned under a Mission session).
   * Reads only sessions the registry holds.
   */
  private resolveMissionRef(
    sessionId: string
  ): AttentionMissionRef | undefined {
    let currentId: string | undefined = sessionId;
    for (
      let depth = 0;
      currentId !== undefined && depth < MAX_PARENT_CHAIN_DEPTH;
      depth += 1
    ) {
      const state = this.registry.getSessionState(currentId);
      const mission = missionRefForNode(state, currentId, sessionId);
      if (mission) {
        return mission;
      }
      currentId = nextMissionChainId(state, currentId);
    }
    return undefined;
  }

  /**
   * `resolveMissionRef` for a session the registry no longer holds, read
   * from the persisted session index instead. A prompt outlives its session's
   * registration (restored after a daemon restart before the session is
   * loaded, parked by the inactivity reap, answered from the inbox while
   * unloaded), and its events must keep filing under the Mission the live
   * request was filed under, or the same item appears a second time under
   * the session.
   */
  private async resolveMissionRefFromIndex(
    sessionId: string,
    indexedSelf: MissionChainNode
  ): Promise<AttentionMissionRef | undefined> {
    let currentId: string | undefined = sessionId;
    for (
      let depth = 0;
      currentId !== undefined && depth < MAX_PARENT_CHAIN_DEPTH;
      depth += 1
    ) {
      const node =
        currentId === sessionId
          ? indexedSelf
          : await this.lookupChainNode(currentId);
      const mission = missionRefForNode(node, currentId, sessionId);
      if (mission) {
        return mission;
      }
      currentId = nextMissionChainId(node, currentId);
    }
    return undefined;
  }

  /**
   * An ancestor in the calling chain, from the registry while its worker is
   * registered and from the index otherwise. The registry can hold a session
   * without its worker (a loading parent, a parked one), and that state has
   * no tags yet, so taking it over the index would end the walk under the
   * session instead of its Mission.
   */
  private async lookupChainNode(
    sessionId: string
  ): Promise<MissionChainNode | undefined> {
    const state = this.registry.getSessionState(sessionId);
    if (state && this.registry.getDroidClient(sessionId) !== undefined) {
      return state;
    }
    return (await this.lookupSessionIndex(sessionId)) ?? state;
  }
  // ---------------------------------------------------------------------------
  // Emission pipeline
  // ---------------------------------------------------------------------------

  /**
   * Events are queued even while the recipient is disabled: only publishing
   * pauses, so what happened during the pause reaches the inbox once the
   * flag is on. The outbox bounds its own size.
   *
   * An archived session can keep running (a forced archive does not stop
   * it), and the backend only knows it is archived once its cloud record is
   * synced, which a local-only session never is. A request it raises while
   * archived therefore stays out of the inbox; it is still pending locally
   * and `noteSessionUnarchived` raises it once the session is restored.
   * Resolutions and terminations always go through.
   *
   * An answer no member or operator connection delivered came from the
   * account the session runs as and is named when that is a person, unless
   * `answeredByAgent` says a session's agent decided it, which names nobody.
   *
   * Every event files under the organization its session belongs to (see
   * `resolveOutbox`), never under whichever organization the app has active.
   *
   * A session whose transcript the cloud sync keeps on this machine keeps
   * its attention here too, every kind of event alike (see
   * `resolveSessionCloudSyncIneligibility`).
   */
  private emit(
    draft: AttentionEventDraft,
    { answeredByAgent = false }: { answeredByAgent?: boolean } = {}
  ): void {
    if (this.disposed) {
      return;
    }
    if (
      draft.kind === AttentionEventKind.AttentionRequested &&
      this.registry.getSessionState(draft.sessionId)?.archivedAt !== undefined
    ) {
      return;
    }
    if (
      draft.kind === AttentionEventKind.AttentionRequested &&
      this.tripsRequestBurst(draft.sessionId)
    ) {
      Metrics.addToCounter(Metric.DAEMON_ATTENTION_EVENT_DROPPED_COUNT, 1, {
        reason: AttentionEventDropReason.Burst,
        type: draft.requestKind,
      });
      return;
    }
    const occurredAt = this.now().toISOString();
    this.enqueue(async () => {
      if (await this.isPublishingDisabled()) {
        return;
      }
      if (await this.keepsAttentionOnMachine(draft.sessionId)) {
        return;
      }
      if (this.catchUpPending.has(draft.sessionId)) {
        // Prompts raised while the session could not sync never reached the
        // inbox; now that it can, a snapshot carries the ones still pending.
        this.scheduleSnapshot(draft.sessionId);
      }
      const resolved = await this.resolveOutbox(draft.sessionId);
      if (!resolved) {
        return;
      }
      const { outbox, organizationId } = resolved;
      const mission = await this.resolveDraftMission(draft);
      if (mission === null) {
        return;
      }
      const actor =
        draft.actor ??
        (draft.kind === AttentionEventKind.AttentionResolved &&
        draft.outcome === AttentionResolutionOutcome.Answered &&
        !answeredByAgent &&
        this.principal?.isHuman
          ? { userId: this.principal.userId }
          : undefined);
      const display =
        draft.kind === AttentionEventKind.AttentionRequested
          ? await this.withSessionDisplay(
              draft.sessionId,
              draft.display,
              mission
            )
          : draft.display;
      const key = buildInboxDedupeKey({
        sessionId: draft.sessionId,
        requestKind: draft.requestKind,
        requestId: draft.requestId,
      });
      const event: AttentionEvent = {
        ...draft,
        ...(mission !== undefined ? { mission } : {}),
        ...(display !== undefined ? { display } : {}),
        ...(actor !== undefined ? { actor } : {}),
        schemaVersion: ATTENTION_EVENT_SCHEMA_VERSION,
        eventId: randomUUID(),
        hostId: this.hostId,
        sourceRevision: outbox.nextRevision(key),
        occurredAt,
      };
      // An event the shared schema rejects would be 400'd by the backend
      // together with every event batched alongside it, and would make the
      // outbox file fail validation on reload, so it never enters the outbox.
      const validation = AttentionEventSchema.safeParse(event);
      if (!validation.success) {
        logWarn('[Daemon] Dropping attention event that fails the schema', {
          sessionId: draft.sessionId,
          type: draft.requestKind,
          reason: draft.kind,
          zodIssues: validation.error.issues.map((issue) => ({
            path: issue.path,
            code: issue.code,
            message: issue.message,
          })),
        });
        return;
      }
      // Persistence is chained inside the outbox and never rejects.
      void outbox.append(event);
      this.publisher.attach(outbox, organizationId);
      this.publisher.wake();
    });
  }

  /**
   * Whether `sessionId` has raised more than `ATTENTION_REQUEST_BURST_LIMIT`
   * requests within `ATTENTION_REQUEST_BURST_WINDOW_MS`. Once it has, its
   * further requests are dropped until a full window has passed since the
   * breaker tripped; the trip is logged once. A session asking in a loop
   * otherwise fills its outbox and evicts other sessions' events.
   *
   * A dropped request may be the one the session then waits on, and
   * nothing re-raises it when the pause ends, so the trip arms a snapshot
   * of whatever the session still has pending at that point.
   */
  private tripsRequestBurst(sessionId: string): boolean {
    const now = this.now().getTime();
    let burst = this.requestBursts.get(sessionId);
    if (burst && burst.trippedUntilMs > now) {
      return true;
    }
    if (
      !burst ||
      now - burst.windowStartMs >= ATTENTION_REQUEST_BURST_WINDOW_MS
    ) {
      burst = {
        windowStartMs: now,
        count: 0,
        trippedUntilMs: 0,
        recoveryTimer: undefined,
      };
      this.requestBursts.set(sessionId, burst);
    }
    burst.count += 1;
    if (burst.count <= ATTENTION_REQUEST_BURST_LIMIT) {
      return false;
    }
    burst.trippedUntilMs = now + ATTENTION_REQUEST_BURST_WINDOW_MS;
    const tripped = burst;
    const recoveryTimer = setTimeout(() => {
      tripped.recoveryTimer = undefined;
      if (this.pendingRequests.getRequestIdsForSession(sessionId).length > 0) {
        this.scheduleSnapshot(sessionId);
      }
    }, ATTENTION_REQUEST_BURST_WINDOW_MS);
    recoveryTimer.unref?.();
    burst.recoveryTimer = recoveryTimer;
    logWarn(
      '[Daemon] Attention requests paused for a session raising too many',
      {
        sessionId,
        count: burst.count,
        threshold: ATTENTION_REQUEST_BURST_LIMIT,
        durationMs: ATTENTION_REQUEST_BURST_WINDOW_MS,
      }
    );
    return true;
  }

  private clearRequestBurst(sessionId: string): void {
    const burst = this.requestBursts.get(sessionId);
    if (burst?.recoveryTimer) {
      clearTimeout(burst.recoveryTimer);
    }
    this.requestBursts.delete(sessionId);
  }

  /**
   * The Mission a draft files under. A draft from a registered session
   * already carries its Mission (or has none); otherwise the session is
   * placed by `resolveSessionMission`. Returns `null` when a request cannot
   * be placed at all; the snapshot sent once the session loads files it
   * with the full context instead. Resolutions and terminations are never
   * held back.
   */
  private async resolveDraftMission(
    draft: AttentionEventDraft
  ): Promise<AttentionMissionRef | undefined | null> {
    if (draft.mission !== undefined) {
      return draft.mission;
    }
    const mission = await this.resolveSessionMission(draft.sessionId);
    if (mission !== null) {
      return mission;
    }
    if (draft.kind !== AttentionEventKind.AttentionRequested) {
      return undefined;
    }
    // Held, not filed under the session: the same item would otherwise
    // appear a second time there once the session loads under its Mission.
    logWarn('[Daemon] Holding attention request for an unknown session', {
      sessionId: draft.sessionId,
      type: draft.requestKind,
    });
    return null;
  }

  /**
   * Where a session's requests file: the registry stays the only source
   * while the session has a worker. Without one, the registry is asked and
   * then the session index: a prompt restored after a restart before its
   * session loads, the rerun ask that arrives while a load is still
   * registering the session, or a parked prompt answered while unloaded
   * must land under the same Mission as the live request did, or the same
   * item appears a second time under the session. The registry alone
   * cannot say: a loading session's notifications and listeners give it a
   * state before `registerClient` writes the tags. `null` when neither
   * the registry nor the index knows the session, so nothing can be filed
   * yet.
   */
  private async resolveSessionMission(
    sessionId: string
  ): Promise<AttentionMissionRef | undefined | null> {
    const fromRegistry = this.resolveMissionRef(sessionId);
    if (
      fromRegistry !== undefined ||
      this.registry.getDroidClient(sessionId) !== undefined
    ) {
      return fromRegistry;
    }
    const indexed = await this.lookupSessionIndex(sessionId);
    if (indexed !== undefined) {
      return this.resolveMissionRefFromIndex(sessionId, indexed);
    }
    return null;
  }

  private enqueue(task: () => Promise<void>): void {
    this.queue = this.queue.then(task).catch((error: unknown) => {
      logWarn('[Daemon] Attention task failed', { cause: error });
    });
  }

  /**
   * The outbox a session's events queue in, one per organization and user,
   * and the organization they publish under: the session's own. The
   * daemon's credentials select the organization the app has active, but a
   * session from another organization keeps running after a switch, and
   * filing its events under the active one would put them in that
   * organization's inbox. The session's organization comes from
   * `resolveSessionOrganization`; a session no source knows yet files under
   * the active one, which the backend then checks against the session it
   * knows.
   */
  private async resolveOutbox(
    sessionId: string
  ): Promise<{ outbox: AttentionOutbox; organizationId: string } | undefined> {
    const principal = await this.resolvePrincipal();
    if (!principal) {
      if (!this.loggedMissingPrincipal) {
        this.loggedMissingPrincipal = true;
        logInfo('[Daemon] Skipping attention events without a principal');
      }
      return undefined;
    }
    this.loggedMissingPrincipal = false;
    if (this.principal && this.principal.userId !== principal.userId) {
      // Another user's queued events must not go out under this user's
      // credentials; their files wait for them. Which hosts admitted the
      // previous credential says nothing about this one.
      this.outboxes.clear();
      this.publisher.detachAll();
      this.forgetTarget();
    }
    this.principal = principal;
    const organizationId =
      (await this.resolveSessionOrganization(sessionId)) ??
      principal.organizationId;
    const partition = `${organizationId}/${principal.userId}`;
    let outbox = this.outboxes.get(partition);
    if (!outbox) {
      outbox = this.createOutbox(
        path.join(
          this.homeDir,
          getFactoryDirName(),
          ATTENTION_OUTBOX_DIR_NAME,
          toPathSegment(organizationId),
          toPathSegment(principal.userId),
          ATTENTION_OUTBOX_FILE_NAME
        )
      );
      this.outboxes.set(partition, outbox);
      // The file may hold events a previous run never delivered; start
      // draining them now rather than waiting for the next emission.
      this.publisher.attach(outbox, organizationId);
      this.publisher.wake();
    }
    return { outbox, organizationId };
  }

  /**
   * Adds the session title and its location (host name, working-directory
   * folder) and clamps every display field to the inbox contract. A session
   * inside a Mission takes the Mission's name, its orchestrator's title,
   * when this daemon knows it, since the row is about the Mission rather
   * than the worker. Session titles are allowed up to
   * `SESSION_TITLE_MAX_LENGTH` (1000), far past the 200-char
   * `AttentionDisplaySchema` bound.
   */
  private async withSessionDisplay(
    sessionId: string,
    display: AttentionDisplay | undefined,
    mission: AttentionMissionRef | undefined
  ): Promise<AttentionDisplay | undefined> {
    const liveTitle = this.sessionTitles.get(sessionId);
    const liveCwd = this.registry.getSessionState(sessionId)?.cwd;
    // The index is only consulted for what the live session did not provide.
    const indexed =
      liveTitle === undefined || liveCwd === undefined
        ? await this.lookupSessionIndex(sessionId)
        : undefined;
    const title =
      (await this.resolveMissionTitle(sessionId, mission)) ??
      liveTitle ??
      indexed?.title;
    const cwd = liveCwd ?? indexed?.cwd;
    const folderName = cwd === undefined ? undefined : folderNameFor(cwd);
    const machineName = this.machineName;
    if (
      display === undefined &&
      title === undefined &&
      folderName === undefined &&
      machineName === undefined
    ) {
      return undefined;
    }
    return {
      // Every summary is already one clamped line (`./detail`).
      ...(display?.summary !== undefined ? { summary: display.summary } : {}),
      ...(display?.detail !== undefined
        ? {
            detail: truncateInboxText(
              display.detail,
              ATTENTION_DISPLAY_DETAIL_MAX_LENGTH
            ),
          }
        : {}),
      ...(title !== undefined
        ? { title: truncateInboxText(title, INBOX_TITLE_MAX_LENGTH) }
        : {}),
      ...(machineName !== undefined
        ? {
            machineName: truncateInboxText(
              machineName,
              INBOX_ORIGIN_LABEL_MAX_LENGTH
            ),
          }
        : {}),
      ...(folderName !== undefined
        ? {
            folderName: truncateInboxText(
              folderName,
              INBOX_ORIGIN_LABEL_MAX_LENGTH
            ),
          }
        : {}),
    };
  }

  /**
   * The orchestrator's title for a session that belongs to a Mission, when
   * the orchestrator is another session this daemon has seen. A Mission V1
   * worker's event names only the mission, so its orchestrator is read off
   * the track the orchestrator's own state opened.
   */
  private async resolveMissionTitle(
    sessionId: string,
    mission: AttentionMissionRef | undefined
  ): Promise<string | undefined> {
    if (mission === undefined) {
      return undefined;
    }
    const orchestratorSessionId =
      mission.orchestratorSessionId ??
      this.missionV1Tracks.get(mission.missionId)?.orchestratorSessionId;
    if (
      orchestratorSessionId === undefined ||
      orchestratorSessionId === sessionId
    ) {
      return undefined;
    }
    return (
      this.sessionTitles.get(orchestratorSessionId) ??
      (await this.lookupSessionIndex(orchestratorSessionId))?.title
    );
  }

  /**
   * The organization a session was created under, from the session's own
   * record first (the transcript claim, which exists from the session's
   * first write, before the index lists it), then its index entry.
   */
  private async resolveSessionOrganization(
    sessionId: string
  ): Promise<string | undefined> {
    const known = this.sessionOrganizations.get(sessionId);
    if (known !== undefined) {
      return known;
    }
    let organizationId: string | undefined;
    if (this.resolveSessionOrganizationId) {
      try {
        organizationId = await this.resolveSessionOrganizationId(sessionId);
      } catch (error) {
        logWarn('[Daemon] Attention session organization lookup failed', {
          sessionId,
          cause: error,
        });
      }
    }
    organizationId ??= (await this.lookupSessionIndex(sessionId))
      ?.organizationId;
    if (organizationId !== undefined) {
      this.sessionOrganizations.set(sessionId, organizationId);
    }
    return organizationId;
  }

  private async lookupSessionIndex(
    sessionId: string
  ): Promise<AttentionSessionIndexEntry | undefined> {
    if (!this.resolveSessionIndexEntry) {
      return undefined;
    }
    try {
      return await this.resolveSessionIndexEntry(sessionId);
    } catch (error) {
      logWarn('[Daemon] Attention session index lookup failed', {
        sessionId,
        cause: error,
      });
      return undefined;
    }
  }

  // ---------------------------------------------------------------------------
  // Reconnect snapshots
  // ---------------------------------------------------------------------------

  private scheduleSnapshot(sessionId: string): void {
    if (this.disposed || this.isRecipientDisabledFor(sessionId)) {
      return;
    }
    const existing = this.snapshotTimers.get(sessionId);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      this.snapshotTimers.delete(sessionId);
      this.enqueue(() => this.sendSnapshot(sessionId));
    }, ATTENTION_SNAPSHOT_DEBOUNCE_MS);
    timer.unref?.();
    this.snapshotTimers.set(sessionId, timer);
  }

  /**
   * Snapshots every session with pending requests, or, given an
   * organization, those filed under it along with any whose organization is
   * not known yet (`sendSnapshot` finds out and skips the ones still paused).
   */
  private snapshotSessionsWithPendingRequests(organizationId?: string): void {
    for (const sessionId of this.pendingRequests.getSessionIdsWithPendingRequests()) {
      const sessionOrganization = this.sessionOrganizations.get(sessionId);
      if (
        organizationId === undefined ||
        sessionOrganization === undefined ||
        sessionOrganization === organizationId
      ) {
        this.scheduleSnapshot(sessionId);
      }
    }
  }

  private isRecipientDisabled(organizationId: string): boolean {
    return (this.recipientDisabledUntil.get(organizationId) ?? 0) > Date.now();
  }

  /** Only sure for a session whose organization has been resolved; `sendSnapshot` re-checks. */
  private isRecipientDisabledFor(sessionId: string): boolean {
    const organizationId = this.sessionOrganizations.get(sessionId);
    return (
      organizationId !== undefined && this.isRecipientDisabled(organizationId)
    );
  }

  private isSnapshotAuthPaused(): boolean {
    return this.snapshotAuthPausedUntil > Date.now();
  }

  /**
   * Pauses for the backend's `retryAfterMs` when it sent one (bounded by
   * `ATTENTION_RECIPIENT_DISABLED_PAUSE_MAX_MS`), else for the built-in
   * window. The backend knows how long its rollout flag tends to stay off;
   * this daemon only knows it was refused.
   */
  private pauseForDisabledRecipient(
    organizationId: string,
    retryAfterMs: number | undefined
  ): void {
    const pauseMs =
      retryAfterMs !== undefined && retryAfterMs > 0
        ? Math.min(retryAfterMs, ATTENTION_RECIPIENT_DISABLED_PAUSE_MAX_MS)
        : ATTENTION_RECIPIENT_DISABLED_PAUSE_MS;
    this.recipientDisabledUntil.set(organizationId, Date.now() + pauseMs);
    for (const [sessionId, timer] of this.snapshotTimers) {
      if (this.sessionOrganizations.get(sessionId) === organizationId) {
        clearTimeout(timer);
        this.snapshotTimers.delete(sessionId);
      }
    }
    this.publisher.pauseOrganization(organizationId, pauseMs);
    // Without this, a recipient enabled mid-pause stays silent past the
    // window until some later transition happens to trigger a snapshot.
    const existing = this.recipientDisabledTimers.get(organizationId);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      this.recipientDisabledTimers.delete(organizationId);
      this.snapshotSessionsWithPendingRequests(organizationId);
    }, pauseMs);
    timer.unref?.();
    this.recipientDisabledTimers.set(organizationId, timer);
  }

  private pauseSnapshots(
    reason:
      | AttentionPublishPauseReason.Unauthorized
      | AttentionPublishPauseReason.Precondition,
    context: { sessionId: string; cause: unknown }
  ): void {
    this.snapshotAuthPausedUntil = Date.now() + ATTENTION_PUBLISH_AUTH_PAUSE_MS;
    logInfo('[Daemon] Attention snapshots paused', {
      reason,
      durationMs: ATTENTION_PUBLISH_AUTH_PAUSE_MS,
      ...context,
    });
  }

  private async sendSnapshot(sessionId: string): Promise<void> {
    if (
      this.disposed ||
      this.isSnapshotAuthPaused() ||
      (await this.isPublishingDisabled())
    ) {
      return;
    }
    if (await this.keepsAttentionOnMachine(sessionId)) {
      return;
    }
    // A session this daemon does not own must never get a `complete` snapshot:
    // it would resolve requests another host is still holding open. An
    // archived one had its requests terminated on archive and must not get
    // them re-opened by a snapshot while it stays archived.
    const state = this.registry.getSessionState(sessionId);
    if (!state || state.archivedAt !== undefined) {
      return;
    }
    // A state alone does not say where the session's requests file: a
    // session still loading has one before its tags are written, and a
    // complete snapshot filed under the session would open every pending
    // ask a second time beside its Mission copy. Placed the way `emit`
    // places an event; when nothing can place it yet, the snapshot the
    // registry's registration notice schedules reconciles it instead.
    const mission = await this.resolveSessionMission(sessionId);
    if (mission === null) {
      logInfo('[Daemon] Skipping attention snapshot for an unplaced session', {
        sessionId,
      });
      return;
    }
    const resolved = await this.resolveOutbox(sessionId);
    if (!resolved) {
      return;
    }
    const { outbox, organizationId } = resolved;
    if (this.isRecipientDisabled(organizationId)) {
      return;
    }

    const summaries = newestFilingPerToolCall(
      this.pendingRequests.getPendingRequestSummariesForSession(sessionId)
    );
    const entries: AttentionPendingRequest[] = [];
    for (const summary of summaries.slice(0, ATTENTION_SNAPSHOT_MAX_PENDING)) {
      const requestKind = requestKindForMethod(summary.method);
      const key = buildInboxDedupeKey({
        sessionId,
        requestKind,
        requestId: summary.requestId,
      });
      const context = this.requestContext(summary, mission);
      const entry: AttentionPendingRequest = {
        requestKind,
        requestId: summary.requestId,
        sourceRevision: outbox.currentRevision(key) ?? 0,
        occurredAt: new Date(summary.createdAt).toISOString(),
        ...context,
        display: await this.withSessionDisplay(
          sessionId,
          requestDisplay(summary),
          context.mission
        ),
      };
      entries.push(entry);
    }
    // A capped snapshot, by count or by bytes, must not claim completeness:
    // the projector resolves every live item absent from a complete snapshot,
    // which would close requests this daemon is still holding open.
    const pending = takeWithinByteBudget(
      entries,
      ATTENTION_INGEST_ARRAY_BUDGET_BYTES
    );
    const complete =
      summaries.length <= ATTENTION_SNAPSHOT_MAX_PENDING &&
      pending.length === entries.length;

    const capturedAt = this.now();
    const request: AttentionSnapshotRequest = {
      schemaVersion: ATTENTION_EVENT_SCHEMA_VERSION,
      snapshotId: randomUUID(),
      hostId: this.hostId,
      snapshotRevision: capturedAt.getTime(),
      capturedAt: capturedAt.toISOString(),
      complete,
      pending,
    };

    const response = await this.postSnapshot(
      sessionId,
      organizationId,
      request
    );
    if (response?.skipped) {
      this.pauseForDisabledRecipient(organizationId, response.retryAfterMs);
    } else if (response !== undefined && complete) {
      // A capped snapshot left prompts out; the next eligible event must
      // bring another until one carries them all.
      this.catchUpPending.delete(sessionId);
    }
  }

  /**
   * Best-effort: one retry on a transient failure, then give up quietly.
   * Consent is asked again right before each attempt's POST: routing can
   * wait on a whoami call, the retry waits out a delay, and the session may
   * have stopped syncing in either.
   */
  private async postSnapshot(
    sessionId: string,
    organizationId: string,
    request: AttentionSnapshotRequest
  ): Promise<AttentionSnapshotResponse | undefined> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const route = await this.resolveTarget(organizationId);
        if (!route) {
          // No host takes this organization right now; the events lane
          // holds its outbox for the same reason, and the next trigger
          // asks again.
          if (!this.loggedUnroutedSnapshot.has(organizationId)) {
            this.loggedUnroutedSnapshot.add(organizationId);
            logInfo(
              '[Daemon] Skipping attention snapshot for an unrouted organization',
              {
                sessionId,
                orgId: organizationId,
              }
            );
          }
          return undefined;
        }
        this.loggedUnroutedSnapshot.delete(organizationId);
        if (await this.keepsAttentionOnMachine(sessionId)) {
          return undefined;
        }
        const raw = await this.apiClient.request<
          AttentionSnapshotResponse,
          AttentionSnapshotRequest
        >(buildAttentionSnapshotPath(sessionId), {
          method: 'POST',
          headers: { [ACTIVE_ORGANIZATION_HEADER]: organizationId },
          body: request,
          target: route.target,
          ...(route.baseUrl !== undefined && { baseUrl: route.baseUrl }),
        });
        const parsed = AttentionSnapshotResponseClientSchema.safeParse(
          raw.data
        );
        return parsed.success ? parsed.data : undefined;
      } catch (error) {
        if (isApiRequestPreconditionFailure(error)) {
          // Nothing was sent (no credentials, no known host), so a retry
          // would fail the same way; pause as for a rejected credential.
          this.pauseSnapshots(AttentionPublishPauseReason.Precondition, {
            sessionId,
            cause: error,
          });
          return undefined;
        }
        const status = getHttpStatus(error);
        const willRetry = attempt === 0 && isRetryableStatus(status);
        logWarn('[Daemon] Attention snapshot failed', {
          sessionId,
          statusCode: status,
          attempt: attempt + 1,
          count: request.pending.length,
          cause: error,
        });
        if (status === 401) {
          // Only a rejected credential pauses; 403 is per-session (the
          // caller does not own that session) and must not stall other
          // sessions' snapshots. Same doctrine as the publisher.
          this.pauseSnapshots(AttentionPublishPauseReason.Unauthorized, {
            sessionId,
            cause: error,
          });
          return undefined;
        }
        if (status === 451) {
          // The host no longer takes this organization; the next trigger
          // asks whoami again rather than reusing the stale route.
          this.forgetTarget(organizationId);
          return undefined;
        }
        if (!willRetry) {
          return undefined;
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, ATTENTION_SNAPSHOT_RETRY_DELAY_MS);
          timer.unref?.();
        });
      }
    }
    return undefined;
  }
}

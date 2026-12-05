import fs from 'fs';

import { DaemonSpecificNotificationType } from '@factory/droid-sdk-core/protocol/daemon';
import {
  AgentTurnCompletionReason,
  DroidWorkingState,
  getHandedBackRequestIds,
  SessionNotificationType,
  TaskInvocationStatus,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  MessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logException, logInfo, logWarn } from '@factory/logging';
import { AgentTurnOutcomeDisputedError } from '@factory/runtime/session-paths';
import { findErrorCause, isDiskFullErrno } from '@factory/utils/errors';
import { withTimeout } from '@factory/utils/function';
import { buildTaskCompletionTurnMessageId } from '@factory/utils/session';
import { sleep } from '@factory/utils/time';

import {
  SubmittedMessageNotSavedError,
  SubmittedMessageRefusedError,
} from '@/core/errors';
import type { TurnCompletion } from '@/exec/types';
import { isFusionContextSession } from '@/models/fusionSidekick';
import {
  getAgentScopedService,
  getAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { DiskAdmissionRefusedError } from '@/runtime/agent/errors';
import { ChildSessionNotificationKind } from '@/services/daemon/enums';
import { SessionTurnHostReleasedError } from '@/services/daemon/errors';
import {
  classifyChildSessionNotification,
  isChildProgressNotification,
} from '@/services/daemon/processExitNotifications';
import {
  deliverSessionTurn,
  isSessionTurnQueued,
} from '@/services/daemon/sessionTurnDelivery';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { DelegationCore } from '@/services/delegation/DelegationCore';
import { emitSubagentStopHook } from '@/services/hook-utils';
import { getSessionService } from '@/services/SessionService';
import { readAgentTurnOutcomeTurnIdsFromTranscript } from '@/services/sessionTranscriptEvents';
import {
  buildBackgroundTaskCompletionPrompt,
  describeAgentTurnCompletionReason,
  isTaskCompletionEligibleFromAdmission,
  resolveTaskCompletionReason,
} from '@/services/task-invocations/completion';
import { TASK_INVOCATION_PROCESS_LEASE_MS } from '@/services/task-invocations/constants';
import { getTaskInvocationOutcomeService } from '@/services/task-invocations/TaskInvocationOutcomeService';
import {
  announceTaskChildSettled,
  clearTaskInvocationDaemonReaped,
  getBackgroundTaskCompletionCandidatesForParent,
  getNewestTaskInvocationsByChildTurn,
  getTaskInvocationById,
  getTaskInvocationByChildSessionId,
  getTaskInvocationForChildTurn,
  getTaskInvocationStandingEnding,
  isResumableTaskInvocationStatus,
  markTaskInvocationDaemonReaped,
  markTaskInvocationProcessObserved,
  claimTaskInvocationSubagentStopHook,
  endTaskInvocation,
} from '@/services/task-invocations/taskInvocationStore';
import type {
  BackgroundChildActivity,
  BackgroundChildLiveness,
  RecoveredTaskInvocationOutcome,
  TaskInvocationState,
  TaskProducer,
} from '@/services/task-invocations/types';
import { isSameStoppedScriptCalls } from '@/utils/agentTurnCompletion';
import { SHUTDOWN_HOOK_PRIORITY } from '@/utils/constants';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';

import type { DaemonSessionNotificationParams } from '@factory/droid-sdk-core/protocol/daemon';
import type { ClientRequestAttribution } from '@factory/droid-sdk-core/protocol/shared';

type SessionNotification = DaemonSessionNotificationParams['notification'];
type Timer = ReturnType<typeof setTimeout>;

interface InvocationDeliveryState {
  producer?: TaskProducer;
  /**
   * The parent session owed this invocation's completion turn. Undefined
   * while delivery is not eligible: a Script-owned invocation its Script has
   * not handed off.
   */
  completionOwedTo?: string;
  terminal: boolean;
  recovering: boolean;
  reaped: boolean;
  inFlight: boolean;
  failedRecoveryAttempts: number;
  failedInjectionBatches: number;
  /**
   * Attempts in a row whose turn the parent refused in a way a resend meets
   * again: a different row stored under the id, a session the active
   * organization cannot write, or a disputed receipt for the turn.
   */
  consecutiveRefusals: number;
  maxBackoffLogged: boolean;
  subagentStopHookHandled: boolean;
  /** The status the parent's clients were last told the child settled with. */
  announcedStatus?: TaskInvocationStatus;
  recoveryRetryTimer?: Timer;
  injectionTimer?: Timer;
  processLeaseTimer?: Timer;
}

interface StartingTurn {
  /** The id the child files the prompt's turn under. */
  messageId: string;
  /** The id of the request that sent the prompt, which the child's answer to it echoes. */
  requestId: string;
}

interface ChildActivityState {
  parentSessionId: string;
  /** Undefined until the child first reports one: a fresh launch is running. */
  workingState: DroidWorkingState | undefined;
  /**
   * The launch prompt while the child has not answered it. A prompt sent to
   * a child still finishing an earlier turn starts after that turn's idle,
   * so the child counts as working through that idle. Cleared when the child
   * records a message under the prompt's request or with its message id,
   * ends a turn with its message id, discards it from its queue, exits, or
   * is reaped.
   */
  startingTurn: StartingTurn | undefined;
  /**
   * The requests of the prompts the child has answered, or lost to an exit.
   * A caller tracking the invocation again with one of them (renewing the
   * process lease once the prompt was accepted) is not sending it again.
   */
  answeredPromptRequestIds: Set<string>;
  /**
   * The daemon announced the child process's exit, and the error that is
   * its outcome follows. Owed meanwhile, so the parent does not read the
   * child as settled through an Idle reported in between. Ends with that
   * error (or any terminal event), with a reap, with work a respawned
   * process reports, or with the grace the timer below gives the error.
   */
  outcomeAnnounced: boolean;
  /** Reads the durable outcome once the error announced has had time to arrive. */
  outcomeAnnouncementTimer?: Timer;
  /** Notifications recorded so far; a read started before the latest is older. */
  notificationCount: number;
  /** When this process last received any notification from the child. */
  lastNotificationAtMs: number;
}

interface AwaitedChildActivityState extends ChildActivityState {
  unsubscribe: () => void;
}

/** A child record as it stood when a live-state read started. */
interface ChildReadMark {
  child: ChildActivityState;
  notificationCount: number;
}

/** The child answered its starting prompt, or lost it: it is not starting. */
function settleStartingTurn(child: ChildActivityState): void {
  if (child.startingTurn !== undefined) {
    child.answeredPromptRequestIds.add(child.startingTurn.requestId);
    child.startingTurn = undefined;
  }
}

function clearChildTimers(child: ChildActivityState): void {
  if (child.outcomeAnnouncementTimer) {
    clearTimeout(child.outcomeAnnouncementTimer);
    child.outcomeAnnouncementTimer = undefined;
  }
}

function recordChildNotification(
  child: ChildActivityState,
  notification: SessionNotification
): void {
  if (isChildProgressNotification(notification)) {
    child.lastNotificationAtMs = Date.now();
  }
  if (
    child.startingTurn !== undefined &&
    ((notification.type === SessionNotificationType.CREATE_MESSAGE &&
      (notification.message.id === child.startingTurn.messageId ||
        notification.requestId === child.startingTurn.requestId)) ||
      (notification.type === SessionNotificationType.AGENT_TURN_COMPLETED &&
        notification.turnId === child.startingTurn.messageId) ||
      ((notification.type ===
        SessionNotificationType.QUEUED_MESSAGES_DISCARDED ||
        notification.type ===
          SessionNotificationType.QUEUED_MESSAGE_HANDED_BACK) &&
        getHandedBackRequestIds(notification).includes(
          child.startingTurn.requestId
        )))
  ) {
    settleStartingTurn(child);
    child.notificationCount += 1;
  }
  if (
    notification.type === SessionNotificationType.DROID_WORKING_STATE_CHANGED
  ) {
    child.workingState = notification.newState;
    if (notification.newState !== DroidWorkingState.Idle) {
      // The process reports work again (a respawn): the exit announced was
      // not its end. An Idle is not that; the daemon's bookkeeping of the
      // exited process may report one before the error does.
      child.outcomeAnnounced = false;
    }
    child.notificationCount += 1;
    return;
  }
  const classification = classifyChildSessionNotification(notification);
  if (
    classification.kind === ChildSessionNotificationKind.Terminal ||
    classification.kind === ChildSessionNotificationKind.DaemonReap
  ) {
    child.outcomeAnnounced = false;
  }
  if (
    notification.type ===
      DaemonSpecificNotificationType.SESSION_PROCESS_EXITED ||
    classification.kind === ChildSessionNotificationKind.DaemonReap ||
    (classification.kind === ChildSessionNotificationKind.Terminal &&
      classification.processExit)
  ) {
    // The child process is gone (or being reaped) until it reports work
    // again, and a prompt it had not started yet went with it.
    child.workingState = DroidWorkingState.Idle;
    settleStartingTurn(child);
    child.notificationCount += 1;
  }
}

/** Delay before reading the child's final output so its last update flushes. */
const FINAL_OUTPUT_READ_DELAY_MS = 500;
/**
 * How long the error the daemon forwards behind an announced process exit
 * has to arrive before the child's durable outcome is read instead, so an
 * exit nothing follows (a child the daemon terminated for ignoring an
 * interrupt) settles.
 */
const OUTCOME_ANNOUNCEMENT_GRACE_MS = 5_000;
const FINAL_OUTPUT_READ_ATTEMPTS = 3;
const INJECTION_MAX_ATTEMPTS = 3;
const INJECTION_RETRY_DELAY_MS = 2_000;
const INJECTION_RECONCILIATION_DELAY_MS = 2_000;
const INJECTION_RECONCILIATION_MAX_DELAY_MS = 30_000;
/**
 * How long an exiting process waits for the Task completions it is
 * delivering to be sent to the daemon.
 */
const EXIT_HANDOFF_TIMEOUT_MS = 5_000;

/**
 * Deliveries whose current attempt has not sent its turn to the daemon yet.
 * An exiting worker waits on them before its daemon client closes: the
 * daemon forwards the turn to the session's current worker, which is the
 * exiting one and never answers, so being sent is all the exit can wait for.
 * The daemon redelivers the turn to the session's next worker.
 */
function createExitHandoffs(): {
  owe: (delivery: object) => void;
  settle: (delivery: object) => void;
} {
  const pending = new Set<object>();
  let changed = Promise.withResolvers<void>();
  let hookRegistered = false;

  async function drain(): Promise<void> {
    const sent = (async () => {
      while (pending.size > 0) await changed.promise;
    })();
    try {
      await withTimeout(sent, EXIT_HANDOFF_TIMEOUT_MS);
    } catch {
      logWarn(
        '[Agent] Exit stopped waiting to hand Task completions to the daemon',
        { count: pending.size }
      );
    }
  }

  return {
    owe(delivery: object): void {
      pending.add(delivery);
      if (hookRegistered) return;
      hookRegistered = true;
      getShutdownCoordinator().registerHook(
        'background-task-completion-handoff',
        drain,
        {
          priority: SHUTDOWN_HOOK_PRIORITY.TaskCompletionHandoff,
          timeoutMs: EXIT_HANDOFF_TIMEOUT_MS,
        }
      );
    },
    settle(delivery: object): void {
      if (!pending.delete(delivery)) return;
      changed.resolve();
      changed = Promise.withResolvers();
    },
  };
}

const exitHandoffs = createExitHandoffs();

function getReconciliationDelay(failedAttempts: number): number {
  return Math.min(
    INJECTION_RECONCILIATION_DELAY_MS * 2 ** (failedAttempts - 1),
    INJECTION_RECONCILIATION_MAX_DELAY_MS
  );
}

/**
 * Whether the parent's transcript disputes the turn's receipt. Every delivery
 * first looks that receipt up, and the transcript is append-only, so every
 * later lookup reads the same dispute.
 */
function isDisputedReceipt(error: unknown): boolean {
  return Boolean(
    findErrorCause(
      error,
      (cause) => cause instanceof AgentTurnOutcomeDisputedError
    )
  );
}

/**
 * Whether the parent refused the turn in a way a resend meets again, a
 * disputed receipt included. A full disk can clear, whether disk admission
 * refused the write or the filesystem did once the transcript's wait for space
 * ran out.
 */
function isLastingRefusal(error: unknown): boolean {
  if (isDisputedReceipt(error)) return true;
  if (!(error instanceof SubmittedMessageRefusedError)) return false;
  if (error.cause instanceof DiskAdmissionRefusedError) return false;
  return !(
    error instanceof SubmittedMessageNotSavedError &&
    findErrorCause(error.refusal, isDiskFullErrno)
  );
}

/**
 * Failed outcome recoveries after which an unresolved recovery stops counting
 * as an owed completion: about two minutes of the schedule above. Recovery
 * keeps retrying past it, so a machine that comes back still delivers, but a
 * machine that is gone cannot hold an automation run open until its watchdog.
 */
const RECOVERY_OWED_MAX_FAILED_ATTEMPTS = 8;

function classifyTurnMatch(
  notification: SessionNotification,
  invocation: TaskInvocationState | undefined
): 'exact' | 'different' | 'unknown' {
  if (
    notification.type !== SessionNotificationType.AGENT_TURN_COMPLETED ||
    notification.turnId === undefined ||
    invocation?.promptMessageId === undefined
  ) {
    return 'unknown';
  }
  return notification.turnId === invocation.promptMessageId
    ? 'exact'
    : 'different';
}

/**
 * What a flight saw the child's own completion of the turn say: the prompt it
 * answered, and the Script calls its close stopped, absent when it named none.
 */
type ObservedTurnEnd = {
  promptMessageId?: string;
  stoppedScriptCalls?: string[];
};

/** What a child's terminal signal hands the flight that tells its parent. */
type InjectionFlight = {
  parentSessionId: string;
  childSessionId: string;
  taskInvocationId: string;
  reason: AgentTurnCompletionReason | undefined;
  /**
   * Absent when the flight saw no completion: a recovery, a reconcile, or a
   * process exit nothing explained.
   */
  observed?: ObservedTurnEnd;
};

/**
 * The ending a flight writes and tells for one its row stands on. The row
 * decides the reason pair. The Script calls are those the flight saw the
 * turn's completion name: the row's are those of whichever turn holds it by
 * now. A flight that saw no completion has only the row's.
 */
function endingOfFlight(
  standing: TurnCompletion,
  observed: ObservedTurnEnd | undefined
): TurnCompletion {
  return observed
    ? {
        reason: standing.reason,
        stopReason: standing.stopReason,
        stoppedScriptCalls: observed.stoppedScriptCalls,
      }
    : standing;
}

/**
 * Client surface the injector drives. Implemented by the process's
 * TuiDaemonAdapter; narrowed so tests can substitute a fake.
 */
interface CompletionInjectionClient {
  subscribeToSessionNotifications(
    sessionId: string,
    handler: (notification: SessionNotification) => void | Promise<void>
  ): () => void;
}

interface BackgroundTaskCompletionInjectorDeps {
  getClient: () => CompletionInjectionClient;
  recoverOutcome: (
    invocation: TaskInvocationState,
    options?: {
      readFinalOutput?: boolean;
      reportTurn?: { childSessionId: string; promptMessageId: string };
    }
  ) => Promise<RecoveredTaskInvocationOutcome>;
  getInvocationByChildSessionId: (
    childSessionId: string
  ) => TaskInvocationState | undefined;
  getInvocationById: (
    taskInvocationId: string
  ) => TaskInvocationState | undefined;
  end: typeof endTaskInvocation;
  getStandingEnding: typeof getTaskInvocationStandingEnding;
  markReaped: (taskInvocationId: string) => Promise<void>;
  markProcessObserved: (taskInvocationId: string) => Promise<void>;
  clearReaped: (taskInvocationId: string) => Promise<void>;
  applyChildTokenUsage: (
    childSessionId: string,
    parentSessionId: string
  ) => void;
  claimSubagentStopHook: (taskInvocationId: string) => Promise<boolean>;
  deliverToParent: (params: {
    requestAttribution: ClientRequestAttribution | undefined;
    parentSessionId: string;
    messageId: string;
    text: string;
    /** Consulted immediately before the turn is handed to the parent's host. */
    admit: () => boolean;
    /**
     * Called as the turn is sent to a daemon, before it answers; never for a
     * host in this process.
     */
    onDispatched?: () => void;
  }) => Promise<void>;
  /** Whether the parent's host has queued a turn in delivery to it. */
  isParentTurnQueued: typeof isSessionTurnQueued;
  getDeliveredTaskInvocationIds: (
    parentSessionId: string,
    taskInvocationIds: string[]
  ) => Promise<ReadonlySet<string>>;
  /** A parent's child activity may have changed. */
  onChildActivityChanged: (parentSessionId: string) => void;
  /** Lets the parent read its children's activity; returns the unregister. */
  registerChildActivitySource: (
    source: (parentSessionId: string) => BackgroundChildActivity
  ) => () => void;
  /** Working state of each session live on the local daemon. */
  readLocalOpenedSessionWorkingStates: () => Promise<
    ReadonlyMap<string, DroidWorkingState | undefined>
  >;
  /** Whether Fusion behavior applies to the parent session. */
  isParentInFusionContext: (parentSessionId: string) => boolean;
}

/**
 * Durable parent-delivery receipts for an exact set of invocations, read in
 * one bounded pass per transcript.
 *
 * `sessionPaths` is the caller's own answer to "which parent transcripts
 * could hold these receipts": a loaded parent resolves one through its
 * session, while a caller working straight off the ledger uses the transcript
 * paths the invocation rows recorded. When none of the named transcripts
 * exists this resolves to `undefined` rather than an empty set, so a caller
 * can tell "no evidence at all" apart from "searched and found nothing". The
 * transcript reader treats a missing file as empty, which would otherwise
 * make a deleted or moved transcript look like proof of an undelivered result.
 */
export async function readDeliveredTaskInvocationIds(params: {
  sessionPaths: readonly string[];
  taskInvocationIds: readonly string[];
}): Promise<ReadonlySet<string> | undefined> {
  const sessionPaths = params.sessionPaths.filter((sessionPath) =>
    fs.existsSync(sessionPath)
  );
  if (sessionPaths.length === 0) {
    return undefined;
  }
  const invocationIdByTurnId = new Map(
    params.taskInvocationIds.map((taskInvocationId) => [
      buildTaskCompletionTurnMessageId(taskInvocationId),
      taskInvocationId,
    ])
  );
  const turnIds = new Set(invocationIdByTurnId.keys());
  const delivered = new Set<string>();
  for (const sessionPath of sessionPaths) {
    const deliveredTurnIds = await readAgentTurnOutcomeTurnIdsFromTranscript({
      sessionPath,
      turnIds,
    });
    for (const turnId of deliveredTurnIds) {
      const taskInvocationId = invocationIdByTurnId.get(turnId);
      if (taskInvocationId !== undefined) {
        delivered.add(taskInvocationId);
      }
    }
  }
  return delivered;
}

function isSameEnding(a: TurnCompletion, b: TurnCompletion): boolean {
  return (
    a.reason === b.reason &&
    a.stopReason === b.stopReason &&
    isSameStoppedScriptCalls(a.stoppedScriptCalls, b.stoppedScriptCalls)
  );
}

function buildDefaultDeps(): BackgroundTaskCompletionInjectorDeps {
  return {
    getClient: () => new DelegationCore(),
    recoverOutcome: (invocation, options) =>
      getTaskInvocationOutcomeService().recover({
        invocation,
        ...options,
        // Observation persists execution terminality; parent delivery has its
        // own stable turn outcome and must not rewrite it during this read.
        reconcile: false,
      }),
    getInvocationByChildSessionId: getTaskInvocationByChildSessionId,
    getInvocationById: getTaskInvocationById,
    end: endTaskInvocation,
    getStandingEnding: getTaskInvocationStandingEnding,
    markReaped: markTaskInvocationDaemonReaped,
    markProcessObserved: markTaskInvocationProcessObserved,
    clearReaped: clearTaskInvocationDaemonReaped,
    applyChildTokenUsage: (childSessionId, parentSessionId) =>
      getSessionService().applyChildInclusiveTokenUsageFromSession(
        childSessionId,
        parentSessionId
      ),
    claimSubagentStopHook: claimTaskInvocationSubagentStopHook,
    deliverToParent: async ({
      parentSessionId,
      messageId,
      text,
      requestAttribution,
      admit,
      onDispatched,
    }) => {
      await deliverSessionTurn({
        client: getTuiDaemonAdapter(),
        sessionId: parentSessionId,
        requestAttribution,
        messageId,
        text,
        role: MessageRole.System,
        visibility: MessageVisibility.LLMOnly,
        survivesProcess: true,
        admit,
        onDispatched,
      });
    },
    isParentTurnQueued: isSessionTurnQueued,
    getDeliveredTaskInvocationIds: async (
      parentSessionId,
      taskInvocationIds
    ) => {
      const sessionPath =
        getSessionService().getSessionTranscriptPath(parentSessionId);
      return (
        (await readDeliveredTaskInvocationIds({
          sessionPaths: sessionPath ? [sessionPath] : [],
          taskInvocationIds,
        })) ?? new Set()
      );
    },
    onChildActivityChanged: (parentSessionId) =>
      getSessionService().syncBackgroundChildActivity(parentSessionId),
    registerChildActivitySource: (source) =>
      getSessionService().registerBackgroundChildActivitySource(source),
    readLocalOpenedSessionWorkingStates: async () =>
      new Map(
        (await getTuiDaemonAdapter().listOpenedSessions()).map((session) => [
          session.sessionId,
          session.workingState,
        ])
      ),
    // The injector is scoped to the parent's agent, like the deps above.
    isParentInFusionContext: () => isFusionContextSession(getSessionService()),
  };
}

/**
 * Whether a terminal background invocation has no parent delivery left to
 * make: the parent already recorded its completion turn, or the invocation
 * was abandoned by a Script that never published the handoff and whose
 * terminal hook has already been claimed. A still-running invocation is never
 * settled by this: it has not produced a completion to deliver yet.
 */
export function isTerminalTaskDeliverySettled(params: {
  invocation: TaskInvocationState;
  deliveredInvocationIds: ReadonlySet<string>;
  deliveryEligibleInvocationIds: ReadonlySet<string>;
}): boolean {
  const { invocation } = params;
  return (
    invocation.completionReason !== undefined &&
    (params.deliveredInvocationIds.has(invocation.taskInvocationId) ||
      (!isTaskCompletionEligibleFromAdmission(invocation) &&
        !params.deliveryEligibleInvocationIds.has(
          invocation.taskInvocationId
        ) &&
        invocation.subagentStopHookClaimedAt !== undefined))
  );
}

/**
 * Per-process completion injection for background Task subagents.
 *
 * The process that runs the parent session's agent loop launches its
 * background children through task-cli, which registers each child here. The
 * injector watches the child's session notifications and, once the child
 * reaches a terminal state, injects an LLM-only completion message into the
 * parent session. Normally the launching process keeps that parent loaded for
 * the child's lifetime, so injection only appends to the live session. If the
 * parent process was offline when the child finished, parent-load recovery
 * reads the exact durable child outcome before scheduling the same delivery.
 *
 * Child execution terminality is persisted as soon as it is known. Parent
 * delivery remains a separate obligation proved by the stable completion-turn
 * outcome. New background invocations owe delivery from admission; legacy
 * Script-owned invocations retain their publication-based eligibility.
 */
export class BackgroundTaskCompletionInjector {
  private disposed = false;

  private readonly deps: BackgroundTaskCompletionInjectorDeps;

  private readonly unsubscribeByChild = new Map<string, () => void>();

  private readonly turnKeyByChild = new Map<string, string>();

  private readonly invocationIdByChild = new Map<string, string>();

  private readonly deliveryStateByInvocation = new Map<
    string,
    InvocationDeliveryState
  >();

  private readonly childActivityByChild = new Map<string, ChildActivityState>();

  /**
   * Script runs that called Task and whose own result their parent is still
   * owed as a turn, by parent session id.
   */
  private readonly owedScriptRunsByParent = new Map<string, Set<string>>();

  private readonly awaitedChildActivityByChild = new Map<
    string,
    AwaitedChildActivityState
  >();

  private unregisterChildActivitySource?: () => void;

  /** This injector's deliveries an exit may wait on; see {@link exitHandoffs}. */
  private readonly exitDeliveries = new Set<object>();

  constructor(deps: BackgroundTaskCompletionInjectorDeps = buildDefaultDeps()) {
    this.deps = deps;
  }

  private getDeliveryState(taskInvocationId: string): InvocationDeliveryState {
    const existing = this.deliveryStateByInvocation.get(taskInvocationId);
    if (existing) {
      return existing;
    }
    const created: InvocationDeliveryState = {
      terminal: false,
      recovering: false,
      reaped: false,
      inFlight: false,
      failedRecoveryAttempts: 0,
      failedInjectionBatches: 0,
      consecutiveRefusals: 0,
      maxBackoffLogged: false,
      subagentStopHookHandled: false,
    };
    this.deliveryStateByInvocation.set(taskInvocationId, created);
    return created;
  }

  private clearDeliveryState(taskInvocationId: string): void {
    const state = this.deliveryStateByInvocation.get(taskInvocationId);
    if (!state) {
      return;
    }
    if (state.recoveryRetryTimer) {
      clearTimeout(state.recoveryRetryTimer);
    }
    if (state.injectionTimer) {
      clearTimeout(state.injectionTimer);
    }
    this.stopProcessLeaseRenewal(state);
    this.deliveryStateByInvocation.delete(taskInvocationId);
  }

  /**
   * Record that this invocation's child reached a terminal outcome, telling
   * the parent's clients the first time.
   */
  private markTerminal({
    state,
    taskInvocationId,
    completionReason,
  }: {
    state: InvocationDeliveryState;
    taskInvocationId: string;
    completionReason: AgentTurnCompletionReason;
  }): void {
    this.stopProcessLeaseRenewal(state);
    if (state.terminal) {
      return;
    }
    state.terminal = true;
    state.announcedStatus = announceTaskChildSettled({
      invocation: this.deps.getInvocationById(taskInvocationId),
      completionReason,
    });
  }

  /**
   * The first terminal reason seen (an exit, say) can differ from the outcome
   * final-output recovery reconciles the ledger to, so correct the parent's
   * clients when the reconciled status is not the one they were told.
   */
  private announceReconciledStatus({
    state,
    taskInvocationId,
  }: {
    state: InvocationDeliveryState;
    taskInvocationId: string;
  }): void {
    const invocation = this.deps.getInvocationById(taskInvocationId);
    if (invocation?.status === state.announcedStatus) {
      return;
    }
    state.announcedStatus =
      announceTaskChildSettled({ invocation }) ?? state.announcedStatus;
  }

  private stopProcessLeaseRenewal(state: InvocationDeliveryState): void {
    if (!state.processLeaseTimer) {
      return;
    }
    clearInterval(state.processLeaseTimer);
    state.processLeaseTimer = undefined;
  }

  private startProcessLeaseRenewal({
    state,
    childSessionId,
    taskInvocationId,
  }: {
    state: InvocationDeliveryState;
    childSessionId: string;
    taskInvocationId: string;
  }): void {
    if (state.processLeaseTimer) {
      return;
    }
    const timer = setInterval(() => {
      void this.deps.markProcessObserved(taskInvocationId).catch((error) => {
        logWarn('[Agent] Failed to renew background child process lease', {
          sessionId: childSessionId,
          cause: error,
        });
      });
    }, TASK_INVOCATION_PROCESS_LEASE_MS / 2);
    timer.unref?.();
    state.processLeaseTimer = timer;
  }

  /**
   * Forget an idle delivery state, only while the map still holds that very
   * state: a flight that was replaced must not prune its successor.
   */
  private pruneDeliveryState(
    taskInvocationId: string,
    state: InvocationDeliveryState
  ): void {
    if (
      this.deliveryStateByInvocation.get(taskInvocationId) === state &&
      !state.terminal &&
      state.completionOwedTo === undefined &&
      !state.recovering &&
      !state.reaped &&
      !state.inFlight &&
      !state.recoveryRetryTimer &&
      !state.injectionTimer &&
      !state.processLeaseTimer &&
      state.failedRecoveryAttempts === 0 &&
      state.failedInjectionBatches === 0
    ) {
      this.deliveryStateByInvocation.delete(taskInvocationId);
    }
  }

  /**
   * A flight acts only on the delivery state it started with. Once the map
   * holds a different state (the child was untracked, or re-tracked by a new
   * owner) or the injector is disposed, the flight retires without delivering
   * or cleaning up.
   */
  private ownsDelivery(
    taskInvocationId: string,
    state: InvocationDeliveryState
  ): boolean {
    return (
      !this.disposed &&
      this.deliveryStateByInvocation.get(taskInvocationId) === state
    );
  }

  /**
   * What a parent's direct Task children are doing now. A background child
   * counts only while subscribed, non-terminal, and last reporting work, since
   * a ledger row alone does not prove it is alive; an awaited child counts
   * while its call awaits it, whatever it reports meanwhile, since the call
   * owns its result and releases it once that result is handed back. A
   * completion is owed per invocation, not per child: a child's record
   * follows only the generation tracked on it last, while an earlier
   * generation's delivery can still be on its way.
   */
  getChildActivity(parentSessionId: string): BackgroundChildActivity {
    let running = false;
    let waitingForPermission = false;
    let completionOwed = false;
    let completionQueued = false;
    const scriptOwed =
      (this.owedScriptRunsByParent.get(parentSessionId)?.size ?? 0) > 0;
    const countChild = (child: ChildActivityState): void => {
      // A permission wait is a human's to end, so it is not the child's own
      // work; a pending start or an awaited result still is, through Idle.
      running ||=
        child.workingState !== DroidWorkingState.WaitingForToolConfirmation;
      waitingForPermission ||=
        child.workingState === DroidWorkingState.WaitingForToolConfirmation;
    };
    for (const [childSessionId, child] of this.childActivityByChild) {
      if (child.parentSessionId !== parentSessionId) {
        continue;
      }
      if (this.isBackgroundChildWorking(childSessionId, child)) {
        countChild(child);
      } else if (this.isAnnouncedOutcomeOwed(childSessionId, child)) {
        completionOwed = true;
      }
    }
    for (const child of this.awaitedChildActivityByChild.values()) {
      if (child.parentSessionId === parentSessionId) {
        countChild(child);
      }
    }
    for (const [taskInvocationId, state] of this.deliveryStateByInvocation) {
      if (
        state.completionOwedTo === parentSessionId &&
        this.isDeliveryOwed(state)
      ) {
        if (this.isCompletionTurnQueued(taskInvocationId, state)) {
          completionQueued = true;
        } else {
          completionOwed = true;
        }
      }
    }
    return {
      running,
      waitingForPermission,
      completionOwed,
      completionQueued,
      scriptOwed,
    };
  }

  /**
   * Whether the daemon announced a tracked child's exit and the error that
   * reports it is still on its way: owed to the parent before any terminal
   * event makes the invocation's delivery owed.
   */
  private isAnnouncedOutcomeOwed(
    childSessionId: string,
    child: ChildActivityState
  ): boolean {
    const taskInvocationId = this.invocationIdByChild.get(childSessionId);
    if (!child.outcomeAnnounced || taskInvocationId === undefined) {
      return false;
    }
    const state = this.deliveryStateByInvocation.get(taskInvocationId);
    return Boolean(
      state?.completionOwedTo !== undefined && !state.terminal && !state.reaped
    );
  }

  /**
   * Whether an invocation's completion is still owed to its parent as a
   * turn: a terminal event was observed, or recovery is still establishing
   * whether one was missed (within its failure budget), and the completion
   * turn has not finished. The state lasts until that turn is durable
   * (`deliverSessionTurn` waits for it), so this covers the gap between the
   * child's terminal event and the end of its completion turn.
   */
  private isDeliveryOwed(state: InvocationDeliveryState): boolean {
    return Boolean(
      state.completionOwedTo !== undefined &&
      (state.terminal ||
        state.inFlight ||
        state.injectionTimer ||
        ((state.recovering || state.recoveryRetryTimer) &&
          state.failedRecoveryAttempts < RECOVERY_OWED_MAX_FAILED_ATTEMPTS))
    );
  }

  /**
   * Whether the parent's host has queued the completion turn of a delivery,
   * as the delivery registry records it, whichever flight started it.
   */
  private isCompletionTurnQueued(
    taskInvocationId: string,
    state: InvocationDeliveryState
  ): boolean {
    return (
      state.completionOwedTo !== undefined &&
      this.deps.isParentTurnQueued({
        sessionId: state.completionOwedTo,
        messageId: buildTaskCompletionTurnMessageId(taskInvocationId),
      })
    );
  }

  private isBackgroundChildWorking(
    childSessionId: string,
    child: ChildActivityState
  ): boolean {
    const taskInvocationId = this.invocationIdByChild.get(childSessionId);
    if (taskInvocationId === undefined) {
      return false;
    }
    return (
      !this.deliveryStateByInvocation.get(taskInvocationId)?.terminal &&
      (child.workingState !== DroidWorkingState.Idle ||
        child.startingTurn !== undefined)
    );
  }

  /**
   * One tracked background child's liveness, by the same rule the parent's
   * activity rollup uses. Undefined when this process does not track the
   * invocation's child.
   */
  getBackgroundChildLiveness(
    {
      childSessionId,
      taskInvocationId,
    }: {
      childSessionId: string;
      taskInvocationId: string;
    },
    { countAwaitedResume }: { countAwaitedResume: boolean }
  ): BackgroundChildLiveness | undefined {
    // A resume drives the same child through an awaited call, whose progress
    // the background record (often its terminal earlier generation) never sees.
    const awaited = countAwaitedResume
      ? this.awaitedChildActivityByChild.get(childSessionId)
      : undefined;
    if (awaited && awaited.workingState !== DroidWorkingState.Idle) {
      return {
        working: true,
        lastNotificationAtMs: awaited.lastNotificationAtMs,
      };
    }
    const child = this.childActivityByChild.get(childSessionId);
    if (
      !child ||
      this.invocationIdByChild.get(childSessionId) !== taskInvocationId
    ) {
      return undefined;
    }
    return {
      working: this.isBackgroundChildWorking(childSessionId, child),
      lastNotificationAtMs: child.lastNotificationAtMs,
    };
  }

  private signalChildActivity(parentSessionId: string): void {
    if (this.disposed) return;
    try {
      // Until a child is tracked there is no activity for the parent to read.
      this.unregisterChildActivitySource ??=
        this.deps.registerChildActivitySource((sessionId) =>
          this.getChildActivity(sessionId)
        );
      this.deps.onChildActivityChanged(parentSessionId);
    } catch (error) {
      logWarn('[Agent] Failed to report background child activity', {
        sessionId: parentSessionId,
        cause: error,
      });
    }
  }

  /**
   * Counts an awaited Task child in its parent's activity until the returned
   * release runs, so a parent whose turn ended while a background Script
   * awaits the child still reads as working; a launch still initializing is
   * counted the same way until its own tracking takes over. The awaiting
   * call owns the child's result: nothing is delivered, persisted, or
   * recovered here, and
   * the child's own Idle or exit does not settle it, since the call still has
   * to read the outcome, close the child, run `SubagentStop`, and hand the
   * result back; the caller releases the child at that handoff.
   * `workingState` is the child's state when the caller loaded it, so a
   * re-attached child already parked on a permission prompt reads as waiting.
   */
  trackAwaitedChild({
    parentSessionId,
    childSessionId,
    workingState,
  }: {
    parentSessionId: string;
    childSessionId: string;
    workingState?: DroidWorkingState;
  }): () => void {
    if (this.disposed) return () => undefined;
    const child: AwaitedChildActivityState = {
      parentSessionId,
      workingState,
      startingTurn: undefined,
      answeredPromptRequestIds: new Set(),
      outcomeAnnounced: false,
      notificationCount: 0,
      lastNotificationAtMs: Date.now(),
      unsubscribe: () => undefined,
    };
    this.awaitedChildActivityByChild.get(childSessionId)?.unsubscribe();
    this.awaitedChildActivityByChild.set(childSessionId, child);
    child.unsubscribe = this.deps
      .getClient()
      .subscribeToSessionNotifications(childSessionId, (notification) => {
        if (this.awaitedChildActivityByChild.get(childSessionId) !== child) {
          return;
        }
        recordChildNotification(child, notification);
        this.signalChildActivity(parentSessionId);
      });
    this.signalChildActivity(parentSessionId);
    return () => {
      if (this.awaitedChildActivityByChild.get(childSessionId) !== child) {
        return;
      }
      child.unsubscribe();
      this.awaitedChildActivityByChild.delete(childSessionId);
      this.signalChildActivity(parentSessionId);
    };
  }

  /**
   * Counts a Script run that called Task as its parent's work until
   * {@link releaseScriptRun}: an awaited child's result reaches the program
   * before the program's own result reaches the parent as a turn, and a
   * parent idle meanwhile must keep reading as working through that handoff.
   * Idempotent per run.
   */
  trackScriptRun({
    parentSessionId,
    runId,
  }: {
    parentSessionId: string;
    runId: string;
  }): void {
    if (this.disposed) return;
    const runs =
      this.owedScriptRunsByParent.get(parentSessionId) ?? new Set<string>();
    if (runs.has(runId)) return;
    runs.add(runId);
    this.owedScriptRunsByParent.set(parentSessionId, runs);
    this.signalChildActivity(parentSessionId);
  }

  /** The Script run's result reached its parent, or the run is gone. */
  releaseScriptRun({
    parentSessionId,
    runId,
  }: {
    parentSessionId: string;
    runId: string;
  }): void {
    const runs = this.owedScriptRunsByParent.get(parentSessionId);
    if (!runs?.delete(runId)) return;
    if (runs.size === 0) this.owedScriptRunsByParent.delete(parentSessionId);
    this.signalChildActivity(parentSessionId);
  }

  /** Whether an awaited Task child of the parent last reported work. */
  hasWorkingAwaitedChild(parentSessionId: string): boolean {
    for (const child of this.awaitedChildActivityByChild.values()) {
      if (
        child.parentSessionId === parentSessionId &&
        child.workingState !== DroidWorkingState.Idle
      ) {
        return true;
      }
    }
    return false;
  }

  /** Whether this process has observed a terminal event not yet delivered. */
  isTerminalDeliveryPending(taskInvocationId: string): boolean {
    const state = this.deliveryStateByInvocation.get(taskInvocationId);
    return Boolean(
      state?.terminal || state?.recovering || state?.recoveryRetryTimer
    );
  }

  /**
   * Whether any of the parent's direct Task children is still working or
   * waiting on a permission prompt; either way the parent waits on it.
   */
  hasRunningChildren(parentSessionId: string): boolean {
    const { running, waitingForPermission } =
      this.getChildActivity(parentSessionId);
    return running || waitingForPermission;
  }

  /** Whether the parent is still owed this invocation's completion turn. */
  isParentCompletionOwed(taskInvocationId: string): boolean {
    return (
      this.deliveryStateByInvocation.get(taskInvocationId)?.completionOwedTo !==
      undefined
    );
  }

  /**
   * Whether the parent has queued this invocation's completion turn. The
   * completion stays owed until that turn's delivery settles, after the
   * turn's own Idle.
   */
  isParentCompletionTurnQueued(taskInvocationId: string): boolean {
    const state = this.deliveryStateByInvocation.get(taskInvocationId);
    return (
      state !== undefined &&
      this.isCompletionTurnQueued(taskInvocationId, state)
    );
  }

  /**
   * Watch a background child launched (or re-attached to) by this process and
   * inject its completion into the parent when it reaches a terminal state.
   * Idempotent per child.
   */
  trackBackgroundChild(params: {
    parentSessionId: string;
    childSessionId: string;
    parentToolUseId: string;
    taskInvocationId: string;
    deliveryEligible: boolean;
    producer?: TaskProducer;
    renewProcessLease?: boolean;
    /**
     * The child's state when the caller loaded it, so a re-attached child
     * already parked on a permission prompt reads as waiting.
     */
    workingState?: DroidWorkingState;
    /**
     * The invocation's prompt the caller is about to send, with the id of the
     * request sending it: the child's turn is starting whatever an earlier
     * turn of its reports meanwhile, until the child answers that request.
     */
    pendingPrompt?: { requestId: string; text: string };
  }): void {
    const {
      parentSessionId,
      childSessionId,
      parentToolUseId,
      taskInvocationId,
      deliveryEligible,
      renewProcessLease = false,
      workingState,
      pendingPrompt,
      producer,
    } = params;
    if (this.disposed) return;
    const turnKey = `${parentSessionId}:${parentToolUseId}`;
    const invocation = this.deps.getInvocationById(taskInvocationId);
    if (!invocation) {
      return;
    }
    const deliveryState = this.getDeliveryState(taskInvocationId);
    deliveryState.producer ??= producer;
    if (deliveryEligible) {
      deliveryState.completionOwedTo = parentSessionId;
    }
    deliveryState.subagentStopHookHandled ||=
      invocation.subagentStopHookClaimedAt !== undefined;
    if (this.turnKeyByChild.get(childSessionId) === turnKey) {
      if (invocation.completionReason !== undefined) {
        this.markTerminal({
          state: deliveryState,
          taskInvocationId,
          completionReason: invocation.completionReason,
        });
        this.scheduleInjection({
          parentSessionId,
          childSessionId,
          taskInvocationId,
          reason: invocation.completionReason,
        });
      } else if (renewProcessLease) {
        this.startProcessLeaseRenewal({
          state: deliveryState,
          childSessionId,
          taskInvocationId: invocation.taskInvocationId,
        });
      }
      // A child tracked earlier without a prompt (a parent's recovery found
      // its pending invocation) is about to be sent one: it is starting. A
      // prompt it has answered already (tracked again as its lease is
      // renewed) is not being sent again.
      const tracked = this.childActivityByChild.get(childSessionId);
      if (
        tracked &&
        pendingPrompt !== undefined &&
        invocation.promptMessageId !== undefined &&
        !tracked.answeredPromptRequestIds.has(pendingPrompt.requestId)
      ) {
        tracked.startingTurn = {
          messageId: invocation.promptMessageId,
          requestId: pendingPrompt.requestId,
        };
        tracked.notificationCount += 1;
      }
      this.signalChildActivity(parentSessionId);
      return;
    }
    const previousChild = this.childActivityByChild.get(childSessionId);
    const previousParentSessionId = previousChild?.parentSessionId;
    if (previousChild) {
      clearChildTimers(previousChild);
    }
    if (this.unsubscribeByChild.has(childSessionId)) {
      const previousInvocationId = this.invocationIdByChild.get(childSessionId);
      this.unsubscribeByChild.get(childSessionId)?.();
      this.unsubscribeByChild.delete(childSessionId);
      this.turnKeyByChild.delete(childSessionId);
      this.invocationIdByChild.delete(childSessionId);
      if (previousInvocationId) {
        const previousState =
          this.deliveryStateByInvocation.get(previousInvocationId);
        if (previousState) {
          this.stopProcessLeaseRenewal(previousState);
          previousState.reaped = false;
          this.pruneDeliveryState(previousInvocationId, previousState);
        }
      }
    }
    const trackedTaskInvocationId = invocation.taskInvocationId;
    const unsubscribe = this.deps
      .getClient()
      .subscribeToSessionNotifications(childSessionId, (notification) => {
        const child = this.childActivityByChild.get(childSessionId);
        if (child) recordChildNotification(child, notification);
        this.handleChildNotification({
          parentSessionId,
          childSessionId,
          taskInvocationId: trackedTaskInvocationId,
          notification,
        });
        this.signalChildActivity(parentSessionId);
      });
    this.unsubscribeByChild.set(childSessionId, unsubscribe);
    this.turnKeyByChild.set(childSessionId, turnKey);
    this.invocationIdByChild.set(childSessionId, trackedTaskInvocationId);
    // A later call that observes the same in-flight prompt (a second resume
    // of a child whose prompt is still queued) sends none of its own: the
    // prompt is still the child's to answer, so it stays the starting turn.
    const startingTurn =
      pendingPrompt !== undefined && invocation.promptMessageId !== undefined
        ? {
            messageId: invocation.promptMessageId,
            requestId: pendingPrompt.requestId,
          }
        : previousChild?.startingTurn !== undefined &&
            previousChild.startingTurn.messageId === invocation.promptMessageId
          ? previousChild.startingTurn
          : undefined;
    this.childActivityByChild.set(childSessionId, {
      parentSessionId,
      workingState:
        invocation.daemonReapedAt !== undefined
          ? DroidWorkingState.Idle
          : workingState,
      startingTurn,
      answeredPromptRequestIds: new Set(),
      outcomeAnnounced: false,
      notificationCount: 0,
      lastNotificationAtMs: Date.now(),
    });
    if (renewProcessLease) {
      this.startProcessLeaseRenewal({
        state: deliveryState,
        childSessionId,
        taskInvocationId: trackedTaskInvocationId,
      });
    }

    // The child may have completed before this process installed its live
    // subscription. Reconcile the durable result after subscribing so a
    // simultaneous notification and snapshot cannot leave a gap.
    this.reconcileBackgroundChild({
      parentSessionId,
      childSessionId,
      taskInvocationId: trackedTaskInvocationId,
    });
    if (
      previousParentSessionId !== undefined &&
      previousParentSessionId !== parentSessionId
    ) {
      this.signalChildActivity(previousParentSessionId);
    }
    this.signalChildActivity(parentSessionId);
  }

  /** Re-read durable completion evidence after a launch/status transition. */
  reconcileBackgroundChild({
    parentSessionId,
    childSessionId,
    taskInvocationId,
  }: {
    parentSessionId: string;
    childSessionId: string;
    taskInvocationId: string;
  }): void {
    if (
      this.invocationIdByChild.get(childSessionId) !== taskInvocationId ||
      !this.unsubscribeByChild.has(childSessionId)
    ) {
      return;
    }
    this.deliverLedgerEnding({
      parentSessionId,
      childSessionId,
      taskInvocationId,
    });
  }

  /** Queues the delivery of an ending the invocation's row already holds. */
  private deliverLedgerEnding({
    parentSessionId,
    childSessionId,
    taskInvocationId,
  }: {
    parentSessionId: string;
    childSessionId: string;
    taskInvocationId: string;
  }): void {
    const invocation = this.deps.getInvocationById(taskInvocationId);
    const completionReason = invocation?.completionReason;
    if (
      invocation?.runInBackground &&
      completionReason &&
      !(
        completionReason === AgentTurnCompletionReason.ProcessExit &&
        invocation.daemonReapedAt !== undefined
      )
    ) {
      this.markTerminal({
        state: this.getDeliveryState(taskInvocationId),
        taskInvocationId,
        completionReason,
      });
      this.scheduleInjection({
        parentSessionId,
        childSessionId,
        taskInvocationId,
        reason: completionReason,
      });
      this.signalChildActivity(parentSessionId);
    }
  }

  /**
   * Reads again the rows of the other generations this process holds on a
   * child whose turn ended. The child's notifications reach one generation,
   * the last one tracked, while one turn ends the row of every prompt it
   * answered or refused. A generation whose prompt a later one took over is
   * left out: the child ends the later one's row.
   */
  private deliverOtherGenerationsEndings({
    childSessionId,
    taskInvocationId,
  }: {
    childSessionId: string;
    taskInvocationId: string;
  }): void {
    for (const heldTaskInvocationId of this.deliveryStateByInvocation.keys()) {
      const held = this.deps.getInvocationById(heldTaskInvocationId);
      if (
        heldTaskInvocationId !== taskInvocationId &&
        held?.childSessionId === childSessionId &&
        held.promptMessageId !== undefined &&
        getTaskInvocationForChildTurn({
          childSessionId,
          promptMessageId: held.promptMessageId,
        })?.taskInvocationId === heldTaskInvocationId
      ) {
        this.deliverLedgerEnding({
          parentSessionId: held.parentSessionId,
          childSessionId,
          taskInvocationId: heldTaskInvocationId,
        });
      }
    }
  }

  /**
   * Queue an exact terminal result discovered outside the child subscription,
   * such as an asynchronous background prompt launch failure.
   */
  reconcileTerminalOutcome(params: {
    parentSessionId: string;
    childSessionId: string;
    taskInvocationId: string;
    completionReason: AgentTurnCompletionReason;
    deliveryEligible: boolean;
  }): void {
    if (this.disposed) return;
    if (params.deliveryEligible) {
      this.getDeliveryState(params.taskInvocationId).completionOwedTo =
        params.parentSessionId;
    }
    this.persistAndScheduleTerminalOutcome({
      ...params,
      reason: params.completionReason,
      completion: { reason: params.completionReason },
    });
  }

  /** Rehydrate all undelivered background completions owed to a loaded parent. */
  async recoverBackgroundChildren(
    parentSessionId: string,
    invocations: TaskInvocationState[],
    deliveryEligible: ReadonlySet<string>
  ): Promise<void> {
    const candidates = getNewestTaskInvocationsByChildTurn(invocations).filter(
      (invocation) =>
        invocation.runInBackground &&
        (isResumableTaskInvocationStatus(invocation.status) ||
          invocation.completionReason !== undefined)
    );
    const terminalInvocationIds = candidates.flatMap((invocation) =>
      invocation.completionReason === undefined
        ? []
        : [invocation.taskInvocationId]
    );
    let deliveredInvocationIds: ReadonlySet<string> = new Set();
    if (terminalInvocationIds.length > 0) {
      try {
        deliveredInvocationIds = await this.deps.getDeliveredTaskInvocationIds(
          parentSessionId,
          terminalInvocationIds
        );
      } catch (error) {
        logWarn('[Agent] Failed to read parent delivery receipts', {
          sessionId: parentSessionId,
          cause: error,
        });
      }
    }

    const unfinishedLocal: TaskInvocationState[] = [];
    for (const invocation of candidates) {
      if (
        isTerminalTaskDeliverySettled({
          invocation,
          deliveredInvocationIds,
          deliveryEligibleInvocationIds: deliveryEligible,
        })
      ) {
        this.untrackBackgroundChild({
          childSessionId: invocation.childSessionId,
          taskInvocationId: invocation.taskInvocationId,
        });
        continue;
      }
      this.trackBackgroundChild({
        parentSessionId,
        childSessionId: invocation.childSessionId,
        parentToolUseId: invocation.parentToolUseId,
        taskInvocationId: invocation.taskInvocationId,
        deliveryEligible:
          isTaskCompletionEligibleFromAdmission(invocation) ||
          deliveryEligible.has(invocation.taskInvocationId),
      });
      if (invocation.completionReason === undefined) {
        unfinishedLocal.push(invocation);
        this.recoverMissedTerminalOutcome({
          parentSessionId,
          invocation,
        });
      }
    }
    await this.seedLocalChildWorkingStates(unfinishedLocal);
    // The seeded states can change the activity tracking already reported.
    this.signalChildActivity(parentSessionId);
  }

  /**
   * Notifications only report changes, so a re-tracked child already parked
   * on a permission prompt would read as plain running until it next moves.
   * Read after subscribing; a notification recorded after the read started
   * is newer, but one from before it is not.
   */
  private seedChildWorkingState({
    childSessionId,
    taskInvocationId,
    workingState,
    readMark,
  }: {
    childSessionId: string;
    taskInvocationId: string;
    workingState: DroidWorkingState | undefined;
    readMark: ChildReadMark | undefined;
  }): void {
    if (
      !readMark ||
      this.childActivityByChild.get(childSessionId) !== readMark.child ||
      readMark.child.notificationCount !== readMark.notificationCount ||
      this.invocationIdByChild.get(childSessionId) !== taskInvocationId
    ) {
      return;
    }
    readMark.child.workingState = workingState;
  }

  private markChildRead(childSessionId: string): ChildReadMark | undefined {
    const child = this.childActivityByChild.get(childSessionId);
    return child && { child, notificationCount: child.notificationCount };
  }

  private async seedLocalChildWorkingStates(
    invocations: readonly TaskInvocationState[]
  ): Promise<void> {
    if (invocations.length === 0) {
      return;
    }
    const readMarks = new Map(
      invocations.map(({ childSessionId }) => [
        childSessionId,
        this.markChildRead(childSessionId),
      ])
    );
    // A failed read gives no live state to trust, so its children start Idle
    // like ones a read omits.
    let workingStates: ReadonlyMap<string, DroidWorkingState | undefined> =
      new Map();
    try {
      workingStates = await this.deps.readLocalOpenedSessionWorkingStates();
    } catch (error) {
      logWarn('[Agent] Failed to read recovered child working states', {
        cause: error,
      });
    }
    for (const { childSessionId, taskInvocationId } of invocations) {
      // No live process is notifying about an unlisted child, so leaving it
      // unknown would pin the parent at Running; a later resume notification
      // moves it back to working.
      this.seedChildWorkingState({
        childSessionId,
        taskInvocationId,
        workingState: workingStates.has(childSessionId)
          ? workingStates.get(childSessionId)
          : DroidWorkingState.Idle,
        readMark: readMarks.get(childSessionId),
      });
    }
  }

  /**
   * Re-tracks a loaded parent's background children and owed completions.
   * Script handoffs decide delivery eligibility, and they live above this
   * module, so hosts pass that lookup in. Only hosts whose daemon registry
   * outlives the parent process may settle unfinished rows it does not list.
   */
  async recoverParentBackgroundChildren(
    parentSessionId: string,
    getDeliveryEligibleTaskInvocationIds: (
      sessionId: string,
      invocations: readonly TaskInvocationState[]
    ) => Promise<ReadonlySet<string>>,
    { reconcileStale }: { reconcileStale: boolean }
  ): Promise<void> {
    try {
      if (reconcileStale) {
        await getTaskInvocationOutcomeService().reconcileStaleInvocations(
          parentSessionId
        );
      }
      const candidates =
        getBackgroundTaskCompletionCandidatesForParent(parentSessionId);
      await this.recoverBackgroundChildren(
        parentSessionId,
        candidates,
        await getDeliveryEligibleTaskInvocationIds(parentSessionId, candidates)
      );
    } catch (error) {
      logWarn('[Agent] Background Task recovery failed', {
        sessionId: parentSessionId,
        cause: error,
      });
    }
  }

  /**
   * A parent process can be offline when its child finishes. In that case no
   * live subscriber persisted the terminal reason, so recover the exact child
   * turn from its durable transcript when the parent is loaded again.
   */
  private recoverMissedTerminalOutcome({
    parentSessionId,
    invocation,
  }: {
    parentSessionId: string;
    invocation: TaskInvocationState;
  }): void {
    if (this.disposed) return;
    const taskInvocationId = invocation.taskInvocationId;
    const state = this.getDeliveryState(taskInvocationId);
    if (state.recovering) {
      return;
    }
    if (state.recoveryRetryTimer) {
      clearTimeout(state.recoveryRetryTimer);
      state.recoveryRetryTimer = undefined;
    }
    state.recovering = true;
    void this.deps
      .recoverOutcome(invocation, { readFinalOutput: false })
      .then(async (recovered) => {
        if (
          this.deliveryStateByInvocation.get(taskInvocationId) !== state ||
          !state.recovering
        ) {
          return;
        }
        const completionReason = recovered.completionReason;
        const latestInvocation = this.deps.getInvocationById(taskInvocationId);
        if (completionReason === undefined) {
          state.failedRecoveryAttempts = 0;
          // The probe is answered: the parent reads the child as its live
          // state says, not as owed.
          state.recovering = false;
          this.signalChildActivity(parentSessionId);
          return;
        }
        if (
          completionReason === AgentTurnCompletionReason.ProcessExit &&
          (latestInvocation?.daemonReapedAt !== undefined || state.reaped)
        ) {
          state.failedRecoveryAttempts = 0;
          // The reap owns this outcome; the probe leaves nothing owed.
          state.recovering = false;
          this.signalChildActivity(parentSessionId);
          return;
        }
        state.failedRecoveryAttempts = 0;
        this.markTerminal({
          state,
          taskInvocationId,
          completionReason,
        });
        this.signalChildActivity(parentSessionId);
        await this.deps
          .end({
            taskInvocationId,
            completion: {
              reason: completionReason,
              stopReason: recovered.stopReason,
            },
          })
          .catch((error) => {
            logWarn(
              '[Agent] Failed to persist recovered terminal child metadata',
              { sessionId: invocation.childSessionId, cause: error }
            );
          });
        this.scheduleInjection({
          parentSessionId,
          childSessionId: invocation.childSessionId,
          taskInvocationId,
          reason: completionReason,
        });
      })
      .catch((error) => {
        if (this.deliveryStateByInvocation.get(taskInvocationId) !== state) {
          return;
        }
        logWarn('[Agent] Failed to recover terminal child metadata', {
          sessionId: invocation.childSessionId,
          cause: error,
        });
        // The retry is scheduled before the parent reads the child again, so
        // an unresolved outcome reads as owed rather than as nothing, until
        // the failures exhaust the owed budget.
        state.recovering = false;
        this.scheduleRecoveryRetry({ parentSessionId, invocation });
        this.signalChildActivity(parentSessionId);
      })
      .finally(() => {
        state.recovering = false;
        this.pruneDeliveryState(taskInvocationId, state);
      });
  }

  private scheduleRecoveryRetry({
    parentSessionId,
    invocation,
  }: {
    parentSessionId: string;
    invocation: TaskInvocationState;
  }): void {
    const taskInvocationId = invocation.taskInvocationId;
    const state = this.getDeliveryState(taskInvocationId);
    if (
      !this.isInvocationTracked(invocation.childSessionId, taskInvocationId) ||
      state.recoveryRetryTimer
    ) {
      return;
    }
    state.failedRecoveryAttempts += 1;
    const timer = setTimeout(() => {
      state.recoveryRetryTimer = undefined;
      if (
        this.isInvocationTracked(invocation.childSessionId, taskInvocationId)
      ) {
        this.recoverMissedTerminalOutcome({
          parentSessionId,
          invocation,
        });
      }
    }, getReconciliationDelay(state.failedRecoveryAttempts));
    timer.unref?.();
    state.recoveryRetryTimer = timer;
  }

  /**
   * Stop watching a child without injecting (e.g. its launch failed), also
   * cancelling any injection already scheduled for the exact generation. The
   * child's subscription and record go only with the generation tracked on
   * it last; an earlier one gives up its delivery alone.
   */
  untrackBackgroundChild({
    childSessionId,
    taskInvocationId,
  }: {
    childSessionId: string;
    taskInvocationId: string;
  }): TaskProducer | undefined {
    const state = this.deliveryStateByInvocation.get(taskInvocationId);
    this.clearDeliveryState(taskInvocationId);
    let parentSessionId = state?.completionOwedTo;
    if (this.invocationIdByChild.get(childSessionId) === taskInvocationId) {
      this.turnKeyByChild.delete(childSessionId);
      this.invocationIdByChild.delete(childSessionId);
      this.unsubscribeByChild.get(childSessionId)?.();
      this.unsubscribeByChild.delete(childSessionId);
      const child = this.childActivityByChild.get(childSessionId);
      if (child) {
        clearChildTimers(child);
        this.childActivityByChild.delete(childSessionId);
        parentSessionId = child.parentSessionId;
      }
    }
    if (parentSessionId !== undefined) {
      this.signalChildActivity(parentSessionId);
    }
    return state?.producer;
  }

  /**
   * Stop listening to a child whose outcome is already queued for delivery
   * (a launch that failed after the prompt went out), keeping it tracked so
   * its completion stays owed to the parent until that delivery untracks it.
   */
  releaseBackgroundChildSubscription({
    childSessionId,
    taskInvocationId,
  }: {
    childSessionId: string;
    taskInvocationId: string;
  }): void {
    if (this.invocationIdByChild.get(childSessionId) !== taskInvocationId) {
      return;
    }
    const unsubscribe = this.unsubscribeByChild.get(childSessionId);
    if (unsubscribe) {
      unsubscribe();
      this.unsubscribeByChild.delete(childSessionId);
    }
    const child = this.childActivityByChild.get(childSessionId);
    if (child) {
      // Nothing more will be heard from it: not running, only owed.
      child.workingState = DroidWorkingState.Idle;
      child.notificationCount += 1;
      this.signalChildActivity(child.parentSessionId);
    }
  }

  /** Retire subscriptions and timers; durable outcomes remain recoverable. */
  dispose(): void {
    this.disposed = true;
    for (const unsubscribe of this.unsubscribeByChild.values()) {
      unsubscribe();
    }
    this.unsubscribeByChild.clear();
    this.turnKeyByChild.clear();
    this.invocationIdByChild.clear();
    for (const child of this.childActivityByChild.values()) {
      clearChildTimers(child);
    }
    this.childActivityByChild.clear();
    for (const child of this.awaitedChildActivityByChild.values()) {
      child.unsubscribe();
    }
    this.awaitedChildActivityByChild.clear();
    this.owedScriptRunsByParent.clear();
    this.unregisterChildActivitySource?.();
    // A disposed injector delivers nothing more, so no exit waits on it.
    for (const delivery of this.exitDeliveries) exitHandoffs.settle(delivery);
    this.exitDeliveries.clear();
    for (const taskInvocationId of this.deliveryStateByInvocation.keys()) {
      this.clearDeliveryState(taskInvocationId);
    }
  }

  private handleChildNotification({
    parentSessionId,
    childSessionId,
    taskInvocationId,
    notification,
  }: {
    parentSessionId: string;
    childSessionId: string;
    taskInvocationId: string;
    notification: SessionNotification;
  }): void {
    if (this.disposed) return;
    const classification = classifyChildSessionNotification(notification);
    if (classification.kind === ChildSessionNotificationKind.DaemonReap) {
      const state = this.getDeliveryState(taskInvocationId);
      // Hold the completion pending (see the classifier's doc for the
      // coordinated-pause semantics): the ledger stays Running so a
      // post-pause resume re-attaches the child, and the child's trailing
      // SIGTERM process exit below must not be injected as its outcome.
      this.stopProcessLeaseRenewal(state);
      state.reaped = true;
      void this.deps.markReaped(taskInvocationId).catch((error) => {
        logException(
          error,
          '[Agent] Task completion injection failed to persist child daemon reap',
          { sessionId: childSessionId, baseSessionId: parentSessionId }
        );
      });
      logWarn(
        '[Agent] Background subagent reaped by daemon inactivity cleanup; holding completion for post-pause resume',
        { sessionId: childSessionId, baseSessionId: parentSessionId }
      );
      return;
    }
    if (
      notification.type ===
      DaemonSpecificNotificationType.SESSION_PROCESS_EXITED
    ) {
      // The error that is the child's outcome follows the exit announced;
      // the child is owed, not settled, until it arrives. A reaped child's
      // trailing exit is the reap's.
      const child = this.childActivityByChild.get(childSessionId);
      const state = this.getDeliveryState(taskInvocationId);
      if (
        child &&
        !state.reaped &&
        this.deps.getInvocationById(taskInvocationId)?.daemonReapedAt ===
          undefined
      ) {
        child.outcomeAnnounced = true;
        this.scheduleOutcomeRead({
          parentSessionId,
          childSessionId,
          taskInvocationId,
          child,
        });
      }
      return;
    }
    if (classification.kind !== ChildSessionNotificationKind.Terminal) {
      return;
    }
    if (notification.type === SessionNotificationType.AGENT_TURN_COMPLETED) {
      this.deliverOtherGenerationsEndings({ childSessionId, taskInvocationId });
    }
    const state = this.getDeliveryState(taskInvocationId);
    const invocation = this.deps.getInvocationById(taskInvocationId);
    if (
      classification.processExit &&
      (state.reaped || invocation?.daemonReapedAt !== undefined)
    ) {
      // Trailing exit of the SIGTERM'd child after a daemon reap; the hold
      // above already owns this outcome.
      state.reaped = false;
      void this.deps.clearReaped(taskInvocationId).catch((error) => {
        logException(
          error,
          '[Agent] Failed to clear consumed child daemon reap',
          { sessionId: childSessionId, baseSessionId: parentSessionId }
        );
      });
      this.pruneDeliveryState(taskInvocationId, state);
      return;
    }
    if (state.terminal) {
      return;
    }
    const turnMatch = classifyTurnMatch(notification, invocation);
    if (turnMatch === 'different') {
      // The turn that ended may have absorbed or refused this invocation's
      // prompt. The child ends that row itself before it announces the turn,
      // so the row says whether this was its ending too.
      this.reconcileBackgroundChild({
        parentSessionId,
        childSessionId,
        taskInvocationId,
      });
      return;
    }
    state.reaped = false;
    const promptAcceptancePending =
      invocation?.status === TaskInvocationStatus.Pending &&
      invocation.completionReason === undefined;
    if (
      promptAcceptancePending &&
      !classification.processExit &&
      turnMatch !== 'exact'
    ) {
      // The new prompt has not been accepted yet. This terminal signal can
      // belong to a prior queued turn, so wait for the post-acceptance durable
      // reconciliation instead of notifying the parent with stale output.
      return;
    }
    const persistedCompletionReason = invocation?.completionReason;
    // A process exit has no turn id to reconcile later and proves the
    // subscribed child transport is gone. Preserve that reason even when the
    // prompt-acceptance status write is still pending.
    const reason =
      persistedCompletionReason ??
      classification.reason ??
      (promptAcceptancePending
        ? AgentTurnCompletionReason.ProcessExit
        : undefined);
    // The child's ending goes to the ledger whole, for the store to rank
    // against the one the row stands on. The only other terminal signal is
    // a process exit nothing explained.
    this.persistAndScheduleTerminalOutcome({
      parentSessionId,
      childSessionId,
      taskInvocationId,
      reason,
      ...(notification.type === SessionNotificationType.AGENT_TURN_COMPLETED
        ? {
            completion: {
              reason: notification.reason,
              stopReason: notification.stopReason,
            },
            observed: {
              promptMessageId: invocation?.promptMessageId,
              stoppedScriptCalls: notification.stoppedScriptCalls,
            },
          }
        : { completion: { reason: AgentTurnCompletionReason.ProcessExit } }),
    });
  }

  /**
   * Ends the hold an exit announcement put on the child once the error has
   * had its time to arrive, reading the durable outcome in its place: a
   * completion found is delivered, nothing found settles the child, and a
   * read that fails is owed within recovery's own budget.
   */
  private scheduleOutcomeRead({
    parentSessionId,
    childSessionId,
    taskInvocationId,
    child,
  }: {
    parentSessionId: string;
    childSessionId: string;
    taskInvocationId: string;
    child: ChildActivityState;
  }): void {
    if (child.outcomeAnnouncementTimer) {
      return;
    }
    const timer = setTimeout(() => {
      child.outcomeAnnouncementTimer = undefined;
      if (
        this.childActivityByChild.get(childSessionId) !== child ||
        this.invocationIdByChild.get(childSessionId) !== taskInvocationId ||
        !child.outcomeAnnounced
      ) {
        return;
      }
      child.outcomeAnnounced = false;
      const invocation = this.deps.getInvocationById(taskInvocationId);
      if (
        invocation &&
        !this.deliveryStateByInvocation.get(taskInvocationId)?.terminal
      ) {
        if (invocation.completionReason !== undefined) {
          this.reconcileBackgroundChild({
            parentSessionId,
            childSessionId,
            taskInvocationId,
          });
        } else {
          this.recoverMissedTerminalOutcome({ parentSessionId, invocation });
        }
      }
      this.signalChildActivity(parentSessionId);
    }, OUTCOME_ANNOUNCEMENT_GRACE_MS);
    timer.unref?.();
    child.outcomeAnnouncementTimer = timer;
  }

  private persistAndScheduleTerminalOutcome({
    parentSessionId,
    childSessionId,
    taskInvocationId,
    reason,
    observed,
    completion,
  }: InjectionFlight & {
    /** The reason pair of the terminal signal. */
    completion: TurnCompletion;
  }): void {
    const state = this.getDeliveryState(taskInvocationId);
    if (state.terminal) {
      return;
    }
    this.markTerminal({
      state,
      taskInvocationId,
      // `reason` is the row's own when it already ended, so a weaker ending
      // arriving after it is not announced over it.
      completionReason: reason ?? completion.reason,
    });
    this.signalChildActivity(parentSessionId);
    const flight = {
      parentSessionId,
      childSessionId,
      taskInvocationId,
      reason,
      observed,
    };
    void this.settle(flight, completion).finally(() => {
      this.scheduleInjection(flight);
    });
  }

  /**
   * Writes a flight's ending to its row and resolves with the ending the
   * flight then tells its parent. A write that fails leaves the flight the
   * ending in hand, so the Script calls it saw stopped are told either way.
   */
  private async settle(
    { taskInvocationId, childSessionId, observed }: InjectionFlight,
    ending: TurnCompletion
  ): Promise<TurnCompletion> {
    const completion = endingOfFlight(ending, observed);
    let standing: TurnCompletion | undefined;
    try {
      standing = await this.deps.end({
        taskInvocationId,
        promptMessageId: observed?.promptMessageId,
        completion,
      });
    } catch (error) {
      logWarn('[Agent] Failed to settle background task ending', {
        sessionId: childSessionId,
        cause: error,
      });
    }
    return endingOfFlight(standing ?? completion, observed);
  }

  private scheduleInjection({
    delayMs = FINAL_OUTPUT_READ_DELAY_MS,
    ...flight
  }: InjectionFlight & { delayMs?: number }): void {
    const { parentSessionId, childSessionId, taskInvocationId } = flight;
    if (!this.isInvocationTracked(childSessionId, taskInvocationId)) {
      return;
    }
    const state = this.getDeliveryState(taskInvocationId);
    if (state.injectionTimer || state.inFlight) {
      return;
    }
    const timer = setTimeout(() => {
      state.injectionTimer = undefined;
      void this.inject(flight)
        .then((delivered) => {
          if (delivered) {
            state.failedInjectionBatches = 0;
          } else {
            this.rescheduleInjectionAfterFailure(flight);
          }
        })
        .catch((error) => {
          logException(
            error,
            '[Agent] Failed to inject background task completion',
            { sessionId: childSessionId, baseSessionId: parentSessionId }
          );
          this.rescheduleInjectionAfterFailure(flight);
        });
    }, delayMs);
    timer.unref?.();
    state.injectionTimer = timer;
  }

  private rescheduleInjectionAfterFailure(params: InjectionFlight): void {
    if (
      !this.isInvocationTracked(params.childSessionId, params.taskInvocationId)
    ) {
      return;
    }
    const state = this.getDeliveryState(params.taskInvocationId);
    state.failedInjectionBatches += 1;
    const delayMs = getReconciliationDelay(state.failedInjectionBatches);
    if (
      delayMs === INJECTION_RECONCILIATION_MAX_DELAY_MS &&
      !state.maxBackoffLogged
    ) {
      state.maxBackoffLogged = true;
      logWarn(
        '[Agent] Parent notification retries reached maximum backoff; continuing durable delivery attempts',
        {
          sessionId: params.childSessionId,
          attempt: state.failedInjectionBatches,
        }
      );
    }
    this.scheduleInjection({
      ...params,
      delayMs,
    });
  }

  private isInvocationTracked(
    childSessionId: string,
    taskInvocationId: string
  ): boolean {
    const state = this.deliveryStateByInvocation.get(taskInvocationId);
    return (
      !this.disposed &&
      (this.invocationIdByChild.get(childSessionId) === taskInvocationId ||
        Boolean(
          state &&
          (state.terminal ||
            state.recovering ||
            state.reaped ||
            state.inFlight ||
            state.recoveryRetryTimer ||
            state.injectionTimer ||
            state.failedRecoveryAttempts > 0 ||
            state.failedInjectionBatches > 0)
        ))
    );
  }

  private async inject(flight: InjectionFlight): Promise<boolean> {
    const { parentSessionId, childSessionId, taskInvocationId, reason } =
      flight;
    const state = this.getDeliveryState(taskInvocationId);
    if (state.inFlight) {
      return true;
    }
    // Child execution status and parent delivery are intentionally separate.
    // The stable parent-turn outcome is the durable arbiter of whether this
    // completion is still owed; deliverSessionTurn performs that check.
    const invocation = this.deps.getInvocationById(taskInvocationId);
    if (!invocation?.runInBackground) {
      this.untrackBackgroundChild({
        childSessionId,
        taskInvocationId,
      });
      return true;
    }

    state.inFlight = true;
    try {
      // The child's last update may not have flushed to state yet when its
      // terminal notification arrives, so retry empty reads; a transient read
      // failure is reported and polling continues rather than dropping the
      // injection.
      let finalOutput = '';
      let recoveredCompletion: TurnCompletion | undefined;
      // A flight that saw a turn end tells that turn's report, from the child
      // that ran it: the row can name a later prompt, or another child, by now.
      const reportTurn = flight.observed?.promptMessageId
        ? { childSessionId, promptMessageId: flight.observed.promptMessageId }
        : undefined;
      // The prompt names the child whose report it carries: the delivery below
      // takes the row under that child, and reads it only to build the prompt.
      const reportChildSessionId =
        reportTurn?.childSessionId ?? invocation.childSessionId;
      for (let attempt = 0; attempt < FINAL_OUTPUT_READ_ATTEMPTS; attempt++) {
        try {
          const recovered = await this.deps.recoverOutcome(invocation, {
            reportTurn,
          });
          finalOutput = recovered.finalOutput;
          recoveredCompletion = recovered.completionReason && {
            reason: recovered.completionReason,
            stopReason: recovered.stopReason,
          };
          if (finalOutput.trim()) {
            break;
          }
        } catch (error) {
          logWarn('[Agent] Failed to recover task final output', {
            sessionId: childSessionId,
            cause: error,
          });
        }
        if (attempt < FINAL_OUTPUT_READ_ATTEMPTS - 1) {
          await sleep(FINAL_OUTPUT_READ_DELAY_MS);
        }
      }
      // Explicit Script kill can untrack and terminalize a detached Task while
      // final-output recovery is in flight. Recheck ownership after each await
      // boundary so that stale completion work cannot enqueue a second parent
      // turn after the kill result has already completed the user's request,
      // and so a flight whose child was re-tracked leaves delivery to the new
      // owner. A lost ownership is handled: nothing is left to reschedule.
      if (!this.ownsDelivery(taskInvocationId, state)) {
        return true;
      }
      const resolvedReason = resolveTaskCompletionReason(
        recoveredCompletion?.reason ?? reason,
        finalOutput
      );
      // The parent is told the reason pair the row stands on, which an
      // earlier, stronger ending keeps over this one. This is not the
      // delivery receipt; the stable parent turn is. The recovered pair
      // stands only while the resolved reason is its own.
      const standing = await this.settle(
        flight,
        recoveredCompletion && resolvedReason === recoveredCompletion.reason
          ? recoveredCompletion
          : { reason: resolvedReason }
      );
      if (!this.ownsDelivery(taskInvocationId, state)) {
        return true;
      }
      this.announceReconciledStatus({
        state,
        taskInvocationId,
      });
      // An untrack or re-track never splits a won hook claim from its emit:
      // the claim is durable, so stopping after it would lose the hook for
      // every later flight. A revoke during the claim still runs the hook once
      // but delivers nothing. Disposal stays a no-hook boundary: the claim's
      // own disposed check suppresses the emit.
      const hookHandled = await this.claimAndEmitSubagentStopHook({
        state,
        invocation,
        childSessionId,
        resolvedReason: standing.reason,
        finalOutput,
      });
      if (!this.ownsDelivery(taskInvocationId, state)) {
        return true;
      }
      if (!hookHandled) {
        return false;
      }
      if (state.completionOwedTo === undefined) {
        // The ledger is enough to hand this result off later. Release the
        // completed child subscription now so script-owned Tasks that are
        // never handed off do not stay resident for the injector's lifetime.
        this.untrackBackgroundChild({ childSessionId, taskInvocationId });
        return true;
      }
      // Delivery waits for the completion turn to finish, and that turn's
      // completion reports the parent's usage inclusive of its children, so
      // the child's usage must be folded in first. It is keyed by child, so a
      // redelivery after a failed attempt does not count it twice.
      this.deps.applyChildTokenUsage(childSessionId, parentSessionId);
      const delivered = await this.injectWithRetry({
        flight,
        invocation: { ...invocation, childSessionId: reportChildSessionId },
        state,
        standing,
        finalOutput,
      });
      if (!this.ownsDelivery(taskInvocationId, state)) {
        return true;
      }
      if (!delivered) {
        return false;
      }
      // Delivery can tell the parent an ending stronger than the one settled
      // above, so the clients are corrected to the row once more.
      this.announceReconciledStatus({
        state,
        taskInvocationId,
      });
      this.untrackBackgroundChild({
        childSessionId,
        taskInvocationId,
      });

      logInfo('[Agent] Injected completed background task into parent', {
        sessionId: childSessionId,
        baseSessionId: parentSessionId,
      });

      // Do not close the shared child here. The injected parent turn can
      // immediately resume it, and closing a prior generation races that
      // load/prompt. Normal delegated-process and daemon cleanup owns reaping
      // an unresumed terminal child, so its loaded view keeps its start time.
      return true;
    } finally {
      state.inFlight = false;
      this.pruneDeliveryState(taskInvocationId, state);
    }
  }

  private async claimAndEmitSubagentStopHook({
    state,
    invocation,
    childSessionId,
    resolvedReason,
    finalOutput,
  }: {
    state: InvocationDeliveryState;
    invocation: TaskInvocationState;
    childSessionId: string;
    resolvedReason: AgentTurnCompletionReason;
    finalOutput: string;
  }): Promise<boolean> {
    if (
      state.subagentStopHookHandled ||
      invocation.subagentStopHookClaimedAt !== undefined
    ) {
      state.subagentStopHookHandled = true;
      return true;
    }

    let claimed: boolean;
    try {
      claimed = await this.deps.claimSubagentStopHook(
        invocation.taskInvocationId
      );
    } catch (error) {
      logWarn('[Agent] Failed to claim SubagentStop hook', {
        sessionId: childSessionId,
        cause: error,
      });
      return false;
    }

    state.subagentStopHookHandled = true;
    if (!claimed || this.disposed) {
      return true;
    }

    const sessionService = getSessionService();
    await emitSubagentStopHook({
      sessionId: invocation.parentSessionId,
      transcriptPath:
        invocation.parentTranscriptPath ??
        sessionService.getSessionTranscriptPath(invocation.parentSessionId) ??
        '',
      cwd: invocation.parentCwd ?? invocation.cwd ?? getAgentWorkingDirectory(),
      autonomyMode:
        invocation.parentAutonomyMode ??
        sessionService.getCurrentAutonomyMode(),
      toolCallId: invocation.parentToolUseId,
      taskName:
        invocation.description?.trim() || invocation.subagentType || 'Task',
      ...(resolvedReason === AgentTurnCompletionReason.Completed ||
      resolvedReason === AgentTurnCompletionReason.SpecHandoff
        ? { taskResult: finalOutput }
        : { taskError: describeAgentTurnCompletionReason(resolvedReason) }),
    });
    return true;
  }

  /**
   * Try one bounded notification batch; reconciliation schedules the next. A
   * flight that lost delivery ownership between attempts stops, as handled,
   * before it starts another; an ending the row moved to while an attempt
   * waited for admission is settled again and told by the next attempt.
   */
  private async injectWithRetry({
    flight,
    invocation,
    state,
    standing,
    finalOutput,
  }: {
    flight: InjectionFlight;
    invocation: TaskInvocationState;
    state: InvocationDeliveryState;
    standing: TurnCompletion;
    finalOutput: string;
  }): Promise<boolean> {
    const delivery = {};
    this.exitDeliveries.add(delivery);
    try {
      return await this.deliverWithRetry({
        flight,
        invocation,
        state,
        told: standing,
        finalOutput,
        delivery,
      });
    } finally {
      this.exitDeliveries.delete(delivery);
      exitHandoffs.settle(delivery);
    }
  }

  private async deliverWithRetry({
    flight,
    invocation,
    state,
    told: standing,
    finalOutput,
    delivery,
  }: {
    flight: InjectionFlight;
    invocation: TaskInvocationState;
    state: InvocationDeliveryState;
    told: TurnCompletion;
    finalOutput: string;
    delivery: object;
  }): Promise<boolean> {
    const { parentSessionId, childSessionId } = flight;
    let told = standing;
    for (let attempt = 1; attempt <= INJECTION_MAX_ATTEMPTS; attempt++) {
      if (!this.ownsDelivery(invocation.taskInvocationId, state)) return true;
      const attemptState = { sent: false };
      exitHandoffs.owe(delivery);
      try {
        const moved = await this.deliverEnding({
          flight,
          invocation,
          state,
          told,
          finalOutput,
          onDispatched: () => {
            attemptState.sent = true;
            exitHandoffs.settle(delivery);
          },
        });
        state.consecutiveRefusals = 0;
        if (!moved) return true;
        // The ledger took another writer's ending since this flight settled
        // the row. Settling again gives the row the calls the flight saw
        // stopped, which it lacks when the flight's own writes failed.
        told = await this.settle(flight, moved);
      } catch (error) {
        // A flight that lost delivery ownership while the parent refused it
        // must not count against, or untrack, the owner that replaced it.
        if (!this.ownsDelivery(invocation.taskInvocationId, state)) return true;
        if (attemptState.sent && getShutdownCoordinator().exitSignal.aborted) {
          // The exit closed the daemon client after the turn was sent. The
          // daemon has it, and the completion stays owed here.
          logInfo('[Agent] Handed a Task completion to the daemon at exit', {
            sessionId: childSessionId,
            baseSessionId: parentSessionId,
          });
          return false;
        }
        state.consecutiveRefusals = isLastingRefusal(error)
          ? state.consecutiveRefusals + 1
          : 0;
        if (
          isDisputedReceipt(error) ||
          state.consecutiveRefusals >= INJECTION_MAX_ATTEMPTS
        ) {
          logWarn(
            '[Agent] Stopped delivering a Task completion its parent refused on every attempt',
            {
              sessionId: childSessionId,
              baseSessionId: parentSessionId,
              messageId: buildTaskCompletionTurnMessageId(
                invocation.taskInvocationId
              ),
              attempt: state.consecutiveRefusals,
            }
          );
          // The row keeps its ending, so the parent's next load tries it
          // again.
          this.untrackBackgroundChild({
            childSessionId,
            taskInvocationId: invocation.taskInvocationId,
          });
          return true;
        }
        if (attempt === INJECTION_MAX_ATTEMPTS) {
          logWarn('[Agent] Parent notification retry batch exhausted', {
            sessionId: childSessionId,
            baseSessionId: parentSessionId,
            cause: error,
          });
          return false;
        }
        logWarn('[Agent] Task completion injection attempt failed', {
          sessionId: childSessionId,
          baseSessionId: parentSessionId,
          attempt,
          cause: error,
        });
        // The parent's host let go of the session, which an exiting process
        // does well within a retry delay: send the completion to the daemon
        // now, while the exit waits for it.
        if (error instanceof SessionTurnHostReleasedError) continue;
        exitHandoffs.settle(delivery);
        await sleep(INJECTION_RETRY_DELAY_MS);
      }
    }
    return false;
  }

  /**
   * Tell the parent one ending. The turn is admitted only while the flight
   * still owns delivery and would still tell that ending for the one the row
   * stands on; resolves with the ending it would tell instead, if that
   * withdrew it.
   */
  private async deliverEnding({
    flight: { parentSessionId, observed },
    invocation,
    state,
    told,
    finalOutput,
    onDispatched,
  }: {
    flight: InjectionFlight;
    invocation: TaskInvocationState;
    state: InvocationDeliveryState;
    told: TurnCompletion;
    finalOutput: string;
    onDispatched: () => void;
  }): Promise<TurnCompletion | undefined> {
    const { taskInvocationId } = invocation;
    let moved: TurnCompletion | undefined;
    // The default end-of-turn queue placement defers the message when the
    // parent is mid-turn instead of interrupting it.
    await this.deps.deliverToParent({
      onDispatched,
      requestAttribution: state.producer?.requestAttribution,
      parentSessionId,
      messageId: buildTaskCompletionTurnMessageId(taskInvocationId),
      text: buildBackgroundTaskCompletionPrompt({
        invocation,
        ...told,
        finalOutput,
        fusionContext: this.deps.isParentInFusionContext(parentSessionId),
      }),
      admit: () => {
        if (!this.ownsDelivery(taskInvocationId, state)) return false;
        const standing = this.deps.getStandingEnding(taskInvocationId);
        if (!standing) return true;
        const now = endingOfFlight(standing, observed);
        if (isSameEnding(now, told)) return true;
        moved = now;
        return false;
      },
    });
    return moved;
  }
}

let injectorSingleton: BackgroundTaskCompletionInjector | null = null;

const completionInjectorDescriptor = createAgentServiceDescriptor({
  name: 'BackgroundTaskCompletionInjector',
  lifecycle: 'agent',
  create: () => new BackgroundTaskCompletionInjector(),
  dispose: (injector: BackgroundTaskCompletionInjector) => injector.dispose(),
});

/** Background Task completions belong to the parent agent, not the host. */
export function getBackgroundTaskCompletionInjector(): BackgroundTaskCompletionInjector {
  const scoped = getAgentScopedService(completionInjectorDescriptor);
  if (scoped) return scoped;
  injectorSingleton ??= new BackgroundTaskCompletionInjector();
  return injectorSingleton;
}

import fs from 'fs';

import { DaemonSpecificNotificationType } from '@factory/droid-sdk-core/protocol/daemon';
import {
  AgentTurnCompletionReason,
  DroidWorkingState,
  SessionNotificationType,
  TaskInvocationStatus,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  MessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logException, logInfo, logWarn } from '@factory/logging';
import { buildTaskCompletionTurnMessageId } from '@factory/utils/session';
import { sleep } from '@factory/utils/time';

import {
  getAgentScopedService,
  getAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { ChildSessionNotificationKind } from '@/services/daemon/enums';
import {
  classifyChildSessionNotification,
  isChildProgressNotification,
} from '@/services/daemon/processExitNotifications';
import { deliverSessionTurn } from '@/services/daemon/sessionTurnDelivery';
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
  clearTaskInvocationDaemonReaped,
  getBackgroundTaskCompletionCandidatesForParent,
  getNewestTaskInvocationsByChildTurn,
  getTaskInvocationById,
  getTaskInvocationByChildSessionId,
  isResumableTaskInvocationStatus,
  markTaskInvocationDaemonReaped,
  markTaskInvocationProcessObserved,
  claimTaskInvocationSubagentStopHook,
  reconcileTaskInvocationOutcome,
  updateTaskInvocationResultById,
} from '@/services/task-invocations/taskInvocationStore';
import type {
  BackgroundChildActivity,
  BackgroundChildLiveness,
  RecoveredTaskInvocationOutcome,
  TaskInvocationState,
} from '@/services/task-invocations/types';

import type { DaemonSessionNotificationParams } from '@factory/droid-sdk-core/protocol/daemon';

type SessionNotification = DaemonSessionNotificationParams['notification'];
type Timer = ReturnType<typeof setTimeout>;

interface InvocationDeliveryState {
  deliveryEligible: boolean;
  terminal: boolean;
  recovering: boolean;
  reaped: boolean;
  inFlight: boolean;
  failedRecoveryAttempts: number;
  failedInjectionBatches: number;
  maxBackoffLogged: boolean;
  subagentStopHookHandled: boolean;
  recoveryRetryTimer?: Timer;
  injectionTimer?: Timer;
  processLeaseTimer?: Timer;
}

interface StartingTurn {
  /** The id the child files the prompt's turn under. */
  messageId: string;
  /** The id of the request that sent the prompt, which the child's answer to it echoes. */
  requestId: string;
  /**
   * The prompt as sent, trimmed. A discard notice that names no request (an
   * interrupt draining several queued prompts) quotes their joined text, so
   * for such a notice the text decides.
   */
  text: string;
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

/** Whether a discard notice names the prompt, by request where it names one. */
function discardsStartingTurn(
  notification: Extract<
    SessionNotification,
    { type: SessionNotificationType.QUEUED_MESSAGES_DISCARDED }
  >,
  startingTurn: StartingTurn
): boolean {
  if (notification.requestId !== undefined) {
    return notification.requestId === startingTurn.requestId;
  }
  return (
    startingTurn.text.length > 0 &&
    notification.text.includes(startingTurn.text)
  );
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
      (notification.type ===
        SessionNotificationType.QUEUED_MESSAGES_DISCARDED &&
        discardsStartingTurn(notification, child.startingTurn)))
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

function getReconciliationDelay(failedAttempts: number): number {
  return Math.min(
    INJECTION_RECONCILIATION_DELAY_MS * 2 ** (failedAttempts - 1),
    INJECTION_RECONCILIATION_MAX_DELAY_MS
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
    options?: { readFinalOutput?: boolean }
  ) => Promise<RecoveredTaskInvocationOutcome>;
  getInvocationByChildSessionId: (
    childSessionId: string
  ) => TaskInvocationState | undefined;
  getInvocationById: (
    taskInvocationId: string
  ) => TaskInvocationState | undefined;
  markInjected: (params: {
    taskInvocationId: string;
    completionReason: AgentTurnCompletionReason;
    exact?: boolean;
  }) => Promise<void>;
  markReaped: (taskInvocationId: string) => Promise<void>;
  markProcessObserved: (taskInvocationId: string) => Promise<void>;
  clearReaped: (taskInvocationId: string) => Promise<void>;
  applyChildTokenUsage: (
    childSessionId: string,
    parentSessionId: string
  ) => void;
  persistTerminalResult: (params: {
    taskInvocationId: string;
    completionReason: AgentTurnCompletionReason;
  }) => Promise<void>;
  claimSubagentStopHook: (taskInvocationId: string) => Promise<boolean>;
  deliverToParent: (params: {
    parentSessionId: string;
    messageId: string;
    text: string;
  }) => Promise<void>;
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

function buildDefaultDeps(): BackgroundTaskCompletionInjectorDeps {
  return {
    getClient: () => new DelegationCore(),
    recoverOutcome: (invocation, options) =>
      getTaskInvocationOutcomeService().recover({
        invocation,
        readFinalOutput: options?.readFinalOutput,
        // Observation persists execution terminality; parent delivery has its
        // own stable turn outcome and must not rewrite it during this read.
        reconcile: false,
      }),
    getInvocationByChildSessionId: getTaskInvocationByChildSessionId,
    getInvocationById: getTaskInvocationById,
    markInjected: async (params) => {
      await reconcileTaskInvocationOutcome(params);
    },
    markReaped: markTaskInvocationDaemonReaped,
    markProcessObserved: markTaskInvocationProcessObserved,
    clearReaped: clearTaskInvocationDaemonReaped,
    applyChildTokenUsage: (childSessionId, parentSessionId) =>
      getSessionService().applyChildInclusiveTokenUsageFromSession(
        childSessionId,
        parentSessionId
      ),
    persistTerminalResult: async ({ taskInvocationId, completionReason }) => {
      await updateTaskInvocationResultById({
        taskInvocationId,
        completionReason,
      });
    },
    claimSubagentStopHook: claimTaskInvocationSubagentStopHook,
    deliverToParent: async ({ parentSessionId, messageId, text }) => {
      await deliverSessionTurn({
        client: new DelegationCore(),
        sessionId: parentSessionId,
        messageId,
        text,
        role: MessageRole.System,
        visibility: MessageVisibility.LLMOnly,
      });
    },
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

  constructor(deps: BackgroundTaskCompletionInjectorDeps = buildDefaultDeps()) {
    this.deps = deps;
  }

  private getDeliveryState(taskInvocationId: string): InvocationDeliveryState {
    const existing = this.deliveryStateByInvocation.get(taskInvocationId);
    if (existing) {
      return existing;
    }
    const created: InvocationDeliveryState = {
      deliveryEligible: false,
      terminal: false,
      recovering: false,
      reaped: false,
      inFlight: false,
      failedRecoveryAttempts: 0,
      failedInjectionBatches: 0,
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

  private pruneDeliveryState(taskInvocationId: string): void {
    const state = this.deliveryStateByInvocation.get(taskInvocationId);
    if (
      state &&
      !state.terminal &&
      !state.deliveryEligible &&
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
   * What a parent's direct Task children are doing now. A background child
   * counts only while subscribed, non-terminal, and last reporting work, since
   * a ledger row alone does not prove it is alive; an awaited child counts
   * while its call awaits it, whatever it reports meanwhile, since the call
   * owns its result and releases it once that result is handed back.
   */
  private getChildActivity(parentSessionId: string): BackgroundChildActivity {
    let running = false;
    let waitingForPermission = false;
    let completionOwed = false;
    const scriptOwed =
      (this.owedScriptRunsByParent.get(parentSessionId)?.size ?? 0) > 0;
    const countChild = (child: ChildActivityState): void => {
      running = true;
      waitingForPermission ||=
        child.workingState === DroidWorkingState.WaitingForToolConfirmation;
    };
    for (const [childSessionId, child] of this.childActivityByChild) {
      if (child.parentSessionId !== parentSessionId) {
        continue;
      }
      if (this.isBackgroundChildWorking(childSessionId, child)) {
        countChild(child);
      } else if (this.isCompletionOwed(childSessionId, child)) {
        completionOwed = true;
      }
    }
    for (const child of this.awaitedChildActivityByChild.values()) {
      if (child.parentSessionId === parentSessionId) {
        countChild(child);
      }
    }
    return { running, waitingForPermission, completionOwed, scriptOwed };
  }

  /**
   * Whether a tracked background child's completion is still owed to its
   * parent as a turn: a terminal event was observed, or the daemon announced
   * the child's exit and the error that reports it is on its way, or
   * recovery is still establishing whether one was missed (within its
   * failure budget), and the completion turn has not finished. The child
   * stays tracked until that turn is durable (`deliverSessionTurn` waits for
   * it), so this covers the gap between the child's terminal event and the
   * end of its completion turn.
   */
  private isCompletionOwed(
    childSessionId: string,
    child: ChildActivityState
  ): boolean {
    const taskInvocationId = this.invocationIdByChild.get(childSessionId);
    if (taskInvocationId === undefined) {
      return false;
    }
    const state = this.deliveryStateByInvocation.get(taskInvocationId);
    return (
      this.isDeliveryOwed(state) ||
      Boolean(
        child.outcomeAnnounced &&
        state?.deliveryEligible &&
        !state.terminal &&
        !state.reaped
      )
    );
  }

  private isDeliveryOwed(state: InvocationDeliveryState | undefined): boolean {
    return Boolean(
      state?.deliveryEligible &&
      (state.terminal ||
        state.inFlight ||
        state.injectionTimer ||
        ((state.recovering || state.recoveryRetryTimer) &&
          state.failedRecoveryAttempts < RECOVERY_OWED_MAX_FAILED_ATTEMPTS))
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
  getBackgroundChildLiveness({
    childSessionId,
    taskInvocationId,
  }: {
    childSessionId: string;
    taskInvocationId: string;
  }): BackgroundChildLiveness | undefined {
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

  /** Whether this process has observed a terminal event not yet delivered. */
  isTerminalDeliveryPending(taskInvocationId: string): boolean {
    const state = this.deliveryStateByInvocation.get(taskInvocationId);
    return Boolean(
      state?.terminal || state?.recovering || state?.recoveryRetryTimer
    );
  }

  /** Whether any of the parent's direct Task children is still working. */
  hasRunningChildren(parentSessionId: string): boolean {
    return this.getChildActivity(parentSessionId).running;
  }

  /** Whether the parent is still owed this invocation's completion turn. */
  isParentCompletionOwed(taskInvocationId: string): boolean {
    return Boolean(
      this.deliveryStateByInvocation.get(taskInvocationId)?.deliveryEligible
    );
  }

  /**
   * Watch a background child launched (or re-attached to) by this process and
   * inject its completion into the parent when it reaches a terminal state.
   * Idempotent per child.
   */
  trackBackgroundChild({
    parentSessionId,
    childSessionId,
    parentToolUseId,
    taskInvocationId,
    deliveryEligible,
    renewProcessLease = false,
    workingState,
    pendingPrompt,
  }: {
    parentSessionId: string;
    childSessionId: string;
    parentToolUseId: string;
    taskInvocationId: string;
    deliveryEligible: boolean;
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
    if (this.disposed) return;
    const turnKey = `${parentSessionId}:${parentToolUseId}`;
    const invocation = this.deps.getInvocationById(taskInvocationId);
    if (!invocation) {
      return;
    }
    const deliveryState = this.getDeliveryState(taskInvocationId);
    deliveryState.deliveryEligible ||= deliveryEligible;
    deliveryState.subagentStopHookHandled ||=
      invocation.subagentStopHookClaimedAt !== undefined;
    if (this.turnKeyByChild.get(childSessionId) === turnKey) {
      if (invocation.completionReason !== undefined) {
        this.stopProcessLeaseRenewal(deliveryState);
        deliveryState.terminal = true;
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
          text: pendingPrompt.text.trim(),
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
          this.pruneDeliveryState(previousInvocationId);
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
            text: pendingPrompt.text.trim(),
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
      const state = this.getDeliveryState(taskInvocationId);
      this.stopProcessLeaseRenewal(state);
      state.terminal = true;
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
    this.getDeliveryState(params.taskInvocationId).deliveryEligible ||=
      params.deliveryEligible;
    this.persistAndScheduleTerminalOutcome({
      ...params,
      reason: params.completionReason,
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
        // Outcome recovery connects to a remote child's machine and seeds its
        // working state from the loaded session.
        if (invocation.machineId === undefined) {
          unfinishedLocal.push(invocation);
        }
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
    const readMark = this.markChildRead(invocation.childSessionId);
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
          if (invocation.machineId !== undefined) {
            // A remote child whose session did not load has no live state
            // to trust, like a failed read.
            this.seedChildWorkingState({
              childSessionId: invocation.childSessionId,
              taskInvocationId,
              workingState: recovered.remoteSessionLoaded
                ? recovered.remoteWorkingState
                : DroidWorkingState.Idle,
              readMark,
            });
          }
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
        this.stopProcessLeaseRenewal(state);
        state.terminal = true;
        this.signalChildActivity(parentSessionId);
        await this.deps
          .persistTerminalResult({
            taskInvocationId,
            completionReason,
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
        if (invocation.machineId !== undefined) {
          // A failed read gives no live state to trust; a retry that loads
          // the session seeds it again unless a notification came first.
          this.seedChildWorkingState({
            childSessionId: invocation.childSessionId,
            taskInvocationId,
            workingState: DroidWorkingState.Idle,
            readMark,
          });
        }
        this.signalChildActivity(parentSessionId);
      })
      .finally(() => {
        state.recovering = false;
        this.pruneDeliveryState(taskInvocationId);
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
   * cancelling any injection already scheduled for the exact generation.
   */
  untrackBackgroundChild({
    childSessionId,
    taskInvocationId,
  }: {
    childSessionId: string;
    taskInvocationId: string;
  }): void {
    this.clearDeliveryState(taskInvocationId);
    this.releaseChildSubscription({ childSessionId, taskInvocationId });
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

  private releaseChildSubscription({
    childSessionId,
    taskInvocationId,
  }: {
    childSessionId: string;
    taskInvocationId: string;
  }): void {
    if (this.invocationIdByChild.get(childSessionId) !== taskInvocationId) {
      return;
    }
    const state = this.deliveryStateByInvocation.get(taskInvocationId);
    if (state) {
      this.stopProcessLeaseRenewal(state);
    }
    this.turnKeyByChild.delete(childSessionId);
    this.invocationIdByChild.delete(childSessionId);
    const child = this.childActivityByChild.get(childSessionId);
    this.childActivityByChild.delete(childSessionId);
    const unsubscribe = this.unsubscribeByChild.get(childSessionId);
    if (unsubscribe) {
      unsubscribe();
      this.unsubscribeByChild.delete(childSessionId);
    }
    if (child) {
      clearChildTimers(child);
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
      this.pruneDeliveryState(taskInvocationId);
      return;
    }
    if (state.terminal) {
      return;
    }
    const turnMatch = classifyTurnMatch(notification, invocation);
    if (turnMatch === 'different') {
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
    const persistedReason =
      reason ??
      (classification.processExit
        ? AgentTurnCompletionReason.ProcessExit
        : AgentTurnCompletionReason.Error);
    this.persistAndScheduleTerminalOutcome({
      parentSessionId,
      childSessionId,
      taskInvocationId,
      reason,
      completionReason: persistedReason,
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
    completionReason,
  }: {
    parentSessionId: string;
    childSessionId: string;
    taskInvocationId: string;
    reason: AgentTurnCompletionReason | undefined;
    completionReason: AgentTurnCompletionReason;
  }): void {
    const state = this.getDeliveryState(taskInvocationId);
    if (state.terminal) {
      return;
    }
    this.stopProcessLeaseRenewal(state);
    state.terminal = true;
    this.signalChildActivity(parentSessionId);
    void Promise.resolve(
      this.deps.persistTerminalResult({
        taskInvocationId,
        completionReason,
      })
    )
      .catch((error) => {
        logWarn('[Agent] Failed to persist terminal child metadata', {
          sessionId: childSessionId,
          cause: error,
        });
      })
      .finally(() => {
        this.scheduleInjection({
          parentSessionId,
          childSessionId,
          taskInvocationId,
          reason,
        });
      });
  }

  private scheduleInjection({
    parentSessionId,
    childSessionId,
    taskInvocationId,
    reason,
    delayMs = FINAL_OUTPUT_READ_DELAY_MS,
  }: {
    parentSessionId: string;
    childSessionId: string;
    taskInvocationId: string;
    reason: AgentTurnCompletionReason | undefined;
    delayMs?: number;
  }): void {
    if (!this.isInvocationTracked(childSessionId, taskInvocationId)) {
      return;
    }
    const state = this.getDeliveryState(taskInvocationId);
    if (state.injectionTimer || state.inFlight) {
      return;
    }
    const timer = setTimeout(() => {
      state.injectionTimer = undefined;
      void this.inject({
        parentSessionId,
        childSessionId,
        taskInvocationId,
        reason,
      })
        .then((delivered) => {
          if (delivered) {
            state.failedInjectionBatches = 0;
          } else {
            this.rescheduleInjectionAfterFailure({
              parentSessionId,
              childSessionId,
              taskInvocationId,
              reason,
            });
          }
        })
        .catch((error) => {
          logException(
            error,
            '[Agent] Failed to inject background task completion',
            { sessionId: childSessionId, baseSessionId: parentSessionId }
          );
          this.rescheduleInjectionAfterFailure({
            parentSessionId,
            childSessionId,
            taskInvocationId,
            reason,
          });
        });
    }, delayMs);
    timer.unref?.();
    state.injectionTimer = timer;
  }

  private rescheduleInjectionAfterFailure(params: {
    parentSessionId: string;
    childSessionId: string;
    taskInvocationId: string;
    reason: AgentTurnCompletionReason | undefined;
  }): void {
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

  private async inject({
    parentSessionId,
    childSessionId,
    taskInvocationId,
    reason,
  }: {
    parentSessionId: string;
    childSessionId: string;
    taskInvocationId: string;
    reason: AgentTurnCompletionReason | undefined;
  }): Promise<boolean> {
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
      let recoveredCompletionReason: AgentTurnCompletionReason | undefined;
      let recoveredExactOutcome = false;
      for (let attempt = 0; attempt < FINAL_OUTPUT_READ_ATTEMPTS; attempt++) {
        try {
          const recovered = await this.deps.recoverOutcome(invocation);
          finalOutput = recovered.finalOutput;
          recoveredCompletionReason = recovered.completionReason;
          recoveredExactOutcome = recovered.outcome !== null;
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
      // final-output recovery is in flight. Recheck ownership after the await
      // boundary so that stale completion work cannot enqueue a second parent
      // turn after the kill result has already completed the user's request.
      if (this.deliveryStateByInvocation.get(taskInvocationId) !== state) {
        return true;
      }
      const resolvedReason = resolveTaskCompletionReason(
        recoveredCompletionReason ?? reason,
        finalOutput
      );
      const hookHandled = await this.claimAndEmitSubagentStopHook({
        state,
        invocation,
        childSessionId,
        resolvedReason,
        finalOutput,
      });
      if (this.disposed) return true;
      if (!hookHandled) {
        return false;
      }
      if (!state.deliveryEligible) {
        // The ledger is enough to hand this result off later. Release the
        // completed child subscription now so script-owned Tasks that are
        // never handed off do not stay resident for the injector's lifetime.
        this.releaseChildSubscription({
          childSessionId,
          taskInvocationId,
        });
        this.clearDeliveryState(taskInvocationId);
        return true;
      }
      const text = buildBackgroundTaskCompletionPrompt({
        invocation,
        reason: resolvedReason,
        finalOutput,
      });

      // Delivery waits for the completion turn to finish, and that turn's
      // completion reports the parent's usage inclusive of its children, so
      // the child's usage must be folded in first. It is keyed by child, so a
      // redelivery after a failed attempt does not count it twice.
      this.deps.applyChildTokenUsage(childSessionId, parentSessionId);
      const delivered = await this.injectWithRetry({
        parentSessionId,
        childSessionId,
        taskInvocationId: invocation.taskInvocationId,
        text,
      });
      if (this.disposed) return true;
      if (!delivered) {
        return false;
      }

      // Reconcile exact completion metadata after delivery. This no longer
      // serves as the delivery receipt; the stable parent turn does.
      await this.deps.markInjected({
        taskInvocationId,
        completionReason: resolvedReason,
        ...(recoveredExactOutcome ? { exact: true } : {}),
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
      this.pruneDeliveryState(taskInvocationId);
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

  /** Try one bounded notification batch; reconciliation schedules the next. */
  private async injectWithRetry({
    parentSessionId,
    childSessionId,
    taskInvocationId,
    text,
  }: {
    parentSessionId: string;
    childSessionId: string;
    taskInvocationId: string;
    text: string;
  }): Promise<boolean> {
    for (let attempt = 1; attempt <= INJECTION_MAX_ATTEMPTS; attempt++) {
      if (this.disposed) return true;
      try {
        // The default end-of-turn queue placement defers the message when the
        // parent is mid-turn instead of interrupting it.
        await this.deps.deliverToParent({
          parentSessionId,
          messageId: buildTaskCompletionTurnMessageId(taskInvocationId),
          text,
        });
        return true;
      } catch (error) {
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
        await sleep(INJECTION_RETRY_DELAY_MS);
      }
    }
    return false;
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

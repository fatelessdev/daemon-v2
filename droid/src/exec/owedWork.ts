import { isDeepStrictEqual } from 'node:util';

import {
  AgentTurnCompletionReason,
  DroidIdleActivity,
  DroidWorkingState,
  InterruptReason,
  type WorkingStateActivity,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  MessageRole as SessionMessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  ToolExecutionMode,
  type ClientRequestAttribution,
} from '@factory/droid-sdk-core/protocol/shared';
import { EnvironmentVariable } from '@factory/environment';
import { logException, logWarn } from '@factory/logging';
import { buildTaskCompletionTurnMessageId } from '@factory/utils/session';

import { EndOfTurnContinuationAction } from '@/core/enums';
import type { EndOfTurnContinuationResult } from '@/core/types';
import { getEnv } from '@/environment';
import {
  OwedCompletionDrainAbandonReason,
  OwedWorkBoundType,
  OwedWorkKind,
} from '@/exec/enums';
import type {
  OwedWorkAbandonment,
  OwedWorkBound,
  OwedWorkDrainDeps,
  OwedWorkEvaluation,
  OwedWorkItem,
  OwedWorkReminder,
  OwedWorkSettlement,
  OwedWorkSource,
  TurnArrivalSignal,
} from '@/exec/types';
import { canReadFilesOpenForWriting } from '@/perf-engine/procfs';
import { getScriptRunsStoppedAtSessionCloseNoticeText } from '@/repl/ScriptRunPolicy';
import { getScriptRunsIfStarted } from '@/repl/ScriptRuns';
import { getEffectiveToolExecutionMode } from '@/repl/settings';
import { getAgentEnvironmentVariable } from '@/runtime/agent/AgentRuntimeScope';
import type { AgentProcessHost } from '@/runtime/agent/types';
import { isWorkstreamWakeDeadlineArmed } from '@/services/ambient/workstreamWakeGate';
import {
  buildBackgroundExecuteCompletionTurnId,
  buildBackgroundExecuteStillRunningReminder,
  deliverBackgroundExecuteCompletion,
  describeBackgroundLifetime,
  formatWakeDuration,
  getBackgroundExecuteKeepAliveDeadlineMs,
  getBackgroundExecuteKeepAliveMaxMs,
  getBackgroundExecuteReminderMs,
  getRunningOwedWakes,
  buildTimeLimitHeldTurnReminder,
} from '@/services/backgroundExecuteWakes';
import { backgroundProcessTracker } from '@/services/BackgroundProcessTracker';
import { getConversationStateManager } from '@/services/ConversationStateManager';
import { queueSessionTurn } from '@/services/daemon/sessionTurnDelivery';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import {
  BackgroundExecuteStoppedBy,
  OwedCompletionReminderCause,
  OwedCompletionWakeState,
} from '@/services/enums';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { getBackgroundTaskCompletionInjector } from '@/services/task-invocations/BackgroundTaskCompletionInjector';
import {
  endTaskInvocation,
  getBackgroundTaskCompletionCandidatesForParent,
  isResumableTaskInvocationStatus,
} from '@/services/task-invocations/taskInvocationStore';
import type { OwedCompletionWake } from '@/services/types';
import { isPermissionDenialTurnReason } from '@/utils/agentTurnCompletion';
import { SHUTDOWN_HOOK_PRIORITY } from '@/utils/constants';
import { ShutdownSignal } from '@/utils/enums';
import { getSignalExitCode } from '@/utils/shutdownCoordinator';
import { generateUUID } from '@/utils/uuid';

/**
 * How long an owed background Task with no working child may hold the run.
 * Terminal children inject within seconds (bounded by the injector's read
 * retries and reconciliation backoff), so a silent stretch this long means
 * the completion can no longer arrive in this process (e.g. the child was
 * reaped).
 */
const BACKGROUND_TASK_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const OWED_WORK_POLL_INTERVAL_MS = 500;
/**
 * Completion turns that keep failing indicate a systemic fault (auth loss,
 * provider outage) that retrying cannot fix; stop instead of looping forever
 * against the injector's unbounded reconciliation.
 */
const OWED_WORK_MAX_CONSECUTIVE_TURN_FAILURES = 3;

/**
 * How long a one-shot exec's exit drain waits for an injected background
 * completion turn's durable outcome with no turn progress (model output or
 * tool activity), measured from when the drain reads it. Overridable via
 * FACTORY_ONE_SHOT_COMPLETION_OUTCOME_TIMEOUT_MS, read from the agent's
 * process host per use, so tests can exercise it without waiting.
 *
 * It must exceed the longest single LLM request (the proxy ends a stream at
 * LLM_PROXY_MAX_STREAM_DEADLINE_MS, just under 30 minutes): a request whose
 * reasoning is hidden can stream nothing visible until it answers, and that
 * must not read as a stalled turn.
 */
const ONE_SHOT_COMPLETION_OUTCOME_TIMEOUT_MS = 35 * 60 * 1000;

export function getOneShotCompletionOutcomeTimeoutMs(): number {
  const parsed = Number.parseInt(
    getAgentEnvironmentVariable(
      EnvironmentVariable.FACTORY_ONE_SHOT_COMPLETION_OUTCOME_TIMEOUT_MS
    ) ?? '',
    10
  );
  return parsed > 0 ? parsed : ONE_SHOT_COMPLETION_OUTCOME_TIMEOUT_MS;
}

const ABANDON_REASON_DESCRIPTIONS: Record<
  Exclude<
    OwedCompletionDrainAbandonReason,
    | OwedCompletionDrainAbandonReason.BackgroundExecuteCap
    | OwedCompletionDrainAbandonReason.CompletionTurnStalled
  >,
  string
> = {
  [OwedCompletionDrainAbandonReason.IdleTimeout]:
    'no completion arrived after the subagents stopped working',
  [OwedCompletionDrainAbandonReason.StalledChild]:
    'a subagent stopped making progress',
  [OwedCompletionDrainAbandonReason.TurnFailures]:
    'completion turns kept failing',
  [OwedCompletionDrainAbandonReason.EndedTurnAfterReminder]:
    'the agent ended its turn again after the still-running reminder while they showed no activity',
  [OwedCompletionDrainAbandonReason.MainTurnFailed]:
    'the main turn did not complete',
  [OwedCompletionDrainAbandonReason.PermissionDenied]:
    'a turn ended on a denied permission',
  [OwedCompletionDrainAbandonReason.CompletionTurnFailed]:
    'a completion turn did not complete',
  [OwedCompletionDrainAbandonReason.Interrupted]: 'droid exec was interrupted',
  [OwedCompletionDrainAbandonReason.InputClosed]: 'the input stream closed',
  [OwedCompletionDrainAbandonReason.WaitFailed]: 'waiting for them failed',
  [OwedCompletionDrainAbandonReason.ScriptRunNotAwaited]:
    'the model ended its turn without waiting for or stopping them, so they were stopped when the session closed',
};

function describeAbandonReason(
  reason: OwedCompletionDrainAbandonReason
): string {
  // Budgets are read from the environment when the notice prints.
  switch (reason) {
    case OwedCompletionDrainAbandonReason.BackgroundExecuteCap:
      return `still running ${formatWakeDuration(getBackgroundExecuteKeepAliveMaxMs())} after it started`;
    case OwedCompletionDrainAbandonReason.CompletionTurnStalled:
      return `a completion turn showed no model output or tool activity for ${formatWakeDuration(getOneShotCompletionOutcomeTimeoutMs())}`;
    default:
      return ABANDON_REASON_DESCRIPTIONS[reason];
  }
}

/**
 * Wakes a host's waiting drain when a completion turn arrives. One waiter at
 * a time: the drain is the only consumer.
 */
export function createTurnArrivalSignal(): TurnArrivalSignal {
  let waiter: (() => void) | undefined;
  return {
    notify: () => {
      const current = waiter;
      waiter = undefined;
      current?.();
    },
    wait: (timeoutMs) =>
      new Promise<void>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (): void => {
          if (waiter === finish) {
            waiter = undefined;
          }
          clearTimeout(timer);
          resolve();
        };
        waiter = finish;
        timer = setTimeout(finish, timeoutMs);
        timer.unref?.();
      }),
  };
}

function undeliveredBackgroundInvocations(params: {
  sessionId: string;
  deliveredMessageIds: ReadonlySet<string>;
}) {
  return getBackgroundTaskCompletionCandidatesForParent(
    params.sessionId
  ).filter(
    (invocation) =>
      !params.deliveredMessageIds.has(
        buildTaskCompletionTurnMessageId(invocation.taskInvocationId)
      )
  );
}

function owedBackgroundInvocations(
  params: Parameters<typeof undeliveredBackgroundInvocations>[0]
) {
  const completionInjector = getBackgroundTaskCompletionInjector();
  return undeliveredBackgroundInvocations(params).filter((invocation) =>
    completionInjector.isParentCompletionOwed(invocation.taskInvocationId)
  );
}

/**
 * Owed background Task completions. Execution status comes from the durable
 * invocation ledger, while the injector keeps parent-delivery ownership alive
 * until the stable completion turn finishes; the delivered set closes the
 * brief gap before untracking.
 */
function createBackgroundTaskOwedWorkSource(params: {
  sessionId: string;
  deliveredMessageIds: ReadonlySet<string>;
  idleTimeoutMs?: number;
  /** Whether Fusion behavior applies to the session now. */
  isFusionContext: () => boolean;
}): OwedWorkSource {
  const idleTimeoutMs = params.idleTimeoutMs ?? BACKGROUND_TASK_IDLE_TIMEOUT_MS;
  return {
    kind: OwedWorkKind.BackgroundTask,
    releasedByFailedCompletionTurn: false,
    noticeNoun: 'background Task completion(s)',
    noticeConsequence:
      "the Tasks' ledger entries are now marked cancelled (process exit)",
    list: () => {
      const completionInjector = getBackgroundTaskCompletionInjector();
      // The same bound as the foreground subagent watchdog, so a quiet
      // stretch survives equally in both launch modes.
      const activityTimeoutMs =
        getSettingsService().getSubagentInactivityTimeout();
      return owedBackgroundInvocations(params).map((invocation) => {
        const liveness = completionInjector.getBackgroundChildLiveness(
          invocation,
          { countAwaitedResume: params.isFusionContext() }
        );
        // A working child's progress is any notification from it that
        // isChildProgressNotification accepts, including the heartbeat a
        // quiet foreground command sends; the working state
        // alone is a status flag, not proof of progress. A child waiting on a
        // permission gets the same bound, because nobody answers prompts in
        // exec and an automatic answer lands at once.
        const working = liveness?.working === true;
        return {
          id: invocation.taskInvocationId,
          arriving: false,
          progressToken: working ? String(liveness.lastNotificationAtMs) : '',
          bounds: [
            working
              ? {
                  type: OwedWorkBoundType.Inactivity,
                  timeoutMs: activityTimeoutMs,
                  reason: OwedCompletionDrainAbandonReason.StalledChild,
                }
              : {
                  type: OwedWorkBoundType.Inactivity,
                  timeoutMs: idleTimeoutMs,
                  reason: OwedCompletionDrainAbandonReason.IdleTimeout,
                },
          ],
        };
      });
    },
    // The children die with this process, so their ledger records must not
    // stay Running (they would render as phantom running tasks); terminal
    // children keep their exact reason.
    settleOnExit: async () => {
      const unfinished = undeliveredBackgroundInvocations(params).filter(
        (invocation) => isResumableTaskInvocationStatus(invocation.status)
      );
      for (const invocation of unfinished) {
        try {
          await endTaskInvocation({
            taskInvocationId: invocation.taskInvocationId,
            completion: { reason: AgentTurnCompletionReason.ProcessExit },
          });
        } catch (error) {
          logException(
            error,
            '[Daemon] Failed to terminalize owed background invocation',
            // The child session id doubles as the task id across the Task tools.
            { sessionId: params.sessionId, taskId: invocation.childSessionId }
          );
        }
      }
    },
  };
}

/**
 * Promised background Execute completions, from the process tracker. An
 * exited command's completion is already on its way, so it always holds.
 * Each running command gets one reminder for its whole life. For an exec
 * root, a command's activity (log growth and, on Linux, file writes) is its
 * progress: a quiet command is reminded, and a turn ending after that
 * reminder stops the wait for it once it has gone a reminder interval
 * without activity. Its keep-alive budget, measured from its start, brings
 * the reminder to a command still active when it runs out, and the turn end
 * after that reminder releases it; a command reminded earlier was told the
 * budget, so it ends the wait for that command outright.
 */
function createBackgroundExecuteOwedWorkSource(params: {
  sessionId: string;
  /** Whether Fusion behavior applies to the session now. */
  isFusionContext: () => boolean;
  /**
   * Set for a held single turn: the command's activity is not progress and
   * nothing caps the hold, so the reminder comes a full interval after the
   * turn tried to end even for a command that stays active, the next turn
   * end releases it, and it is handed to the turn instead of queued as an
   * LLM-only turn.
   */
  heldTurn?: {
    /** Wakes the held turn no longer waits for. */
    isReleased: (wake: OwedCompletionWake) => boolean;
    deliverReminder: (text: string) => Promise<void>;
  };
}): OwedWorkSource {
  const { heldTurn } = params;
  const owedWakes = () =>
    backgroundProcessTracker
      .getOwedCompletionWakes(params.sessionId)
      .filter((wake) => !heldTurn?.isReleased(wake));
  const deliverReminder: (
    text: string,
    requestAttribution?: ClientRequestAttribution
  ) => Promise<void> =
    heldTurn?.deliverReminder ??
    (async (text, requestAttribution) => {
      await queueSessionTurn({
        client: getTuiDaemonAdapter(),
        requestAttribution,
        sessionId: params.sessionId,
        messageId: `background-execute-reminder:${generateUUID()}`,
        text,
        role: SessionMessageRole.User,
        visibility: MessageVisibility.LLMOnly,
      });
    });
  // Items are commands, not processes: a PID is reused once its process
  // exits, and a replacement must not inherit the released command's clock.
  const runningWakes = (itemIds: readonly string[]) =>
    getRunningOwedWakes(
      owedWakes().filter((wake) => itemIds.includes(wake.toolUseId))
    );
  return {
    kind: OwedWorkKind.BackgroundExecute,
    // Only the model keeps these waiting: a denied completion turn is most
    // often a denied `kill` of one of them, and after an errored one the
    // model can no longer act on a result, so holding the run for up to the
    // keep-alive budget helps nobody.
    releasedByFailedCompletionTurn: true,
    noticeNoun: 'background Execute completion(s)',
    // Names the setting for whoever reads exec stderr; the reminder omits it.
    noticeConsequence: `still-running commands ${describeBackgroundLifetime({ plural: true })}${
      getEnv().extras.preserveBackgroundProcesses
        ? ` (${EnvironmentVariable.FACTORY_PRESERVE_BACKGROUND_PROCESSES})`
        : ''
    }`,
    list: () =>
      owedWakes().map((wake) => {
        const item = {
          id: wake.toolUseId,
          arriving: wake.state !== OwedCompletionWakeState.Running,
          reminded: wake.remindedFor !== undefined,
        };
        if (heldTurn) {
          return {
            ...item,
            releasedAtTurnEnd:
              OwedCompletionDrainAbandonReason.EndedTurnAfterReminder,
            bounds: [],
          };
        }
        return {
          ...item,
          progressToken: String(wake.lastActivityAtMs),
          remindByMs:
            wake.remindedFor === undefined
              ? getBackgroundExecuteKeepAliveDeadlineMs(wake)
              : undefined,
          releasedAtTurnEnd:
            wake.remindedFor === OwedCompletionReminderCause.Budget
              ? OwedCompletionDrainAbandonReason.BackgroundExecuteCap
              : undefined,
          bounds:
            wake.remindedFor === OwedCompletionReminderCause.Quiet
              ? [
                  {
                    type: OwedWorkBoundType.Deadline,
                    atMs: getBackgroundExecuteKeepAliveDeadlineMs(wake),
                    reason:
                      OwedCompletionDrainAbandonReason.BackgroundExecuteCap,
                  },
                ]
              : [],
        };
      }),
    reminder: {
      afterQuietMs: getBackgroundExecuteReminderMs(),
      // The 1s exit poll may not have seen a kill the model ran just before
      // ending its turn, or an exit just before the reminder came due.
      refresh: (itemIds) =>
        backgroundProcessTracker.detectOwedWakeExits(params.sessionId, itemIds),
      // Without open files to read, log growth is the only activity.
      ...(!heldTurn && canReadFilesOpenForWriting()
        ? {
            progressSampler: {
              sampleWhenDue: () =>
                backgroundProcessTracker.sampleOwedWakeActivityWhenDue(),
              sample: () => backgroundProcessTracker.sampleOwedWakeActivity(),
            },
          }
        : {}),
      deliver: async (itemIds, nowMs) => {
        const wakes = runningWakes(itemIds);
        if (wakes.length === 0) return;
        const scriptOnly =
          getEffectiveToolExecutionMode() === ToolExecutionMode.ScriptOnly;
        // A held turn waits past the budget, so it never spends one. For an
        // exec root, a command past its budget gets a different reminder
        // from one that is merely quiet, and both can come due in one step.
        const causeOf = (
          wake: OwedCompletionWake
        ): OwedCompletionReminderCause =>
          heldTurn
            ? OwedCompletionReminderCause.HeldTurn
            : nowMs >= getBackgroundExecuteKeepAliveDeadlineMs(wake)
              ? OwedCompletionReminderCause.Budget
              : OwedCompletionReminderCause.Quiet;
        const groups = Object.values(OwedCompletionReminderCause)
          .map(
            (cause) =>
              [cause, wakes.filter((wake) => causeOf(wake) === cause)] as const
          )
          .filter(([, group]) => group.length > 0);
        // One decision turn must see every command marked reminded here.
        // Separate turns could release the second group's commands when
        // the first group's turn ends, before the model has seen them.
        // The host can fold queued notices into one inference, and a held
        // turn accepts just one reminder. Keep the batch intact; mixed
        // producers must not inherit whichever caller happens to come first.
        const requestAttribution = wakes[0]?.requestAttribution;
        const sameProducer = wakes.every((wake) =>
          isDeepStrictEqual(requestAttribution, wake.requestAttribution)
        );
        await deliverReminder(
          groups
            .map(([cause, group]) =>
              buildBackgroundExecuteStillRunningReminder({
                runningWakes: group,
                nowMs,
                cause,
                scriptOnly,
                fusionContext: params.isFusionContext(),
              })
            )
            .join('\n'),
          sameProducer ? requestAttribution : undefined
        );
        for (const [cause, group] of groups) {
          backgroundProcessTracker.markOwedCompletionWakesReminded(
            params.sessionId,
            group.map((wake) => wake.toolUseId),
            cause
          );
        }
      },
    },
  };
}

/**
 * Tool-use ids of Script runs stopped at session close, keyed by the sessions
 * whose exec settlement reports them. Only a Script owed-work source adds a
 * session, so hosts without one (the daemon) keep nothing.
 */
const scriptRunsStoppedAtSessionClose = new Map<string, Set<string>>();

/**
 * Stop the session's Script runs still evaluating because its host is closing
 * the session, and persist one LLM-only notice naming them. The notice is
 * their terminal publication, so recovery does not announce them again. An
 * exec process also names them in its exit notice.
 *
 * A `kill` also closes the Tasks those runs detached, for a session nothing
 * reads after this turn. Either strength resolves with the outer Script
 * calls it left `cancelled`, the ones its notice names.
 */
export async function stopScriptRunsAtSessionClose(
  sessionId: string,
  cancellation: 'interrupt' | 'kill'
): Promise<string[]> {
  const scriptRuns = getScriptRunsIfStarted();
  if (!scriptRuns || scriptRuns.runningScripts(sessionId).length === 0) {
    return [];
  }
  let stoppedScriptCalls: string[] = [];
  try {
    // An automatic cleanup, not a stop of the agent: its runs take the
    // ordinary cancellation receipt on purpose, and its notice is its own.
    const stopped = await scriptRuns.interruptSession(
      sessionId,
      InterruptReason.User,
      {
        cancellation,
        formatNotice: (states, _reason, carried) =>
          getScriptRunsStoppedAtSessionCloseNoticeText(states, carried),
      }
    );
    stoppedScriptCalls = stopped.map((state) => state.toolUseId);
    const reported = scriptRunsStoppedAtSessionClose.get(sessionId);
    for (const state of stopped) reported?.add(state.toolUseId);
    await scriptRuns.publishInterruptNotice(sessionId, (action) =>
      getConversationStateManager().updateAction(action)
    );
  } catch (error) {
    logWarn('[Daemon] Failed to stop Script runs at session close', {
      cause: error,
    });
  }
  return stoppedScriptCalls;
}

/**
 * Script runs the run never waits for, so their items are due at once and
 * never hold it: runs still evaluating, and runs already stopped at session
 * close, such as those a session closed after its turn stops once the model
 * ignores their one reminder (see `createScriptRunsOutliveTurnContinuation`).
 * Each is named once in the exit notice, then any still running is stopped.
 */
function createScriptRunOwedWorkSource(params: {
  sessionId: string;
}): OwedWorkSource {
  const stopped = new Set<string>();
  scriptRunsStoppedAtSessionClose.set(params.sessionId, stopped);
  return {
    kind: OwedWorkKind.ScriptRun,
    releasedByFailedCompletionTurn: false,
    noticeNoun: 'Script result(s)',
    noticeListsItems: true,
    noticeConsequence:
      'Scripts still running are stopped when droid exec exits',
    list: () =>
      [
        ...new Set([
          ...stopped,
          ...(
            getScriptRunsIfStarted()?.runningScripts(params.sessionId) ?? []
          ).map((run) => run.toolCallId),
        ]),
      ].map((id) => ({
        id,
        arriving: false,
        bounds: [
          {
            type: OwedWorkBoundType.Deadline,
            atMs: 0,
            reason: OwedCompletionDrainAbandonReason.ScriptRunNotAwaited,
          },
        ],
      })),
    settleOnExit: async () => {
      await stopScriptRunsAtSessionClose(params.sessionId, 'interrupt');
      if (scriptRunsStoppedAtSessionClose.get(params.sessionId) === stopped) {
        scriptRunsStoppedAtSessionClose.delete(params.sessionId);
      }
    },
  };
}

/**
 * The completion turn the session queued for an owed completion wake, if it
 * queued one. The tracker owns the wake from its command's start until the
 * delivery settles, after that turn's own Idle.
 */
function queuedWakeTurnId(wake: OwedCompletionWake): string | undefined {
  return wake.state === OwedCompletionWakeState.Queued
    ? buildBackgroundExecuteCompletionTurnId(wake.toolUseId)
    : undefined;
}

/**
 * How many of its Script runs the session is still owed, by the lifecycle's
 * rule (`RunLifecycleCore.countOwedRuns`); `releases` accepts a completion
 * turn the session queued for a run. A run an interrupt stopped owes none.
 */
function countOwedScriptRuns(
  sessionId: string,
  releases: (turnId: string) => boolean
): number {
  return getScriptRunsIfStarted()?.countOwedRuns(sessionId, releases) ?? 0;
}

/**
 * Whether the session's direct Task children owe it a turn they will start
 * on their own and it has not queued. A queued completion turn reports its
 * own working states, and its delivery settles only after that turn's own
 * Idle. A child waiting on a permission prompt is left out, like a
 * background command past its keep-alive budget: an answer is a human's to
 * give, so its wait must not keep the machine active. The result a Script
 * that called Task still owes is that run's own ({@link countOwedScriptRuns}),
 * which alone knows that a run an interrupt stopped owes none.
 */
function childrenOweTurn(sessionId: string): boolean {
  const { running, completionOwed } =
    getBackgroundTaskCompletionInjector().getChildActivity(sessionId);
  return running || completionOwed;
}

/**
 * For each background Task result the ledger names that the injector still
 * owns, the completion turn the session queued for it, if it queued one.
 * The injector owns a result from its Task's start until the delivery
 * settles, after that turn's own Idle.
 */
function ownedTaskResultTurnIds(sessionId: string): Array<string | undefined> {
  const completionInjector = getBackgroundTaskCompletionInjector();
  return owedBackgroundInvocations({
    sessionId,
    deliveredMessageIds: new Set(),
  }).map(({ taskInvocationId }) =>
    completionInjector.isParentCompletionTurnQueued(taskInvocationId)
      ? buildTaskCompletionTurnMessageId(taskInvocationId)
      : undefined
  );
}

/**
 * The part of {@link isAwaitingBackgroundWork} the session started itself:
 * - a background Execute whose completion wake is owed. It starts a turn only
 *   within its keep-alive budget, as an exec root waits on it: while it runs
 *   inside that budget or, once it exited inside it, until its completion
 *   turn is queued. A dev server left running would otherwise keep its
 *   session Waiting for good. A queued wake is left out: its turn is the
 *   session's own and reports its own working states, and the wake stays
 *   tracked until that turn's outcome is durable, after the turn's own Idle;
 * - a Script run ({@link countOwedScriptRuns}) until its completion turn is
 *   queued, for the same reason;
 * - a Workstreams orchestrator's armed wake deadline for the agent messages
 *   it deferred.
 * A mission agent's hosted status reads it (`registerOwnBackgroundWorkSource`).
 */
export function isAwaitingOwnBackgroundWork(sessionId: string): boolean {
  const nowMs = Date.now();
  return (
    backgroundProcessTracker
      .getOwedCompletionWakes(sessionId)
      .some(
        (wake) =>
          queuedWakeTurnId(wake) === undefined &&
          (wake.exitedAtMs ?? nowMs) <
            getBackgroundExecuteKeepAliveDeadlineMs(wake)
      ) ||
    countOwedScriptRuns(sessionId, () => true) > 0 ||
    isWorkstreamWakeDeadlineArmed(sessionId)
  );
}

/**
 * Whether a background Execute, Task or Script completion is queued as a turn
 * of the session. Each kind reads the queued turns
 * {@link countOwedBackgroundWork} holds: a Task's are its owned ledger
 * results, not its child's latest invocation, since a completion turn can
 * resume that child before its own delivery settles.
 */
export function hasQueuedBackgroundCompletion(sessionId: string): boolean {
  return (
    backgroundProcessTracker
      .getOwedCompletionWakes(sessionId)
      .some((wake) => wake.state === OwedCompletionWakeState.Queued) ||
    (getScriptRunsIfStarted()?.completionQueued(sessionId) ?? false) ||
    ownedTaskResultTurnIds(sessionId).some((turnId) => turnId !== undefined)
  );
}

/**
 * The activity projection: whether some background work will start a turn of
 * the session, its own ({@link isAwaitingOwnBackgroundWork}) or its direct
 * Task children's ({@link childrenOweTurn}). Each Idle report and
 * LoadSession result carries it as `activity: awaiting_background_work`,
 * which drives the Waiting display, keep-awake, and the remote activity
 * clock. Orthogonal to the working state: an Idle session can owe work. It
 * reads no transcript or ledger, so the Idle's re-check can poll it.
 */
export function isAwaitingBackgroundWork(sessionId: string): boolean {
  return isAwaitingOwnBackgroundWork(sessionId) || childrenOweTurn(sessionId);
}

/** The refinement reported beside `state`; see WorkingStateActivitySchema. */
export function reportedActivity(
  sessionId: string,
  state: DroidWorkingState
): WorkingStateActivity | undefined {
  if (state === DroidWorkingState.Authenticating) return state;
  return state === DroidWorkingState.Idle && isAwaitingBackgroundWork(sessionId)
    ? DroidIdleActivity.AwaitingBackgroundWork
    : undefined;
}

/**
 * The count projection: how much background work the session's agent process
 * still runs or owes it. Each Idle report and LoadSession result carries it
 * as `backgroundWork`, and the daemon lists it, so ArchiveAgent and
 * InterruptAgent can tell an idle agent that still runs something:
 * - each owed completion wake, whatever its keep-alive budget, and each
 *   background command without one;
 * - each Script run still owed ({@link countOwedScriptRuns});
 * - each background Task result still owed ({@link ownedTaskResultTurnIds}),
 *   and at least 1 while the children owe a turn: that also covers children
 *   the ledger does not name (one a Script launched, one a background Script
 *   awaits). The Script's own result is its run's, counted above;
 * - an armed Workstreams wake deadline.
 * One event releases a completion wake, a Script run or a Task result: its
 * completion turn's outcome on record. Queuing that turn releases nothing,
 * since it can wait behind its durable-outcome lookup, a stop or a
 * compaction while the session reads Idle. Its producer owns the completion
 * until the delivery settles, after the turn's own Idle, and the turn writes
 * its outcome before that Idle, so that Idle already counts without it. Only
 * a queued turn can have run, so the transcript is read for no other: once
 * for all the turns the session has queued, and not at all when it has none.
 * It counts all the work {@link isAwaitingBackgroundWork} reads, so a Waiting
 * session always counts at least 1.
 */
export function countOwedBackgroundWork(sessionId: string): number {
  const owedWakes = backgroundProcessTracker.getOwedCompletionWakes(sessionId);
  const owedPids = new Set(owedWakes.map((wake) => wake.pid));
  const unowedCommands = backgroundProcessTracker
    .getProcesses(sessionId)
    .filter((tracked) => !owedPids.has(tracked.pid)).length;
  const wakeTurnIds = owedWakes.map(queuedWakeTurnId);
  const taskTurnIds = ownedTaskResultTurnIds(sessionId);
  const queuedTurnIds = new Set(
    [
      ...wakeTurnIds,
      ...taskTurnIds,
      ...(getScriptRunsIfStarted()?.heldCompletionTurnIds(sessionId) ?? []),
    ].flatMap((turnId) => turnId ?? [])
  );
  const recordedTurnIds =
    queuedTurnIds.size > 0
      ? getSessionService().readAgentTurnOutcomeTurnIdsSync({
          sessionId,
          turnIds: queuedTurnIds,
        })
      : new Set<string>();
  const owed = (turnId: string | undefined): boolean =>
    turnId === undefined || !recordedTurnIds.has(turnId);
  return (
    wakeTurnIds.filter(owed).length +
    unowedCommands +
    countOwedScriptRuns(sessionId, (turnId) => recordedTurnIds.has(turnId)) +
    Math.max(
      taskTurnIds.filter(owed).length,
      childrenOweTurn(sessionId) ? 1 : 0
    ) +
    (isWorkstreamWakeDeadlineArmed(sessionId) ? 1 : 0)
  );
}

/**
 * Tells a session that was just loaded about each of its background Execute
 * commands that was running when Droid stopped to restart on an update,
 * through the completion turn the stopped process owed the session. The
 * turn runs for no caller: whoever loads the session did not start the
 * command.
 */
export function deliverUpdateStopExecuteCompletions(sessionId: string): void {
  backgroundProcessTracker.deliverUpdateStopCompletions(
    sessionId,
    async ({ toolUseId }) => {
      await deliverBackgroundExecuteCompletion({
        client: getTuiDaemonAdapter(),
        parentSessionId: sessionId,
        toolCallId: toolUseId,
        // The store is writable from inside an Execute sandbox, so a path
        // read from it is not the host's to open.
        outputFile: undefined,
        // The process that would have read the exit is the one that stopped.
        exitStatus: { kind: 'unknown' },
        // Nor did it record whether its kill found the command still running.
        stoppedBy: BackgroundExecuteStoppedBy.UnknownAtUpdateStop,
        asSystemReminder: false,
        admit: () =>
          backgroundProcessTracker.isCompletionOwed(sessionId, toolUseId),
        onAdmitted: () =>
          backgroundProcessTracker.markOwedCompletionQueued({
            sessionId,
            toolUseId,
          }),
      });
    }
  );
}

/** Every kind of owed work a one-shot exec settles, in notice order. */
export function createOwedWorkSources(
  params: Parameters<typeof createBackgroundTaskOwedWorkSource>[0]
): OwedWorkSource[] {
  return [
    createBackgroundTaskOwedWorkSource(params),
    createBackgroundExecuteOwedWorkSource(params),
    createScriptRunOwedWorkSource(params),
  ];
}

interface OwedItemClock {
  progressToken: string | undefined;
  progressAtMs: number;
  /** A turn ended after its reminder while it still showed progress. */
  releaseWhenQuiet: boolean;
  abandoned: boolean;
}

function boundRemainingMs(
  bound: OwedWorkBound,
  clock: OwedItemClock,
  nowMs: number
): number {
  return bound.type === OwedWorkBoundType.Inactivity
    ? bound.timeoutMs - (nowMs - clock.progressAtMs)
    : bound.atMs - nowMs;
}

/**
 * Time until an item's reminder is due (once it is quiet, or at its
 * `remindByMs`) or, once a turn has ended after that reminder, its release
 * for being quiet; Infinity for a reminded item no turn has ended after yet.
 */
function decisionRemainingMs(
  reminder: OwedWorkReminder,
  item: OwedWorkItem,
  clock: OwedItemClock,
  nowMs: number
): number {
  const quietRemainingMs = reminder.afterQuietMs - (nowMs - clock.progressAtMs);
  if (item.reminded === true) {
    return clock.releaseWhenQuiet ? quietRemainingMs : Number.POSITIVE_INFINITY;
  }
  return Math.min(
    quietRemainingMs,
    (item.remindByMs ?? Number.POSITIVE_INFINITY) - nowMs
  );
}

/** What an evaluation at one instant does with an item it still holds. */
type HeldItemVerdict =
  | { abandon: OwedCompletionDrainAbandonReason; waitedMs?: number }
  | { abandon?: undefined; remind: boolean; nextCheckInMs: number };

function judgeHeldItem(
  reminder: OwedWorkReminder | undefined,
  item: OwedWorkItem,
  clock: OwedItemClock,
  nowMs: number
): HeldItemVerdict {
  const trippedBound = item.bounds.find(
    (bound) => boundRemainingMs(bound, clock, nowMs) <= 0
  );
  if (trippedBound) {
    return {
      abandon: trippedBound.reason,
      ...(trippedBound.type === OwedWorkBoundType.Inactivity
        ? { waitedMs: nowMs - clock.progressAtMs }
        : {}),
    };
  }
  const decisionMs = reminder
    ? decisionRemainingMs(reminder, item, clock, nowMs)
    : Number.POSITIVE_INFINITY;
  if (item.reminded === true && decisionMs <= 0) {
    return { abandon: OwedCompletionDrainAbandonReason.EndedTurnAfterReminder };
  }
  return {
    remind: decisionMs <= 0,
    nextCheckInMs: Math.min(
      decisionMs <= 0 ? Number.POSITIVE_INFINITY : decisionMs,
      ...item.bounds.map((bound) => boundRemainingMs(bound, clock, nowMs))
    ),
  };
}

/**
 * Per-item clocks for owed work. Use it wherever a run decides how long to
 * hold for owed background work, so every holder shares one policy: each
 * item is bounded on its own clock, abandonment is per item, a kind's
 * reminder fires once per item after it goes quiet or at its `remindByMs`,
 * and once a turn has ended after that, the item is released when it is
 * quiet again (or at that turn end, for an item released there).
 */
class OwedWorkTracker {
  private readonly clocks = new Map<string, OwedItemClock>();

  private readonly sources: readonly OwedWorkSource[];

  constructor(sources: readonly OwedWorkSource[]) {
    this.sources = sources;
  }

  /**
   * A turn ran from `startedAtMs` to `endedAtMs`. Item clocks pause for the
   * turn rather than restart, because a busy parent can delay a delivery but
   * is no evidence that any other item made progress. Ending the turn with a
   * reminded item still running is the model leaving it to finish on its
   * own: one that made no progress for its reminder's interval, or that is
   * released at the turn end, is released now, and one still making
   * progress is released once it is that quiet.
   */
  async noteTurnRan(
    startedAtMs: number,
    endedAtMs: number
  ): Promise<OwedWorkAbandonment[]> {
    this.pauseClocks(startedAtMs, endedAtMs);
    const abandonments: OwedWorkAbandonment[] = [];
    for (const source of this.sources) {
      const { reminder } = source;
      if (!reminder) continue;
      const reminded = () =>
        this.heldItems(source, endedAtMs).filter(
          ({ item }) => item.reminded === true
        );
      await this.probe(
        reminder,
        reminded().map(({ item }) => item.id)
      );
      const released = new Map<OwedCompletionDrainAbandonReason, string[]>();
      for (const { item, clock } of reminded()) {
        if (
          item.releasedAtTurnEnd === undefined &&
          endedAtMs - clock.progressAtMs < reminder.afterQuietMs
        ) {
          clock.releaseWhenQuiet = true;
          continue;
        }
        clock.abandoned = true;
        const reason =
          item.releasedAtTurnEnd ??
          OwedCompletionDrainAbandonReason.EndedTurnAfterReminder;
        released.set(reason, [...(released.get(reason) ?? []), item.id]);
      }
      for (const [reason, itemIds] of released) {
        abandonments.push({ kind: source.kind, reason, itemIds });
      }
    }
    return abandonments;
  }

  /** Item clocks do not run from `startedAtMs` to `endedAtMs`. */
  pauseClocks(startedAtMs: number, endedAtMs: number): void {
    for (const clock of this.clocks.values()) {
      clock.progressAtMs = Math.min(
        endedAtMs,
        clock.progressAtMs + (endedAtMs - startedAtMs)
      );
    }
  }

  /** Abandon the current items of every kind a failed completion turn releases. */
  releaseOnFailedCompletionTurn(
    failureReason: AgentTurnCompletionReason,
    nowMs: number
  ): OwedWorkAbandonment[] {
    return this.abandonCurrent(
      this.sources.filter((source) => source.releasedByFailedCompletionTurn),
      isPermissionDenialTurnReason(failureReason)
        ? OwedCompletionDrainAbandonReason.PermissionDenied
        : OwedCompletionDrainAbandonReason.CompletionTurnFailed,
      nowMs
    );
  }

  abandonAll(
    reason: OwedCompletionDrainAbandonReason,
    nowMs: number
  ): OwedWorkAbandonment[] {
    return this.abandonCurrent(this.sources, reason, nowMs);
  }

  /**
   * Decide at one instant. The items this evaluation acts on (abandons at a
   * tripped bound, releases, or reminds about) are selected at `nowMs` and
   * probed first, then everything is judged at that same `nowMs`, so no item
   * is acted on unprobed: one whose completion turns out to be on its way
   * holds instead.
   */
  async evaluate(nowMs: number): Promise<OwedWorkEvaluation> {
    for (const source of this.sources) {
      const { reminder } = source;
      if (!reminder) continue;
      reminder.progressSampler?.sampleWhenDue();
      await this.probe(
        reminder,
        this.heldItems(source, nowMs)
          .filter(({ item, clock }) => {
            const verdict = judgeHeldItem(reminder, item, clock, nowMs);
            return verdict.abandon !== undefined || verdict.remind;
          })
          .map(({ item }) => item.id)
      );
    }
    const abandonments: OwedWorkAbandonment[] = [];
    const seen = new Set<string>();
    let holding = false;
    let nextCheckInMs = Number.POSITIVE_INFINITY;
    let dueReminder: OwedWorkEvaluation['dueReminder'];
    for (const source of this.sources) {
      const tripped = new Map<
        OwedCompletionDrainAbandonReason,
        OwedWorkAbandonment
      >();
      const dueReminderIds: string[] = [];
      for (const item of source.list(nowMs)) {
        const key = this.clockKey(source.kind, item.id);
        seen.add(key);
        const clock = this.observe(key, item, nowMs);
        if (clock.abandoned) continue;
        if (item.arriving) {
          holding = true;
          continue;
        }
        const verdict = judgeHeldItem(source.reminder, item, clock, nowMs);
        if (verdict.abandon !== undefined) {
          clock.abandoned = true;
          const existing = tripped.get(verdict.abandon);
          tripped.set(verdict.abandon, {
            kind: source.kind,
            reason: verdict.abandon,
            itemIds: [...(existing?.itemIds ?? []), item.id],
            ...(verdict.waitedMs !== undefined
              ? {
                  waitedMs: Math.max(verdict.waitedMs, existing?.waitedMs ?? 0),
                }
              : {}),
          });
          continue;
        }
        holding = true;
        nextCheckInMs = Math.min(nextCheckInMs, verdict.nextCheckInMs);
        if (verdict.remind) dueReminderIds.push(item.id);
      }
      abandonments.push(...tripped.values());
      if (dueReminderIds.length > 0) {
        dueReminder ??= { source, itemIds: dueReminderIds };
      }
    }
    for (const key of this.clocks.keys()) {
      if (!seen.has(key)) this.clocks.delete(key);
    }
    return {
      holding,
      abandonments,
      ...(dueReminder ? { dueReminder } : {}),
      nextCheckInMs,
    };
  }

  private clockKey(kind: OwedWorkKind, id: string): string {
    return `${kind}\0${id}`;
  }

  /** The source's items still held at `nowMs`: not arriving, not abandoned. */
  private heldItems(
    source: OwedWorkSource,
    nowMs: number
  ): Array<{ item: OwedWorkItem; clock: OwedItemClock }> {
    const held: Array<{ item: OwedWorkItem; clock: OwedItemClock }> = [];
    for (const item of source.list(nowMs)) {
      if (item.arriving) continue;
      const clock = this.observe(
        this.clockKey(source.kind, item.id),
        item,
        nowMs
      );
      if (!clock.abandoned) held.push({ item, clock });
    }
    return held;
  }

  /**
   * Probe these items' exits and await a fresh progress reading, so the
   * decision about them acts on their current state.
   */
  private async probe(
    reminder: OwedWorkReminder,
    itemIds: readonly string[]
  ): Promise<void> {
    if (itemIds.length === 0) return;
    reminder.refresh(itemIds);
    await reminder.progressSampler?.sample();
  }

  private observe(
    key: string,
    item: OwedWorkItem,
    nowMs: number
  ): OwedItemClock {
    const clock = this.clocks.get(key);
    if (!clock) {
      const fresh = {
        progressToken: item.progressToken,
        progressAtMs: nowMs,
        releaseWhenQuiet: false,
        abandoned: false,
      };
      this.clocks.set(key, fresh);
      return fresh;
    }
    if (clock.progressToken !== item.progressToken) {
      clock.progressToken = item.progressToken;
      clock.progressAtMs = nowMs;
    }
    return clock;
  }

  private abandonCurrent(
    sources: readonly OwedWorkSource[],
    reason: OwedCompletionDrainAbandonReason,
    nowMs: number,
    shouldAbandon: (item: OwedWorkItem) => boolean = () => true
  ): OwedWorkAbandonment[] {
    return sources.flatMap((source) => {
      const itemIds = source
        .list(nowMs)
        .filter((item) => {
          if (!shouldAbandon(item)) return false;
          const clock = this.observe(
            this.clockKey(source.kind, item.id),
            item,
            nowMs
          );
          if (clock.abandoned) return false;
          clock.abandoned = true;
          return true;
        })
        .map((item) => item.id);
      return itemIds.length > 0 ? [{ kind: source.kind, reason, itemIds }] : [];
    });
  }
}

async function waitUnlessAborted(
  wait: Promise<void>,
  signal: AbortSignal | undefined
): Promise<void> {
  if (!signal) return wait;
  if (signal.aborted) return;
  let onAbort = (): void => {};
  const aborted = new Promise<void>((resolve) => {
    onAbort = () => resolve();
  });
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    await Promise.race([wait, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

// Unlike sleep from @factory/utils/time, unref'd: a held turn's poll must
// never be what keeps the process from exiting.
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * One step of an owed-work wait with no turn to run: report abandoned items,
 * deliver a due reminder to the items still held after a fresh look at them,
 * then wait until the next check. It waits even
 * right after a reminder, so a delivery that queued nothing cannot spin the
 * caller's loop. Returns false once nothing holds the wait.
 */
async function stepIdleOwedWork(
  tracker: OwedWorkTracker,
  params: {
    pollIntervalMs: number;
    onAbandoned: (abandonment: OwedWorkAbandonment) => void;
    hasPendingTurn: () => boolean;
    wait: (ms: number) => Promise<void>;
  }
): Promise<boolean> {
  const nowMs = Date.now();
  const evaluation = await tracker.evaluate(nowMs);
  for (const abandonment of evaluation.abandonments) {
    params.onAbandoned(abandonment);
  }
  if (!evaluation.holding) return false;
  // A turn that arrived while the evaluation awaited its probe runs before
  // any reminder queued now, and its end would release the reminded items
  // before the model has seen them; it runs first, and the reminder is
  // decided again after it.
  if (evaluation.dueReminder && !params.hasPendingTurn()) {
    const { source, itemIds } = evaluation.dueReminder;
    await source.reminder?.deliver(itemIds, nowMs);
  }
  await params.wait(
    Math.max(1, Math.min(params.pollIntervalMs, evaluation.nextCheckInMs))
  );
  return true;
}

/**
 * Turn-end hold for a session whose host reads only its one turn (a Task
 * child): ending it while a promised background
 * Execute still runs would hand the caller a result without the command's
 * outcome. The turn waits under the one-shot exec wait's tracker. Once a
 * command's completion turn is queued on the session it is folded into this
 * turn; a command still running a reminder interval after the turn tried to
 * end gets its one reminder inside the turn, whatever it did. Ending the turn
 * again while a reminded command still runs is the model choosing not to
 * wait, so that command no longer holds it; no keep-alive budget applies.
 * Cancellation releases the wait at once. At the Task time limit
 * (`getDeadlineAtMs`) the running commands are released and the turn resumes
 * once, so the model reads the limit-reached reminder and reports before its
 * caller stops it.
 */
export function createSingleTurnOwedExecuteContinuation(params: {
  sessionId: string;
  cancelSignal: AbortSignal;
  pollIntervalMs?: number;
  getDeadlineAtMs?: () => number | undefined;
  /** Whether Fusion behavior applies to the session now. */
  isFusionContext: () => boolean;
}): () => Promise<EndOfTurnContinuationResult> {
  const pollIntervalMs = params.pollIntervalMs ?? OWED_WORK_POLL_INTERVAL_MS;
  // Folded and abandoned completions stay owed (a folded one until its turn
  // outcome is durable, after this turn ends), so the hold keeps its own
  // record of them. Tool-use ids, unlike PIDs, are not reused.
  const released = new Set<string>();
  const isReleased = (wake: OwedCompletionWake): boolean =>
    released.has(wake.toolUseId);
  let reminder: string | undefined;
  const source = createBackgroundExecuteOwedWorkSource({
    sessionId: params.sessionId,
    isFusionContext: params.isFusionContext,
    heldTurn: {
      isReleased,
      deliverReminder: async (text) => {
        reminder = text;
      },
    },
  });
  const release = (abandonment: OwedWorkAbandonment): void => {
    for (const id of abandonment.itemIds) released.add(id);
    logWarn('[Daemon] Ending a held turn without owed completions', {
      sessionId: params.sessionId,
      reason: abandonment.reason,
      count: abandonment.itemIds.length,
    });
  };
  // One tracker per held turn, so reminder clocks and the reminder's release
  // carry across the continuations that resume the turn.
  let resumed: { tracker: OwedWorkTracker; atMs: number } | undefined;
  let wokeForDeadlineAtMs: number | undefined;
  /**
   * Past the deadline, releases the running commands; returns the one wake
   * text per deadline when any was released, else undefined.
   */
  const releaseAtDeadline = (
    deadlineAtMs: number | undefined,
    nowMs: number
  ): string | undefined => {
    if (deadlineAtMs === undefined || nowMs < deadlineAtMs) return undefined;
    const running = getRunningOwedWakes(
      backgroundProcessTracker
        .getOwedCompletionWakes(params.sessionId)
        .filter((wake) => !isReleased(wake))
    );
    if (running.length === 0) return undefined;
    for (const wake of running) released.add(wake.toolUseId);
    logWarn('[Daemon] Releasing held-turn commands at the Task time limit', {
      sessionId: params.sessionId,
      reason: 'task_time_limit',
      count: running.length,
    });
    if (wokeForDeadlineAtMs === deadlineAtMs) return undefined;
    wokeForDeadlineAtMs = deadlineAtMs;
    return buildTimeLimitHeldTurnReminder({ runningWakes: running, nowMs });
  };
  return async () => {
    const tracker = resumed?.tracker ?? new OwedWorkTracker([source]);
    const deadlineAtMs = params.getDeadlineAtMs?.();
    if (resumed) {
      for (const abandonment of await tracker.noteTurnRan(
        resumed.atMs,
        Date.now()
      )) {
        release(abandonment);
      }
    }
    resumed = undefined;
    reminder = undefined;
    // A reminder ready to hand back ends the wait at once.
    const wait = (ms: number): Promise<void> =>
      reminder === undefined
        ? waitUnlessAborted(delay(ms), params.cancelSignal)
        : Promise.resolve();
    const releaseHold = backgroundProcessTracker.holdTurnForOwedCompletions(
      params.sessionId,
      (wake) => !isReleased(wake)
    );
    const queuedWakes = () =>
      backgroundProcessTracker
        .getOwedCompletionWakes(params.sessionId)
        .filter(
          (wake) =>
            wake.state === OwedCompletionWakeState.Queued && !isReleased(wake)
        );
    try {
      for (;;) {
        if (params.cancelSignal.aborted) return null;
        const queued = queuedWakes();
        if (queued.length > 0) {
          for (const wake of queued) released.add(wake.toolUseId);
          resumed = { tracker, atMs: Date.now() };
          return {
            action: EndOfTurnContinuationAction.ContinueWithQueuedMessages,
          };
        }
        const deadlineWake = releaseAtDeadline(deadlineAtMs, Date.now());
        if (deadlineWake !== undefined) {
          resumed = { tracker, atMs: Date.now() };
          return deadlineWake;
        }
        const holding = await stepIdleOwedWork(tracker, {
          pollIntervalMs,
          onAbandoned: release,
          hasPendingTurn: () => queuedWakes().length > 0,
          wait,
        });
        if (!holding) return null;
        if (reminder !== undefined) {
          resumed = { tracker, atMs: Date.now() };
          return reminder;
        }
      }
    } finally {
      releaseHold();
    }
  };
}

/**
 * Hold a run until every owed item is delivered or abandoned, running each
 * completion turn the host's queue receives.
 */
export async function drainOwedWork(deps: OwedWorkDrainDeps): Promise<void> {
  const pollIntervalMs = deps.pollIntervalMs ?? OWED_WORK_POLL_INTERVAL_MS;
  const maxConsecutiveTurnFailures =
    deps.maxConsecutiveTurnFailures ?? OWED_WORK_MAX_CONSECUTIVE_TURN_FAILURES;
  const tracker = new OwedWorkTracker(deps.sources);
  const report = (abandonments: readonly OwedWorkAbandonment[]) => {
    for (const abandonment of abandonments) deps.onAbandoned(abandonment);
  };
  let consecutiveTurnFailures = 0;
  for (;;) {
    if (deps.abortSignal?.aborted) return;
    if (deps.turns.hasPendingTurn()) {
      const startedAtMs = Date.now();
      const { persisted, failureReason, gaveUp } =
        await deps.turns.runNextPendingTurn();
      const nowMs = Date.now();
      // The host stopped waiting on a turn that stalled or never ran.
      // Completion turns run one at a time, so holding on cannot deliver
      // anything else; it is neither a model failure nor the model ending
      // its turn.
      if (gaveUp !== undefined) {
        report(tracker.abandonAll(gaveUp, nowMs));
        return;
      }
      report(await tracker.noteTurnRan(startedAtMs, nowMs));
      if (failureReason !== undefined) {
        report(tracker.releaseOnFailedCompletionTurn(failureReason, nowMs));
      }
      // A denial is the model's choice, not a fault, so only lost outcomes
      // and errored turns count toward the cap.
      const faulted =
        !persisted ||
        (failureReason !== undefined &&
          !isPermissionDenialTurnReason(failureReason));
      consecutiveTurnFailures = faulted ? consecutiveTurnFailures + 1 : 0;
      if (consecutiveTurnFailures >= maxConsecutiveTurnFailures) {
        report(
          tracker.abandonAll(
            OwedCompletionDrainAbandonReason.TurnFailures,
            nowMs
          )
        );
        return;
      }
      continue;
    }
    if (deps.isParentBusy?.()) {
      // A parent busy outside a completion turn (e.g. awaiting a resumed
      // child) can still be about to consume an owed completion, so a quiet
      // owed item is not evidence that its completion can no longer arrive.
      const startedAtMs = Date.now();
      await waitUnlessAborted(
        deps.turns.waitForPendingTurn(pollIntervalMs),
        deps.abortSignal
      );
      tracker.pauseClocks(startedAtMs, Date.now());
      continue;
    }
    const holding = await stepIdleOwedWork(tracker, {
      pollIntervalMs,
      onAbandoned: deps.onAbandoned,
      hasPendingTurn: () => deps.turns.hasPendingTurn(),
      // A queued reminder turn ends this wait at once.
      wait: (ms) =>
        waitUnlessAborted(deps.turns.waitForPendingTurn(ms), deps.abortSignal),
    });
    if (!holding) return;
  }
}

/**
 * Settle owed work before the process exits: every source cleans up its
 * undelivered items, and the caller gets one stderr line per reason naming
 * what was cut. Items no abandonment covers are reported under `exitReason`.
 */
export async function settleOwedWorkOnExit(params: {
  sources: readonly OwedWorkSource[];
  abandonments: readonly OwedWorkAbandonment[];
  exitReason?: OwedCompletionDrainAbandonReason;
  write: (line: string) => void;
}): Promise<void> {
  const nowMs = Date.now();
  const idsByReason = new Map<
    OwedCompletionDrainAbandonReason,
    Map<OwedWorkSource, string[]>
  >();
  const record = (
    reason: OwedCompletionDrainAbandonReason,
    source: OwedWorkSource,
    id: string
  ) => {
    const bySource =
      idsByReason.get(reason) ?? new Map<OwedWorkSource, string[]>();
    const ids = bySource.get(source) ?? [];
    ids.push(id);
    bySource.set(source, ids);
    idsByReason.set(reason, bySource);
  };
  for (const source of params.sources) {
    const unreported = new Set(source.list(nowMs).map((item) => item.id));
    for (const abandonment of params.abandonments) {
      if (abandonment.kind !== source.kind) continue;
      for (const id of abandonment.itemIds) {
        if (unreported.delete(id)) record(abandonment.reason, source, id);
      }
    }
    if (params.exitReason) {
      for (const id of unreported) record(params.exitReason, source, id);
    }
  }
  // Every source settles, not only those still listing items: a Task whose
  // delivery ownership already lapsed can still have a Running ledger row.
  for (const source of params.sources) {
    if (!source.settleOnExit) continue;
    try {
      await source.settleOnExit();
    } catch (error) {
      logException(error, '[Daemon] Failed to settle owed work on exit', {
        type: source.kind,
      });
    }
  }
  for (const [reason, bySource] of idsByReason) {
    const entries = [...bySource];
    const owed = entries
      .map(
        ([source, ids]) =>
          `${ids.length} undelivered ${source.noticeNoun}${source.noticeListsItems ? ` [${ids.join(', ')}]` : ''}`
      )
      .join(' and ');
    const consequences = entries
      .map(([source]) => source.noticeConsequence)
      .join('; ');
    params.write(
      `droid exec: exiting with ${owed} (${reason}: ${describeAbandonReason(reason)}); their results were not delivered; ${consequences}.\n`
    );
  }
}

/**
 * Settle everything a run still owes exactly once, however the run ends: the
 * wait's own end, a shutdown signal, or any other exit of the process. Create
 * it before the run's first turn, so a signal at any point settles as
 * interrupted.
 */
export function createOwedWorkSettlement(params: {
  sources: readonly OwedWorkSource[];
  processHost: Pick<
    AgentProcessHost,
    'onSignal' | 'registerShutdownHook' | 'stderr'
  >;
}): OwedWorkSettlement {
  const { sources, processHost } = params;
  const abandonments: OwedWorkAbandonment[] = [];
  const interrupt = new AbortController();
  let interruptedExitCode: number | undefined;
  let settlement: Promise<void> | undefined;
  const settle = (
    exitReason?: OwedCompletionDrainAbandonReason
  ): Promise<void> => {
    settlement ??= settleOwedWorkOnExit({
      sources,
      abandonments,
      exitReason,
      write: (line) => processHost.stderr.write(line),
    });
    return settlement;
  };
  // Settling counts what is owed synchronously, so doing it as the signal
  // arrives counts the work before any shutdown step kills the processes or
  // closes the children that owe it.
  const unsubscribes = Object.values(ShutdownSignal).map((signal) =>
    processHost.onSignal(signal, () => {
      interruptedExitCode ??= getSignalExitCode(signal);
      interrupt.abort();
      settle(OwedCompletionDrainAbandonReason.Interrupted).catch((error) => {
        logException(error, '[Daemon] Failed to settle owed work on a signal');
      });
    })
  );
  processHost.registerShutdownHook(
    'owed-work-settlement',
    () => settle(OwedCompletionDrainAbandonReason.Interrupted),
    { priority: SHUTDOWN_HOOK_PRIORITY.OwedWorkSettlement }
  );
  return {
    sources,
    interruptSignal: interrupt.signal,
    get interruptedExitCode() {
      return interruptedExitCode;
    },
    noteAbandoned: (abandonment) => {
      abandonments.push(abandonment);
    },
    settle,
    dispose: () => {
      for (const unsubscribe of unsubscribes.splice(0)) unsubscribe();
    },
  };
}

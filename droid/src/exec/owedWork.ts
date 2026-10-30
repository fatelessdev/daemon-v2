import { AgentTurnCompletionReason } from '@factory/droid-sdk-core/protocol/droid';
import {
  MessageRole as SessionMessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { ToolExecutionMode } from '@factory/droid-sdk-core/protocol/shared';
import { EnvironmentVariable } from '@factory/environment';
import { logException, logWarn } from '@factory/logging';
import { buildTaskCompletionTurnMessageId } from '@factory/utils/session';

import { EndOfTurnContinuationAction } from '@/core/enums';
import { takeLateToolCatalogWake } from '@/core/lateToolCatalogWake';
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
import {
  buildBackgroundExecuteStillRunningReminder,
  describeBackgroundLifetime,
  formatWakeDuration,
  getBackgroundExecuteKeepAliveMaxMs,
  getBackgroundExecuteReminderMs,
  getRunningOwedWakes,
} from '@/services/backgroundExecuteWakes';
import { backgroundProcessTracker } from '@/services/BackgroundProcessTracker';
import { getConversationStateManager } from '@/services/ConversationStateManager';
import { queueSessionTurn } from '@/services/daemon/sessionTurnDelivery';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { OwedCompletionWakeState } from '@/services/enums';
import { isTurnEndFinalSession } from '@/services/mission/sessionTags';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { getBackgroundTaskCompletionInjector } from '@/services/task-invocations/BackgroundTaskCompletionInjector';
import {
  getBackgroundTaskCompletionCandidatesForParent,
  isResumableTaskInvocationStatus,
  reconcileTaskInvocationOutcome,
} from '@/services/task-invocations/taskInvocationStore';
import type { OwedCompletionWake } from '@/services/types';
import { isPermissionDenialTurnReason } from '@/utils/agentTurnCompletion';
import { SHUTDOWN_HOOK_PRIORITY } from '@/utils/constants';
import { ShutdownSignal } from '@/utils/enums';
import { persistSystem } from '@/utils/messages/persistSystem';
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
        const liveness =
          completionInjector.getBackgroundChildLiveness(invocation);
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
          await reconcileTaskInvocationOutcome({
            taskInvocationId: invocation.taskInvocationId,
            completionReason: AgentTurnCompletionReason.ProcessExit,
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
 * progress: only a quiet command is reminded, a turn ending after the
 * reminder stops the wait for it once it has gone a reminder interval
 * without activity, and its keep-alive budget, measured from its start, caps
 * the wait.
 */
function createBackgroundExecuteOwedWorkSource(params: {
  sessionId: string;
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
  const deliverReminder =
    heldTurn?.deliverReminder ??
    (async (text: string) => {
      await queueSessionTurn({
        client: getTuiDaemonAdapter(),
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
      owedWakes().map((wake) => ({
        id: wake.toolUseId,
        arriving: wake.state !== OwedCompletionWakeState.Running,
        progressToken: heldTurn ? undefined : String(wake.lastActivityAtMs),
        reminded: wake.reminded,
        bounds:
          wake.state === OwedCompletionWakeState.Running && !heldTurn
            ? [
                {
                  type: OwedWorkBoundType.Deadline,
                  atMs: wake.startedAtMs + getBackgroundExecuteKeepAliveMaxMs(),
                  reason: OwedCompletionDrainAbandonReason.BackgroundExecuteCap,
                },
              ]
            : [],
      })),
    reminder: {
      afterQuietMs: getBackgroundExecuteReminderMs(),
      releasesAtTurnEnd: heldTurn !== undefined,
      // The 1s exit poll may not have seen a kill the model ran just before
      // ending its turn.
      refreshBeforeRelease: () =>
        backgroundProcessTracker.detectRemindedOwedWakeExits(params.sessionId),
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
        await deliverReminder(
          buildBackgroundExecuteStillRunningReminder({
            runningWakes: wakes,
            nowMs,
            heldTurn: heldTurn !== undefined,
            scriptOnly:
              getEffectiveToolExecutionMode() === ToolExecutionMode.ScriptOnly,
          })
        );
        backgroundProcessTracker.markOwedCompletionWakesReminded(
          params.sessionId,
          wakes.map((wake) => wake.toolUseId)
        );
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
 */
export async function stopScriptRunsAtSessionClose(
  sessionId: string
): Promise<void> {
  const scriptRuns = getScriptRunsIfStarted();
  if (!scriptRuns || scriptRuns.runningScripts(sessionId).length === 0) return;
  try {
    const stopped = await scriptRuns.interruptSession(sessionId);
    const reported = scriptRunsStoppedAtSessionClose.get(sessionId);
    for (const state of stopped) reported?.add(state.toolUseId);
    await scriptRuns.publishInterruptNotice(
      sessionId,
      (text) =>
        persistSystem(
          (action) => getConversationStateManager().updateAction(action),
          text,
          MessageVisibility.LLMOnly
        ),
      getScriptRunsStoppedAtSessionCloseNoticeText
    );
  } catch (error) {
    logWarn('[Daemon] Failed to stop Script runs at session close', {
      cause: error,
    });
  }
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
      await stopScriptRunsAtSessionClose(params.sessionId);
      if (scriptRunsStoppedAtSessionClose.get(params.sessionId) === stopped) {
        scriptRunsStoppedAtSessionClose.delete(params.sessionId);
      }
    },
  };
}

/**
 * How much background work the session still has: background commands that
 * are running or whose completions are queued, Script runs still
 * evaluating, and background Task results still owed. The daemon lists it,
 * so a caller can tell an idle session that will wake on its own or still
 * runs something.
 */
export function countOwedBackgroundWork(sessionId: string): number {
  const owedWakes = backgroundProcessTracker.getOwedCompletionWakes(sessionId);
  const owedPids = new Set(owedWakes.map((wake) => wake.pid));
  // A command launched without a completion wake never wakes the session,
  // but it still runs for it.
  const unowedCommands = backgroundProcessTracker
    .getProcesses(sessionId)
    .filter((tracked) => !owedPids.has(tracked.pid));
  // A queued completion is a turn of the session's own, which its working
  // state shows; once that turn ends, the wake is only waiting for release.
  const pendingWakes = owedWakes.filter(
    (wake) => wake.state !== OwedCompletionWakeState.Queued
  );
  return (
    pendingWakes.length +
    unowedCommands.length +
    (getScriptRunsIfStarted()?.runningScripts(sessionId).length ?? 0) +
    owedBackgroundInvocations({ sessionId, deliveredMessageIds: new Set() })
      .length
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
 * Time until a quiet item's reminder is due or, once a turn has ended after
 * that reminder, its release; Infinity for a reminded item no turn has ended
 * after yet.
 */
function quietDecisionRemainingMs(
  reminder: OwedWorkReminder,
  item: OwedWorkItem,
  clock: OwedItemClock,
  nowMs: number
): number {
  if (item.reminded === true && !clock.releaseWhenQuiet) {
    return Number.POSITIVE_INFINITY;
  }
  return reminder.afterQuietMs - (nowMs - clock.progressAtMs);
}

/**
 * Per-item clocks for owed work. Use it wherever a run decides how long to
 * hold for owed background work, so every holder shares one policy: each
 * item is bounded on its own clock, abandonment is per item, a kind's
 * reminder fires once per item after it goes quiet, and once a turn has
 * ended after that, the item is released when it is quiet again (or at that
 * turn end, for a reminder that releases there).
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
   * own: one that made no progress for its reminder's interval, or whose
   * reminder releases at the turn end, is released now, and one still making
   * progress is released once it is that quiet.
   */
  async noteTurnRan(
    startedAtMs: number,
    endedAtMs: number
  ): Promise<OwedWorkAbandonment[]> {
    for (const clock of this.clocks.values()) {
      clock.progressAtMs = Math.min(
        endedAtMs,
        clock.progressAtMs + (endedAtMs - startedAtMs)
      );
    }
    const abandonments: OwedWorkAbandonment[] = [];
    for (const source of this.sources) {
      const { reminder } = source;
      if (!reminder) continue;
      reminder.refreshBeforeRelease();
      const reminded = () =>
        source
          .list(endedAtMs)
          .filter(
            (item) =>
              item.reminded === true &&
              !item.arriving &&
              !this.clocks.get(this.clockKey(source.kind, item.id))?.abandoned
          );
      if (reminder.progressSampler && reminded().length > 0) {
        await reminder.progressSampler.sample();
      }
      const itemIds: string[] = [];
      for (const item of reminded()) {
        const clock = this.observe(
          this.clockKey(source.kind, item.id),
          item,
          endedAtMs
        );
        if (clock.abandoned) continue;
        if (
          !reminder.releasesAtTurnEnd &&
          endedAtMs - clock.progressAtMs < reminder.afterQuietMs
        ) {
          clock.releaseWhenQuiet = true;
          continue;
        }
        clock.abandoned = true;
        itemIds.push(item.id);
      }
      if (itemIds.length > 0) {
        abandonments.push({
          kind: source.kind,
          reason: OwedCompletionDrainAbandonReason.EndedTurnAfterReminder,
          itemIds,
        });
      }
    }
    return abandonments;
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
   * Bring sampled progress up to date before an evaluation: start every due
   * reading, and await a fresh one for a kind with an item whose reminder or
   * release for being quiet is due, so neither acts on a stale reading.
   */
  async refreshProgress(nowMs: number): Promise<void> {
    for (const source of this.sources) {
      const { reminder } = source;
      const sampler = reminder?.progressSampler;
      if (!reminder || !sampler) continue;
      sampler.sampleWhenDue();
      const decisionDue = source.list(nowMs).some((item) => {
        if (item.arriving) return false;
        const clock = this.observe(
          this.clockKey(source.kind, item.id),
          item,
          nowMs
        );
        return (
          !clock.abandoned &&
          quietDecisionRemainingMs(reminder, item, clock, nowMs) <= 0
        );
      });
      if (decisionDue) await sampler.sample();
    }
  }

  evaluate(nowMs: number): OwedWorkEvaluation {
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
        const trippedBound = item.bounds.find(
          (bound) => boundRemainingMs(bound, clock, nowMs) <= 0
        );
        const quietRemainingMs = source.reminder
          ? quietDecisionRemainingMs(source.reminder, item, clock, nowMs)
          : Number.POSITIVE_INFINITY;
        const trippedReason =
          trippedBound?.reason ??
          (item.reminded === true && quietRemainingMs <= 0
            ? OwedCompletionDrainAbandonReason.EndedTurnAfterReminder
            : undefined);
        if (trippedReason !== undefined) {
          clock.abandoned = true;
          const waitedMs =
            trippedBound?.type === OwedWorkBoundType.Inactivity
              ? nowMs - clock.progressAtMs
              : undefined;
          const existing = tripped.get(trippedReason);
          tripped.set(trippedReason, {
            kind: source.kind,
            reason: trippedReason,
            itemIds: [...(existing?.itemIds ?? []), item.id],
            ...(waitedMs !== undefined
              ? { waitedMs: Math.max(waitedMs, existing?.waitedMs ?? 0) }
              : {}),
          });
          continue;
        }
        holding = true;
        for (const bound of item.bounds) {
          nextCheckInMs = Math.min(
            nextCheckInMs,
            boundRemainingMs(bound, clock, nowMs)
          );
        }
        if (quietRemainingMs <= 0) {
          dueReminderIds.push(item.id);
        } else {
          nextCheckInMs = Math.min(nextCheckInMs, quietRemainingMs);
        }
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
 * deliver a due reminder, then wait until the next check. It waits even
 * right after a reminder, so a delivery that queued nothing cannot spin the
 * caller's loop. Returns false once nothing holds the wait.
 */
async function stepIdleOwedWork(
  tracker: OwedWorkTracker,
  params: {
    pollIntervalMs: number;
    onAbandoned: (abandonment: OwedWorkAbandonment) => void;
    wait: (ms: number) => Promise<void>;
  }
): Promise<boolean> {
  await tracker.refreshProgress(Date.now());
  const nowMs = Date.now();
  const evaluation = tracker.evaluate(nowMs);
  for (const abandonment of evaluation.abandonments) {
    params.onAbandoned(abandonment);
  }
  if (!evaluation.holding) return false;
  if (evaluation.dueReminder) {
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
 * child or a Software Factory worker): ending it while a promised background
 * Execute still runs would hand the caller a result without the command's
 * outcome. The turn waits under the one-shot exec wait's tracker. Once a
 * command's completion turn is queued on the session it is folded into this
 * turn; a command still running a reminder interval after the turn tried to
 * end gets its one reminder inside the turn, whatever it did. Ending the turn
 * again while a reminded command still runs is the model choosing not to
 * wait, so that command no longer holds it; no keep-alive budget applies.
 * Cancellation releases the wait at once.
 */
export function createSingleTurnOwedExecuteContinuation(params: {
  sessionId: string;
  cancelSignal: AbortSignal;
  pollIntervalMs?: number;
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
  return async () => {
    const tracker = resumed?.tracker ?? new OwedWorkTracker([source]);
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
    try {
      for (;;) {
        if (params.cancelSignal.aborted) return null;
        const queued = backgroundProcessTracker
          .getOwedCompletionWakes(params.sessionId)
          .filter(
            (wake) =>
              wake.state === OwedCompletionWakeState.Queued && !isReleased(wake)
          );
        if (queued.length > 0) {
          for (const wake of queued) released.add(wake.toolUseId);
          resumed = { tracker, atMs: Date.now() };
          return {
            action: EndOfTurnContinuationAction.ContinueWithQueuedMessages,
          };
        }
        const holding = await stepIdleOwedWork(tracker, {
          pollIntervalMs,
          onAbandoned: release,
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
 * The step a runner takes the moment a physical turn's loop returns, however
 * it ended, and before anything that can wait: a spec handoff can run a whole
 * further session, completion persistence can retry, and the post-turn drain
 * and the terminal Idle come after. Where the host takes the turn's end as
 * final (`isTurnEndFinalSession`), a background Execute the hold released (or
 * that an error or cancellation left running, exited with its completion on
 * its way, or queued but not yet consumed) must not restart the settled
 * session later, after the host moved on, and neither may the idle wake the
 * loop armed for a tool catalog still settling. An ordinary session keeps
 * that continuation: its turn's end is not final. Decided from the turn's own
 * session at turn start, because a spec handoff can switch the SessionService
 * to a new session before the turn's end. A physical turn ends once, so later
 * calls are no-ops: a catch-all finally can settle setup and error exits
 * without settling twice or a later turn.
 */
export function captureTurnEndFinality(sessionId: string): () => void {
  const isFinal = isTurnEndFinalSession(
    getSessionService().getCurrentSessionTags()
  );
  let settled = false;
  return () => {
    if (settled) return;
    settled = true;
    if (isFinal) {
      backgroundProcessTracker.abandonOwedCompletionWakes(sessionId);
      // A settlement in flight reads the arm before it queues, and a wake it
      // already queued is refused at admission and dropped at turn start.
      takeLateToolCatalogWake(sessionId);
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
    const holding = await stepIdleOwedWork(tracker, {
      pollIntervalMs,
      onAbandoned: deps.onAbandoned,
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

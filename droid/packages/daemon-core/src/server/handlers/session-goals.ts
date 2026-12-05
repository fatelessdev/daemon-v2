import { randomUUID } from 'crypto';

import {
  isDroidConnectionEnded,
  TimeoutError,
  type DroidClient,
} from '@factory/droid-sdk';
import {
  SESSION_GOAL_ID_PREFIX,
  type SessionGoal,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  AgentTurnCompletionReason,
  type AgentTurnCompletedNotification,
} from '@factory/droid-sdk-core/protocol/droid';
import { JsonRpcErrorCode } from '@factory/droid-sdk-core/protocol/shared';
import {
  DROID_COMMAND_NAMES,
  droidCommandLlmId,
} from '@factory/droid-sdk-core/protocol/tools';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import { HAND_OVER_DEADLINE_MS } from '../constants/constants';

import type { AdmissibleSessionEvent } from './types';

/** Bounded history of recently ended turns per session, cleared on close. */
const MAX_ENDED_TURN_IDS_PER_SESSION = 64;

interface WaitingContinuation {
  worker: DroidClient;
  messageId: string;
}

interface DeferredNaturalStop {
  turnId: string;
  worker: DroidClient;
}

/** A visible change to a session's active goal for client view refresh. */
interface SessionGoalChange {
  sessionId: string;
  reason: 'created' | 'updated' | 'deleted';
  goalId: string;
}

interface LiveGoal extends Pick<
  SessionGoal,
  'id' | 'prompt' | 'maxContinuations'
> {
  /**
   * The turn the goal was set in, until its worker reports that turn's end.
   * Until then the goal is dormant: an earlier turn's end, read late, is
   * not one the goal may continue, and a Stop that ended this turn before
   * the goal was set still ends the goal when its end arrives.
   */
  setIn: string | undefined;
  /** The turns whose natural stops the goal has continued. */
  continuedTurnIds: Set<string>;
  /**
   * The continuation the goal handed a worker last, while no row or turn
   * under its id has shown that a turn took it.
   */
  waiting: WaitingContinuation | undefined;
  /**
   * True while a replacement goal awaits withdrawal of the replaced goal's
   * waiting continuation. While true, the replacement is not advertised and
   * never dispatches model work; any eligible natural stop is held in
   * `deferredStop` until commit succeeds.
   */
  committing: boolean;
  /**
   * The replaced goal's waiting continuation still being withdrawn while
   * `committing` is true, so a concurrent replacement also awaits it.
   */
  withdrawing: WaitingContinuation | undefined;
  /**
   * Most recent eligible natural stop observed while `committing` was true,
   * flushed once withdrawal succeeds and the replacement commits.
   */
  deferredStop: DeferredNaturalStop | undefined;
}

function report(goal: LiveGoal): SessionGoal {
  return {
    id: goal.id,
    prompt: goal.prompt,
    maxContinuations: goal.maxContinuations,
    continuations: goal.continuedTurnIds.size,
  };
}

/**
 * What a goal sends its session for one continuation: the goal's prompt,
 * then how much of the budget is left and how the agent ends the goal.
 * `continuations` already counts this one. The last one speaks for the goal
 * alone: a timer or a queued message can still start the session's next
 * turn.
 */
export function sessionGoalContinuation({
  id,
  prompt,
  maxContinuations,
  continuations,
}: SessionGoal): string {
  const budget =
    continuations >= maxContinuations
      ? `This is automatic continuation ${continuations} of ${maxContinuations}, the last one: when you stop next, the goal will not continue this session again.`
      : `This is automatic continuation ${continuations} of ${maxContinuations}.`;
  return `${prompt}\n\nYou stopped while goal ${id} was active, so this session was continued on its own. ${budget} Keep working toward the goal. Once it is met, or you cannot go further without the user, cancel it with ${droidCommandLlmId(DROID_COMMAND_NAMES.LoopCancel)} (loopId ${id}) and report where things stand.`;
}

/**
 * The goals of the sessions this daemon hosts, one a session at most. A goal
 * is the authority to continue its session each time the session's agent
 * stops on its own, and this is the only place it is held: nothing stores
 * it, so no later host of the session finds one to run, and ending it is a
 * change to this map that cannot fail.
 */
export class SessionGoals {
  private readonly goals = new Map<string, LiveGoal>();

  private readonly endedTurnIds = new Map<string, Set<string>>();

  private readonly onChange: ((change: SessionGoalChange) => void) | undefined;

  constructor(options?: { onChange?: (change: SessionGoalChange) => void }) {
    this.onChange = options?.onChange;
  }

  /**
   * Sets the session's goal in place of any it had, with its whole budget,
   * dormant until the turn `setIn` ends. Returns `undefined` when `setIn`
   * has already ended, so delayed creation after a cancelled opening turn
   * never installs a permanently dormant goal.
   *
   * When replacing a goal that had a waiting continuation, the new goal
   * starts in `committing` state until the caller withdraws `replacedWaiting`
   * and calls `commit` or `abortCommit`.
   */
  set(
    sessionId: string,
    {
      prompt,
      maxContinuations,
      setIn,
    }: { prompt: string; maxContinuations: number; setIn: string }
  ):
    | { goal: SessionGoal; replacedWaiting: WaitingContinuation | undefined }
    | undefined {
    if (this.endedTurnIds.get(sessionId)?.has(setIn)) {
      return undefined;
    }
    const existing = this.goals.get(sessionId);
    const replacedWaiting = existing?.waiting ?? existing?.withdrawing;
    const committing = replacedWaiting !== undefined;
    const goal: LiveGoal = {
      id: `${SESSION_GOAL_ID_PREFIX}${randomUUID()}`,
      prompt,
      maxContinuations,
      setIn,
      continuedTurnIds: new Set(),
      waiting: undefined,
      committing,
      withdrawing: replacedWaiting,
      deferredStop: undefined,
    };
    this.goals.set(sessionId, goal);
    if (!committing) {
      this.onChange?.({ sessionId, reason: 'created', goalId: goal.id });
    } else if (existing && !existing.committing) {
      this.onChange?.({ sessionId, reason: 'deleted', goalId: existing.id });
    }
    return { goal: report(goal), replacedWaiting };
  }

  /**
   * Finalizes a replacement goal once the replaced continuation has been
   * withdrawn. Returns any natural stop observed while awaiting withdrawal so
   * the caller can dispatch it now.
   */
  commit(
    sessionId: string,
    goalId: string
  ): { committed: boolean; deferredStop: DeferredNaturalStop | undefined } {
    const goal = this.goals.get(sessionId);
    if (!goal || goal.id !== goalId || !goal.committing) {
      return { committed: false, deferredStop: undefined };
    }
    goal.committing = false;
    goal.withdrawing = undefined;
    const deferredStop = goal.deferredStop;
    goal.deferredStop = undefined;
    this.onChange?.({ sessionId, reason: 'created', goalId: goal.id });
    return { committed: true, deferredStop };
  }

  /**
   * Drops an uncommitted replacement goal when withdrawing the replaced
   * continuation fails, leaving no model work started for it.
   */
  abortCommit(sessionId: string, goalId: string): void {
    const goal = this.goals.get(sessionId);
    if (goal?.id === goalId && goal.committing) {
      this.goals.delete(sessionId);
    }
  }

  /** The session's committed goal, from when it is set until it is over. */
  get(sessionId: string): SessionGoal | undefined {
    const goal = this.goals.get(sessionId);
    if (!goal || goal.committing) return undefined;
    return report(goal);
  }

  /**
   * A turn took the message under `messageId`: its row was written, its turn
   * ended, or its hand-over failed. A continuation under that id waits in no
   * queue any more.
   */
  taken(sessionId: string, messageId: string): void {
    const goal = this.goals.get(sessionId);
    if (goal?.waiting?.messageId === messageId) goal.waiting = undefined;
  }

  /**
   * The worker reported the end of a turn. Records `turnId` as ended for the
   * session so a delayed goal creation for it is refused, and answers whether
   * that end is the active goal's to act on: true once the turn the goal was
   * set in has ended, this report included, and false while the goal is
   * dormant or there is none.
   */
  turnEnded(sessionId: string, turnId: string | undefined): boolean {
    if (turnId !== undefined) {
      this.recordEndedTurn(sessionId, turnId);
    }
    const goal = this.goals.get(sessionId);
    if (!goal) return false;
    if (turnId !== undefined) this.taken(sessionId, turnId);
    if (goal.setIn === turnId) goal.setIn = undefined;
    return goal.setIn === undefined;
  }

  /**
   * The session's agent stopped on its own at the end of turn `turnId`, run
   * by `worker`. Counts one continuation against the session's goal and
   * returns the event to hand that worker; undefined when there is nothing
   * to send. The count comes before anything delivers the continuation, so
   * however the delivery ends, a goal never continues its session more than
   * `maxContinuations` times.
   *
   * Nothing is sent while the goal is dormant, for a turn whose end was
   * already counted, or while the continuation the goal handed this same
   * worker still waits in its queue: the session is about to continue
   * anyway. While a replacement is still committing, the stop is held in
   * `deferredStop` rather than spending before withdrawal completes. A worker
   * that replaced the one holding it holds no queue of its predecessor's. Any
   * other stop ends a goal whose budget is spent: its last continuation has
   * had its turn, or was lost before it got one.
   */
  spend(
    sessionId: string,
    turnId: string,
    worker: DroidClient
  ): AdmissibleSessionEvent | undefined {
    const goal = this.goals.get(sessionId);
    if (
      !goal ||
      goal.setIn !== undefined ||
      goal.continuedTurnIds.has(turnId) ||
      goal.waiting?.worker === worker
    ) {
      return undefined;
    }
    if (goal.committing) {
      goal.deferredStop = { turnId, worker };
      return undefined;
    }
    if (goal.continuedTurnIds.size >= goal.maxContinuations) {
      this.goals.delete(sessionId);
      this.onChange?.({ sessionId, reason: 'deleted', goalId: goal.id });
      return undefined;
    }
    goal.continuedTurnIds.add(turnId);
    const messageId = `${goal.id}:${goal.continuedTurnIds.size}`;
    goal.waiting = { worker, messageId };
    this.onChange?.({ sessionId, reason: 'updated', goalId: goal.id });
    return {
      sessionId,
      messageId,
      text: sessionGoalContinuation(report(goal)),
    };
  }

  /**
   * Ends the session's goal, whichever it is, and returns the continuation
   * it left waiting, for the caller to withdraw.
   */
  end(sessionId: string): WaitingContinuation | undefined {
    const existing = this.goals.get(sessionId);
    if (!existing) return undefined;
    this.goals.delete(sessionId);
    if (!existing.committing) {
      this.onChange?.({ sessionId, reason: 'deleted', goalId: existing.id });
    }
    return existing.waiting;
  }

  /** Releases per-session ended-turn history once the session is unhosted. */
  forgetSession(sessionId: string): void {
    this.endedTurnIds.delete(sessionId);
  }

  private recordEndedTurn(sessionId: string, turnId: string): void {
    let ended = this.endedTurnIds.get(sessionId);
    if (!ended) {
      ended = new Set();
      this.endedTurnIds.set(sessionId, ended);
    }
    if (ended.has(turnId)) return;
    if (ended.size >= MAX_ENDED_TURN_IDS_PER_SESSION) {
      const oldest = ended.values().next().value;
      if (oldest !== undefined) ended.delete(oldest);
    }
    ended.add(turnId);
  }
}

interface SessionGoalRunnerDeps {
  getWorker: (sessionId: string) => DroidClient | undefined;
  hasPendingLoad: (sessionId: string) => boolean;
  isHostedElsewhere: (sessionId: string) => boolean;
  isArchived: (sessionId: string) => boolean;
  onChange?: (change: SessionGoalChange) => void;
}

/**
 * Owns session goal turn classification, continuation delivery, replacement
 * commit/withdrawal coordination, and unhosted teardown for the daemon.
 */
export function createSessionGoalRunner(deps: SessionGoalRunnerDeps) {
  const goals = new SessionGoals({ onChange: deps.onChange });

  function withdrawContinuation(
    sessionId: string,
    waiting: WaitingContinuation | undefined
  ): Promise<void> {
    if (!waiting) return Promise.resolve();
    const takenBack = waiting.worker
      .withdrawSessionEvent(
        { messageId: waiting.messageId },
        HAND_OVER_DEADLINE_MS
      )
      .then(
        () => undefined,
        (error: unknown) => {
          if (!isDroidConnectionEnded(error)) throw error;
        }
      );
    void takenBack.catch((error: unknown) =>
      logWarn('[Daemon] A goal ended with its continuation left queued', {
        sessionId,
        cause: error,
      })
    );
    return takenBack;
  }

  /**
   * Ends the session's goal, whichever it is, and takes back the
   * continuation it left waiting in its worker's queue, which would
   * otherwise run its turn with no goal behind it. The goal is over when
   * this returns. The worker answers later: the promise rejects when it
   * answers with an error or not in time, which only a caller that reports
   * that waits for. A worker whose connection ended holds nothing.
   */
  function end(sessionId: string): Promise<void> {
    return withdrawContinuation(sessionId, goals.end(sessionId));
  }

  /**
   * A goal can last only while this daemon hosts its session: while a worker
   * is registered for it, or a load is replacing the one it had, and while
   * no other host on the machine owns the session's loops. Once that stops
   * holding, a worker registered later is another hosting of the session
   * and finds no goal.
   */
  function endIfUnhosted(sessionId: string): void {
    const noLocalHost =
      !deps.getWorker(sessionId) && !deps.hasPendingLoad(sessionId);
    if (noLocalHost || deps.isHostedElsewhere(sessionId)) {
      void end(sessionId);
    }
    if (noLocalHost) {
      goals.forgetSession(sessionId);
    }
  }

  function spendAndHandOver(
    sessionId: string,
    turnId: string,
    worker: DroidClient
  ): void {
    // Another host on this machine can archive the session: it writes the
    // mark in the session's settings and reaches no goal held here, so the
    // mark is read where the goal spends. And a load that replaced the
    // worker lets go of the session for a moment, in which another host can
    // take its loops.
    if (deps.isArchived(sessionId)) {
      void end(sessionId);
    } else {
      endIfUnhosted(sessionId);
    }
    if (deps.getWorker(sessionId) !== worker) return;
    const event = goals.spend(sessionId, turnId, worker);
    if (!event) return;
    void worker.admitSessionEvent(event).catch((error: unknown) => {
      // Only an explicit worker refusal or a closed connection proves the
      // worker does not hold the event. On timeout the transport write may
      // still land, so keep `waiting` so cancel, replace, or Stop still
      // withdraws it.
      if (!(error instanceof TimeoutError)) {
        goals.taken(sessionId, event.messageId);
      }
      logWarn('[Daemon] Session worker did not take a goal continuation', {
        sessionId,
        cause: error,
      });
    });
  }

  return {
    get(sessionId: string): SessionGoal | undefined {
      return goals.get(sessionId);
    },

    handleMessageCreated(sessionId: string, messageId: string): void {
      goals.taken(sessionId, messageId);
    },

    /**
     * Acts for the session's goal on the end of a turn its worker reports,
     * once the turn the goal was set in has ended: until then an end is an
     * earlier turn's, read late. A cancelled turn ends the goal, as a Stop
     * taken at the worker's own terminal does, which this daemon was not asked
     * for. A turn whose agent stopped on its own hands the worker the goal's
     * next continuation.
     */
    handleTurnCompleted(
      worker: DroidClient,
      sessionId: string,
      {
        reason,
        naturalStop,
        turnId,
      }: Pick<
        AgentTurnCompletedNotification,
        'reason' | 'naturalStop' | 'turnId'
      >
    ): void {
      if (!goals.turnEnded(sessionId, turnId)) return;
      if (reason === AgentTurnCompletionReason.Cancelled) {
        void end(sessionId);
        return;
      }
      // The turn's id is what keeps a second report of one turn's end from
      // continuing the session twice.
      if (
        reason !== AgentTurnCompletionReason.Completed ||
        !naturalStop ||
        turnId === undefined
      ) {
        return;
      }
      spendAndHandOver(sessionId, turnId, worker);
    },

    async create(
      sessionId: string,
      params: { prompt: string; maxContinuations: number; setIn: string }
    ): Promise<SessionGoal> {
      const created = goals.set(sessionId, params);
      if (!created) {
        throw new MetaError(
          'No goal was set: the turn that asked for it has already ended.',
          { code: JsonRpcErrorCode.INVALID_REQUEST }
        );
      }
      const { goal, replacedWaiting } = created;
      if (replacedWaiting !== undefined) {
        try {
          await withdrawContinuation(sessionId, replacedWaiting);
        } catch (error) {
          goals.abortCommit(sessionId, goal.id);
          throw error;
        }
        const { committed, deferredStop } = goals.commit(sessionId, goal.id);
        if (committed && deferredStop) {
          spendAndHandOver(sessionId, deferredStop.turnId, deferredStop.worker);
        }
      }
      return goal;
    },

    async cancel(sessionId: string, goalId: string): Promise<boolean> {
      if (goals.get(sessionId)?.id !== goalId) {
        return false;
      }
      await end(sessionId);
      return true;
    },

    end,
    endIfUnhosted,
  };
}

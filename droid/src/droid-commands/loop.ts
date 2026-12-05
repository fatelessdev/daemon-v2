import {
  DaemonMethodUnsupportedError,
  JsonRpcRequestError,
} from '@factory/daemon-sdk';
import {
  loopCommandInputs,
  loopCommandNames,
  loopCommandResults,
  SESSION_LOOP_USE,
} from '@factory/droid-core/tools/definitions/cli';
import { SandboxSideEffect } from '@factory/droid-core/tools/enums';
import { COMPUTER_LOOP_LIFETIME_DAYS } from '@factory/droid-sdk-core/protocol/daemon';
import { LOOP_INTERVAL_POLICY } from '@factory/droid-sdk-core/protocol/droid';
import { Metrics } from '@factory/logging';
import {
  cronExpressionToIntervalMs,
  isRelativeCronStepExpression,
} from '@factory/utils/crons';
import {
  getActingSessionId,
  hasTaskSubagentSessionTag,
} from '@factory/utils/session';

import { DroidCommandFailureCode } from '@/droid-commands/enums';
import { DroidCommandError } from '@/droid-commands/errors';
import { noSessionFailure } from '@/droid-commands/runner';
import type { DroidCommand, DroidCommandContext } from '@/droid-commands/types';
import { canScheduleLoops } from '@/environment';
import { getI18n } from '@/i18n';
import { cancelLoop } from '@/services/crons/cronActions';
import { formatLoopActionError } from '@/services/crons/format';
import { intervalToCron } from '@/services/crons/loopSchedule';
import {
  agentReachesHostingDaemon,
  getTuiDaemonAdapter,
} from '@/services/daemon/TuiDaemonAdapter';
import { getSessionService } from '@/services/SessionService';

import type { DroidCliCommandInput } from '@factory/droid-core/tools/definitions/cli';
import type { z } from 'zod';

const CRON_TOOL_METRIC = 'cron_tool_invocation_count';

function loopSessionId({ sessionId }: DroidCommandContext): string | undefined {
  return getActingSessionId(
    getSessionService().getCurrentSessionTags(),
    sessionId
  );
}

/**
 * Pure step cadences are re-anchored to creation; explicit wall-clock cron
 * expressions are kept verbatim. The input schema admits a step cadence only
 * when it is an exact interval.
 */
function resolveSchedule(cron: string): {
  expression: string;
  type: 'interval' | 'cron';
} {
  const intervalMs = isRelativeCronStepExpression(cron)
    ? cronExpressionToIntervalMs(cron)
    : null;
  return intervalMs === null
    ? { expression: cron, type: 'cron' }
    : { expression: intervalToCron(intervalMs), type: 'interval' };
}

function loopNotFound(loopId: string): DroidCommandError {
  return new DroidCommandError(
    DroidCommandFailureCode.NotFound,
    `Loop ${loopId} was not found among this session's loops.`,
    { details: { loopId } }
  );
}

/** Counts each run of a loop command by verb and outcome. */
function loopCommand<
  TInput extends DroidCliCommandInput,
  TResult extends z.ZodTypeAny,
>(
  command: DroidCommand<TInput, TResult>,
  labels: (input: z.output<TInput>) => Record<string, string> = () => ({})
): DroidCommand<TInput, TResult> {
  const verb = command.name.split(' ')[1]!;
  return {
    ...command,
    replaces: ['loop-cli', 'Loop'],
    async run(input, context) {
      let succeeded = false;
      try {
        const result = await command.run(input, context);
        succeeded = true;
        return result;
      } catch (error) {
        if (error instanceof DaemonMethodUnsupportedError) {
          throw new DroidCommandError(
            DroidCommandFailureCode.Unavailable,
            formatLoopActionError(error)
          );
        }
        if (!(error instanceof JsonRpcRequestError)) throw error;
        throw new DroidCommandError(
          DroidCommandFailureCode.RequestFailed,
          formatLoopActionError(error)
        );
      } finally {
        Metrics.addToCounter(CRON_TOOL_METRIC, 1, {
          toolName: verb,
          status: succeeded ? 'success' : 'failure',
          ...(succeeded && labels(input)),
        });
      }
    },
  };
}

const LOOP_SCHEDULE_DESCRIPTION = `Keep this session working on a schedule (the /loop mechanism): each run sends the prompt back to this session. ${SESSION_LOOP_USE}. The schedule is a 5-field cron expression in UTC. Write an interval as a step cadence such as "*/15 * * * *" or "0 */2 * * *", an exact ${LOOP_INTERVAL_POLICY.displayRange} interval anchored to creation (the first scheduled run is one interval later), and a named time of day as explicit fields such as "0 9 * * *", never as an interval. A loop always recurs. Workspace sandboxes cannot schedule loops. On a local machine the loop runs only while this session is open; on a Droid Computer it wakes the session for each run, for up to ${COMPUTER_LOOP_LIFETIME_DAYS} days. When the user asks for a cadence or lifetime outside these limits, tell them what a loop can do and let them choose; never move the work to another scheduler on your own. The loop also runs once right away unless waitForSchedule is set. The scheduler runs every occurrence, the first one included: never do the prompt's work in this turn.`;

/**
 * Whether this session can set a goal: this machine schedules loops, this
 * agent acts for its own session as no Task child does, and the daemon it
 * reaches hosts its turns, so it sees each of them end. Whether that daemon
 * speaks goals is the daemon client's to find out when a goal is set.
 */
function canSetSessionGoals(): boolean {
  return (
    canScheduleLoops() &&
    !hasTaskSubagentSessionTag(getSessionService().getCurrentSessionTags()) &&
    agentReachesHostingDaemon()
  );
}

const create = loopCommand(
  {
    name: loopCommandNames.create,
    description: `${LOOP_SCHEDULE_DESCRIPTION}\n\nFor a goal rather than a schedule, pass maxContinuations instead of cron. Keep working now. Each time you finish a turn normally, the session receives the prompt again until its budget runs out. It comes back as plain text, so a command or skill in it does not run and an @file in it is not attached: load what you need yourself. Set a goal only when the user asks in their own turn, never from a continuation or a background task. Only one goal can be active per session. Cancel it with loop_cancel when the goal is met. The user can also press Stop.`,
    input: loopCommandInputs.create,
    result: loopCommandResults.create,
    sideEffects: [SandboxSideEffect.ExternalService],
    sessionOnly: true,
    async run({ prompt, cron, waitForSchedule, maxContinuations }, context) {
      if (!canScheduleLoops()) {
        throw new DroidCommandError(
          DroidCommandFailureCode.Unavailable,
          getI18n().t('commands:loop.workspaceSandboxUnavailable')
        );
      }
      const sessionId = loopSessionId(context);
      if (!sessionId) throw noSessionFailure();
      if (maxContinuations !== undefined) {
        if (!canSetSessionGoals()) {
          throw new DroidCommandError(
            DroidCommandFailureCode.Unavailable,
            'Goals are unavailable in this session: only a hosted top-level session can set a goal.'
          );
        }
        // Only a turn opened by a person's own request can set a goal, never
        // a continuation, automation event, peer message, or background wake.
        if (!context.goalTurnId) {
          throw new DroidCommandError(
            DroidCommandFailureCode.Unavailable,
            'A goal can be set only by a tool call made in answer to a message the user sent this session.'
          );
        }
        const controller =
          await getTuiDaemonAdapter().ensureConnectedAndGetController();
        return controller.createSessionGoal({
          sessionId,
          prompt,
          maxContinuations,
          messageId: context.goalTurnId,
        });
      }
      // The daemon finds the session's storage from the session's own cwd,
      // which the agent's working directory need not equal. It is read with
      // the id, before the connect, so a session loaded meanwhile cannot
      // lend its cwd to this one's loop.
      const sessionCwd =
        getSessionService().getCurrentSessionCwd() ?? context.workingDirectory;
      const controller =
        await getTuiDaemonAdapter().ensureConnectedAndGetController();
      // A step cadence anchors to the minute the loop is created, so it is
      // resolved once the daemon is connected, not before. The input schema
      // admits a create without maxContinuations only with a cron.
      const schedule = resolveSchedule(cron!);
      const { cron: loop } = await controller.createCron({
        kind: 'session_prompt',
        source: 'cron_tool',
        scope: { type: 'session', sessionId, sessionCwd },
        schedule: { expression: schedule.expression, recurring: true },
        runImmediately: !waitForSchedule,
        runPolicy: { whenSessionInactive: 'hold' },
        payload: {
          type: 'prompt',
          prompt,
          target: { type: 'same_session' },
        },
      });
      return { loop };
    },
  },
  ({ cron }) => ({
    type: cron === undefined ? 'goal' : resolveSchedule(cron).type,
  })
);

const list = loopCommand({
  name: loopCommandNames.list,
  description:
    "List this session's loops, with their loop IDs, schedules, and states, and its goal, which is null when it has none.",
  input: loopCommandInputs.list,
  result: loopCommandResults.list,
  sideEffects: [],
  readOnly: true,
  sessionOnly: true,
  async run(_input, context) {
    const sessionId = loopSessionId(context);
    if (!sessionId) throw noSessionFailure();
    const controller =
      await getTuiDaemonAdapter().ensureConnectedAndGetController();
    const { crons: loops, goal } = await controller.listCrons({ sessionId });
    return { loops, goal: goal ?? null };
  },
});

function setLoopStatus(
  verb: 'pause' | 'resume'
): DroidCommand<
  typeof loopCommandInputs.pause,
  typeof loopCommandResults.pause
> {
  return loopCommand({
    name: loopCommandNames[verb],
    description:
      verb === 'pause'
        ? 'Stop a loop from running, keeping it so loop resume can restart it.'
        : 'Make a paused loop run again on its schedule.',
    input: loopCommandInputs[verb],
    result: loopCommandResults[verb],
    positionals: ['loopId'],
    sideEffects: [SandboxSideEffect.ExternalService],
    sessionOnly: true,
    async run({ loopId }, context) {
      const sessionId = loopSessionId(context);
      if (!sessionId) throw noSessionFailure();
      const controller =
        await getTuiDaemonAdapter().ensureConnectedAndGetController();
      // update_cron takes no session, so the target is scoped to this
      // session's loops here. The default list also leaves out cancelled and
      // expired loops, which must not be revived.
      const { crons } = await controller.listCrons({ sessionId });
      const target = crons.find((loop) => loop.id === loopId);
      if (!target) throw loopNotFound(loopId);
      // Writing active over running would let the scheduler start an
      // overlapping run and skip the in-flight run's completion bookkeeping.
      if (verb === 'resume' && target.status !== 'paused') {
        throw new DroidCommandError(
          DroidCommandFailureCode.InvalidInput,
          `Loop ${loopId} is not paused (status: ${target.status}).`,
          { details: { loopId, status: target.status } }
        );
      }
      const { cron: loop } = await controller.updateCron({
        cronId: loopId,
        status: verb === 'pause' ? 'paused' : 'active',
      });
      if (!loop) throw loopNotFound(loopId);
      return { loop };
    },
  });
}

const cancel = loopCommand({
  name: loopCommandNames.cancel,
  description:
    "Cancel a loop, or this session's goal, for good. Cancelling a loop that is already cancelled succeeds again; a goal that is already over is not found.",
  input: loopCommandInputs.cancel,
  result: loopCommandResults.cancel,
  positionals: ['loopId'],
  sideEffects: [SandboxSideEffect.ExternalService],
  sessionOnly: true,
  async run({ loopId }, context) {
    const sessionId = loopSessionId(context);
    if (!sessionId) throw noSessionFailure();
    const controller =
      await getTuiDaemonAdapter().ensureConnectedAndGetController();
    const cancelled = await cancelLoop(controller, sessionId, loopId);
    if (!cancelled) throw loopNotFound(loopId);
    return { loopId };
  },
});

export const LOOP_COMMANDS: readonly DroidCommand[] = Object.freeze([
  create,
  list,
  setLoopStatus('pause'),
  setLoopStatus('resume'),
  cancel,
]);

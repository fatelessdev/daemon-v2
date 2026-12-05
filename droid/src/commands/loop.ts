import {
  droidCommandToolNames,
  loopCommandNames,
} from '@factory/droid-core/tools/definitions/cli';
import {
  COMPUTER_LOOP_LIFETIME_DAYS,
  type CronRecord,
  MachineType,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  LOOP_INTERVAL_POLICY,
  SYSTEM_NOTIFICATION_END,
  SYSTEM_NOTIFICATION_START,
} from '@factory/droid-sdk-core/protocol/droid';
import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { Metrics } from '@factory/logging';
import {
  formatCronCadence,
  formatCronCountdown,
  formatCronTime,
  isCronRepresentableIntervalMs,
} from '@factory/utils/crons';

import {
  getCommandSession,
  getCommandSessionId,
} from '@/commands/_helpers/commandSession';
import { LoopIntervalParseFailureReason } from '@/commands/enums';
import {
  CommandContext,
  CommandResult,
  DeferredPromptResolveContext,
  SlashCommand,
} from '@/commands/types';
import { canScheduleLoops, getDaemonMachineType } from '@/environment';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { cancelLoop, createSessionCron } from '@/services/crons/cronActions';
import {
  formatCronRecord,
  formatCronRecordList,
  formatLoopActionError,
} from '@/services/crons/format';
import { resolveDefaultLoopPrompt } from '@/services/crons/loopPrompt';
import {
  parseDuration,
  splitLeadingInterval,
  splitTrailingEveryInterval,
} from '@/services/crons/loopSchedule';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { getRemoteCallMachineKind } from '@/services/droids-view/droidState';
import { MachineKind } from '@/services/machines/enums';
import { getMachineInventory } from '@/services/machines/MachineInventory';
import { getSessionService } from '@/services/SessionService';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';

const LOOP_CREATE_TOOL = droidCommandToolNames(loopCommandNames.create);
const LOOP_COMMAND_METRIC = 'cron_loop_command_count';

type LoopIntervalParseResult =
  | { ok: true; intervalMs: number }
  | { ok: false; reason: LoopIntervalParseFailureReason };

function validateLoopIntervalMs(intervalMs: number): LoopIntervalParseResult {
  if (intervalMs < LOOP_INTERVAL_POLICY.minMs) {
    return { ok: false, reason: LoopIntervalParseFailureReason.TooShort };
  }
  if (intervalMs > LOOP_INTERVAL_POLICY.maxMs) {
    return { ok: false, reason: LoopIntervalParseFailureReason.TooLong };
  }
  if (!isCronRepresentableIntervalMs(intervalMs)) {
    return {
      ok: false,
      reason: LoopIntervalParseFailureReason.InvalidFormat,
    };
  }
  return { ok: true, intervalMs };
}

export function parseLoopInterval(input: string): LoopIntervalParseResult {
  const duration = parseDuration(input);
  if (!duration) {
    return {
      ok: false,
      reason: LoopIntervalParseFailureReason.InvalidFormat,
    };
  }
  return validateLoopIntervalMs(duration.intervalMs);
}

export function formatLoopInterval(intervalMs: number): string {
  if (intervalMs % (60 * 60_000) === 0) {
    return `${intervalMs / (60 * 60_000)}h`;
  }
  if (intervalMs % 60_000 === 0) {
    return `${intervalMs / 60_000}m`;
  }
  return `${Math.round(intervalMs / 1_000)}s`;
}

export function getLoopIntervalParseErrorMessage(
  reason: LoopIntervalParseFailureReason
): string {
  const values = {
    examples: LOOP_INTERVAL_POLICY.examples,
    max: formatLoopInterval(LOOP_INTERVAL_POLICY.maxMs),
    min: formatLoopInterval(LOOP_INTERVAL_POLICY.minMs),
    range: LOOP_INTERVAL_POLICY.displayRange,
  };
  switch (reason) {
    case LoopIntervalParseFailureReason.TooShort:
      return getI18n().t('commands:loop.interval.tooShort', values);
    case LoopIntervalParseFailureReason.TooLong:
      return getI18n().t('commands:loop.interval.tooLong', values);
    case LoopIntervalParseFailureReason.InvalidFormat:
      return getI18n().t('commands:loop.interval.invalidFormat', values);
    default:
      return getI18n().t('commands:loop.interval.invalidFormat', values);
  }
}

function addLoopMessage(
  context: DeferredPromptResolveContext,
  content: string
): void {
  context.addEphemeralSystemMessage(content, {
    messageType: MessageType.SystemNotification,
    visibility: MessageVisibility.UserOnly,
  });
}

function logLoopCommand(action: string): void {
  Metrics.addToCounter(LOOP_COMMAND_METRIC, 1, { type: action });
}

function isLoopControlSubcommand(subcommand: string | undefined): boolean {
  return (
    subcommand === 'stop' || subcommand === 'status' || subcommand === 'list'
  );
}

/** Stop/status/list stay available so existing loops can be cleaned up. */
function rejectUnschedulableLoop(
  context: DeferredPromptResolveContext
): boolean {
  if (canScheduleLoops()) return false;
  logLoopCommand('rejected_ephemeral');
  addLoopMessage(
    context,
    getI18n().t('commands:loop.workspaceSandboxUnavailable')
  );
  return true;
}

function hasNoLoopInterval(input: string): boolean {
  return (
    splitLeadingInterval(input).intervalMs === null &&
    splitTrailingEveryInterval(input).intervalMs === null
  );
}

function getCurrentSessionIdOrReport(
  context: DeferredPromptResolveContext & Pick<CommandContext, 'session'>
): string | null {
  const sessionId = getCommandSessionId(context);
  if (!sessionId) {
    addLoopMessage(context, getI18n().t('commands:loop.noActiveSession'));
    return null;
  }
  return sessionId;
}

/**
 * The folder the session's loops run in. A remote droid's loops run in its
 * folder on its machine, so none of this machine's folders stand in for it.
 */
function getLoopSessionCwdOrReport(context: CommandContext): string | null {
  const { remoteDroid } = context;
  if (!remoteDroid) {
    const cwd = getCommandSession(context).getResumeCwd();
    if (!cwd) {
      addLoopMessage(
        context,
        getI18n().t('commands:slashMessages.sessionCwdUnknown')
      );
      return null;
    }
    return cwd;
  }
  if (!remoteDroid.cwd) {
    addLoopMessage(
      context,
      getI18n().t('commands:slashMessages.remoteDroidCwdUnknown', {
        machine: remoteDroid.machine,
      })
    );
    return null;
  }
  return remoteDroid.cwd;
}

function resolveLoopScheduleAndPrompt(input: string): {
  intervalMs: number;
  prompt: string;
} {
  const leading = splitLeadingInterval(input);
  const trailing = splitTrailingEveryInterval(input);
  const intervalMs = leading.intervalMs ?? trailing.intervalMs;
  if (intervalMs === null) {
    throw new Error(getI18n().t('commands:loop.usage'));
  }
  const validatedInterval = validateLoopIntervalMs(intervalMs);
  if (!validatedInterval.ok) {
    throw new Error(getLoopIntervalParseErrorMessage(validatedInterval.reason));
  }
  const prompt =
    (leading.intervalMs !== null ? leading.prompt : trailing.prompt) ||
    resolveDefaultLoopPrompt();
  return { intervalMs: validatedInterval.intervalMs, prompt };
}

type LoopRemoteDroid =
  | Pick<NonNullable<CommandContext['remoteDroid']>, 'machineId'>
  | undefined;

/**
 * Whether a session's loops outlive it. A managed Computer's daemon keeps
 * them, waking the computer and reopening the session for each run, until
 * they are stopped or their lifetime ends; anywhere else they run only while
 * the session is open.
 */
export function loopsOutliveSession(remoteDroid: LoopRemoteDroid): boolean {
  if (!remoteDroid) return getDaemonMachineType() === MachineType.Computer;
  return (
    getRemoteCallMachineKind(
      remoteDroid.machineId,
      getMachineInventory().getState().machines
    ) === MachineKind.DroidComputer
  );
}

export function formatLoopScheduledMessage(cron: CronRecord): string {
  const t = getI18n().t;
  const cadence = formatCronCadence(cron.schedule.expression);
  const nextRun = formatCronTime(cron.schedule.nextRunAt);
  const countdown = formatCronCountdown(cron.schedule.nextRunAt);
  // Only a daemon that keeps the loop past the session gives it an expiry.
  const lifetime =
    cron.expiresAt !== undefined
      ? t('commands:loop.scheduled.untilExpired', {
          days: COMPUTER_LOOP_LIFETIME_DAYS,
        })
      : t('commands:loop.scheduled.whileOpen');
  if (!nextRun) {
    return t('commands:loop.scheduled.base', { cadence, lifetime });
  }
  if (countdown) {
    return t('commands:loop.scheduled.withCountdown', {
      cadence,
      countdown,
      lifetime,
      nextRun,
    });
  }
  return t('commands:loop.scheduled.withNextRun', {
    cadence,
    lifetime,
    nextRun,
  });
}

function buildDynamicLoopSchedulingPrompt(request: string): string {
  const now = new Date();
  return [
    `Call ${LOOP_CREATE_TOOL.llmId} exactly once to schedule this session-scoped /loop request.`,
    `Current time: ${now.toString()} (${now.toISOString()} UTC).`,
    'If cadence is ambiguous, choose one and state the assumption after the tool call.',
    `Request: ${escapeUserMessageSystemTags(request)}`,
  ].join('\n');
}

/**
 * The transcript shows only the typed /loop command; the scheduling
 * instructions ride along inside a system-notification block, which the UI
 * strips from user messages while the LLM still receives it (the same
 * mechanism custom and skill slash commands use).
 */
function buildDynamicLoopMessageText(input: string): string {
  return [
    escapeUserMessageSystemTags(`/loop ${input}`),
    '',
    SYSTEM_NOTIFICATION_START,
    buildDynamicLoopSchedulingPrompt(input),
    SYSTEM_NOTIFICATION_END,
  ].join('\n');
}

/**
 * Only `/loop <prose>` (no interval, no stop/status/list subcommand) is
 * steer-or-queue. Bare `/loop` opens the modal, the subcommands run immediately,
 * and the `<interval> <prompt>` form schedules a cron immediately — those fall
 * through to `execute`. Mirrors the branch order in `execute` that reaches the
 * dynamic-scheduling prompt.
 */
function isLoopDeferredPromptArgs(args: string[], rawArgs?: string): boolean {
  const subcommand = args[0]?.toLowerCase();
  if (isLoopControlSubcommand(subcommand)) {
    return false;
  }
  // Reconstruct the interval-vs-prose input exactly as `execute` and
  // `resolveLoopDeferredPrompt` do (rawArgs preferred, args.join fallback), so
  // the dispatch-gate guard and the executor can never disagree on whether an
  // invocation is the interval form or a steer-or-queue prose prompt. Using the
  // re-joined `args` here dropped shell-quoting/whitespace the executor keeps
  // (e.g. `/loop "30min" continue`), letting the two paths classify differently.
  const input = (rawArgs ?? args.join(' ')).trim();
  if (!input) {
    return false;
  }
  return hasNoLoopInterval(input);
}

const resolveLoopDeferredPrompt = async (
  args: string[],
  context: DeferredPromptResolveContext,
  rawArgs?: string
): Promise<CommandResult> => {
  if (!isLoopDeferredPromptArgs(args, rawArgs)) {
    return { handled: false, shouldRunAgent: true };
  }
  logLoopCommand('invoked');
  if (rejectUnschedulableLoop(context)) {
    return { handled: true, shouldRunAgent: false };
  }
  const sessionId = getCurrentSessionIdOrReport(context);
  if (!sessionId) {
    return { handled: true, shouldRunAgent: false };
  }
  getSessionService().preloadDeferredTools(sessionId, [LOOP_CREATE_TOOL.id]);
  return {
    handled: true,
    shouldRunAgent: true,
    messageText: buildDynamicLoopMessageText(
      (rawArgs ?? args.join(' ')).trim()
    ),
  };
};

// eslint-disable-next-line factory/constants-file-organization
export const loopCommand: SlashCommand = {
  name: 'loop',
  description:
    'Repeat a prompt on an interval until stopped, e.g. /loop 30min continue checklist.md',
  // Steer-or-queue only for the prose-prompt form (architecture §6): the
  // arg-aware guard keeps bare `/loop`, its subcommands, and the interval form
  // on the immediate execute path so the modal still opens / crons still
  // schedule mid-run, while `/loop <prose>` steers or queues.
  resolveDeferredPrompt: resolveLoopDeferredPrompt,
  resolvesDeferredPromptForArgs: (args: string[], rawArgs?: string): boolean =>
    isLoopDeferredPromptArgs(args, rawArgs),
  execute: async (
    args: string[],
    context: CommandContext,
    rawArgs?: string
  ): Promise<CommandResult> => {
    logLoopCommand('invoked');
    const subcommand = args[0]?.toLowerCase();

    if (
      !isLoopControlSubcommand(subcommand) &&
      rejectUnschedulableLoop(context)
    ) {
      return { handled: true };
    }

    const sessionId = getCurrentSessionIdOrReport(context);
    if (!sessionId) return { handled: true };

    if (subcommand === 'stop') {
      try {
        const controller =
          await getTuiDaemonAdapter().getCronControllerForSession(sessionId);
        const taskId = args[1];
        const ids = taskId && taskId !== 'all' ? [taskId] : [];
        if (!ids.length) {
          const { crons, goal } = await controller.listCrons({ sessionId });
          ids.push(...crons.map((cron) => cron.id));
          // Every listed goal still owns live daemon state (including a spent
          // goal whose final continuation is still queued), so a bare stop
          // counts it alongside timers instead of silently leaving it running.
          if (goal) {
            ids.push(goal.id);
          }
          if (!taskId && ids.length > 1) {
            logLoopCommand('stop_failed_validation');
            addLoopMessage(context, getI18n().t('commands:loop.ambiguousStop'));
            return { handled: true };
          }
        }
        const results = await Promise.allSettled(
          ids.map((id) => cancelLoop(controller, sessionId, id))
        );
        const errors: string[] = [];
        let stoppedAny = false;
        for (const result of results) {
          if (result.status === 'fulfilled') {
            if (result.value) stoppedAny = true;
          } else {
            errors.push(formatLoopActionError(result.reason));
          }
        }
        if (errors.length > 0) {
          logLoopCommand('stop_failed');
          const detail = [...new Set(errors)].join('\n');
          addLoopMessage(
            context,
            stoppedAny
              ? `${getI18n().t('commands:loop.stopped')}\n${detail}`
              : detail
          );
          return { handled: true };
        }
        logLoopCommand(taskId === 'all' ? 'stopped_all' : 'stopped_one');
        if (!stoppedAny) {
          addLoopMessage(context, getI18n().t('commands:loop.notFound'));
          return { handled: true };
        }
        addLoopMessage(context, getI18n().t('commands:loop.stopped'));
      } catch (error) {
        logLoopCommand('stop_failed');
        addLoopMessage(context, formatLoopActionError(error));
      }
      return { handled: true };
    }

    if (subcommand === 'status' || subcommand === 'list') {
      try {
        const controller =
          await getTuiDaemonAdapter().getCronControllerForSession(sessionId);
        const { crons, goal } = await controller.listCrons({ sessionId });
        logLoopCommand(subcommand === 'status' ? 'statused' : 'listed');
        addLoopMessage(context, formatCronRecordList(crons, goal));
      } catch (error) {
        logLoopCommand(
          subcommand === 'status' ? 'status_failed' : 'list_failed'
        );
        addLoopMessage(context, formatLoopActionError(error));
      }
      return { handled: true };
    }

    const input = (rawArgs ?? args.join(' ')).trim();

    if (!input) {
      if (getLoopSessionCwdOrReport(context) === null) {
        return { handled: true };
      }
      logLoopCommand('opened_modal');
      context.showLoopModal?.();
      return { handled: true };
    }

    if (hasNoLoopInterval(input)) {
      return {
        handled: true,
        messageText: buildDynamicLoopMessageText(input),
      };
    }

    let intervalMs: number;
    let prompt: string;
    try {
      ({ intervalMs, prompt } = resolveLoopScheduleAndPrompt(input));
    } catch (error) {
      logLoopCommand('failed_validation');
      addLoopMessage(
        context,
        error instanceof Error
          ? error.message
          : getI18n().t('commands:loop.usage')
      );
      return { handled: true };
    }
    const sessionCwd = getLoopSessionCwdOrReport(context);
    if (sessionCwd === null) {
      return { handled: true };
    }
    let cron: CronRecord;
    try {
      cron = await createSessionCron({
        sessionId,
        sessionCwd,
        intervalMs,
        prompt,
      });
    } catch (error) {
      logLoopCommand('create_failed');
      addLoopMessage(context, formatLoopActionError(error));
      return { handled: true };
    }
    logLoopCommand('created');
    addLoopMessage(
      context,
      `${formatLoopScheduledMessage(cron)}\n${formatCronRecord(cron)}`
    );
    return { handled: true };
  },
};

import { loopCliTool } from '@factory/droid-core/tools/definitions';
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

import { LoopIntervalParseFailureReason } from '@/commands/enums';
import {
  CommandContext,
  CommandResult,
  DeferredPromptResolveContext,
  SlashCommand,
} from '@/commands/types';
import { getEnv } from '@/environment';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { createSessionCron } from '@/services/crons/cronActions';
import {
  formatCronRecord,
  formatCronRecordList,
} from '@/services/crons/format';
import { resolveDefaultLoopPrompt } from '@/services/crons/loopPrompt';
import {
  parseDuration,
  splitLeadingInterval,
  splitTrailingEveryInterval,
} from '@/services/crons/loopSchedule';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { getDeferredToolsService } from '@/services/deferredTools/DeferredToolsService';
import { getSessionService } from '@/services/SessionService';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';

import type { CronRecord } from '@factory/droid-sdk-core/protocol/daemon';

const LOOP_TOOL = loopCliTool;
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

/**
 * Loop crons fire from the host daemon, whose idle timeouts on remote machines
 * let scheduled runs silently stop firing, so remote sessions cannot schedule
 * loops. Stop/status/list stay available to clean up existing loops.
 */
function rejectRemoteLoopScheduling(
  context: DeferredPromptResolveContext
): boolean {
  if (!getEnv().extras.remoteMachineId) return false;
  logLoopCommand('rejected_remote');
  addLoopMessage(context, getI18n().t('commands:loop.remoteUnavailable'));
  return true;
}

function hasNoLoopInterval(input: string): boolean {
  return (
    splitLeadingInterval(input).intervalMs === null &&
    splitTrailingEveryInterval(input).intervalMs === null
  );
}

function getCurrentSessionIdOrReport(
  context: DeferredPromptResolveContext
): string | null {
  const sessionId = getSessionService().getCurrentSessionId();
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
    return (
      getSessionService().getCurrentSessionCwd() ?? getAgentWorkingDirectory()
    );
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

function enableAndLoadLoopToolForSession(sessionId: string): void {
  const sessionService = getSessionService();
  const currentEnabled = sessionService.getEnabledToolIds();
  if (!currentEnabled.includes(LOOP_TOOL.id)) {
    sessionService.setEnabledToolIds([...currentEnabled, LOOP_TOOL.id]);
  }
  getDeferredToolsService().markLoadedBatch(sessionId, [
    LOOP_TOOL.llmId ?? LOOP_TOOL.id,
  ]);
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

export function formatLoopScheduledMessage(cron: CronRecord): string {
  const cadence = formatCronCadence(cron.schedule.expression);
  const nextRun = formatCronTime(cron.schedule.nextRunAt);
  const countdown = formatCronCountdown(cron.schedule.nextRunAt);
  if (!nextRun) {
    return getI18n().t('commands:loop.scheduled.base', { cadence });
  }
  if (countdown) {
    return getI18n().t('commands:loop.scheduled.withCountdown', {
      cadence,
      countdown,
      nextRun,
    });
  }
  return getI18n().t('commands:loop.scheduled.withNextRun', {
    cadence,
    nextRun,
  });
}

function buildDynamicLoopSchedulingPrompt(request: string): string {
  const now = new Date();
  return [
    'Call Loop exactly once with action "create" to schedule this session-scoped /loop request.',
    'Pass a 5-field `cron` expression. Encode intervals as pure steps (for example "*/15 * * * *" or "0 */2 * * *"); Loop anchors pure steps to creation. Use explicit fields for a named wall-clock time, converted to UTC.',
    `Current time: ${now.toString()} (${now.toISOString()} UTC).`,
    'Set `prompt` to the concise recurring work. Loop handles every run; never perform that work in this turn. It runs immediately by default; use runImmediately: false only if asked to wait.',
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
  if (rejectRemoteLoopScheduling(context)) {
    return { handled: true, shouldRunAgent: false };
  }
  const sessionId = getCurrentSessionIdOrReport(context);
  if (!sessionId) {
    return { handled: true, shouldRunAgent: false };
  }
  enableAndLoadLoopToolForSession(sessionId);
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
      rejectRemoteLoopScheduling(context)
    ) {
      return { handled: true };
    }

    const sessionId = getCurrentSessionIdOrReport(context);
    if (!sessionId) return { handled: true };
    enableAndLoadLoopToolForSession(sessionId);

    if (subcommand === 'stop') {
      const controller =
        await getTuiDaemonAdapter().getCronControllerForSession(sessionId);
      const taskId = args[1];
      if (taskId === 'all') {
        const { crons } = await controller.listCrons({ sessionId });
        await Promise.all(
          crons.map((cron) =>
            controller.deleteCron({ cronId: cron.id, sessionId })
          )
        );
        logLoopCommand('stopped_all');
      } else if (taskId) {
        await controller.deleteCron({ cronId: taskId, sessionId });
        logLoopCommand('stopped_one');
      } else {
        const { crons } = await controller.listCrons({ sessionId });
        if (crons.length === 1) {
          await controller.deleteCron({ cronId: crons[0].id, sessionId });
          logLoopCommand('stopped_one');
        } else {
          logLoopCommand('stop_failed_validation');
          addLoopMessage(context, getI18n().t('commands:loop.usage'));
          return { handled: true };
        }
      }
      addLoopMessage(context, getI18n().t('commands:loop.stopped'));
      return { handled: true };
    }

    if (subcommand === 'status' || subcommand === 'list') {
      const controller =
        await getTuiDaemonAdapter().getCronControllerForSession(sessionId);
      const { crons } = await controller.listCrons({ sessionId });
      logLoopCommand(subcommand === 'status' ? 'statused' : 'listed');
      addLoopMessage(context, formatCronRecordList(crons));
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
    const cron = await createSessionCron({
      sessionId,
      sessionCwd,
      intervalMs,
      prompt,
    });
    logLoopCommand('created');
    addLoopMessage(
      context,
      `${formatLoopScheduledMessage(cron)}\n${formatCronRecord(cron)}`
    );
    return { handled: true };
  },
};

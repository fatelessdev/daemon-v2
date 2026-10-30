import { ToolExecutionErrorType } from '@factory/common/session';
import { loopCliTool } from '@factory/droid-core/tools/definitions';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import { LOOP_INTERVAL_POLICY } from '@factory/droid-sdk-core/protocol/droid';
import { Metrics } from '@factory/logging';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import { cronExpressionToIntervalMs } from '@factory/utils/crons';
import { getSubagentCallingMetadata } from '@factory/utils/session';

import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import {
  formatCronRecord,
  formatCronRecordList,
} from '@/services/crons/format';
import {
  intervalToCron,
  isRelativeCronStepExpression,
} from '@/services/crons/loopSchedule';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { getSessionService } from '@/services/SessionService';
import { getTUIToolRegistry } from '@/tools/registry';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type { LoopParams } from '@factory/droid-core/tools/definitions/cli';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import type { CronRecord } from '@factory/droid-sdk-core/protocol/daemon';

const CRON_TOOL_METRIC = 'cron_tool_invocation_count';
const RELATIVE_CRON_EXAMPLES = '*/5 * * * *, */30 * * * *, 0 */2 * * *';

type LoopAction = LoopParams['action'];
type ScheduleResolution = {
  expression: string;
  type: 'interval' | 'cron';
};
type LoopExecutionResult = {
  value: string;
  scheduleType?: ScheduleResolution['type'];
};

function logCronTool(
  tool: LoopAction,
  outcome: 'success' | 'failure',
  labels: { type?: ScheduleResolution['type'] } = {}
): void {
  Metrics.addToCounter(CRON_TOOL_METRIC, 1, {
    toolName: tool,
    status: outcome,
    ...labels,
  });
}

/**
 * Loops belong to the session the user is looking at. A subagent's session is
 * ephemeral — once the Task completes it has no live client, so every tick of
 * a cron scoped to it would be skipped — so subagent-created loops attach to
 * the calling session instead, where the owning host's runtime registers and
 * fires them.
 */
function getToolSessionId(
  dependencies: CliClientToolDependencies
): string | null {
  const { callingSessionId } = getSubagentCallingMetadata(
    getSessionService().getCurrentSessionTags()
  );
  if (callingSessionId) {
    return callingSessionId;
  }
  const sessionId =
    dependencies.sessionId === 'unknown'
      ? getSessionService().getCurrentSessionId()
      : dependencies.sessionId;
  return sessionId ?? null;
}

function uniqueCrons(crons: CronRecord[]): CronRecord[] {
  return [...new Map(crons.map((cron) => [cron.id, cron])).values()];
}

/**
 * Pure step cadences are re-anchored to creation; explicit wall-clock cron
 * expressions are preserved verbatim.
 */
function resolveScheduleExpression(cron: string): ScheduleResolution {
  if (!isRelativeCronStepExpression(cron)) {
    return { expression: cron, type: 'cron' };
  }
  const intervalMs = cronExpressionToIntervalMs(cron);
  if (
    intervalMs === null ||
    intervalMs < LOOP_INTERVAL_POLICY.minMs ||
    intervalMs > LOOP_INTERVAL_POLICY.maxMs
  ) {
    throw new MetaError(
      `"cron" step cadence must be an exact ${LOOP_INTERVAL_POLICY.displayRange} interval; use one of: ${RELATIVE_CRON_EXAMPLES}`,
      { value: cron }
    );
  }
  return { expression: intervalToCron(intervalMs), type: 'interval' };
}

async function createLoop(
  dependencies: CliClientToolDependencies,
  parameters: LoopParams
): Promise<LoopExecutionResult> {
  const prompt = parameters.prompt?.trim();
  const cronExpression = parameters.cron?.trim();
  if (!prompt || !cronExpression) {
    throw new MetaError(
      'Loop action "create" requires non-empty "prompt" and "cron" fields'
    );
  }
  const sessionId = getToolSessionId(dependencies);
  if (!sessionId) {
    throw new MetaError('No active session for loop');
  }
  const sessionCwd =
    getSessionService().getCurrentSessionCwd() ?? getAgentWorkingDirectory();
  const controller =
    await getTuiDaemonAdapter().ensureConnectedAndGetController();
  const runImmediately = parameters.runImmediately ?? true;
  const schedule = resolveScheduleExpression(cronExpression);
  const { cron } = await controller.createCron({
    kind: 'session_prompt',
    source: 'cron_tool',
    scope: {
      type: 'session',
      sessionId,
      sessionCwd,
    },
    schedule: {
      expression: schedule.expression,
      recurring: true,
    },
    runImmediately,
    runPolicy: {
      whenSessionInactive: 'hold',
    },
    payload: {
      type: 'prompt',
      prompt,
      target: { type: 'same_session' },
    },
  });
  return {
    value: `Loop created:\n${formatCronRecord(cron)}${
      runImmediately
        ? '\n\nFirst run queued by scheduler; do not execute the prompt in this turn.'
        : ''
    }`,
    scheduleType: schedule.type,
  };
}

async function listLoops(
  dependencies: CliClientToolDependencies
): Promise<LoopExecutionResult> {
  const sessionId = getToolSessionId(dependencies);
  const controller =
    await getTuiDaemonAdapter().ensureConnectedAndGetController();
  const [{ crons: sessionCrons }, { crons: visibleCrons }] = await Promise.all([
    sessionId
      ? controller.listCrons({ sessionId })
      : Promise.resolve({ crons: [] }),
    controller.listCrons({}),
  ]);
  const crons = uniqueCrons([
    ...sessionCrons,
    ...visibleCrons.filter((cron) => cron.scope.type === 'root'),
  ]);
  return { value: formatCronRecordList(crons) };
}

async function setLoopStatus(
  dependencies: CliClientToolDependencies,
  loopId: string | undefined,
  action: 'pause' | 'resume'
): Promise<LoopExecutionResult> {
  const normalizedLoopId = loopId?.trim();
  if (!normalizedLoopId) {
    throw new MetaError(
      action === 'pause'
        ? 'Loop action "pause" requires a non-empty "loopId" field'
        : 'Loop action "resume" requires a non-empty "loopId" field'
    );
  }
  const sessionId = getToolSessionId(dependencies);
  const controller =
    await getTuiDaemonAdapter().ensureConnectedAndGetController();
  // update_cron takes no session, so scope the target here the same way
  // cancel does: this session's loops plus root loops. The default list also
  // leaves out cancelled and expired loops, which must not be revived.
  const { crons } = await controller.listCrons({});
  const target = crons.find(
    (cron) =>
      cron.id === normalizedLoopId &&
      (cron.scope.type === 'root' ||
        (cron.scope.type === 'session' && cron.scope.sessionId === sessionId))
  );
  if (!target) {
    return { value: `Loop ${normalizedLoopId} was not found.` };
  }
  // Writing active over running would let the scheduler start an overlapping
  // run and skip the in-flight run's completion bookkeeping.
  if (action === 'resume' && target.status !== 'paused') {
    return {
      value: `Loop ${normalizedLoopId} is not paused (status: ${target.status}).`,
    };
  }
  const { cron } = await controller.updateCron({
    cronId: normalizedLoopId,
    status: action === 'pause' ? 'paused' : 'active',
  });
  if (!cron) {
    return { value: `Loop ${normalizedLoopId} was not found.` };
  }
  return {
    value: `Loop ${action === 'pause' ? 'paused' : 'resumed'}:\n${formatCronRecord(cron)}`,
  };
}

async function cancelLoop(
  dependencies: CliClientToolDependencies,
  loopId: string | undefined
): Promise<LoopExecutionResult> {
  const normalizedLoopId = loopId?.trim();
  if (!normalizedLoopId) {
    throw new MetaError(
      'Loop action "cancel" requires a non-empty "loopId" field'
    );
  }
  const sessionId = getToolSessionId(dependencies);
  const controller =
    await getTuiDaemonAdapter().ensureConnectedAndGetController();
  let deleted = false;
  if (sessionId) {
    ({ deleted } = await controller.deleteCron({
      cronId: normalizedLoopId,
      sessionId,
    }));
  }
  if (!deleted) {
    const { crons } = await controller.listCrons({ includeInactive: true });
    const target = crons.find((cron) => cron.id === normalizedLoopId);
    if (target?.scope.type === 'root') {
      ({ deleted } = await controller.deleteCron({
        cronId: normalizedLoopId,
      }));
    }
  }
  return {
    value: deleted
      ? `Loop ${normalizedLoopId} cancelled.`
      : `Loop ${normalizedLoopId} was not found.`,
  };
}

function createLoopCliExecutor(): ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string,
  never,
  LoopParams
> {
  return {
    async *execute(
      dependencies: CliClientToolDependencies,
      parameters: LoopParams
    ): AsyncGenerator<DraftToolFeedback<string>> {
      if (dependencies.abortSignal?.aborted) {
        throw new ToolAbortError();
      }

      try {
        let result: LoopExecutionResult;
        switch (parameters.action) {
          case 'create':
            result = await createLoop(dependencies, parameters);
            break;
          case 'list':
            result = await listLoops(dependencies);
            break;
          case 'pause':
          case 'resume':
            result = await setLoopStatus(
              dependencies,
              parameters.loopId,
              parameters.action
            );
            break;
          case 'cancel':
            result = await cancelLoop(dependencies, parameters.loopId);
            break;
          default:
            throw new MetaError('Unknown Loop action');
        }
        logCronTool(parameters.action, 'success', {
          type: result.scheduleType,
        });
        yield {
          type: DraftToolFeedbackType.Result,
          isError: false,
          value: result.value,
        };
      } catch (error) {
        logCronTool(parameters.action, 'failure');
        const message = error instanceof Error ? error.message : String(error);
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType: ToolExecutionErrorType.InvalidParameterLLMError,
          userError: message,
          llmError: message,
        };
      }
    },
  };
}

/**
 * Returns migration guidance when a resumed transcript calls a retired Cron
 * tool name; returns undefined for current tool names.
 */
export function getRetiredCronToolMessage(
  toolName: string
): string | undefined {
  switch (toolName) {
    case 'CronCreate':
      return 'CronCreate was merged into the Loop tool. Call Loop with `{"action":"create","prompt":"...","cron":"*/5 * * * *"}`.';
    case 'CronList':
      return 'CronList was merged into the Loop tool. Call Loop with `{"action":"list"}`.';
    case 'CronDelete':
      return 'CronDelete was merged into the Loop tool. Call Loop with `{"action":"cancel","loopId":"..."}`.';
    default:
      return undefined;
  }
}

/** Registers the unified session Loop tool with the CLI tool registry. */
export function registerLoopTool(): void {
  getTUIToolRegistry().register({
    tool: loopCliTool,
    executorFactory: createLoopCliExecutor,
  });
}

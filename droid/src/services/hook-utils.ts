import { z } from 'zod';

import { SessionStateEvent } from '@factory/daemon-sdk/session';
import { SessionNotificationType } from '@factory/droid-sdk-core/protocol/droid';
import { AutonomyMode } from '@factory/droid-sdk-core/protocol/shared';
import { logException } from '@factory/logging';

import { ToolExecutionContext } from '@/agent/types';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import {
  HookEventName,
  HookExecutionStatus,
  PermissionMode,
} from '@/hooks/enums';
import {
  HookExecutionResult,
  HookInput,
  NotificationInput,
  SubagentStopInput,
} from '@/hooks/types';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { getHookService } from '@/services/HookService';
import { generateUUID } from '@/utils/uuid';

import type { HookCommand } from '@factory/common/cli';
import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

let lastHookOrder = 0;

function getNextHookOrder(now: number): number {
  lastHookOrder = Math.max(now * 1000, lastHookOrder + 1);
  return lastHookOrder;
}

async function getLocalHookDisplayStore(sessionId: string | undefined) {
  if (!sessionId) {
    return undefined;
  }
  const { getTuiDaemonAdapter } =
    await import('@/services/daemon/TuiDaemonAdapter');
  return getTuiDaemonAdapter()
    .getSessionStateManager()
    .getSessionManager(sessionId)
    ?.getStore();
}

function getDisplaySessionId(
  input: HookInput,
  context: ToolExecutionContext | undefined
): string | undefined {
  if (context?.sessionId) {
    return context.sessionId;
  }
  return typeof input.session_id === 'string' ? input.session_id : undefined;
}

const HookControlJsonFieldSchema = z.enum([
  'continue',
  'stopReason',
  'suppressOutput',
  'systemMessage',
  'decision',
  'reason',
  'hookSpecificOutput',
]);

const StructuredHookJsonOutputSchema = z
  .record(z.unknown())
  .refine((value) =>
    Object.keys(value).some(
      (field) => HookControlJsonFieldSchema.safeParse(field).success
    )
  );

function isStructuredHookJsonOutput(stdout: string): boolean {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith('{')) {
    return false;
  }

  try {
    return StructuredHookJsonOutputSchema.safeParse(JSON.parse(trimmed))
      .success;
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    return false;
  }
}

export function getHookAdditionalContext(
  result: HookExecutionResult
): string | undefined {
  if (result.exitCode !== 0) {
    return undefined;
  }

  const additionalContext = result.hookSpecificOutput?.additionalContext;
  if (typeof additionalContext === 'string' && additionalContext) {
    return additionalContext;
  }

  if (!result.stdout?.trim()) {
    return undefined;
  }

  if (isStructuredHookJsonOutput(result.stdout)) {
    return undefined;
  }

  return result.stdout.trim();
}

export function toPersistedHookStatus(
  status: HookExecutionStatus
): NonNullable<FactoryDroidMessage['hookStatus']> {
  switch (status) {
    case HookExecutionStatus.Error:
      return 'error';
    case HookExecutionStatus.Completed:
      return 'completed';
    case HookExecutionStatus.Executing:
    default:
      return 'executing';
  }
}

/**
 * Convert AutonomyMode to PermissionMode for hook inputs
 */
export function convertAutonomyModeToPermissionMode(
  autonomyMode: AutonomyMode
): PermissionMode {
  switch (autonomyMode) {
    case AutonomyMode.Normal:
      return PermissionMode.Off;
    case AutonomyMode.Spec:
      return PermissionMode.Spec;
    case AutonomyMode.AutoLow:
      return PermissionMode.AutoLow;
    case AutonomyMode.AutoMedium:
      return PermissionMode.AutoMedium;
    case AutonomyMode.AutoHigh:
      return PermissionMode.AutoHigh;
    default:
      return PermissionMode.Off;
  }
}

/**
 * Whether one `UserPromptSubmit` hook result vetoes the prompt: exit 2 or 3,
 * `continue: false`, or `decision: "block"`. The single owner of that rule,
 * shared by the runner that discards the prompt and by the display pipeline
 * that flags `hookPreventedAction` on the HOOK_EXECUTION_COMPLETED
 * notification, so the two can never disagree about whether a prompt ran.
 */
export function isUserPromptSubmitBlock(result: HookExecutionResult): boolean {
  return (
    result.exitCode === 2 ||
    result.exitCode === 3 ||
    result.continue === false ||
    result.decision === 'block'
  );
}

function didHookPreventAction(
  eventName: HookEventName,
  results: readonly HookExecutionResult[]
): boolean {
  return (
    eventName === HookEventName.UserPromptSubmit &&
    results.some(isUserPromptSubmitBlock)
  );
}

async function executeHookCommandsWithDisplay(params: {
  eventName: HookEventName;
  input: HookInput;
  matcher: string | undefined;
  context: ToolExecutionContext | undefined;
  commands: HookCommand[];
  command: string | undefined;
}): Promise<HookExecutionResult[]> {
  const { eventName, input, matcher, context, commands, command } = params;
  const hookId = generateUUID();
  const startTime = Date.now();
  const hookOrder = getNextHookOrder(startTime);
  const displaySessionId = getDisplaySessionId(input, context);
  const hookAssociation = {
    hookToolCallId: context?.toolCallId,
    ...(input.message_id && { hookParentId: input.message_id }),
  };
  if (context?.updateAction) {
    context.updateAction({
      type: 'START_HOOK_EXECUTION',
      id: hookId,
      hookEventName: eventName,
      hookMatcher: matcher,
      hookCommands: commands,
      ...hookAssociation,
      hookOrder,
      startTime,
    });
  } else {
    const store = await getLocalHookDisplayStore(displaySessionId);
    store?.addHookExecution(
      hookId,
      {
        hookId,
        hookEventName: eventName,
        hookMatcher: matcher,
        hookCommands: commands,
        ...hookAssociation,
        hookOrder,
        hookStatus: 'executing',
      },
      { notify: false }
    );
    store?.flushNotify(SessionStateEvent.MessageThreadUpdated);
  }

  agentEventBus.emit(AgentEvent.ProjectNotification, {
    notification: {
      type: SessionNotificationType.HOOK_EXECUTION_STARTED,
      hookId,
      hookEventName: eventName,
      hookMatcher: matcher,
      hookCommands: commands,
      ...hookAssociation,
      hookOrder,
    },
  });
  const hookService = getHookService();
  const hookExecutionParams = {
    eventName,
    input,
    matcher,
    ...(command !== undefined && { command }),
    ...(context?.abortSignal && { abortSignal: context.abortSignal }),
    ...(context?.toolCallId && { toolCallId: context.toolCallId }),
    emitNotifications: false,
    matchedCommands: commands,
  };

  // Once STARTED is on the bus, COMPLETED must always follow: display-store
  // updates, the SessionService import, and appendHookExecution can all
  // throw, and an orphaned STARTED leaves a permanently-executing hook row
  // in every connected client (CLI-1124). executeHooks itself never throws.
  let results: HookExecutionResult[] | undefined;
  try {
    context?.onHookStarted?.();
    results = await hookService.executeHooks(hookExecutionParams);

    const hasErrors = results.some((r) => r.exitCode !== 0);
    const hookPreventedAction = didHookPreventAction(eventName, results);
    const hookResultPayload = results.map((r) => ({
      exitCode: r.exitCode,
      stdout: r.stdout,
      stderr: r.stderr,
      ...(r.suppressOutput !== undefined && {
        suppressOutput: r.suppressOutput,
      }),
    }));

    if (context?.updateAction) {
      context.updateAction({
        type: 'UPDATE_HOOK_EXECUTION',
        id: hookId,
        hookStatus: hasErrors
          ? HookExecutionStatus.Error
          : HookExecutionStatus.Completed,
        hookResults: hookResultPayload,
        ...(hookPreventedAction && { hookPreventedAction }),
      });
    } else {
      const store = await getLocalHookDisplayStore(displaySessionId);
      const didUpdate = store?.updateHookExecution(
        hookId,
        {
          hookStatus: hasErrors ? 'error' : 'completed',
          hookResults: hookResultPayload,
          ...(hookPreventedAction && { hookPreventedAction }),
        },
        { notify: false }
      );
      if (didUpdate) {
        store?.flushNotify(SessionStateEvent.MessageThreadUpdated);
      }
    }

    const { getSessionService } = await import('./SessionService');
    getSessionService().appendHookExecution({
      id: hookId,
      sessionId: displaySessionId,
      hookEventName: eventName,
      hookMatcher: matcher,
      hookCommands: commands,
      hookStatus: hasErrors
        ? HookExecutionStatus.Error
        : HookExecutionStatus.Completed,
      hookResults: hookResultPayload,
      ...hookAssociation,
      hookOrder,
      ...(hookPreventedAction && { hookPreventedAction }),
      startTime,
      endTime: Date.now(),
    });

    return results;
  } finally {
    const settledResults = results ?? [];
    const hasErrors =
      results === undefined || settledResults.some((r) => r.exitCode !== 0);
    const enrichedHookResultPayload = settledResults.map((r, index) => ({
      command: commands[index]?.command,
      timeout: commands[index]?.timeout,
      exitCode: r.exitCode,
      stdout: r.stdout,
      stderr: r.stderr,
      ...(r.suppressOutput !== undefined && {
        suppressOutput: r.suppressOutput,
      }),
    }));

    agentEventBus.emit(AgentEvent.ProjectNotification, {
      notification: {
        type: SessionNotificationType.HOOK_EXECUTION_COMPLETED,
        hookId,
        hookEventName: eventName,
        hookMatcher: matcher,
        ...hookAssociation,
        hookOrder,
        ...(didHookPreventAction(eventName, settledResults) && {
          hookPreventedAction: true,
        }),
        hookStatus: hasErrors ? 'error' : 'completed',
        hookResults: enrichedHookResultPayload,
      },
    });
  }
}

// Helper function to execute hooks with UI display
export async function executeHooksWithDisplay(
  eventName: HookEventName,
  input: HookInput,
  matcher: string | undefined,
  context: ToolExecutionContext | undefined
): Promise<HookExecutionResult[]> {
  // Extract command from tool_input if tool is Execute
  let command: string | undefined;
  if (matcher === 'Execute' && input.tool_input) {
    const toolInput = input.tool_input as Record<string, unknown>;
    if (typeof toolInput.command === 'string') {
      command = toolInput.command;
    }
  }

  const hookService = getHookService();
  const allCommands = hookService.getMatchingHookCommands({
    eventName,
    matcher,
    command,
  });
  if (allCommands.length === 0) {
    context?.onHookStarted?.();
    return [];
  }

  return executeHookCommandsWithDisplay({
    eventName,
    input,
    matcher,
    context,
    commands: allCommands,
    command,
  });
}

function serializeSubagentStopResult(result: unknown): string | undefined {
  if (typeof result === 'string') {
    return result;
  }
  if (result === undefined) {
    return undefined;
  }
  return JSON.stringify(result);
}

/**
 * Emits the parent-owned lifecycle event after a Task child reaches a
 * terminal outcome. Hook failures are informational and never replace the
 * Task result.
 */
export async function emitSubagentStopHook(options: {
  sessionId: string;
  transcriptPath: string;
  cwd: string;
  autonomyMode: AutonomyMode;
  toolCallId: string;
  taskName: string;
  taskResult?: unknown;
  taskError?: string;
}): Promise<void> {
  try {
    const input: SubagentStopInput = {
      session_id: options.sessionId,
      transcript_path: options.transcriptPath,
      cwd: options.cwd,
      permission_mode: convertAutonomyModeToPermissionMode(
        options.autonomyMode
      ),
      hook_event_name: HookEventName.SubagentStop,
      task_name: options.taskName,
      task_result: serializeSubagentStopResult(options.taskResult),
      task_error: options.taskError,
      stop_hook_active: false,
    };
    await executeHooksWithDisplay(
      HookEventName.SubagentStop,
      input,
      undefined,
      {
        sessionId: options.sessionId,
        toolCallId: options.toolCallId,
      }
    );
  } catch (error) {
    logException(error, '[Agent] SubagentStop hook execution failed');
  }
}

/**
 * Executes Notification hooks with the standard envelope (session, transcript,
 * cwd, permission mode). Notification hook results are informational only, so
 * errors are logged and swallowed; callers that must not block on hook
 * execution can fire-and-forget the returned promise.
 */
export async function emitNotificationHook(options: {
  message: string;
  notificationType: NotificationInput['notification_type'];
  sessionId: string;
  messageId?: string;
  updateAction?: ToolExecutionContext['updateAction'];
  onStarted?: () => void;
}): Promise<void> {
  let hasStarted = false;
  const notifyStarted = (): void => {
    if (!hasStarted) {
      hasStarted = true;
      options.onStarted?.();
    }
  };
  try {
    const { getSessionService, getPermissionModeString } =
      await import('./SessionService');
    const sessionService = getSessionService();
    await executeHooksWithDisplay(
      HookEventName.Notification,
      {
        session_id: options.sessionId,
        transcript_path: sessionService.getSessionTranscriptPath() || '',
        cwd: getAgentWorkingDirectory(),
        permission_mode: getPermissionModeString(
          sessionService.getCurrentAutonomyMode()
        ),
        hook_event_name: HookEventName.Notification,
        message_id: options.messageId,
        message: options.message,
        notification_type: options.notificationType,
      },
      undefined,
      {
        updateAction: options.updateAction,
        sessionId: options.sessionId,
        onHookStarted: notifyStarted,
      }
    );
  } catch (error) {
    logException(error, '[Agent] Notification hook execution failed');
  } finally {
    notifyStarted();
  }
}

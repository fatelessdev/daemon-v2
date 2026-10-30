import { HookEventName, HookExecutionStatus } from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';
import { truncateLongLine } from '@/utils/truncate';

type HookMessageFields = Pick<
  HistoryMessage,
  | 'hookCommands'
  | 'hookEventName'
  | 'hookStatus'
  | 'hookResults'
  | 'hiddenFromUserViews'
>;

interface HookResult {
  exitCode: number;
  suppressOutput?: boolean;
}

interface HookResultCounts {
  executing: number;
  completed: number;
  failed: number;
}

export function getToolHookPlacement(
  eventName: HookEventName | undefined,
  legacyFallback: 'before' | 'after'
): 'before' | 'after' {
  switch (eventName) {
    case HookEventName.PreToolUse:
      return 'before';
    case HookEventName.PostToolUse:
    case HookEventName.SubagentStop:
      return 'after';
    default:
      return legacyFallback;
  }
}

/**
 * Preserve the visibility of persisted internal hook rows that should never render
 * in user-facing chat or transcript views.
 */
export function shouldHideHookMessageFromUserViews(
  message: HookMessageFields
): boolean {
  return message.hiddenFromUserViews === true;
}

function shouldHideHookCommandFromChatView(
  result: HookResult | undefined
): boolean {
  if (result && result.suppressOutput && result.exitCode === 0) {
    return true;
  }
  return false;
}

/**
 * Hide successful noisy/suppressed hook rows from chat while keeping them in the
 * detailed transcript.
 */
export function shouldHideHookMessageFromChatView(
  message: HookMessageFields
): boolean {
  if (shouldHideHookMessageFromUserViews(message)) {
    return true;
  }

  const commands = message.hookCommands ?? [];
  return (
    commands.length > 0 &&
    commands.every((cmd, index) =>
      shouldHideHookCommandFromChatView(message.hookResults?.[index])
    )
  );
}

export function shouldHideHookGroupFromChatView(
  hooks: readonly HookMessageFields[]
): boolean {
  return (
    hooks.length > 0 &&
    hooks.every((hook) => {
      if (hook.hookStatus !== HookExecutionStatus.Completed) {
        return false;
      }

      const commands = hook.hookCommands ?? [];
      return (
        commands.length > 0 &&
        commands.every((_, index) =>
          shouldHideHookCommandFromChatView(hook.hookResults?.[index])
        )
      );
    })
  );
}

export function getVisibleHookIndicesForChatView(
  message: HookMessageFields
): number[] {
  const commands = message.hookCommands ?? [];
  const visible: number[] = [];
  for (let index = 0; index < commands.length; index += 1) {
    if (!shouldHideHookCommandFromChatView(message.hookResults?.[index])) {
      visible.push(index);
    }
  }
  return visible;
}

export function countHookResults({
  commandCount,
  hookStatus,
  hookResults,
}: {
  commandCount: number;
  hookStatus?: HookExecutionStatus;
  hookResults?: readonly HookResult[];
}): HookResultCounts {
  if (hookStatus === HookExecutionStatus.Executing) {
    return { executing: commandCount, completed: 0, failed: 0 };
  }
  if (hookResults && hookResults.length > 0) {
    return {
      executing: 0,
      completed: hookResults.filter((result) => result.exitCode === 0).length,
      failed: hookResults.filter((result) => result.exitCode !== 0).length,
    };
  }
  if (hookStatus === HookExecutionStatus.Error) {
    return { executing: 0, completed: 0, failed: commandCount };
  }
  if (hookStatus === HookExecutionStatus.Completed) {
    return { executing: 0, completed: commandCount, failed: 0 };
  }
  return { executing: 0, completed: 0, failed: 0 };
}

export function formatCompactHookOutputLine(
  text: string,
  width?: number
): string {
  const normalized = text.trim().replace(/\s+/g, ' ');
  return truncateLongLine(normalized, width).replace(/\s+\.\.\.$/, '...');
}

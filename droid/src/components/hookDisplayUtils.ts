import {
  isFailedHookResult,
  type PersistedHookResult,
  shownHookRow,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import { HookEventName, HookExecutionStatus } from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';
import { DEFAULT_MAX_LINE_LENGTH } from '@/utils/constants';
import { truncateLongLine } from '@/utils/truncate';

type HookMessageFields = Pick<
  HistoryMessage,
  | 'hookCommands'
  | 'hookEventName'
  | 'hookStatus'
  | 'hookResults'
  | 'hiddenFromUserViews'
>;

type HookResult = Pick<PersistedHookResult, 'suppressOutput' | 'error'>;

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

/**
 * Why a hook exited non-zero, in its own words: its stderr, else the plain
 * text it printed to stdout, else its exit code.
 */
export function describeFailedExit(
  { exitCode, stderr }: Pick<PersistedHookResult, 'exitCode' | 'stderr'>,
  stdoutText: string
): string {
  return (
    stderr.trim() || stdoutText.trim() || `Hook exited with code ${exitCode}`
  );
}

/**
 * Rows persisted before results carried `error` recorded a failure only in
 * the row status, so their failed results are read back from the exit code.
 * Their stdout counts as text: those rows showed it whenever stderr was empty.
 */
function withLegacyHookErrors<
  T extends readonly PersistedHookResult[] | undefined,
>(hookStatus: string | undefined, hookResults: T): T | PersistedHookResult[] {
  if (
    hookStatus !== HookExecutionStatus.Error ||
    !hookResults ||
    hookResults.some(isFailedHookResult)
  ) {
    return hookResults;
  }
  return hookResults.map((result) =>
    result.exitCode === 0
      ? result
      : { ...result, error: describeFailedExit(result, result.stdout) }
  );
}

/**
 * A hook row as user-facing views read it: a legacy row's failures read back,
 * then only the hooks the run's abort did not end (see `shownHookRow`).
 * Undefined when the abort ended every hook the row settled.
 */
export function shownHookMessage(
  message: HistoryMessage
): HistoryMessage | undefined {
  const hookResults = withLegacyHookErrors(
    message.hookStatus,
    message.hookResults
  );
  const shown = shownHookRow({ ...message, hookResults });
  if (!shown) return undefined;
  return shown.hookResults.length === (hookResults?.length ?? 0)
    ? { ...message, hookResults }
    : { ...message, ...shown };
}

/** What a hook result shows: why it failed, else what it printed. */
export function getHookResultOutput(
  result: Pick<PersistedHookResult, 'stdout' | 'stderr' | 'error'>
): { text: string; isError: boolean } | undefined {
  if (result.error !== undefined) {
    return { text: result.error, isError: true };
  }
  const text = result.stdout.trim() || result.stderr.trim();
  return text ? { text, isError: false } : undefined;
}

function shouldHideHookCommandFromChatView(
  result: HookResult | undefined
): boolean {
  return result?.suppressOutput === true && !isFailedHookResult(result);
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

function shouldHideHookGroupFromChatView(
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

type HookRowFields = Pick<
  HistoryMessage,
  'hookEventName' | 'hookCommands' | 'hookStatus'
>;

/**
 * Whether a hook row draws: hook output is shown and the row is complete.
 * Layout reads this as the renderers do, so a row that draws nothing takes no
 * space.
 */
export function drawsHookMessage<T extends HookRowFields>(
  message: T,
  hookRowsShown: boolean | undefined
): message is T & { [K in keyof HookRowFields]-?: NonNullable<T[K]> } {
  return (
    hookRowsShown === true &&
    Boolean(message.hookEventName) &&
    Boolean(message.hookCommands) &&
    Boolean(message.hookStatus)
  );
}

/** Whether a call's or group's hook summary draws, as `drawsHookMessage` for its hooks. */
export function drawsHookSummary(
  hooks: readonly HookMessageFields[] | undefined,
  hookRowsShown: boolean | undefined
): boolean {
  return (
    hookRowsShown === true &&
    hooks !== undefined &&
    hooks.length > 0 &&
    !shouldHideHookGroupFromChatView(hooks)
  );
}

/**
 * Whether a call that draws no row of its own (TodoWrite) draws anything: only
 * its hook summaries can, and a failed call draws nothing.
 */
export function drawsRowlessCall(
  call: { isError?: boolean },
  hooks:
    | {
        before?: readonly HookMessageFields[];
        after?: readonly HookMessageFields[];
      }
    | undefined,
  hookRowsShown: boolean | undefined
): boolean {
  return (
    !call.isError &&
    (drawsHookSummary(hooks?.before, hookRowsShown) ||
      drawsHookSummary(hooks?.after, hookRowsShown))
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
      completed: hookResults.filter((result) => !isFailedHookResult(result))
        .length,
      failed: hookResults.filter(isFailedHookResult).length,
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

/**
 * End of the shortest prefix holding more than `maxWidth` non-space printable
 * ASCII characters (0x21-0x7E), or undefined when there is none or an escape
 * sequence could hide part of it. Each such character fills a cell of its
 * own, so that prefix already overflows the line, and truncating it keeps the
 * same head as truncating the whole text.
 */
function overflowingPrefixEnd(
  text: string,
  maxWidth: number
): number | undefined {
  if (text.length <= maxWidth) return undefined;
  let printable = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === 0x1b || (code >= 0x80 && code <= 0x9f)) return undefined;
    if (code > 0x20 && code < 0x7f && ++printable > maxWidth) return index + 1;
  }
  return undefined;
}

export function formatCompactHookOutputLine(
  text: string,
  width?: number
): string {
  const trimmed = text.trim();
  const end = overflowingPrefixEnd(trimmed, width ?? DEFAULT_MAX_LINE_LENGTH);
  const line = trimmed.slice(0, end).replace(/\s+/g, ' ');
  return truncateLongLine(line, width).replace(/\s+\.\.\.$/, '...');
}

import { Box, Text } from 'ink';

import { COLORS } from '@/components/chat/themedColors';
import { getHookHeaderWidth } from '@/components/HookCommandLine';
import {
  countHookResults,
  drawsHookSummary,
  formatCompactHookOutputLine,
} from '@/components/hookDisplayUtils';
import {
  HOOK_HEADER_NAME,
  HOOK_LEFT_MARGIN,
  HOOK_LIST_MARGIN_LEFT,
} from '@/components/hooks/constants';
import { ToolHeader } from '@/components/tools/ToolHeader';
import { HookExecutionStatus } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { getSettingsService } from '@/services/SettingsService';
import type { AssociatedHookExecution } from '@/types/types';

interface AssociatedHooksSummaryProps {
  hooks: readonly AssociatedHookExecution[];
  contentWidth: number;
}

function countByStatus(hooks: readonly AssociatedHookExecution[]): {
  executing: number;
  completed: number;
  failed: number;
  total: number;
} {
  let executing = 0;
  let completed = 0;
  let failed = 0;
  const uniqueHookCommands = new Set<string>();
  for (const hook of hooks) {
    const commandCount = Math.max(1, hook.hookCommands.length);
    if (hook.hookCommands.length === 0) {
      uniqueHookCommands.add(hook.id);
    } else {
      for (const command of hook.hookCommands) {
        uniqueHookCommands.add(`${command.command}\0${command.timeout ?? ''}`);
      }
    }
    const counts = countHookResults({
      commandCount,
      hookStatus: hook.hookStatus,
      hookResults: hook.hookResults,
    });
    executing += counts.executing;
    completed += counts.completed;
    failed += counts.failed;
  }
  return {
    executing,
    completed,
    failed,
    total: uniqueHookCommands.size,
  };
}

function getUniqueEventNames(
  hooks: readonly AssociatedHookExecution[]
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const hook of hooks) {
    if (!seen.has(hook.hookEventName)) {
      seen.add(hook.hookEventName);
      out.push(hook.hookEventName);
    }
  }
  return out;
}

function getFailedOutputLines(
  hooks: readonly AssociatedHookExecution[]
): string[] {
  const lines: string[] = [];

  for (const hook of hooks) {
    if (hook.hookStatus !== HookExecutionStatus.Error) {
      continue;
    }
    for (const result of hook.hookResults ?? []) {
      if (result.error) {
        lines.push(result.error);
      }
    }
  }

  return lines;
}

/**
 * Rows `AssociatedHooksSummary` draws for `hooks`: its summary row and a
 * row for each failed hook's error, or none while it draws nothing.
 */
export function getAssociatedHooksSummaryRows(
  hooks: readonly AssociatedHookExecution[] | undefined
): number {
  if (!drawsHookSummary(hooks, getSettingsService().getShowHookOutput())) {
    return 0;
  }
  return 1 + getFailedOutputLines(hooks ?? []).length;
}

/**
 * One-line compact aggregate of hook executions associated with a parent
 * tool or tool group. Rendered above the parent so the connection is
 * visually obvious while keeping the main transcript append-only.
 *
 * Returns null when the user has disabled hook output, so the caller can
 * unconditionally render this above a tool/group without duplicating
 * visibility checks.
 */
export function AssociatedHooksSummary({
  hooks,
  contentWidth,
}: AssociatedHooksSummaryProps) {
  if (getAssociatedHooksSummaryRows(hooks) === 0) {
    return null;
  }

  const { executing, completed, failed, total } = countByStatus(hooks);
  const eventNames = getUniqueEventNames(hooks);
  const eventLabel = eventNames.join('/');

  const t = getI18n().t;

  const countSegments: string[] = [];
  if (executing > 0) {
    countSegments.push(
      t('common:parallelHooks.executingCount', { count: executing })
    );
  }
  if (completed > 0) {
    countSegments.push(
      t('common:parallelHooks.completedCount', { count: completed })
    );
  }
  if (failed > 0) {
    countSegments.push(
      t('common:parallelHooks.failedCount', { count: failed })
    );
  }

  const failedOutputLines = getFailedOutputLines(hooks);
  const failedOutputMargin = HOOK_LEFT_MARGIN + HOOK_LIST_MARGIN_LEFT;
  const failedOutputWidth = Math.max(0, contentWidth - failedOutputMargin);
  const headerLabel = [
    `${eventLabel}${total > 1 ? ` (${total})` : ''}`,
    countSegments.length > 0 ? `→ ${countSegments.join(', ')}` : undefined,
  ]
    .filter((segment): segment is string => Boolean(segment))
    .join(' ');

  const summaryLine = (
    <Box marginLeft={HOOK_LEFT_MARGIN}>
      <ToolHeader
        toolName={HOOK_HEADER_NAME}
        headerLabel={headerLabel}
        isPending={executing > 0}
        contentWidth={getHookHeaderWidth(contentWidth)}
        nameColor={COLORS.hookBadgeBg}
        pendingBaseColor={COLORS.hookBadgeBg}
      />
    </Box>
  );

  if (failedOutputLines.length === 0) {
    return summaryLine;
  }

  return (
    <Box flexDirection="column">
      {summaryLine}
      {failedOutputLines.map((line, index) => (
        <Box key={`${index}-${line}`} marginLeft={failedOutputMargin}>
          <Text color={COLORS.error}>
            {formatCompactHookOutputLine(line, failedOutputWidth)}
          </Text>
        </Box>
      ))}
    </Box>
  );
}

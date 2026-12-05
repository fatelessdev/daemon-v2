import { Box } from 'ink';
import { useMemo } from 'react';

import { COLORS } from '@/components/chat/themedColors';
import {
  getHookContextLabel,
  getHookHeaderWidth,
  HookCommandLine,
  HookResultBlock,
} from '@/components/HookCommandLine';
import {
  HOOK_HEADER_NAME,
  HOOK_LEFT_MARGIN,
  HOOK_LIST_MARGIN_LEFT,
} from '@/components/hooks/constants';
import { ToolHeader } from '@/components/tools/ToolHeader';
import { HookEventName, HookExecutionStatus } from '@/hooks/enums';
import { getI18n } from '@/i18n';

import type { PersistedHookResult } from '@factory/droid-sdk-core/protocol/sessionV2';

interface HookExecutionInfo {
  id: string;
  command: string;
  timeout?: number;
  status: HookExecutionStatus;
  result?: PersistedHookResult;
  startTime?: number;
  endTime?: number;
}

interface ParallelHooksDisplayProps {
  hookEventName: HookEventName;
  hookMatcher?: string;
  hooks: HookExecutionInfo[];
  contentWidth: number;
}

function getOverallStatus(hooks: HookExecutionInfo[]): HookExecutionStatus {
  if (hooks.some((h) => h.status === HookExecutionStatus.Error)) {
    return HookExecutionStatus.Error;
  }
  if (hooks.some((h) => h.status === HookExecutionStatus.Executing)) {
    return HookExecutionStatus.Executing;
  }
  if (hooks.every((h) => h.status === HookExecutionStatus.Completed)) {
    return HookExecutionStatus.Completed;
  }
  return HookExecutionStatus.Executing;
}

export function ParallelHooksDisplay({
  hookEventName,
  hookMatcher,
  hooks,
  contentWidth,
}: ParallelHooksDisplayProps) {
  const overallStatus = useMemo(() => getOverallStatus(hooks), [hooks]);

  const statusColor = useMemo(() => {
    switch (overallStatus) {
      case HookExecutionStatus.Executing:
        return COLORS.warning;
      case HookExecutionStatus.Completed:
        return COLORS.success;
      case HookExecutionStatus.Error:
        return COLORS.error;
      default:
        return COLORS.text.muted;
    }
  }, [overallStatus]);

  const executingCount = useMemo(
    () =>
      hooks.filter((h) => h.status === HookExecutionStatus.Executing).length,
    [hooks]
  );

  const completedCount = useMemo(
    () =>
      hooks.filter((h) => h.status === HookExecutionStatus.Completed).length,
    [hooks]
  );

  const failedCount = useMemo(
    () => hooks.filter((h) => h.status === HookExecutionStatus.Error).length,
    [hooks]
  );

  const statusSuffix = useMemo(() => {
    const t = getI18n().t;
    if (overallStatus === HookExecutionStatus.Executing) {
      const completedPart =
        completedCount > 0
          ? `, ${t('common:parallelHooks.completedCount', { count: completedCount })}`
          : '';
      return ` [${t('common:parallelHooks.executingCount', { count: executingCount })}${completedPart}]`;
    }
    if (overallStatus === HookExecutionStatus.Completed) {
      return ` [${t('common:parallelHooks.completedCount', { count: hooks.length })}]`;
    }
    if (overallStatus === HookExecutionStatus.Error) {
      const completedPart =
        completedCount > 0
          ? `${t('common:parallelHooks.completedCount', { count: completedCount })}, `
          : '';
      return ` [${completedPart}${t('common:parallelHooks.failedCount', { count: failedCount })}]`;
    }
    return '';
  }, [
    overallStatus,
    executingCount,
    completedCount,
    hooks.length,
    failedCount,
  ]);

  const headerWidth = getHookHeaderWidth(contentWidth);
  const listWidth = Math.max(0, headerWidth - HOOK_LIST_MARGIN_LEFT);

  return (
    <Box flexDirection="row" marginLeft={HOOK_LEFT_MARGIN}>
      <Box flexGrow={1} flexDirection="column">
        <ToolHeader
          toolName={HOOK_HEADER_NAME}
          headerParts={[
            { text: getHookContextLabel(hookEventName, hookMatcher) },
            ...(statusSuffix
              ? [
                  {
                    text: statusSuffix,
                    color: statusColor,
                    rightAligned: true,
                  },
                ]
              : []),
          ]}
          isPending={overallStatus === HookExecutionStatus.Executing}
          contentWidth={headerWidth}
          nameColor={COLORS.hookBadgeBg}
          pendingBaseColor={COLORS.hookBadgeBg}
        />

        {/* Hooks List */}
        <Box
          flexDirection="column"
          marginLeft={HOOK_LIST_MARGIN_LEFT}
          marginTop={0}
        >
          {hooks.map((hook, index) => {
            const isLast = index === hooks.length - 1;
            const prefix = isLast ? '└─' : '├─';

            return (
              <Box key={hook.id} flexDirection="column">
                <HookCommandLine
                  command={hook.command}
                  prefix={prefix}
                  timeout={hook.timeout}
                  contentWidth={listWidth}
                  result={hook.result}
                />

                {hook.result && (
                  <HookResultBlock result={hook.result} isParentLast={isLast} />
                )}
              </Box>
            );
          })}
        </Box>
      </Box>
    </Box>
  );
}

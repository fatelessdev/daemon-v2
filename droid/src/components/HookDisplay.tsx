import { Box, Text } from 'ink';
import { useTranslation } from 'react-i18next';

import {
  isFailedHookResult,
  type PersistedHookResult,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import { COLORS } from '@/components/chat/themedColors';
import {
  getHookContextLabel,
  getHookHeaderWidth,
  HookCommandLine,
  HookResultBlock,
} from '@/components/HookCommandLine';
import {
  countHookResults,
  formatCompactHookOutputLine,
  getHookResultOutput,
} from '@/components/hookDisplayUtils';
import {
  HOOK_HEADER_NAME,
  HOOK_LEFT_MARGIN,
  HOOK_LIST_MARGIN_LEFT,
} from '@/components/hooks/constants';
import { ToolHeader } from '@/components/tools/ToolHeader';
import { HookEventName, HookExecutionStatus } from '@/hooks/enums';
import { displayWidth } from '@/utils/displayWidth';

interface HookDisplayProps {
  hookEventName: HookEventName;
  hookMatcher?: string;
  hookCommands: Array<{ command: string; timeout?: number }>;
  hookStatus?: HookExecutionStatus;
  hookResults?: PersistedHookResult[];
  contentWidth: number;
  compactOutputOnly?: boolean;
}

type HookCommand = HookDisplayProps['hookCommands'][number];

interface HookDisplayItem {
  command: HookCommand;
  result?: PersistedHookResult;
}

function countHookCommands({
  hookItems,
  hookStatus,
}: {
  hookItems: HookDisplayItem[];
  hookStatus?: HookExecutionStatus;
}): {
  executing: number;
  completed: number;
  failed: number;
  total: number;
} {
  const total = Math.max(1, hookItems.length);
  const counts = countHookResults({
    commandCount: total,
    hookStatus,
    hookResults: hookItems
      .map((item) => item.result)
      .filter((result): result is PersistedHookResult => result !== undefined),
  });
  return { ...counts, total };
}

function DetailedHookDisplay({
  hookEventName,
  hookMatcher,
  hookStatus,
  hookItems,
  contentWidth,
  compactOutputOnly = false,
}: Omit<HookDisplayProps, 'hookCommands' | 'hookResults'> & {
  hookItems: HookDisplayItem[];
}) {
  const { t } = useTranslation();
  const isPending = hookStatus === HookExecutionStatus.Executing;
  const headerWidth = getHookHeaderWidth(contentWidth);
  const listWidth = Math.max(0, headerWidth - HOOK_LIST_MARGIN_LEFT);
  const hookResults = hookItems
    .map((item) => item.result)
    .filter((result): result is PersistedHookResult => result !== undefined);

  if (compactOutputOnly) {
    const counts = countHookCommands({ hookItems, hookStatus });
    const countSegments: string[] = [];
    if (counts.executing > 0) {
      countSegments.push(
        t('common:parallelHooks.executingCount', { count: counts.executing })
      );
    }
    if (counts.completed > 0) {
      countSegments.push(
        t('common:parallelHooks.completedCount', { count: counts.completed })
      );
    }
    if (counts.failed > 0) {
      countSegments.push(
        t('common:parallelHooks.failedCount', { count: counts.failed })
      );
    }

    const failedResults = hookResults.filter(isFailedHookResult);
    const compactResults =
      failedResults.length > 0 ? failedResults : hookResults;

    return (
      <Box flexDirection="row" marginLeft={HOOK_LEFT_MARGIN}>
        <Box flexGrow={1} flexDirection="column">
          <ToolHeader
            toolName={HOOK_HEADER_NAME}
            headerParts={[
              {
                text: [
                  getHookContextLabel(hookEventName, hookMatcher),
                  `· ${t('common:hooks.hookCount', { count: counts.total })}`,
                  countSegments.length > 0
                    ? `· ${countSegments.join(', ')}`
                    : undefined,
                ]
                  .filter((segment): segment is string => Boolean(segment))
                  .join(' '),
              },
            ]}
            isPending={isPending}
            contentWidth={headerWidth}
            nameColor={COLORS.hookBadgeBg}
            pendingBaseColor={COLORS.hookBadgeBg}
          />
          {compactResults.length > 0 ? (
            <Box flexDirection="column" marginLeft={HOOK_LIST_MARGIN_LEFT}>
              {compactResults.map((result, index) => {
                const output = getHookResultOutput(result);
                if (!output) {
                  return null;
                }
                const isLast = index === compactResults.length - 1;
                const branchPrefix = isLast ? '└─ ' : '├─ ';
                const outputWidth = Math.max(
                  0,
                  listWidth - displayWidth(branchPrefix)
                );
                return (
                  <Box key={index} flexDirection="row">
                    <Text color={COLORS.text.muted}>{branchPrefix}</Text>
                    <Box flexShrink={1}>
                      <Text color={output.isError ? COLORS.error : undefined}>
                        {formatCompactHookOutputLine(output.text, outputWidth)}
                      </Text>
                    </Box>
                  </Box>
                );
              })}
            </Box>
          ) : null}
        </Box>
      </Box>
    );
  }

  return (
    <Box flexDirection="row" marginLeft={HOOK_LEFT_MARGIN}>
      <Box flexGrow={1} flexDirection="column">
        <ToolHeader
          toolName={HOOK_HEADER_NAME}
          headerParts={[
            { text: getHookContextLabel(hookEventName, hookMatcher) },
          ]}
          isPending={isPending}
          contentWidth={headerWidth}
          nameColor={COLORS.hookBadgeBg}
          pendingBaseColor={COLORS.hookBadgeBg}
        />

        {/* Commands + associated results */}
        <Box
          flexDirection="column"
          marginLeft={HOOK_LIST_MARGIN_LEFT}
          marginTop={0}
        >
          {hookItems.map((item, index) => {
            const isLast = index === hookItems.length - 1;
            return (
              <Box key={index} flexDirection="column">
                <HookCommandLine
                  command={item.command.command}
                  timeout={item.command.timeout}
                  prefix={isLast ? '└─' : '├─'}
                  contentWidth={listWidth}
                  result={item.result}
                />
                {item.result ? (
                  <HookResultBlock result={item.result} isParentLast={isLast} />
                ) : null}
              </Box>
            );
          })}
        </Box>
      </Box>
    </Box>
  );
}

export function HookDisplay({
  hookEventName,
  hookMatcher,
  hookCommands,
  hookStatus,
  hookResults,
  contentWidth,
  compactOutputOnly = false,
}: HookDisplayProps) {
  const hookItems = hookCommands.map((command, index) => ({
    command,
    result: hookResults?.[index],
  }));

  return (
    <DetailedHookDisplay
      hookEventName={hookEventName}
      hookMatcher={hookMatcher}
      hookStatus={hookStatus}
      hookItems={hookItems}
      contentWidth={contentWidth}
      compactOutputOnly={compactOutputOnly}
    />
  );
}

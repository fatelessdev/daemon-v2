import { Box, Text } from 'ink';
import { useTranslation } from 'react-i18next';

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
} from '@/components/hookDisplayUtils';
import {
  HOOK_HEADER_NAME,
  HOOK_LEFT_MARGIN,
} from '@/components/hooks/constants';
import { ToolHeader } from '@/components/tools/ToolHeader';
import { HookEventName, HookExecutionStatus } from '@/hooks/enums';

interface HookDisplayProps {
  hookEventName: HookEventName;
  hookMatcher?: string;
  hookCommands: Array<{ command: string; timeout?: number }>;
  hookStatus?: HookExecutionStatus;
  hookResults?: Array<{
    exitCode: number;
    stdout: string;
    stderr: string;
    suppressOutput?: boolean;
  }>;
  contentWidth?: number;
  compactOutputOnly?: boolean;
}

type HookCommand = HookDisplayProps['hookCommands'][number];
type HookResult = NonNullable<HookDisplayProps['hookResults']>[number];

interface HookDisplayItem {
  command: HookCommand;
  result?: HookResult;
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
      .filter((result): result is HookResult => result !== undefined),
  });
  return { ...counts, total };
}

function getCompactOutput(result: HookResult): string | undefined {
  const preferred = result.exitCode === 0 ? result.stdout : result.stderr;
  const fallback = result.exitCode === 0 ? result.stderr : result.stdout;
  const text = preferred.trim() || fallback.trim();
  return text.length > 0 ? text : undefined;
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
  const hookResults = hookItems
    .map((item) => item.result)
    .filter((result): result is HookResult => result !== undefined);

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

    const outputWidth = contentWidth
      ? Math.max(20, contentWidth - HOOK_LEFT_MARGIN - 4)
      : 80;
    const compactResults =
      hookResults.some((result) => result.exitCode !== 0) === true
        ? hookResults.filter((result) => result.exitCode !== 0)
        : hookResults;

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
            <Box flexDirection="column" marginLeft={1}>
              {compactResults.map((result, index) => {
                const text = getCompactOutput(result);
                if (!text) {
                  return null;
                }
                const isLast = index === compactResults.length - 1;
                return (
                  <Box key={index} flexDirection="row">
                    <Text dimColor>{isLast ? '└─' : '├─'} </Text>
                    <Box flexShrink={1}>
                      <Text
                        color={result.exitCode === 0 ? undefined : COLORS.error}
                      >
                        {formatCompactHookOutputLine(text, outputWidth)}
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
        <Box flexDirection="column" marginLeft={1} marginTop={0}>
          {hookItems.map((item, index) => {
            const isLast = index === hookItems.length - 1;
            return (
              <Box key={index} flexDirection="column">
                <HookCommandLine
                  command={item.command.command}
                  timeout={item.command.timeout}
                  prefix={isLast ? '└─' : '├─'}
                  contentWidth={contentWidth}
                  exitCode={item.result?.exitCode}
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

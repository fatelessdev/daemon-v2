import { Box, Text } from 'ink';

import { isFailedHookResult } from '@factory/droid-sdk-core/protocol/sessionV2';

import { COLORS } from '@/components/chat/themedColors';
import { getHookResultOutput } from '@/components/hookDisplayUtils';
import {
  HOOK_LEFT_MARGIN,
  HOOK_RESULT_BRANCH,
} from '@/components/hooks/constants';
import { ExecuteTool } from '@/components/tools/implementations/ExecuteTool';
import { ToolHeaderRenderMode } from '@/components/tools/registry/enums';
import { HookEventName } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { displayWidth } from '@/utils/displayWidth';
import type { HeaderLabelPart } from '@/utils/types';

import type { PersistedHookResult } from '@factory/droid-sdk-core/protocol/sessionV2';
import type React from 'react';

export function getHookHeaderWidth(contentWidth: number): number {
  return Math.max(0, contentWidth - HOOK_LEFT_MARGIN);
}

function renderHookHeaderParts(parts: HeaderLabelPart[]): React.ReactNode {
  return parts.map((part, index) => (
    <Text
      key={`${index}-${part.text}`}
      wrap="truncate-end"
      color={
        part.highlighted
          ? undefined
          : (part.color ?? (part.muted ? COLORS.text.muted : COLORS.toolParam))
      }
    >
      {part.text}
      {index < parts.length - 1 ? ', ' : ''}
    </Text>
  ));
}

export function HookCommandLine({
  command,
  prefix,
  timeout,
  contentWidth,
  result,
}: {
  command: string;
  prefix: string;
  timeout?: number;
  /** The columns this row may fill, after the margins its caller draws. */
  contentWidth: number;
  result?: Pick<PersistedHookResult, 'exitCode' | 'error'>;
}) {
  const timeoutLabel = timeout
    ? ` (${getI18n().t('common:hookDisplay.timeoutLabel', {
        seconds: timeout,
      })})`
    : '';
  const exitCodeLabel =
    result !== undefined
      ? ` : ${getI18n()
          .t('common:hookDisplay.exitCodeLabel')
          .replace(/:\s*$/, '')} ${result.exitCode}`
      : '';
  const timeoutWidth = displayWidth(timeoutLabel);
  const commandWidth = Math.max(
    0,
    contentWidth -
      displayWidth(`${prefix} `) -
      timeoutWidth -
      displayWidth(exitCodeLabel)
  );
  const commandParts = ExecuteTool.getCommandParts(
    { command },
    commandWidth,
    ToolHeaderRenderMode.Standard
  );

  return (
    <Box flexDirection="row" width={contentWidth}>
      {/* The exit code is the only place a silent hook's outcome shows, so
          it is the last to yield. Of two boxes side by side, the one that
          shrinks gives up its room first: the timeout before the command's
          ellipsis, both before the prefix, and all three before the exit
          code, which a row narrower than the label cuts from its start, so
          that the code's digits are the last of it to go. */}
      <Box flexShrink={1}>
        <Box flexShrink={0}>
          <Text color={COLORS.text.muted} wrap="truncate-end">
            {prefix}{' '}
          </Text>
        </Box>
        <Box flexShrink={1}>
          {commandParts.length > 0 && (
            <Box flexShrink={0} flexDirection="row">
              {renderHookHeaderParts(commandParts)}
            </Box>
          )}
          {timeoutLabel ? (
            <Box flexShrink={1}>
              <Text color={COLORS.text.muted} wrap="truncate-end">
                {timeoutLabel}
              </Text>
            </Box>
          ) : null}
        </Box>
      </Box>
      {result ? (
        <Box flexShrink={0}>
          <Text
            color={isFailedHookResult(result) ? COLORS.error : COLORS.success}
            wrap="truncate-start"
          >
            {exitCodeLabel}
          </Text>
        </Box>
      ) : null}
    </Box>
  );
}

export function HookResultBlock({
  result,
  isParentLast,
}: {
  result: Pick<PersistedHookResult, 'stdout' | 'stderr' | 'error'>;
  isParentLast: boolean;
}) {
  const branchPrefix = isParentLast ? ' ' : '│';
  const output = getHookResultOutput(result);

  if (!output) {
    return null;
  }

  return (
    <Box flexDirection="row">
      <Box flexShrink={0}>
        <Text color={COLORS.text.muted}>
          {branchPrefix}
          {HOOK_RESULT_BRANCH}
        </Text>
      </Box>
      <Text color={output.isError ? COLORS.error : undefined}>
        {output.text}
      </Text>
    </Box>
  );
}

export function getHookContextLabel(
  hookEventName: HookEventName,
  hookMatcher?: string
): string {
  const matcherLabel =
    hookMatcher && hookMatcher !== '*' && hookMatcher !== ''
      ? ` → ${hookMatcher}`
      : '';
  return `${hookEventName}${matcherLabel}`;
}

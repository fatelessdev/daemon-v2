import { Box, Text } from 'ink';

import { COLORS } from '@/components/chat/themedColors';
import { HOOK_LEFT_MARGIN } from '@/components/hooks/constants';
import { ExecuteTool } from '@/components/tools/implementations/ExecuteTool';
import { ToolHeaderRenderMode } from '@/components/tools/registry/enums';
import { HookEventName } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { displayWidth } from '@/utils/displayWidth';
import type { HeaderLabelPart } from '@/utils/types';

import type React from 'react';

export function getHookHeaderWidth(contentWidth?: number): number | undefined {
  return contentWidth
    ? Math.max(20, contentWidth - HOOK_LEFT_MARGIN)
    : undefined;
}

function renderHookHeaderParts(parts: HeaderLabelPart[]): React.ReactNode {
  const normalParts = parts.filter((part) => !part.rightAligned);
  return normalParts.map((part, index) => (
    <Text
      key={`${index}-${part.text}`}
      wrap="wrap"
      color={
        part.highlighted
          ? undefined
          : (part.color ?? (part.muted ? COLORS.text.muted : COLORS.toolParam))
      }
    >
      {part.text}
      {index < normalParts.length - 1 ? ', ' : ''}
    </Text>
  ));
}

export function HookCommandLine({
  command,
  prefix,
  timeout,
  contentWidth,
  exitCode,
}: {
  command: string;
  prefix: string;
  timeout?: number;
  contentWidth?: number;
  exitCode?: number;
}) {
  const timeoutLabel = timeout
    ? ` (${getI18n().t('common:hookDisplay.timeoutLabel', {
        seconds: timeout,
      })})`
    : '';
  const exitCodeLabel =
    exitCode !== undefined
      ? ` : ${getI18n()
          .t('common:hookDisplay.exitCodeLabel')
          .replace(/:\s*$/, '')} ${exitCode}`
      : '';
  const metadataWidth =
    displayWidth(timeoutLabel) + displayWidth(exitCodeLabel);
  const commandWidth = contentWidth
    ? Math.max(
        20,
        contentWidth -
          HOOK_LEFT_MARGIN -
          displayWidth(`${prefix} `) -
          metadataWidth
      )
    : undefined;
  const commandParts =
    ExecuteTool.getHeaderParts?.(
      { command },
      commandWidth,
      ToolHeaderRenderMode.Standard
    ) ?? [];

  return (
    <Box flexDirection="row">
      <Text dimColor>{prefix} </Text>
      {commandParts.length > 0 && (
        <Box flexShrink={1} flexDirection="row">
          {renderHookHeaderParts(commandParts)}
        </Box>
      )}
      <Box flexShrink={0}>
        {timeoutLabel ? (
          <Text color={COLORS.text.muted}>{timeoutLabel}</Text>
        ) : null}
        {exitCodeLabel ? (
          <Text color={exitCode === 0 ? COLORS.success : COLORS.error}>
            {exitCodeLabel}
          </Text>
        ) : null}
      </Box>
    </Box>
  );
}

function getHookResultOutput(result: {
  exitCode: number;
  stdout: string;
  stderr: string;
}): { text: string; isError: boolean } | undefined {
  const stdout = result.stdout.trim();
  const stderr = result.stderr.trim();
  const isSuccess = result.exitCode === 0;
  const text = isSuccess ? stdout || stderr : stderr || stdout;
  if (!text) {
    return undefined;
  }
  return {
    text,
    isError: !isSuccess,
  };
}

export function HookResultBlock({
  result,
  isParentLast,
}: {
  result: {
    exitCode: number;
    stdout: string;
    stderr: string;
  };
  isParentLast: boolean;
}) {
  const branchPrefix = isParentLast ? ' ' : '│';
  const output = getHookResultOutput(result);

  if (!output) {
    return null;
  }

  return (
    <Box flexDirection="row">
      <Text dimColor>{branchPrefix} └─ </Text>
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

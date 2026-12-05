import { Text, Box } from 'ink';

import { toolResultDisplayText } from '@factory/utils/messages';
import {
  getLatestStatusUpdateWithText,
  getStreamingOutputText,
} from '@factory/utils/session';
import { resolveShellSearchDisplayOverrides } from '@factory/utils/shell';

import { COLORS } from '@/components/chat/themedColors';
import { MouseRowSourceText } from '@/components/mouse/MouseRowSources';
import { OverflowHintText } from '@/components/OverflowHintText';
import { ToolHeaderRenderMode } from '@/components/tools/registry/enums';
import {
  ToolComponent,
  ToolComponentProps,
  ToolDisplayOverride,
  ToolDisplayOverrideProps,
} from '@/components/tools/registry/types';
import { getI18n } from '@/i18n';
import { sessionConfigService } from '@/services/SessionConfigService';
import { DETAILED_VIEW_MAX_LINES } from '@/utils/constants';
import {
  formatExecuteCommand,
  getSanitizedExecuteCommand,
} from '@/utils/executeCommandDisplay';
import {
  filterExitCodeZeroFromDisplay,
  formatExecutePreviewLine,
  getExecuteFailedLabel,
  getTextLineWindow,
  isExecuteMissingRiskParamsRejection,
  truncateExecuteErrorForDisplay,
} from '@/utils/executeOutputDisplay';
import { generateStableKey } from '@/utils/generateStableKey';
import { highlightShellCommand } from '@/utils/syntaxHighlighter/shellHighlight';
import { truncateCommand, truncateLongLine } from '@/utils/truncate';
import type { HeaderLabelPart } from '@/utils/types';

const MAX_COMMAND_HEADER_LINES = 8;
const MAX_EXECUTE_RESULT_PREVIEW_LINES = 4;
const ELLIPSIS_WIDTH = 3;
const EXECUTE_RESULT_PREFIX = '↳ ';
const EXECUTE_RESULT_CONTINUATION_PREFIX = '  ';

export const ExecuteTool: ToolComponent & {
  /** The command a header shows, cut to `availableWidth`, with no list label. */
  getCommandParts(
    input: Record<string, unknown>,
    availableWidth: number,
    renderMode?: ToolHeaderRenderMode
  ): HeaderLabelPart[];
} = {
  getHeaderLabel(input: Record<string, unknown>): string {
    return getSanitizedExecuteCommand(input) ?? '';
  },

  // Render search commands as one or more Grep/Glob/LS rows.
  // UnifiedToolDisplay waits for finalized input before calling this for a
  // pending or executing Execute invocation.
  getDisplayOverrides({
    input,
    result,
    isError,
    shellSearchDialect,
  }: ToolDisplayOverrideProps): ToolDisplayOverride[] | undefined {
    const cmd = getSanitizedExecuteCommand(input);
    if (!cmd) return undefined;

    const resolved = resolveShellSearchDisplayOverrides({
      command: cmd,
      resultText: result === undefined ? '' : toolResultDisplayText(result),
      isError: Boolean(isError),
      dialect: shellSearchDialect,
    });
    if (!resolved) return undefined;

    return resolved.ops.map((op) => ({
      toolName: op.toolName,
      input: op.input,
      ...(resolved.ops.length === 1
        ? {
            ...(result === undefined ? {} : { result: resolved.result }),
            isError: resolved.isError,
          }
        : {}),
    }));
  },

  getOutputLineCount(props: ToolDisplayOverrideProps): number | undefined {
    const resultText = toolResultDisplayText(props.result);
    return resultText.trim() === ''
      ? undefined
      : getTextLineWindow(filterExitCodeZeroFromDisplay(resultText)).totalLines;
  },

  getHeaderParts(
    input: Record<string, unknown>,
    partsWidth: number,
    renderMode?: ToolHeaderRenderMode
  ) {
    const cmd = getSanitizedExecuteCommand(input);
    if (!cmd) return [];

    // Check block/allow status early so we can reserve space for the right-aligned label
    const isBlocked = sessionConfigService.isCommandBlocked(cmd);
    const isAllowed = !isBlocked && sessionConfigService.isCommandAllowed(cmd);
    const rightLabel = isBlocked
      ? getI18n().t('common:toolDisplay.execute.blocked')
      : isAllowed
        ? getI18n().t('common:toolDisplay.execute.allowlisted')
        : null;
    const rightReserved = rightLabel ? rightLabel.length + 3 : 0;
    const parts = ExecuteTool.getCommandParts(
      input,
      Math.max(0, partsWidth - rightReserved),
      renderMode
    );

    if (isBlocked) {
      parts.push({
        text: getI18n().t('common:toolDisplay.execute.blocked'),
        rightAligned: true,
        color: COLORS.error,
      });
    } else if (isAllowed) {
      parts.push({
        text: getI18n().t('common:toolDisplay.execute.allowlisted'),
        rightAligned: true,
      });
    }

    return parts;
  },

  getCommandParts(
    input: Record<string, unknown>,
    availableWidth: number,
    renderMode?: ToolHeaderRenderMode
  ) {
    const cmd = getSanitizedExecuteCommand(input);
    if (!cmd) return [];

    const parts: HeaderLabelPart[] = [];

    // Add linebreaks before && and || for readability in all views
    const formatted = formatExecuteCommand(cmd);

    if (renderMode === ToolHeaderRenderMode.Detailed) {
      parts.push({
        text: highlightShellCommand(formatted),
        highlighted: true,
      });
    } else {
      // Normal/confirmation view: limit command lines, then truncate
      const lines = formatted.split('\n');
      if (lines.length > MAX_COMMAND_HEADER_LINES) {
        const visibleLines = lines.slice(0, MAX_COMMAND_HEADER_LINES);
        const truncated = visibleLines
          .map((line, index) => {
            const isLastVisibleLine = index === visibleLines.length - 1;
            const lineWidth = isLastVisibleLine
              ? availableWidth - ELLIPSIS_WIDTH
              : availableWidth;
            return `${truncateLongLine(line, lineWidth)}${
              isLastVisibleLine ? '...' : ''
            }`;
          })
          .join('\n');
        parts.push({
          text: highlightShellCommand(truncated),
          highlighted: true,
        });
      } else {
        const initial = truncateCommand(
          formatted,
          availableWidth,
          MAX_COMMAND_HEADER_LINES
        );

        const { text: truncatedCmd } = initial.isTruncated
          ? truncateCommand(
              formatted,
              availableWidth - ELLIPSIS_WIDTH,
              MAX_COMMAND_HEADER_LINES
            )
          : initial;

        const displayCmd = initial.isTruncated
          ? `${truncatedCmd}...`
          : truncatedCmd;
        parts.push({
          text: highlightShellCommand(displayCmd),
          highlighted: true,
        });
      }
    }

    return parts;
  },

  renderPreview(
    input: Record<string, unknown>,
    renderMode?: ToolHeaderRenderMode
  ) {
    const cmd = getSanitizedExecuteCommand(input);
    if (!cmd) return null;
    if (
      renderMode === ToolHeaderRenderMode.Detailed ||
      renderMode === ToolHeaderRenderMode.Confirmation
    ) {
      return null;
    }
    const formatted = formatExecuteCommand(cmd);
    const lines = formatted.split('\n');
    if (lines.length <= MAX_COMMAND_HEADER_LINES) return null;
    const remaining = lines.length - MAX_COMMAND_HEADER_LINES;
    return (
      <Box marginLeft={1}>
        <Text color={COLORS.text.muted}>
          <OverflowHintText
            hintKey="common:toolDisplay.moreCtrlOToView"
            count={remaining}
          />
        </Text>
      </Box>
    );
  },

  renderDetailedView({
    result,
    isError,
    progressUpdates,
    outputLineLimit,
  }: ToolComponentProps) {
    const resultText = toolResultDisplayText(result);

    // Show streaming updates if no final result yet
    if (!resultText || resultText.trim() === '') {
      if (progressUpdates && progressUpdates.length > 0) {
        const lastStatusUpdate = getLatestStatusUpdateWithText(progressUpdates);

        if (lastStatusUpdate) {
          const outputToShow =
            getStreamingOutputText(progressUpdates) ||
            lastStatusUpdate.text ||
            '';

          if (outputToShow) {
            const detailedDisplay = getTextLineWindow(outputToShow, {
              maxLines: DETAILED_VIEW_MAX_LINES,
              direction: 'end',
            });

            return (
              <Box flexDirection="column">
                <MouseRowSourceText
                  text={detailedDisplay.displayText}
                  color={COLORS.text.primary}
                />
                {detailedDisplay.isTruncated && (
                  <Box marginTop={1}>
                    <Text color={COLORS.text.muted}>
                      {getI18n().t('common:toolDisplay.showingLast', {
                        shown: detailedDisplay.shownLineCount,
                        total: detailedDisplay.totalLines,
                      })}
                    </Text>
                  </Box>
                )}
              </Box>
            );
          }
        }
      }

      return null;
    }

    // Filter out exit code 0 from UI display (keep in message history for LLM)
    const filteredText = filterExitCodeZeroFromDisplay(resultText);

    if (outputLineLimit !== undefined) {
      return (
        <MouseRowSourceText
          text={
            getTextLineWindow(filteredText, { maxLines: outputLineLimit })
              .displayText
          }
          color={isError ? COLORS.error : COLORS.text.primary}
        />
      );
    }

    if (isError) {
      return (
        <Box flexDirection="column">
          <MouseRowSourceText text={filteredText} color={COLORS.error} />
        </Box>
      );
    }

    const detailedDisplay = getTextLineWindow(filteredText, {
      maxLines: DETAILED_VIEW_MAX_LINES,
      direction: 'end',
    });

    return (
      <Box flexDirection="column">
        <MouseRowSourceText
          text={detailedDisplay.displayText}
          color={COLORS.text.primary}
        />
        {detailedDisplay.isTruncated && (
          <Box marginTop={1}>
            <Text color={COLORS.text.muted}>
              {getI18n().t('common:toolDisplay.showingLast', {
                shown: detailedDisplay.shownLineCount,
                total: detailedDisplay.totalLines,
              })}
            </Text>
          </Box>
        )}
      </Box>
    );
  },

  renderResult({
    input,
    result,
    isError,
    progressUpdates,
    contentWidth,
    hideHeader,
  }: ToolComponentProps) {
    const maxPreviewLines = MAX_EXECUTE_RESULT_PREVIEW_LINES;
    const resultText = toolResultDisplayText(result);

    // Show streaming updates if no final result yet
    if (!resultText || resultText.trim() === '') {
      if (progressUpdates && progressUpdates.length > 0) {
        const lastStatusUpdate = getLatestStatusUpdateWithText(progressUpdates);

        if (lastStatusUpdate && lastStatusUpdate.text) {
          const latestLine =
            lastStatusUpdate.text
              .split('\n')
              .map((line) => line.trim())
              .filter(Boolean)
              .at(-1) ?? '';

          return (
            <Text color={COLORS.text.muted}>
              {EXECUTE_RESULT_PREFIX}
              {formatExecutePreviewLine(latestLine, {
                contentWidth,
                prefix: EXECUTE_RESULT_PREFIX,
              })}
            </Text>
          );
        }
      }

      return null;
    }

    // Filter out exit code 0 from UI display (keep in message history for LLM)
    const displayText = filterExitCodeZeroFromDisplay(resultText);

    if (isError) {
      // The risk-param policy denial reads as corrective feedback for the
      // model (the corrected retry renders right below); show the user a
      // short muted row instead of the raw red error. Ctrl+O keeps the
      // full text.
      if (isExecuteMissingRiskParamsRejection(displayText)) {
        return (
          <Text color={COLORS.text.muted}>
            {EXECUTE_RESULT_PREFIX}
            {getI18n().t('errors:execute.missingRiskParams')}
          </Text>
        );
      }

      const truncatedError = truncateExecuteErrorForDisplay(displayText);
      const lines = truncatedError.split('\n').filter((line) => line.trim());

      return (
        <Box flexDirection="column">
          {lines.map((line, index) => {
            const prefix =
              index === 0
                ? EXECUTE_RESULT_PREFIX
                : EXECUTE_RESULT_CONTINUATION_PREFIX;
            return (
              <Text
                key={`error-${index}-${line.slice(0, 30).replace(/\W/g, '')}-${line.length}`}
                color={COLORS.error}
              >
                {prefix}
                {formatExecutePreviewLine(line, { contentWidth, prefix })}
              </Text>
            );
          })}
        </Box>
      );
    }

    const allLines = displayText.split('\n');
    const previewLines = allLines.slice(0, maxPreviewLines);
    const total = allLines.length;

    // Check if command was truncated in header
    const cmd = getSanitizedExecuteCommand(input) ?? '';
    const cmdLines = formatExecuteCommand(cmd).split('\n');
    const cmdTruncated = cmdLines.length > MAX_COMMAND_HEADER_LINES;
    const cmdRemaining = cmdLines.length - MAX_COMMAND_HEADER_LINES;

    return (
      <Box flexDirection="column">
        {!hideHeader && cmdTruncated && (
          <Text color={COLORS.text.muted}>
            {'       '}
            <OverflowHintText
              hintKey="common:toolDisplay.moreCtrlOToView"
              count={cmdRemaining}
            />
          </Text>
        )}
        {previewLines.map((line, idx) => {
          const prefix =
            idx === 0
              ? EXECUTE_RESULT_PREFIX
              : EXECUTE_RESULT_CONTINUATION_PREFIX;
          return (
            <Text
              key={generateStableKey(line, idx, 'exec-preview')}
              color={COLORS.text.muted}
            >
              {prefix}
              {formatExecutePreviewLine(line, { contentWidth, prefix })}
            </Text>
          );
        })}
        {total > maxPreviewLines && (
          <Text color={COLORS.text.muted}>
            <OverflowHintText
              hintKey="common:toolDisplay.moreCtrlOToView"
              count={total - maxPreviewLines}
            />
          </Text>
        )}
      </Box>
    );
  },

  getSummaryLine(
    input: Record<string, unknown>,
    result: string,
    isError: boolean
  ): string {
    if (isError) {
      if (
        result.includes('cancelled by user') ||
        result.includes('interrupted by user')
      ) {
        return getI18n().t('common:toolDisplay.cancelledByUser');
      }

      if (isExecuteMissingRiskParamsRejection(result)) {
        return getI18n().t('errors:execute.missingRiskParams');
      }

      const exitCodeMatch = result.match(/exited with code: (\d+)/);
      return getExecuteFailedLabel(exitCodeMatch?.[1] ?? null);
    }

    const outputLines = result
      ? result.split('\n').filter((line) => line.trim()).length
      : 0;

    if (
      result === 'Command completed successfully' ||
      !result.includes('exited with code:')
    ) {
      return getI18n().t('common:toolDisplay.execute.summarySuccess', {
        count: outputLines,
      });
    }

    const exitCodeMatch = result.match(/exited with code: (\d+)/);
    const exitCode = exitCodeMatch ? exitCodeMatch[1] : '0';
    return getI18n().t('common:toolDisplay.execute.summaryExitCode', {
      code: exitCode,
      count: outputLines,
    });
  },
};

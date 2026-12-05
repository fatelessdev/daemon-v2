import { Box, Text } from 'ink';

import { fileLines, formatDiffStats } from '@factory/utils/text';

import {
  DETAILED_MAX_DIFF_ROWS,
  MAX_DIFF_LINES,
} from '@/components/chat/constants';
import { COLORS } from '@/components/chat/themedColors';
import { wrapStyledTextToPhysicalRows } from '@/components/chat/wrapText';
import { HorizontalLine } from '@/components/common/HorizontalLine';
import { DiffRenderer } from '@/components/DiffRenderer';
import { OverflowHintText } from '@/components/OverflowHintText';
import { SyntaxHighlighter } from '@/components/SyntaxHighlighter';
import { describeToolHeaderActivity } from '@/components/toolHeaderState';
import type { FileChangePresentation } from '@/components/tools/file-change/types';
import {
  getFileChangeDiffStats,
  getFileChangeLabel,
} from '@/components/tools/file-change/utils';
import { renderToolPlainText } from '@/components/tools/implementations/DefaultTool';
import {
  getToolDisplayResultWidth,
  ToolDisplayGroup,
  ToolDisplayShell,
} from '@/components/tools/ToolDisplayShell';
import { ToolCallStatus } from '@/hooks/enums';
import { useLanguageFromFilePath } from '@/hooks/useLanguageFromFilePath';
import { getI18n } from '@/i18n';
import type { AssociatedHooksByPlacement } from '@/types/types';
import { smartTruncateDiff } from '@/utils/diff-utils';
import { getToolErrorMessage } from '@/utils/error-messages';
import { SYNTAX_GUTTER_WIDTH } from '@/utils/syntaxHighlighter/constants';
import { getThemedSyntaxConfig } from '@/utils/syntaxHighlighter/highlight';
import { prepareDisplayLine, truncateFilePath } from '@/utils/truncate';
import type { DiffLine } from '@/utils/types';

import type { ToolExecutionLifecyclePhase } from '@factory/droid-sdk-core/protocol/droid';
import type { ReactNode } from 'react';

interface FileChangeToolDisplayProps {
  changes: FileChangePresentation[];
  status: ToolCallStatus;
  result?: string;
  executionPhase?: ToolExecutionLifecyclePhase;
  contentWidth: number;
  isDetailedView?: boolean;
  isApprovalPreview?: boolean;
  isAwaitingPermission?: boolean;
  hideHeader?: boolean;
  /** Under `hideHeader`, still names each file. */
  showHeaderInput?: boolean;
  renderRegion?: 'static' | 'dynamic';
  associatedHooks?: AssociatedHooksByPlacement;
}

// Classic border (2) + left padding (1) of the detailed preview frame.
const DETAILED_FRAME_CHROME_WIDTH = 3;
// DiffRenderer draws a line-number-less unchanged line (an "N unchanged
// lines" separator) with a blank row above and below it.
const DIFF_SEPARATOR_ROWS = 3;

/**
 * Counts the leading items whose rendered rows fit the detailed-preview row
 * budget, keeping one row free for the hidden-lines notice when not all fit.
 * Cost scales with the rows shown, not with the file size.
 */
function countWithinRowBudget<T>(
  items: readonly T[],
  rowsOf: (item: T) => number
): number {
  let rows = 0;
  for (let index = 0; index < items.length; index++) {
    const nextRows = rows + rowsOf(items[index]!);
    if (nextRows > DETAILED_MAX_DIFF_ROWS) {
      return rows < DETAILED_MAX_DIFF_ROWS ? index : index - 1;
    }
    rows = nextRows;
  }
  return items.length;
}

function wrappedRowCount(line: string, wrapWidth: number): number {
  return wrapStyledTextToPhysicalRows(prepareDisplayLine(line), wrapWidth)
    .length;
}

function getStatusText(
  change: FileChangePresentation,
  isApprovalPreview: boolean
): string {
  const t = getI18n().t;
  if (isApprovalPreview) {
    switch (change.operation) {
      case 'create':
        return t('common:toolDisplay.create.preview');
      case 'update':
        return t('common:toolDisplay.edit.preview');
      case 'delete':
        return t('common:toolDisplay.applyPatch.previewDelete');
      case 'unknown':
        return t('common:toolDisplay.applyPatch.previewApply');
      default: {
        const exhaustive: never = change.operation;
        return exhaustive;
      }
    }
  }
  if (change.outcome !== 'succeeded')
    return t('common:toolDisplay.applyPatch.summaryApplied');
  switch (change.operation) {
    case 'create':
      return t('common:toolDisplay.create.succeeded');
    case 'update':
      return t('common:toolDisplay.edit.succeeded');
    case 'delete':
      return t('common:toolDisplay.applyPatch.succeededFile', {
        operation: t('common:toolDisplay.applyPatch.operationDeleted'),
      });
    case 'unknown':
      return t('common:toolDisplay.applyPatch.summaryApplied');
    default: {
      const exhaustive: never = change.operation;
      return exhaustive;
    }
  }
}

function FileChangeResult({
  change,
  contentWidth,
  isDetailedView = false,
  isApprovalPreview = false,
}: Pick<
  FileChangeToolDisplayProps,
  'contentWidth' | 'isDetailedView' | 'isApprovalPreview'
> & {
  change: FileChangePresentation;
}) {
  const t = getI18n().t;
  const filePath = change.moveTo ?? change.filePath;
  const language = useLanguageFromFilePath(filePath);
  if (change.outcome === 'failed') {
    return renderToolPlainText({
      text: getToolErrorMessage(change.error ?? ''),
      mode: isDetailedView ? 'detailed' : 'preview',
      contentWidth,
    });
  }
  if (change.outcome === 'pending' && !isApprovalPreview) return null;

  const status = getStatusText(change, isApprovalPreview);
  const content = change.operation === 'create' ? change.content : undefined;
  const contentLines = content ? fileLines(content) : undefined;
  const stats = getFileChangeDiffStats(change);
  const summary = stats ? formatDiffStats(stats) : '';

  let preview: ReactNode;
  let hiddenLines = 0;
  if (content && contentLines) {
    const wrapWidth =
      contentWidth - DETAILED_FRAME_CHROME_WIDTH - SYNTAX_GUTTER_WIDTH;
    const displayLines = isDetailedView
      ? contentLines
          .slice(
            0,
            countWithinRowBudget(contentLines, (line) =>
              wrappedRowCount(line, wrapWidth)
            )
          )
          .map(prepareDisplayLine)
      : contentLines.slice(0, MAX_DIFF_LINES);
    hiddenLines = contentLines.length - displayLines.length;
    preview = (
      <SyntaxHighlighter
        code={displayLines.join('\n')}
        language={language}
        config={{ ...getThemedSyntaxConfig(), showLineNumbers: true }}
        wrapWidth={isDetailedView ? wrapWidth : undefined}
      />
    );
  } else if (change.diffLines?.length) {
    const rendererWidth = isDetailedView ? contentWidth - 4 : contentWidth;
    // The renderer's indent (split) or +/- prefix (unified) column.
    const wrapWidth = rendererWidth - 1;
    const rowsOf = (line: DiffLine) =>
      line.type === 'unchanged' && !line.lineNumber
        ? DIFF_SEPARATOR_ROWS
        : wrappedRowCount(line.content, wrapWidth);
    let lines: DiffLine[];
    let shownLines: number;
    if (isDetailedView) {
      lines = change.diffLines;
      shownLines = countWithinRowBudget(lines, rowsOf);
      if (shownLines < lines.length) {
        // Approval details supply whole-file context; collapse unchanged runs
        // so the budget is spent on the edits instead of the lines before them.
        lines = smartTruncateDiff(lines);
        shownLines = countWithinRowBudget(lines, rowsOf);
      }
    } else {
      lines = smartTruncateDiff(change.diffLines, 2, 4);
      shownLines = MAX_DIFF_LINES;
    }
    hiddenLines = Math.max(0, lines.length - shownLines);
    preview = (
      <DiffRenderer
        diffLines={lines.slice(0, shownLines)}
        showLineNumbers={!isDetailedView}
        maxWidth={rendererWidth}
        filePath={filePath}
        wrapWidth={isDetailedView ? wrapWidth : undefined}
      />
    );
  }
  if (preview && hiddenLines > 0) {
    preview = (
      <>
        {preview}
        <Text color={COLORS.text.muted}>
          {/* Inside the Ctrl+O view, the compact label's "press Ctrl+O to
              expand" hint would point at the view the user is already in. */}
          {isDetailedView ? (
            t('common:toolDisplay.moreLinesNotShown', { count: hiddenLines })
          ) : (
            <OverflowHintText
              hintKey="common:toolDisplay.moreLines"
              count={hiddenLines}
            />
          )}
        </Text>
      </>
    );
  }

  return (
    <Box flexDirection="column" width={contentWidth} overflowX="hidden">
      <Text color={COLORS.text.muted}>
        {`↳ ${status} ${summary}`.trimEnd()}
      </Text>
      {preview &&
        (isDetailedView ? (
          <Box
            flexDirection="column"
            borderStyle="classic"
            borderColor={COLORS.text.muted}
            paddingLeft={1}
            paddingRight={0}
            paddingY={0}
            marginY={1}
          >
            {preview}
          </Box>
        ) : (
          <Box flexDirection="column">
            <HorizontalLine width={contentWidth} />
            {preview}
            <HorizontalLine width={contentWidth} />
          </Box>
        ))}
    </Box>
  );
}

export function FileChangeToolDisplay({
  changes,
  status,
  result,
  executionPhase,
  contentWidth,
  isDetailedView = false,
  isApprovalPreview = false,
  isAwaitingPermission = false,
  hideHeader = false,
  showHeaderInput,
  renderRegion,
  associatedHooks,
}: FileChangeToolDisplayProps) {
  return (
    <ToolDisplayGroup
      associatedHooks={associatedHooks}
      isDetailedView={isDetailedView}
      contentWidth={contentWidth}
    >
      {changes.map((change, index) => {
        const displayName = getFileChangeLabel(change.operation);
        const label = change.filePath
          ? change.moveTo
            ? `${truncateFilePath(change.filePath)} → ${truncateFilePath(change.moveTo)}`
            : truncateFilePath(change.filePath)
          : change.fileCount
            ? getI18n().t('common:toolDisplay.applyPatch.headerMultiFile', {
                count: change.fileCount,
              })
            : '';
        return (
          <ToolDisplayShell
            key={index}
            presentation={{
              toolName: displayName,
              label,
              ...describeToolHeaderActivity({
                toolName: displayName,
                status,
                result: change.error ?? result,
                isError: change.outcome === 'failed',
                executionPhase,
                isAwaitingPermission,
                renderRegion,
              }),
            }}
            hideHeader={hideHeader}
            showHeaderInput={showHeaderInput}
            contentWidth={contentWidth}
            preview={
              change.outcome === 'pending' &&
              change.replaceAll && (
                <Text color={COLORS.warning}>
                  {getI18n().t('common:toolDisplay.edit.replaceAll')}
                </Text>
              )
            }
          >
            <FileChangeResult
              change={change}
              contentWidth={getToolDisplayResultWidth(contentWidth)}
              isDetailedView={isDetailedView}
              isApprovalPreview={isApprovalPreview}
            />
          </ToolDisplayShell>
        );
      })}
    </ToolDisplayGroup>
  );
}

import { Box, Text } from 'ink';
import { useSyncExternalStore } from 'react';

import { DiffMode } from '@factory/common/settings';
import { fileLines, formatDiffStats } from '@factory/utils/text';

import {
  DETAILED_MAX_DIFF_ROWS,
  MAX_DIFF_LINES,
} from '@/components/chat/constants';
import { COLORS } from '@/components/chat/themedColors';
import { wrapStyledTextToPhysicalRows } from '@/components/chat/wrapText';
import { HorizontalLine } from '@/components/common/HorizontalLine';
import {
  DiffRenderer,
  getDiffLineNumberColumnWidth,
} from '@/components/DiffRenderer';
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
import {
  getSettingsService,
  subscribeToEffectiveSettings,
} from '@/services/SettingsService';
import type { AssociatedHooksByPlacement } from '@/types/types';
import { smartTruncateDiff } from '@/utils/diff-utils';
import { displayWidth } from '@/utils/displayWidth';
import { getToolErrorMessage } from '@/utils/error-messages';
import { SYNTAX_GUTTER_WIDTH } from '@/utils/syntaxHighlighter/constants';
import { getThemedSyntaxConfig } from '@/utils/syntaxHighlighter/highlight';
import { useTranscriptWorkingDirectory } from '@/utils/transcriptView';
import {
  prepareDisplayLine,
  truncateFilePath,
  truncateLongLine,
} from '@/utils/truncate';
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

// Unchanged lines the detailed view's diff keeps around each change, as
// desktop's does.
const DETAILED_DIFF_CONTEXT_LINES = 1;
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

/**
 * The longest cut of `line` that wraps to at most `rows` rows. Word wrapping
 * can take more rows than the cut's width alone suggests, so each candidate
 * is measured as it wraps.
 */
function cutToWrappedRows(
  line: string,
  rows: number,
  wrapWidth: number
): string {
  const display = prepareDisplayLine(line);
  let low = 0;
  let high = Math.min(displayWidth(display), rows * wrapWidth);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (wrappedRowCount(truncateLongLine(display, mid), wrapWidth) <= rows) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return truncateLongLine(display, low);
}

/**
 * Lines too long for the row budget, as at a narrow width, would leave the
 * first change out, or show its removed lines without what replaced them.
 * When fewer of its added lines than removed ones would show, the lines
 * through its end share the budget: each longer than the largest share that fits is cut to
 * it, so the removed and added sides both show.
 */
function fitFirstChange(
  lines: DiffLine[],
  rowsOf: (line: DiffLine) => number,
  wrapWidth: number
): DiffLine[] {
  const firstChange = lines.findIndex((line) => line.type !== 'unchanged');
  if (firstChange < 0) return lines;
  let changeEnd = firstChange;
  while (changeEnd < lines.length && lines[changeEnd]!.type !== 'unchanged') {
    changeEnd++;
  }
  // The removed lines lead the change; as many added lines as there are of
  // them show what replaced each.
  const removed = lines
    .slice(firstChange, changeEnd)
    .findIndex((line) => line.type === 'added');
  const lastToShow =
    removed < 0
      ? firstChange
      : Math.min(changeEnd, firstChange + removed + Math.max(1, removed)) - 1;
  if (countWithinRowBudget(lines, rowsOf) > lastToShow) return lines;

  const budget = DETAILED_MAX_DIFF_ROWS - 1;
  const shared = lines.slice(0, Math.min(changeEnd, budget));
  const isSeparator = (line: DiffLine) =>
    line.type === 'unchanged' && !line.lineNumber;
  const rows = shared.map(rowsOf);
  const rowsAtShare = (share: number) =>
    rows.reduce(
      (total, count, index) =>
        total + (isSeparator(shared[index]!) ? count : Math.min(count, share)),
      0
    );
  let low = 1;
  let high = Math.max(1, ...rows);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (rowsAtShare(mid) <= budget) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return lines.map((line, index) =>
    index < shared.length && !isSeparator(line) && rows[index]! > low
      ? { ...line, content: cutToWrappedRows(line.content, low, wrapWidth) }
      : line
  );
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
  const diffMode = useSyncExternalStore(subscribeToEffectiveSettings, () =>
    getSettingsService().getDiffMode()
  );
  // The call's header or row already names it and its state, so the detailed
  // view draws only the change, signed and numbered. An approval preview
  // keeps its status line, framing the change it proposes.
  const bodyOnly = isDetailedView && !isApprovalPreview;
  const framed = isDetailedView && !bodyOnly;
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
      contentWidth -
      (framed ? DETAILED_FRAME_CHROME_WIDTH : 0) -
      SYNTAX_GUTTER_WIDTH;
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
    const rendererWidth = framed ? contentWidth - 4 : contentWidth;
    const showLineNumbers = !isDetailedView || bodyOnly;
    let lines = bodyOnly
      ? smartTruncateDiff(
          change.diffLines,
          DETAILED_DIFF_CONTEXT_LINES,
          DETAILED_DIFF_CONTEXT_LINES * 2
        )
      : change.diffLines;
    // The renderer's indent (split) or +/- prefix (unified) column, and the
    // line numbers a split diff draws before it.
    const wrapWidth = Math.max(
      1,
      rendererWidth -
        1 -
        (showLineNumbers && diffMode !== DiffMode.Unified
          ? getDiffLineNumberColumnWidth(lines)
          : 0)
    );
    const rowsOf = (line: DiffLine) =>
      line.type === 'unchanged' && !line.lineNumber
        ? DIFF_SEPARATOR_ROWS
        : wrappedRowCount(line.content, wrapWidth);
    let shownLines: number;
    if (bodyOnly) {
      lines = fitFirstChange(lines, rowsOf, wrapWidth);
      shownLines = countWithinRowBudget(lines, rowsOf);
    } else if (isDetailedView) {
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
        showLineNumbers={showLineNumbers}
        maxWidth={rendererWidth}
        filePath={filePath}
        wrapWidth={isDetailedView ? wrapWidth : undefined}
        showSigns={bodyOnly}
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

  // A change with nothing to show, such as a deleted file, keeps its status.
  if (bodyOnly && preview) {
    return (
      <Box flexDirection="column" width={contentWidth} overflowX="hidden">
        {preview}
      </Box>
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
  const workingDirectory = useTranscriptWorkingDirectory();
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
            ? `${truncateFilePath(change.filePath, workingDirectory)} → ${truncateFilePath(change.moveTo, workingDirectory)}`
            : truncateFilePath(change.filePath, workingDirectory)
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
            // Under a row that hides the header, each file's diff is still
            // named by its path.
            showHeaderInput={
              showHeaderInput || (isDetailedView && changes.length > 1)
            }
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

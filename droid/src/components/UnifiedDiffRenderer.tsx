import chalk from 'chalk';
import { Box, Text } from 'ink';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import {
  getTruncatedItemsCount,
  isOmittedLinesMarker,
} from '@factory/utils/text';

import { getThemedColors } from '@/components/chat/themedColors';
import { wrapStyledTextToPhysicalRows } from '@/components/chat/wrapText';
import { useLanguageFromFilePath } from '@/hooks/useLanguageFromFilePath';
import { padToWidth } from '@/utils/ansi-utils';
import { displayWidth } from '@/utils/displayWidth';
import { highlightLineToAnsi } from '@/utils/syntaxHighlighter/highlight';
import { prepareDisplayLine } from '@/utils/truncate';
import type { DiffLine } from '@/utils/types';

// Get themed colors at runtime
function getUnifiedDiffColors() {
  const colors = getThemedColors();
  return {
    header: colors.diff.header,
    added: colors.diff.added.text,
    addedBg: colors.diff.added.bg,
    removed: colors.diff.removed.text,
    removedBg: colors.diff.removed.bg,
    unchanged: colors.diff.unchanged.text,
  };
}

// Lazy proxy so colors are always re-evaluated at access time.
type UnifiedDiffColors = ReturnType<typeof getUnifiedDiffColors>;
const UNIFIED_DIFF_COLORS: UnifiedDiffColors = new Proxy(
  {} as UnifiedDiffColors,
  {
    get(_target, prop) {
      return getUnifiedDiffColors()[prop as keyof UnifiedDiffColors];
    },
  }
);

interface UnifiedDiffRendererProps {
  diffLines: DiffLine[];
  // Optional maximum width (columns). When provided, the renderer won't exceed this width.
  maxWidth?: number;
  // Optional file path for syntax highlighting.
  filePath?: string;
  // When set, long lines wrap onto continuation rows of this many content
  // columns (after the prefix column) instead of truncating at maxWidth.
  wrapWidth?: number;
}

/**
 * Renders a single line in the traditional unified diff format
 */
function UnifiedDiffLineRenderer({
  line,
  language,
  contentWidth,
  wrapWidth,
}: {
  line: DiffLine;
  language?: string;
  contentWidth?: number;
  wrapWidth?: number;
}) {
  const prefix =
    line.type === 'added' ? '+' : line.type === 'removed' ? '-' : ' ';

  const textColor =
    line.type === 'added'
      ? UNIFIED_DIFF_COLORS.added
      : line.type === 'removed'
        ? UNIFIED_DIFF_COLORS.removed
        : UNIFIED_DIFF_COLORS.unchanged;

  const bgColor =
    (line.type === 'added'
      ? UNIFIED_DIFF_COLORS.addedBg
      : line.type === 'removed'
        ? UNIFIED_DIFF_COLORS.removedBg
        : undefined) || undefined;

  const truncated = prepareDisplayLine(line.content);

  if (wrapWidth !== undefined) {
    const rows = wrapStyledTextToPhysicalRows(
      language ? highlightLineToAnsi(truncated, language) : truncated,
      wrapWidth
    );
    // Box backgroundColor fills every wrapped row to the full width; the
    // separate prefix column gives continuation rows a hanging indent.
    return (
      <Box flexGrow={1} backgroundColor={bgColor}>
        <Box flexShrink={0}>
          <Text color={textColor}>{prefix}</Text>
        </Box>
        <Box flexDirection="column">
          {rows.map((row, i) => (
            <Text
              key={i}
              color={language ? undefined : textColor}
              wrap="truncate-end"
            >
              {row}
            </Text>
          ))}
        </Box>
      </Box>
    );
  }

  if (language) {
    const highlighted = highlightLineToAnsi(truncated, language);
    const indent = bgColor ? chalk.bgHex(bgColor)(prefix) : prefix;
    const contentStyled = bgColor
      ? chalk.bgHex(bgColor)(highlighted)
      : highlighted;
    const fullLine = indent + contentStyled;
    const padded = padToWidth(fullLine, contentWidth ?? 0, bgColor);

    return <Text wrap="truncate">{padded}</Text>;
  }

  const trailingPad = contentWidth
    ? ' '.repeat(Math.max(0, contentWidth - 1 - displayWidth(truncated)))
    : '';

  return (
    <Text color={textColor} backgroundColor={bgColor} wrap="truncate">
      {prefix}
      {truncated}
      {trailingPad}
    </Text>
  );
}

/**
 * Interface for a change block with context
 */
interface ChangeBlock {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
  // Pre-computed keys for performance
  blockKey?: string;
  lineKeys?: string[];
}

/**
 * The runs of `diffLines` that are contiguous in the file: split at each
 * marker for lines the diff leaves out, and wherever line numbers skip.
 */
function splitContiguousRuns(diffLines: readonly DiffLine[]): DiffLine[][] {
  const runs: DiffLine[][] = [];
  let run: DiffLine[] = [];
  let lastOld: number | undefined;
  let lastNew: number | undefined;
  const endRun = () => {
    if (run.length > 0) runs.push(run);
    run = [];
    lastOld = undefined;
    lastNew = undefined;
  };
  for (const line of diffLines) {
    if (isOmittedLinesMarker(line)) {
      endRun();
      continue;
    }
    const old = line.type === 'added' ? undefined : line.lineNumber?.old;
    const next = line.type === 'removed' ? undefined : line.lineNumber?.new;
    if (
      (old !== undefined && lastOld !== undefined && old !== lastOld + 1) ||
      (next !== undefined && lastNew !== undefined && next !== lastNew + 1)
    ) {
      endRun();
    }
    run.push(line);
    lastOld = old ?? lastOld;
    lastNew = next ?? lastNew;
  }
  endRun();
  return runs;
}

/** A hunk of contiguous `lines`, its ranges read from their numbers. */
function toChangeBlock(lines: DiffLine[]): ChangeBlock {
  const oldLines = lines.filter((line) => line.type !== 'added');
  const newLines = lines.filter((line) => line.type !== 'removed');
  return {
    oldStart:
      oldLines.find((line) => line.lineNumber?.old)?.lineNumber?.old ?? 1,
    oldCount: oldLines.filter((line) => line.lineNumber?.old).length,
    newStart:
      newLines.find((line) => line.lineNumber?.new)?.lineNumber?.new ?? 1,
    newCount: newLines.filter((line) => line.lineNumber?.new).length,
    lines,
  };
}
/**
 * Renders a traditional unified diff format like git diff
 * Shows line range headers and uses simple text colors
 */
export function UnifiedDiffRenderer({
  diffLines,
  maxWidth,
  filePath,
  wrapWidth,
}: UnifiedDiffRendererProps) {
  const { t } = useTranslation();

  const language = useLanguageFromFilePath(filePath);

  // Hunks of changes with up to three lines of context each, as git draws
  // them. A hunk never spans lines the diff leaves out, so its range and
  // context stay those of contiguous file lines.
  const changeBlocks = useMemo(() => {
    const contextSize = 3;
    const blocks: ChangeBlock[] = [];
    for (const run of splitContiguousRuns(diffLines)) {
      const changed = run.flatMap((line, index) =>
        line.type === 'unchanged' ? [] : [index]
      );
      let hunk: { start: number; end: number } | undefined;
      const pushHunk = () => {
        if (hunk)
          blocks.push(toChangeBlock(run.slice(hunk.start, hunk.end + 1)));
      };
      for (const index of changed) {
        const start = Math.max(0, index - contextSize);
        const end = Math.min(run.length - 1, index + contextSize);
        // Context that meets or overlaps the previous hunk's joins it.
        if (hunk && start <= hunk.end + 1) {
          hunk.end = end;
        } else {
          pushHunk();
          hunk = { start, end };
        }
      }
      pushHunk();
    }

    // A diff cut short ends with a marker saying how many lines it dropped.
    // It belongs to no hunk, so it follows the last hunk drawn before it.
    const position = new Map(diffLines.map((line, index) => [line, index]));
    diffLines.forEach((line, index) => {
      if (
        !isOmittedLinesMarker(line) ||
        getTruncatedItemsCount(line.content) === undefined
      ) {
        return;
      }
      const before = blocks.findLast(
        (block) => (position.get(block.lines.at(-1)!) ?? -1) < index
      );
      if (before) before.lines.push(line);
      else blocks[0]?.lines.unshift(line);
    });

    return blocks.map((block, blockIndex) => ({
      ...block,
      blockKey: `unified-block-${blockIndex}`,
      lineKeys: block.lines.map(
        (_, lineIndex) => `unified-line-${blockIndex}-${lineIndex}`
      ),
    }));
  }, [diffLines]);

  if (changeBlocks.length === 0) {
    return (
      <Box width={maxWidth ?? '100%'}>
        <Text color={UNIFIED_DIFF_COLORS.unchanged}>
          {t('common:diff.noChanges')}
        </Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column" width={maxWidth ?? '100%'}>
      {changeBlocks.map((block) => (
        <Box key={block.blockKey} flexDirection="column" width="100%">
          {/* Header line */}
          <Text color={UNIFIED_DIFF_COLORS.header}>
            @@ -{block.oldStart},{block.oldCount} +{block.newStart},
            {block.newCount} @@
          </Text>

          {/* Content lines */}
          {block.lines.map((line, lineIndex) => (
            <Box
              key={block.lineKeys?.[lineIndex] || `line-${lineIndex}`}
              width="100%"
            >
              <UnifiedDiffLineRenderer
                line={line}
                language={language}
                contentWidth={maxWidth}
                wrapWidth={wrapWidth}
              />
            </Box>
          ))}
        </Box>
      ))}
    </Box>
  );
}

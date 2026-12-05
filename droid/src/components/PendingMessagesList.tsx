import { Box, Text } from 'ink';
import { Fragment, useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import {
  QueuedUserMessageDisplayGroup,
  getQueuedUserMessageDisplayGroup,
  isReviewableQueuedMessageKind,
} from '@factory/daemon-sdk';

import { COLORS } from '@/components/chat/themedColors';
import {
  fitHelpSegments,
  StyledHelpText,
} from '@/components/common/StyledHelpText';
import type { QueuedUserMessage } from '@/hooks/types';
import {
  displayWidth as getDisplayWidth,
  sliceByDisplayWidth,
} from '@/utils/displayWidth';

interface PendingMessagesListProps {
  items: QueuedUserMessage[];
  width: number;
  reviewActive?: boolean;
  selectedItemId?: string;
  /**
   * Cap on how many rows to render per group before collapsing the rest into a
   * "+N more" overflow line, applied to both the steering and queued groups.
   * Passing it also marks this instance as the reserved-chrome mirror above a
   * pane: previews collapse to a single line so the render matches the
   * one-row-per-entry height-budget reserve (anti-wipe). Undefined leaves the
   * list uncapped and multi-line; ignored while review is active so every entry
   * stays navigable/editable.
   */
  maxVisibleItems?: number;
  /**
   * Keeps `maxVisibleItems` under review too, each group showing a window of
   * its entries that keeps the selected one in view, for a host whose row
   * budget can't take every entry.
   */
  windowReview?: boolean;
  /**
   * Keeps the review hint on one row by dropping its last shortcuts, for a
   * host whose row budget counts the hint as one row at any width.
   */
  fitReviewHint?: boolean;
  /** Leaves out the review hint, as while the shortcuts it names are elsewhere's. */
  hideReviewHint?: boolean;
}

interface PreviewOptions {
  maxLines?: number;
  showMoreLineCount?: boolean;
  formatMoreLines?: (count: number) => string;
}

const MAX_PREVIEW_LINES = 3;
const REVIEW_HINT_INDENT = 3;
const ELLIPSIS = '…';
const ELLIPSIS_WIDTH = getDisplayWidth(ELLIPSIS);
const QUEUED_ACCENT_COLORS = [
  COLORS.primary,
  COLORS.queuedAccentPurple,
  COLORS.success,
] as const;

const getQueuedAccentColor = (index: number): string =>
  QUEUED_ACCENT_COLORS[index % QUEUED_ACCENT_COLORS.length];

type PendingMessageGroupKey = 'steering' | 'queued';
type BracketedTitlePrefixSplit = { prefix: string; rest: string };

interface PendingMessageGroupConfig {
  key: PendingMessageGroupKey;
  items: QueuedUserMessage[];
  label: string;
  getAccentColor: (item: QueuedUserMessage, index: number) => string;
  getTextColor: (index: number) => string;
  /** The group's position of its first shown entry. */
  firstIndex: number;
  previewOptions?: PreviewOptions;
  /** "+N more" line shown when the group is capped (RENDER-030). */
  overflowLabel?: string;
}

interface QueuedMessageRowProps {
  item: QueuedUserMessage;
  width: number;
  accentColor: string;
  textColor: string;
  selected: boolean;
  previewOptions?: PreviewOptions;
}

interface QueuedMessageGroupProps {
  group: PendingMessageGroupConfig;
  width: number;
  reviewActive: boolean;
  selectedItemId?: string;
}

function truncateLine(line: string, width: number): string {
  if (width <= 0) return '';
  if (getDisplayWidth(line) <= width) return line;
  if (width <= ELLIPSIS_WIDTH) return ELLIPSIS;
  const { slice } = sliceByDisplayWidth(line, width - ELLIPSIS_WIDTH);
  return `${slice}${ELLIPSIS}`;
}

function appendEllipsis(line: string, width: number): string {
  if (width <= 0) return '';
  if (getDisplayWidth(line) + ELLIPSIS_WIDTH <= width) {
    return `${line}${ELLIPSIS}`;
  }
  return truncateLine(line, width);
}

function appendMoreLinesSuffix(
  line: string,
  width: number,
  hiddenLineCount: number,
  formatMoreLines: (count: number) => string
): string {
  const suffix = ` ${formatMoreLines(hiddenLineCount)}`;
  const fullLine = `${line}${suffix}`;

  if (width <= 0) return '';
  if (getDisplayWidth(fullLine) <= width) return fullLine;
  const suffixWidth = getDisplayWidth(suffix);
  if (suffixWidth + ELLIPSIS_WIDTH <= width) {
    const { slice } = sliceByDisplayWidth(
      line,
      width - suffixWidth - ELLIPSIS_WIDTH
    );
    return `${slice}${ELLIPSIS}${suffix}`;
  }
  return truncateLine(suffix, width);
}

function getPreviewLines(
  text: string,
  previewLineCount: number
): {
  visibleLines: string[];
  hiddenLineCount: number;
} {
  const visibleLines: string[] = [];
  let lineStart = 0;
  let totalLineCount = 0;

  for (let index = 0; index <= text.length; index++) {
    if (index < text.length && text[index] !== '\n') {
      continue;
    }

    let lineEnd = index;
    if (lineEnd > lineStart && text[lineEnd - 1] === '\r') {
      lineEnd--;
    }

    if (visibleLines.length < previewLineCount) {
      visibleLines.push(text.slice(lineStart, lineEnd));
    }
    totalLineCount++;
    lineStart = index + 1;
  }

  return {
    visibleLines,
    hiddenLineCount: Math.max(0, totalLineCount - previewLineCount),
  };
}

function formatPreview(
  text: string,
  width: number,
  {
    maxLines = 1,
    showMoreLineCount = false,
    formatMoreLines = (count) =>
      `(${count} more ${count === 1 ? 'line' : 'lines'})`,
  }: PreviewOptions = {}
): string {
  const available = Math.max(0, width - 3);
  const previewLineCount = Math.max(1, maxLines);
  const { visibleLines, hiddenLineCount } = getPreviewLines(
    text,
    previewLineCount
  );

  if (available <= 0) {
    return '';
  }

  return visibleLines
    .map((line, index) => {
      const isLastVisibleLine = index === visibleLines.length - 1;
      if (isLastVisibleLine && hiddenLineCount > 0) {
        return showMoreLineCount
          ? appendMoreLinesSuffix(
              line,
              available,
              hiddenLineCount,
              formatMoreLines
            )
          : appendEllipsis(line, available);
      }
      return truncateLine(line, available);
    })
    .join('\n');
}

function splitLeadingBracketedTitlePrefix(
  line: string
): BracketedTitlePrefixSplit | null {
  if (!line.startsWith('[')) return null;
  const endIndex = line.indexOf(']');
  if (endIndex <= 0) return null;

  return {
    prefix: line.slice(0, endIndex + 1),
    rest: line.slice(endIndex + 1),
  };
}

function PreviewTextWithBoldTitlePrefix({
  backgroundColor,
  color,
  text,
}: {
  backgroundColor: string;
  color: string;
  text: string;
}) {
  return (
    <>
      {text.split('\n').map((line, index) => {
        const split = splitLeadingBracketedTitlePrefix(line);
        return (
          <Fragment key={`${index}-${line}`}>
            {index > 0 ? '\n' : null}
            {split ? (
              <>
                <Text bold backgroundColor={backgroundColor} color={color}>
                  {split.prefix}
                </Text>
                {split.rest}
              </>
            ) : (
              line
            )}
          </Fragment>
        );
      })}
    </>
  );
}

function formatAttachmentSummary(
  item: QueuedUserMessage,
  t: ReturnType<typeof useTranslation>['t']
): string | null {
  const parts: string[] = [];
  if ((item.imageCount ?? 0) > 0) {
    parts.push(
      t('common:pendingMessages.imageAttachment', {
        count: item.imageCount,
      })
    );
  }
  if ((item.fileCount ?? 0) > 0) {
    parts.push(
      t('common:pendingMessages.fileAttachment', {
        count: item.fileCount,
      })
    );
  }
  return parts.length > 0 ? `[${parts.join(', ')}]` : null;
}

function QueuedMessageRow({
  item,
  width,
  accentColor,
  textColor,
  selected,
  previewOptions,
}: QueuedMessageRowProps) {
  const { t } = useTranslation();
  const display = useMemo(
    () => formatPreview(item.text || '', width, previewOptions),
    [item.text, previewOptions, width]
  );
  const attachmentSummary = formatAttachmentSummary(item, t);
  const displayWithAttachments = attachmentSummary
    ? [attachmentSummary, display].filter(Boolean).join(' ')
    : display;
  const resolvedTextColor = selected ? COLORS.text.primary : textColor;

  return (
    <Box flexDirection="row" width="100%">
      <Box backgroundColor={accentColor} flexShrink={0}>
        <Text backgroundColor={accentColor}> </Text>
      </Box>
      <Box paddingLeft={2} backgroundColor={COLORS.text.userBg} flexGrow={1}>
        <Text
          color={resolvedTextColor}
          backgroundColor={COLORS.text.userBg}
          wrap="wrap"
        >
          <PreviewTextWithBoldTitlePrefix
            backgroundColor={COLORS.text.userBg}
            color={resolvedTextColor}
            text={displayWithAttachments}
          />{' '}
        </Text>
      </Box>
    </Box>
  );
}

function QueuedMessageGroup({
  group,
  width,
  reviewActive,
  selectedItemId,
}: QueuedMessageGroupProps) {
  if (group.items.length === 0) return null;

  return (
    <>
      <Box paddingLeft={3}>
        <Text color={COLORS.text.muted}>{group.label}</Text>
      </Box>
      {group.items.map((item, index) => {
        const selected = reviewActive && item.id === selectedItemId;
        return (
          <QueuedMessageRow
            key={item.id}
            item={item}
            width={width}
            accentColor={group.getAccentColor(item, group.firstIndex + index)}
            textColor={group.getTextColor(group.firstIndex + index)}
            selected={selected}
            previewOptions={group.previewOptions}
          />
        );
      })}
      {group.overflowLabel ? (
        <Box paddingLeft={3}>
          <Text color={COLORS.text.muted}>{group.overflowLabel}</Text>
        </Box>
      ) : null}
    </>
  );
}

export function PendingMessagesList({
  items,
  width,
  reviewActive = false,
  selectedItemId,
  maxVisibleItems,
  windowReview = false,
  fitReviewHint = false,
  hideReviewHint = false,
}: PendingMessagesListProps) {
  const { t } = useTranslation();
  const { steeringItems, queuedItems, showReviewHint } = useMemo(() => {
    const nextSteeringItems: QueuedUserMessage[] = [];
    const nextQueuedItems: QueuedUserMessage[] = [];

    for (const item of items) {
      if (
        getQueuedUserMessageDisplayGroup(item.kind) ===
        QueuedUserMessageDisplayGroup.Queued
      ) {
        nextQueuedItems.push(item);
      } else {
        nextSteeringItems.push(item);
      }
    }

    return {
      steeringItems: nextSteeringItems,
      queuedItems: nextQueuedItems,
      showReviewHint: items.some((item) =>
        isReviewableQueuedMessageKind(item.kind)
      ),
    };
  }, [items]);
  const reserveMirror = maxVisibleItems !== undefined;
  const queuedPreviewOptions = useMemo<PreviewOptions>(
    () => ({
      maxLines: reserveMirror ? 1 : MAX_PREVIEW_LINES,
      showMoreLineCount: true,
      formatMoreLines: (count) =>
        t('common:pendingMessages.moreLines', { count }),
    }),
    [reserveMirror, t]
  );
  const groups = useMemo<PendingMessageGroupConfig[]>(() => {
    // Unless windowed, the cap only applies when review is inactive: review
    // needs every row navigable/editable.
    const cap = maxVisibleItems;
    const capActive = cap !== undefined && (!reviewActive || windowReview);
    const capGroup = (
      groupItems: QueuedUserMessage[],
      formatOverflow: (count: number) => string
    ): {
      items: QueuedUserMessage[];
      firstIndex: number;
      overflowLabel?: string;
    } => {
      if (!capActive || cap === undefined || groupItems.length <= cap) {
        return { items: groupItems, firstIndex: 0 };
      }
      const selectedIndex = reviewActive
        ? groupItems.findIndex((item) => item.id === selectedItemId)
        : -1;
      const firstIndex = Math.min(
        Math.max(0, selectedIndex - cap + 1),
        groupItems.length - cap
      );
      return {
        items: groupItems.slice(firstIndex, firstIndex + cap),
        firstIndex,
        overflowLabel: formatOverflow(groupItems.length - cap),
      };
    };

    const steering = capGroup(steeringItems, (count) =>
      t('common:pendingMessages.moreSteering', { count })
    );
    const queued = capGroup(queuedItems, (count) =>
      t('common:pendingMessages.moreQueued', { count })
    );

    return [
      {
        key: 'steering',
        items: steering.items,
        label: t('common:pendingMessages.steeringMessages'),
        getAccentColor: () => COLORS.text.queuedSymbol,
        getTextColor: () => COLORS.text.queuedText,
        firstIndex: steering.firstIndex,
        overflowLabel: steering.overflowLabel,
      },
      {
        key: 'queued',
        items: queued.items,
        label: t('common:pendingMessages.queuedMessages'),
        getAccentColor: (_item, index) => getQueuedAccentColor(index),
        getTextColor: () => COLORS.text.queuedText,
        previewOptions: queuedPreviewOptions,
        firstIndex: queued.firstIndex,
        overflowLabel: queued.overflowLabel,
      },
    ];
  }, [
    maxVisibleItems,
    queuedItems,
    queuedPreviewOptions,
    reviewActive,
    selectedItemId,
    steeringItems,
    t,
    windowReview,
  ]);

  if (items.length === 0) return null;

  const fullReviewHint = reviewActive
    ? t('common:pendingMessages.queuedReviewActiveHint')
    : t('common:pendingMessages.queuedReviewHint');
  const reviewHint = fitReviewHint
    ? fitHelpSegments(
        fullReviewHint.split(' · ').map((text, index, all) => ({
          text,
          priority: all.length - index,
        })),
        width - REVIEW_HINT_INDENT
      )
    : fullReviewHint;

  return (
    <Box flexDirection="column" width={width} marginTop={1}>
      {groups.map((group) => (
        <QueuedMessageGroup
          key={group.key}
          group={group}
          width={width}
          reviewActive={reviewActive}
          selectedItemId={selectedItemId}
        />
      ))}
      {showReviewHint && !hideReviewHint ? (
        <Box paddingLeft={REVIEW_HINT_INDENT}>
          <StyledHelpText text={reviewHint} />
        </Box>
      ) : null}
    </Box>
  );
}

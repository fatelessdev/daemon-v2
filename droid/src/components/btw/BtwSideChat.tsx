import { Box, Text, type DOMElement } from 'ink';
import {
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useTranslation } from 'react-i18next';

import { assertNever } from '@factory/utils/errors';

import { COLORS } from '@/components/chat/themedColors';
import { buildTextInputWrappedLayout } from '@/components/common/inputLayout';
import { ScrollableViewport } from '@/components/common/ScrollableViewport';
import {
  fitHelpSegments,
  StyledHelpText,
} from '@/components/common/StyledHelpText';
import { TextInput } from '@/components/common/TextInput';
import type { HelpSegment, HiddenRows } from '@/components/common/types';
import { MarkdownText } from '@/components/MarkdownText';
import { MenuWheelPassThroughContext } from '@/components/mouse/useMenuWheel';
import { Spinner } from '@/components/Spinner';
import { KeypressLayer } from '@/contexts/enums';
import {
  useKeypressHandler,
  useMouseHandler,
} from '@/hooks/useKeypressHandler';
import { MouseAction, NamedKey } from '@/keyboard/enums';
import { isKey } from '@/keyboard/keyEventMatcher';
import { type BtwManager, isBtwAnswering } from '@/services/btw/BtwManager';
import { BtwEntryStatus } from '@/services/btw/enums';
import type { BtwEntry } from '@/services/btw/types';
import { displayWidth, truncateEndByDisplayWidth } from '@/utils/displayWidth';
import { sanitizeInlineText } from '@/utils/sanitizeInlineText';
import { TuiSpinnerPresetName } from '@/utils/tuiSpinner/enums';

import type { ReactElement } from 'react';

interface BtwSideChatProps {
  manager: BtwManager;
  width: number;
  /** Rows the host grants the pane; the side chat never draws more. */
  height: number;
  /** Starts the side chat over with a fresh manager. */
  onClear: () => void;
}

const MAX_DRAFT_ROWS = 6;
/** Thread rows a tall draft leaves before the thread itself shrinks. */
const THREAD_MIN_ROWS = 2;
/** Smallest grants that keep the thread's blank row, then the footer. */
const THREAD_GAP_MIN_HEIGHT = 9;
const FOOTER_MIN_HEIGHT = 7;
/** Rule cells the title keeps between itself and what follows it. */
const RULE_MIN_FILL = 2;
const PROMPT = '› ';
/** Where the pane's text starts: past the composer's prompt. */
const TEXT_INDENT = displayWidth(PROMPT);
const CLEAR_COMMAND = '/clear';
const SIDE_CHAT_COMMAND_PREFIX = /^\/(?:btw|side)(?:\s+|$)/i;

interface SideChatRows {
  rule: boolean;
  /** Most rows the thread may take; it takes fewer when it is shorter. */
  thread: number;
  queued: boolean;
  draft: number;
  footer: boolean;
  /** A blank row between the thread and the rows below it. */
  threadGap: boolean;
}

/**
 * Splits the grant from most to least valuable row: the composer, the rule,
 * the queued row, two thread rows, the draft's extra rows, the footer, the
 * blank row below the thread, and then the rest of the thread. A shrinking
 * grant therefore sheds in the reverse order. Only the thread's height
 * depends on the grant, never its layout, so the scroll offset keeps
 * pointing at the same row.
 */
function planRows({
  height,
  hasQueued,
  draftLines,
}: {
  height: number;
  hasQueued: boolean;
  draftLines: number;
}): SideChatRows {
  let left = height - 1;
  const take = (wanted: number): number => {
    const rows = Math.max(0, Math.min(wanted, left));
    left -= rows;
    return rows;
  };
  const rule = take(1) === 1;
  const queued = take(hasQueued ? 1 : 0) === 1;
  const threadMin = take(THREAD_MIN_ROWS);
  const draft = 1 + take(Math.min(draftLines, MAX_DRAFT_ROWS) - 1);
  const footer = height >= FOOTER_MIN_HEIGHT && take(1) === 1;
  const threadGap = height >= THREAD_GAP_MIN_HEIGHT && take(1) === 1;
  return {
    rule,
    thread: threadMin + Math.max(0, left),
    queued,
    draft,
    footer,
    threadGap,
  };
}

function SideChatRule({
  width,
  answering,
  hiddenRows,
}: {
  width: number;
  answering: boolean;
  hiddenRows: HiddenRows;
}): ReactElement {
  const { t } = useTranslation();
  const title = t('common:btw.title');
  const close = t('common:btw.close');
  const counts = [
    hiddenRows.above > 0 ? `↑ ${hiddenRows.above}` : null,
    hiddenRows.below > 0 ? `↓ ${hiddenRows.below}` : null,
  ]
    .filter(Boolean)
    .join(' ');
  // `── Side chat ⠋ ───── ↑ 3 ↓ 9 ── Esc close ──`
  const parts = {
    counts: counts ? displayWidth(counts) + 4 : 0,
    spinner: answering ? 2 : 0,
    close: displayWidth(close) + 4,
  };
  const titleCells = 3 + displayWidth(title) + 1;
  const used = () => titleCells + parts.counts + parts.spinner + parts.close;
  for (const part of ['counts', 'spinner', 'close'] as const) {
    if (used() + RULE_MIN_FILL > width) parts[part] = 0;
  }
  const fill = Math.max(0, width - used());
  return (
    <Text wrap="truncate-end">
      <Text color={COLORS.border}>── </Text>
      <Text color={COLORS.btw} bold>
        {title}
      </Text>
      {parts.spinner > 0 ? (
        <Text color={COLORS.btw}>
          {' '}
          <Spinner preset={TuiSpinnerPresetName.Dots10} />
        </Text>
      ) : null}
      <Text color={COLORS.border}> {'─'.repeat(fill)}</Text>
      {parts.counts > 0 ? (
        <Text>
          <Text color={COLORS.text.muted}> {counts}</Text>
          <Text color={COLORS.border}> ──</Text>
        </Text>
      ) : null}
      {parts.close > 0 ? (
        <Text>
          <Text color={COLORS.text.muted}> {close}</Text>
          <Text color={COLORS.border}> ──</Text>
        </Text>
      ) : null}
    </Text>
  );
}

function SideChatAnswer({
  entry,
  width,
}: {
  entry: BtwEntry;
  width: number;
}): ReactElement | null {
  const { t } = useTranslation();
  const answer = entry.answer ? (
    <MarkdownText color={COLORS.text.primary} maxWidth={width}>
      {entry.answer}
    </MarkdownText>
  ) : null;
  switch (entry.status) {
    case BtwEntryStatus.Pending:
    case BtwEntryStatus.Streaming:
      return (
        answer ?? (
          <Text color={COLORS.text.muted}>{t('common:btw.answering')}</Text>
        )
      );
    case BtwEntryStatus.Complete:
      return answer;
    case BtwEntryStatus.Stopped:
      return (
        <Box flexDirection="column">
          {answer}
          <Text color={COLORS.text.muted}>{t('common:btw.stopped')}</Text>
        </Box>
      );
    case BtwEntryStatus.Error:
      return <Text color={COLORS.error}>✗ {entry.answer}</Text>;
    default:
      return assertNever(entry.status);
  }
}

function SideChatTurn({
  entry,
  width,
}: {
  entry: BtwEntry;
  width: number;
}): ReactElement {
  // The bar is a background-coloured column, as main's user messages draw
  // theirs, so it repeats on wrapped rows and copies as a space.
  return (
    <Box flexDirection="column" width={width}>
      <Box flexDirection="row">
        <Box backgroundColor={COLORS.btw} flexShrink={0}>
          <Text backgroundColor={COLORS.btw}> </Text>
        </Box>
        <Box paddingLeft={1} width={Math.max(1, width - 1)}>
          <Text color={COLORS.text.primary}>{entry.question}</Text>
        </Box>
      </Box>
      <Box paddingLeft={2} flexDirection="column">
        <SideChatAnswer entry={entry} width={Math.max(1, width - 2)} />
      </Box>
    </Box>
  );
}

function QueuedRow({
  entries,
  queuedEntryIds,
  width,
}: {
  entries: ReadonlyArray<BtwEntry>;
  queuedEntryIds: ReadonlyArray<string>;
  width: number;
}): ReactElement {
  const { t } = useTranslation();
  const newest = entries.find((e) => e.id === queuedEntryIds.at(-1));
  // The state leads so the row never reads as a second composer.
  const label = `${
    queuedEntryIds.length === 1
      ? t('common:btw.queued')
      : t('common:btw.queuedCount', { count: queuedEntryIds.length })
  } · `;
  const question = truncateEndByDisplayWidth(
    sanitizeInlineText((newest?.question ?? '').replace(/\s+/g, ' ')),
    width - TEXT_INDENT - displayWidth(label)
  );
  return (
    <Box paddingLeft={TEXT_INDENT}>
      <Text color={COLORS.text.muted} wrap="truncate-end">
        {label}
        {question}
      </Text>
    </Box>
  );
}

/**
 * The side chat in the bottom slot: a rule, one scrolling thread of turns, the
 * question waiting to be sent, the composer, and a key footer. Everything it
 * shows, including the scroll position, lives on the session's BtwManager, so
 * closing and reopening the pane loses nothing. Esc, Ctrl+Y and Ctrl+C are
 * the app's.
 */
export function BtwSideChat({
  manager,
  width,
  height,
  onClear,
}: BtwSideChatProps): ReactElement {
  const { t } = useTranslation();
  const state = useSyncExternalStore(manager.subscribe, manager.getState);
  const { entries, queuedEntryIds, draft, scrollOffset } = state;
  const [hiddenRows, setHiddenRows] = useState<HiddenRows>({
    above: 0,
    below: 0,
  });
  const latestTurnRef = useRef<DOMElement | null>(null);

  const queuedIds = new Set(queuedEntryIds);
  const turns = entries.filter((e) => !queuedIds.has(e.id));
  const latest = entries.at(-1);
  const isDraftEmpty = draft.trim() === '';
  const retryQuestion =
    isDraftEmpty && latest?.status === BtwEntryStatus.Error
      ? latest.question
      : null;
  const answering = isBtwAnswering(state);

  const inputWidth = Math.max(1, width - TEXT_INDENT);
  // TextInput wraps the draft one column short of its width (the cursor cell).
  const draftLines = buildTextInputWrappedLayout({
    value: draft,
    maxLineWidth: inputWidth - 1,
  }).displayLines.length;
  const rows = planRows({
    height,
    hasQueued: queuedEntryIds.length > 0,
    draftLines,
  });

  /** The thread row the newest turn starts on, as last laid out. */
  const latestTurnTop = (): number | undefined =>
    latestTurnRef.current?.yogaNode?.getComputedTop();

  useEffect(() => {
    manager.setViewed(true);
    return () => manager.setViewed(false);
  }, [manager]);

  // Null asks for the newest turn's first row, which exists only once laid out.
  useEffect(() => {
    if (scrollOffset !== null) return;
    const top = latestTurnTop();
    if (top !== undefined) manager.setScrollOffset(top);
  });

  const maxOffset = hiddenRows.above + hiddenRows.below;
  const offset = scrollOffset ?? maxOffset;
  const scrollBy = (delta: number) => {
    manager.setScrollOffset(
      Math.max(0, Math.min(maxOffset, hiddenRows.above + delta))
    );
  };

  // The thread's viewport scrolls under the wheel, never the draft's caret.
  // With nothing for it to scroll the wheel is taken here, so the transcript
  // behind stays put.
  const passesThrough = useContext(MenuWheelPassThroughContext);
  useMouseHandler(
    (event) =>
      (event.action === MouseAction.WheelUp ||
        event.action === MouseAction.WheelDown) &&
      (rows.thread === 0 || maxOffset <= 0) &&
      !passesThrough(event.column, event.row),
    { layer: KeypressLayer.Overlay }
  );

  // Overlay runs before the Input layer, which edits on Home/End.
  useKeypressHandler(
    (event) => {
      if (isKey(event, NamedKey.Home)) {
        manager.setScrollOffset(0);
        return true;
      }
      if (isKey(event, NamedKey.End)) {
        manager.setScrollOffset(latestTurnTop() ?? maxOffset);
        return true;
      }
      return false;
    },
    { isActive: draft === '' && turns.length > 0, layer: KeypressLayer.Overlay }
  );

  const handleSubmit = (value: string) => {
    const question = value.trim();
    if (question === CLEAR_COMMAND) {
      onClear();
      return;
    }
    if (question === '') {
      if (retryQuestion !== null) manager.submit(retryQuestion);
      return;
    }
    manager.setDraft('');
    manager.submit(question.replace(SIDE_CHAT_COMMAND_PREFIX, ''));
  };

  const helpSegments: HelpSegment[] = [
    {
      text: t(
        retryQuestion !== null
          ? 'common:btw.help.retry'
          : 'common:btw.help.send'
      ),
      priority: 4,
    },
    ...(answering && isDraftEmpty
      ? [{ text: t('common:btw.help.stop'), priority: 3 }]
      : []),
    { text: t('common:hints.newline'), priority: 1 },
    ...(maxOffset > 0
      ? [{ text: t('common:btw.help.scroll'), priority: 2 }]
      : []),
    ...(entries.length > 0
      ? [{ text: t('common:btw.help.clear'), priority: 0 }]
      : []),
  ];

  return (
    <Box flexDirection="column" width={width}>
      {rows.rule ? (
        <SideChatRule
          width={width}
          answering={answering}
          hiddenRows={hiddenRows}
        />
      ) : null}
      {rows.thread > 0 ? (
        <ScrollableViewport
          height={rows.thread}
          arrowKeys={false}
          homeEndKeys={false}
          wheel
          layer={KeypressLayer.Overlay}
          offsetState={[
            offset,
            (update) => manager.setScrollOffset(update(offset)),
          ]}
          onHiddenRowsChange={setHiddenRows}
        >
          {turns.length === 0 ? (
            <Box flexDirection="column" width={width} paddingLeft={TEXT_INDENT}>
              <Text bold>{t('common:btw.emptyTitle')}</Text>
              <Text color={COLORS.text.muted}>
                {t('common:btw.emptyDetail')}
              </Text>
            </Box>
          ) : (
            turns.map((entry, index) => (
              <Box
                key={entry.id}
                ref={index === turns.length - 1 ? latestTurnRef : undefined}
                marginTop={index > 0 ? 1 : 0}
              >
                <SideChatTurn entry={entry} width={width} />
              </Box>
            ))
          )}
        </ScrollableViewport>
      ) : null}
      {rows.threadGap ? <Text> </Text> : null}
      {rows.queued ? (
        <QueuedRow
          entries={entries}
          queuedEntryIds={queuedEntryIds}
          width={width}
        />
      ) : null}
      <Box flexDirection="row">
        <Text color={COLORS.btw}>{PROMPT}</Text>
        <TextInput
          multiline
          value={draft}
          onChange={(value) => manager.setDraft(value)}
          onSubmit={handleSubmit}
          placeholder={t('common:btw.placeholder')}
          width={inputWidth}
          maxVisibleRows={rows.draft}
          onUpArrowAtTop={() => scrollBy(-1)}
          onDownArrowAtBottom={() => scrollBy(1)}
        />
      </Box>
      {rows.footer ? (
        <Box paddingLeft={TEXT_INDENT}>
          <StyledHelpText
            text={fitHelpSegments(helpSegments, width - TEXT_INDENT)}
          />
        </Box>
      ) : null}
    </Box>
  );
}

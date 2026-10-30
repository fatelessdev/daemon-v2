import { Box, Text } from 'ink';
import { useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { logException } from '@factory/logging';

import { COLORS } from '@/components/chat/themedColors';
import {
  getMenuContentWidth,
  MenuContainer,
} from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { ScrollableViewport } from '@/components/common/ScrollableViewport';
import { TextInput } from '@/components/common/TextInput';
import { MarkdownText } from '@/components/MarkdownText';
import { Spinner } from '@/components/Spinner';
import { KeypressLayer } from '@/contexts/enums';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';
import { BtwEntryStatus } from '@/services/btw/enums';
import type { BtwEntry } from '@/services/btw/types';
import { displayWidth, truncateEndByDisplayWidth } from '@/utils/displayWidth';
import { TuiSpinnerPresetName } from '@/utils/tuiSpinner/enums';

import type { ReactElement } from 'react';

interface BtwScrollViewProps {
  entries: ReadonlyArray<BtwEntry>;
  width: number;
  /**
   * Pane height budget (rows) resolved by `PaneHost`. When provided, the
   * scrollable body (question history + selected answer) is clipped to it so a
   * long answer can never push the pane past the terminal and wipe the
   * transcript (anti-wipe). Undefined when rendered outside a pane (isolation
   * tests), where the body renders unbounded as before.
   */
  height?: number;
  onDismiss: () => void;
  onRemoveEntry: (id: string) => void;
  onSubmitQuestion: (question: string) => void | Promise<void>;
}

const MAX_VISIBLE = 4;
const BTW_INPUT_MAX_VISIBLE_ROWS = 3;

/**
 * Rows outside the answer viewport and input text: MenuContainer margin,
 * border, title, the input's top margin, and the one-row help footer.
 */
const BTW_SCROLL_VIEW_FIXED_CHROME_ROWS = 7;

function getEntryStatusSuffix(status: BtwEntryStatus): string {
  switch (status) {
    case BtwEntryStatus.Pending:
    case BtwEntryStatus.Streaming:
      return ' …';
    case BtwEntryStatus.Error:
      return ' ✗';
    default:
      return '';
  }
}

function renderAnswerStatus(
  entry: BtwEntry,
  answeringText: string,
  noAnswerText: string
): ReactElement | null {
  if (
    entry.status === BtwEntryStatus.Pending ||
    entry.status === BtwEntryStatus.Streaming
  ) {
    return (
      <Box marginTop={0} flexDirection="row" gap={1}>
        <Spinner preset={TuiSpinnerPresetName.Dots10} />
        <Text color={COLORS.text.muted}>{answeringText}</Text>
      </Box>
    );
  }
  if (!entry.answer) {
    return (
      <Box marginTop={0}>
        <Text color={COLORS.text.muted}>{noAnswerText}</Text>
      </Box>
    );
  }
  return null;
}

/**
 * Scroll view shown in place of the chat input when user types `/btw`
 * with no arguments. Displays the latest questions and, for the highlighted
 * one, its answer. Esc returns focus to the input. Styled to match the
 * reskin menu pattern (MenuContainer + useMenuListSelection) used by /model,
 * /settings, /rewind, etc.
 */
export function BtwScrollView({
  entries,
  width,
  height,
  onDismiss,
  onRemoveEntry,
  onSubmitQuestion,
}: BtwScrollViewProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState('');
  const [draftRows, setDraftRows] = useState(1);

  const items: BtwEntry[] = useMemo(() => {
    if (entries.length <= MAX_VISIBLE) return entries.slice();
    return entries.slice(entries.length - MAX_VISIBLE);
  }, [entries]);

  const selectedIndexRef = useRef(0);

  const handleRemove = useCallback(() => {
    const entry = items[selectedIndexRef.current];
    if (!entry) return;
    onRemoveEntry(entry.id);
    if (items.length <= 1) {
      onDismiss();
    }
  }, [items, onDismiss, onRemoveEntry]);

  const handleSubmitDraft = useCallback(
    (value: string) => {
      const question = value
        .trim()
        .replace(/^\/btw(?:\s+|$)/i, '')
        .trim();
      setDraft('');
      if (!question) return;

      void Promise.resolve(onSubmitQuestion(question)).catch((error) => {
        logException(error, 'Error submitting /btw question from menu');
      });
    },
    [onSubmitQuestion]
  );

  // No key options, so the hook registers no keypress layer: the draft owns
  // every key, and its edge arrows step the history through handleArrow.
  // Escape stays with the app-level /btw close handler.
  const { selectedIndex, handleArrow } = useMenuListSelection<BtwEntry>({
    rows: items,
    rowKey: (entry) => entry.id,
    anchorKey: items[items.length - 1]?.id ?? null,
    wrapAround: true,
  });

  useKeypressHandler(
    (event) => {
      if (matchKeyboardChord(event, 'ctrl-x')) {
        handleRemove();
      }
    },
    { isActive: items.length > 0 }
  );

  selectedIndexRef.current = selectedIndex;

  const selectedEntry = items[selectedIndex] ?? null;
  const contentWidth = getMenuContentWidth(width);
  const inputPrefix = t('common:btw.inputPrefix');
  const inputWidth = Math.max(1, contentWidth - displayWidth(inputPrefix) - 1);
  const scrollHelpText = t('common:btw.scrollHelpText');

  const inputField = (
    <Box marginTop={1} flexDirection="column">
      <Box flexDirection="row">
        <Text color={COLORS.btw}>{inputPrefix} </Text>
        <TextInput
          multiline
          value={draft}
          onChange={setDraft}
          onSubmit={handleSubmitDraft}
          placeholder={t('common:btw.inputPlaceholder')}
          width={inputWidth}
          maxVisibleRows={BTW_INPUT_MAX_VISIBLE_ROWS}
          onVisibleRowCountChange={setDraftRows}
          onUpArrowAtTop={() => handleArrow(-1)}
          onDownArrowAtBottom={() => handleArrow(1)}
        />
      </Box>
    </Box>
  );

  const historyAndAnswer = useMemo(
    () => (
      <Box flexDirection="column">
        {items.map((entry, index) => {
          const isSelected = index === selectedIndex;
          const statusSuffix = getEntryStatusSuffix(entry.status);
          const truncated = truncateEndByDisplayWidth(
            entry.question,
            contentWidth - displayWidth(statusSuffix)
          );
          return (
            <Box key={entry.id} flexDirection="row">
              <Text
                bold={isSelected}
                color={isSelected ? COLORS.text.primary : COLORS.text.muted}
              >
                {truncated}
                {statusSuffix}
              </Text>
            </Box>
          );
        })}
        {selectedEntry && (
          <Box marginTop={1} flexDirection="column" paddingLeft={2}>
            <Text color={COLORS.text.menuSectionHeader}>
              {t('common:btw.answerLabel')}
            </Text>
            {selectedEntry.answer ? (
              <Box marginTop={0}>
                <MarkdownText
                  color={COLORS.text.primary}
                  maxWidth={contentWidth - 2}
                >
                  {selectedEntry.answer}
                </MarkdownText>
              </Box>
            ) : null}
            {renderAnswerStatus(
              selectedEntry,
              t('common:btw.answering'),
              t('common:btw.noAnswer')
            )}
          </Box>
        )}
      </Box>
    ),
    [contentWidth, items, selectedEntry, selectedIndex, t]
  );

  if (items.length === 0) {
    return (
      <MenuContainer
        title={t('common:btw.scrollTitle')}
        titleBold={false}
        width={width}
        minWidth={40}
        helpText={t('common:btw.emptyHelpText')}
        showDefaultHelp={false}
      >
        <Text color={COLORS.text.muted}>{t('common:btw.emptyHint')}</Text>
        {inputField}
      </MenuContainer>
    );
  }

  const answerViewportHeight =
    height === undefined
      ? undefined
      : Math.max(2, height - BTW_SCROLL_VIEW_FIXED_CHROME_ROWS - draftRows);

  return (
    <MenuContainer
      title={t('common:btw.scrollTitle')}
      titleBold={false}
      width={width}
      minWidth={40}
      helpText={scrollHelpText}
      showDefaultHelp={false}
    >
      {/*
        Clip the history + answer to the pane budget so an unbounded answer can
        never push the pane past the terminal and wipe the transcript.
        Alt/Option + arrows page the answer; plain arrows move through the draft
        and then the history. The input field stays outside the clip so it is
        always reachable.
      */}
      {answerViewportHeight === undefined ? (
        historyAndAnswer
      ) : (
        <ScrollableViewport
          key={selectedEntry?.id}
          height={answerViewportHeight}
          isActive
          altArrowPageScrollOnly
          layer={KeypressLayer.Overlay}
        >
          {historyAndAnswer}
        </ScrollableViewport>
      )}
      {inputField}
    </MenuContainer>
  );
}

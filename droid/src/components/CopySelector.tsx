import { Box, Text } from 'ink';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { COLORS } from '@/components/chat/themedColors';
import { getWindowedListSlice } from '@/components/common/getWindowedListSlice';
import { MenuContainer } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { CopyQuickItem, CopySelectionKind } from '@/components/enums';
import type { CopySelectorProps } from '@/components/types';
import { plainChar } from '@/keyboard/keyEventMatcher';
import {
  COPY_MENU_CHROME_ROWS,
  COPY_RANGE_HEADER_ROWS,
  COPY_RANGE_PAGINATION_ROWS,
  COPY_TURN_ROW_HEIGHT,
  COPY_VISIBLE_TURN_ROWS,
} from '@/panes/constants';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
import type { ConversationTurn } from '@/utils/types';

const I18N_KEYS = {
  title: 'commands:slashMessages.copySelector.title',
  rangeTitle: 'commands:slashMessages.copySelector.rangeTitle',
  helpText: 'commands:slashMessages.copySelector.helpText',
  helpTextRange: 'commands:slashMessages.copySelector.helpTextRange',
  lastAssistant: 'commands:slashMessages.copySelector.lastAssistant',
  lastUser: 'commands:slashMessages.copySelector.lastUser',
  sessionId: 'commands:slashMessages.copySelector.sessionId',
  fullTranscript: 'commands:slashMessages.copySelector.fullTranscript',
  selectRange: 'commands:slashMessages.copySelector.selectRange',
  unavailable: 'commands:slashMessages.copySelector.unavailable',
  anchorBadge: 'commands:slashMessages.copySelector.anchorBadge',
  userPrefix: 'commands:slashMessages.copySelector.userPrefix',
  assistantPrefix: 'commands:slashMessages.copySelector.assistantPrefix',
  emptyUser: 'commands:slashMessages.copySelector.emptyUser',
  emptyAssistant: 'commands:slashMessages.copySelector.emptyAssistant',
  anchorIndicator: 'commands:slashMessages.copySelector.anchorIndicator',
  turnLabel: 'commands:slashMessages.copySelector.turnLabel',
  paginationInfo: 'commands:slashMessages.copySelector.paginationInfo',
};

const PREVIEW_SANITIZE_OPTIONS = { stripSgr: true } as const;

// `•` marks turns inside a pending range; blank prefixes keep rows aligned.
const IN_RANGE_PREFIX = '• ';
const BLANK_PREFIX = '  ';

type QuickRow = {
  kind: 'quick';
  item: CopyQuickItem;
  disabled: boolean;
  label: string;
};
type ActionRow = {
  kind: 'action';
  action: 'open-range';
  disabled: boolean;
  label: string;
};
type TurnRow = { kind: 'turn'; turn: ConversationTurn };
type Row = QuickRow | ActionRow | TurnRow;

type View = 'main' | 'range';

function buildQuickRows(args: {
  hasLastAssistant: boolean;
  hasLastUser: boolean;
  hasSessionId: boolean;
  labels: {
    lastAssistant: string;
    lastUser: string;
    sessionId: string;
    fullTranscript: string;
  };
  hasTurns: boolean;
}): QuickRow[] {
  const { hasLastAssistant, hasLastUser, hasSessionId, hasTurns, labels } =
    args;
  return [
    {
      kind: 'quick',
      item: CopyQuickItem.LastAssistant,
      disabled: !hasLastAssistant,
      label: labels.lastAssistant,
    },
    {
      kind: 'quick',
      item: CopyQuickItem.LastUser,
      disabled: !hasLastUser,
      label: labels.lastUser,
    },
    {
      kind: 'quick',
      item: CopyQuickItem.SessionId,
      disabled: !hasSessionId,
      label: labels.sessionId,
    },
    {
      kind: 'quick',
      item: CopyQuickItem.FullTranscript,
      disabled: !hasTurns,
      label: labels.fullTranscript,
    },
  ];
}

function isRowSelectable(row: Row): boolean {
  if (row.kind === 'turn') return true;
  return !row.disabled;
}

function getRowKey(row: Row): string {
  switch (row.kind) {
    case 'quick':
      return `quick:${row.item}`;
    case 'action':
      return `action:${row.action}`;
    case 'turn':
      return `turn:${row.turn.turnNumber}`;
    default: {
      const exhaustiveCheck: never = row;
      return exhaustiveCheck;
    }
  }
}

export function CopySelector({
  turns,
  hasLastAssistant,
  hasLastUser,
  hasSessionId,
  onSelect,
  onCancel,
  paneHeight,
}: CopySelectorProps) {
  const { t } = useTranslation();

  // Cap the turn submenu viewport to a small window so the overlay's dynamic
  // area stays compact; turns outside the window are reachable by arrowing
  // up/down. Derived from the pane-height budget (glitch fix) so a clamped
  // budget shrinks the window instead of overflowing the frame — the reserve
  // mirrors resolvePaneContentRows' /copy range-view chrome. Falls back to the
  // fixed window when no budget is threaded in.
  const visibleTurnRows =
    paneHeight === undefined
      ? COPY_VISIBLE_TURN_ROWS
      : Math.max(
          1,
          Math.min(
            COPY_VISIBLE_TURN_ROWS,
            Math.floor(
              (paneHeight -
                COPY_MENU_CHROME_ROWS -
                COPY_RANGE_HEADER_ROWS -
                COPY_RANGE_PAGINATION_ROWS) /
                COPY_TURN_ROW_HEIGHT
            )
          )
        );

  const quickRows: QuickRow[] = useMemo(
    () =>
      buildQuickRows({
        hasLastAssistant,
        hasLastUser,
        hasSessionId,
        hasTurns: turns.length > 0,
        labels: {
          lastAssistant: t(I18N_KEYS.lastAssistant),
          lastUser: t(I18N_KEYS.lastUser),
          sessionId: t(I18N_KEYS.sessionId),
          fullTranscript: t(I18N_KEYS.fullTranscript),
        },
      }),
    [hasLastAssistant, hasLastUser, hasSessionId, turns.length, t]
  );

  // Newest first for display.
  const turnRowsDesc: TurnRow[] = useMemo(
    () => [...turns].reverse().map((turn) => ({ kind: 'turn', turn })),
    [turns]
  );

  // Flat fifth row: "Select range (N turns)". Only offered when there are
  // turns to pick from; otherwise it'd just be dead weight in the quick list.
  const rangeActionRow: ActionRow | null = useMemo(
    () =>
      turnRowsDesc.length > 0
        ? {
            kind: 'action',
            action: 'open-range',
            disabled: false,
            label: t(I18N_KEYS.selectRange, { count: turnRowsDesc.length }),
          }
        : null,
    [turnRowsDesc.length, t]
  );

  const [view, setView] = useState<View>('main');
  const [anchorTurn, setAnchorTurn] = useState<number | null>(null);

  const rows: Row[] = useMemo(
    () =>
      view === 'main'
        ? [...quickRows, ...(rangeActionRow ? [rangeActionRow] : [])]
        : turnRowsDesc,
    [view, quickRows, rangeActionRow, turnRowsDesc]
  );

  // Canonical menu-list selection (CLI-2129): keyed by row identity, so the
  // cursor survives the main <-> range view switch and turn-list rebuilds.
  // Row keys are namespaced per view, so a view switch leaves the key
  // unresolvable and the cursor re-anchors to the first row (newest turn in
  // range view); returning to main explicitly parks on the "Select range"
  // row so re-entry is one Enter (the old setSelectedIndex(quickRows.length)).
  // The hook owns the keybindings (arrows/j/k, Enter, Escape/q, Space).
  const { selectedIndex, selectedRow, selectKey } = useMenuListSelection<Row>({
    rows,
    isSelectable: isRowSelectable,
    rowKey: getRowKey,
    onSelect: (row) => {
      if (row.kind === 'quick') {
        onSelect({ kind: CopySelectionKind.Quick, quickItem: row.item });
        return;
      }
      if (row.kind === 'action' && row.action === 'open-range') {
        setView('range');
        setAnchorTurn(null);
        return;
      }
      if (row.kind === 'turn') {
        const cursor = row.turn.turnNumber;
        const anchor = anchorTurn ?? cursor;
        onSelect({
          kind: CopySelectionKind.Range,
          rangeStart: Math.min(anchor, cursor),
          rangeEnd: Math.max(anchor, cursor),
        });
      }
    },
    // In the range submenu Esc pops back to the main list; a second Esc (now
    // in main view) closes the overlay entirely.
    onCancel: () => {
      if (view === 'range') {
        setView('main');
        setAnchorTurn(null);
        selectKey(rangeActionRow ? getRowKey(rangeActionRow) : null);
      } else {
        onCancel();
      }
    },
    onAdditionalKey: (event) => {
      const char = plainChar(event);
      if (char !== ' ') return false;
      if (view === 'range' && selectedRow?.kind === 'turn') {
        const turnNumber = selectedRow.turn.turnNumber;
        setAnchorTurn((current) =>
          current === turnNumber ? null : turnNumber
        );
      }
      return true;
    },
  });

  // Windowed view into the turn list while in range view.
  const turnWindow = getWindowedListSlice({
    items: turnRowsDesc,
    selectedIndex: view === 'range' ? selectedIndex : 0,
    visibleCount: visibleTurnRows,
    anchorRow: 3,
  });

  const selectedTurnNumber =
    view === 'range' && selectedRow?.kind === 'turn'
      ? selectedRow.turn.turnNumber
      : null;

  const helpText =
    view === 'main' ? t(I18N_KEYS.helpText) : t(I18N_KEYS.helpTextRange);

  const headerRight =
    view === 'range' && anchorTurn != null ? (
      <Text color={COLORS.text.helpLabel}>
        {t(I18N_KEYS.anchorIndicator, { turn: anchorTurn })}
      </Text>
    ) : undefined;

  const rangeLow =
    anchorTurn != null && selectedTurnNumber != null
      ? Math.min(anchorTurn, selectedTurnNumber)
      : null;
  const rangeHigh =
    anchorTurn != null && selectedTurnNumber != null
      ? Math.max(anchorTurn, selectedTurnNumber)
      : null;

  const title = view === 'main' ? t(I18N_KEYS.title) : t(I18N_KEYS.rangeTitle);

  return (
    <MenuContainer
      title={title}
      titleBold={false}
      helpText={helpText}
      headerRight={headerRight}
      showDefaultHelp={false}
    >
      {view === 'main' && (
        <>
          {quickRows.map((row, index) => {
            const isSelected = index === selectedIndex;
            const labelColor = row.disabled
              ? COLORS.text.muted
              : isSelected
                ? COLORS.text.primary
                : COLORS.text.muted;
            return (
              <Box key={`quick-${row.item}`}>
                <Text color={labelColor} bold={isSelected && !row.disabled}>
                  {row.label}
                </Text>
                {row.disabled && (
                  <Text color={COLORS.text.muted}>
                    {' '}
                    {t(I18N_KEYS.unavailable)}
                  </Text>
                )}
              </Box>
            );
          })}

          {rangeActionRow &&
            (() => {
              const index = quickRows.length;
              const isSelected = index === selectedIndex;
              const labelColor = isSelected
                ? COLORS.text.primary
                : COLORS.text.muted;
              return (
                <Box key="action-open-range">
                  <Text color={labelColor} bold={isSelected}>
                    {rangeActionRow.label}
                  </Text>
                </Box>
              );
            })()}
        </>
      )}

      {view === 'range' && (
        <Box flexDirection="column">
          {turnWindow.visibleItems.map((row, visibleIndex) => {
            const rowIndex = turnWindow.windowStart + visibleIndex;
            const isSelected = rowIndex === selectedIndex;
            const inRange =
              rangeLow !== null &&
              rangeHigh !== null &&
              row.turn.turnNumber >= rangeLow &&
              row.turn.turnNumber <= rangeHigh;
            const isAnchor = anchorTurn === row.turn.turnNumber;
            const prefix = inRange ? IN_RANGE_PREFIX : BLANK_PREFIX;
            const prefixColor = inRange ? COLORS.highlight : COLORS.text.muted;
            const labelColor = isSelected
              ? COLORS.text.primary
              : inRange
                ? COLORS.highlight
                : COLORS.text.muted;
            const previewColor = isSelected
              ? COLORS.text.primary
              : inRange
                ? COLORS.highlight
                : COLORS.text.secondary;
            const userPrev = sanitizeTerminalDisplayText(
              row.turn.userPreview || t(I18N_KEYS.emptyUser),
              PREVIEW_SANITIZE_OPTIONS
            );
            const assistantPrev = sanitizeTerminalDisplayText(
              row.turn.assistantPreview || t(I18N_KEYS.emptyAssistant),
              PREVIEW_SANITIZE_OPTIONS
            );
            return (
              <Box
                key={`turn-${row.turn.turnNumber}`}
                flexDirection="column"
                marginBottom={0}
              >
                <Box>
                  <Text color={prefixColor}>{prefix}</Text>
                  <Text color={labelColor} bold={isSelected}>
                    {t(I18N_KEYS.turnLabel, {
                      turn: row.turn.turnNumber,
                    })}
                    {isAnchor ? ` ${t(I18N_KEYS.anchorBadge)}` : ''}
                  </Text>
                </Box>
                <Box marginLeft={2}>
                  <Text color={COLORS.text.muted}>
                    {t(I18N_KEYS.userPrefix)}{' '}
                  </Text>
                  <Text color={previewColor} wrap="truncate">
                    {userPrev}
                  </Text>
                </Box>
                <Box marginLeft={2}>
                  <Text color={COLORS.text.muted}>
                    {t(I18N_KEYS.assistantPrefix)}{' '}
                  </Text>
                  <Text color={previewColor} wrap="truncate">
                    {assistantPrev}
                  </Text>
                </Box>
              </Box>
            );
          })}
          {turnRowsDesc.length > visibleTurnRows &&
            turnWindow.visibleItems.length > 0 &&
            (() => {
              // Report pagination in turn-number space (what the user sees
              // on each row), not reversed-array-index space. The turn list
              // is newest-first, so the oldest visible turn number is the
              // smaller of the two endpoints and the newest is the larger.
              const first = turnWindow.visibleItems[0].turn.turnNumber;
              const last =
                turnWindow.visibleItems[turnWindow.visibleItems.length - 1].turn
                  .turnNumber;
              const lo = Math.min(first, last);
              const hi = Math.max(first, last);
              return (
                <Box marginTop={1}>
                  <Text color={COLORS.text.muted}>
                    {t(I18N_KEYS.paginationInfo, {
                      start: lo,
                      end: hi,
                      total: turnRowsDesc.length,
                    })}
                  </Text>
                </Box>
              );
            })()}
        </Box>
      )}
    </MenuContainer>
  );
}

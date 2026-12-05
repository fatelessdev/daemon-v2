import { Box, Text } from 'ink';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { COLORS } from '@/components/chat/themedColors';
import {
  FilterableMenuContainer,
  getFilterableMenuFrameRows,
} from '@/components/common/FilterableMenuContainer';
import { getMenuContentWidth } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { SelectableList } from '@/components/SelectableList';
import type { SelectableListItem } from '@/components/types';
import { KeypressLayer } from '@/contexts/enums';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { NamedKey } from '@/keyboard/enums';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';
import { isKey, plainChar } from '@/keyboard/keyEventMatcher';
import type { OptionsPickerState } from '@/services/askUser/types';
import { sanitizeInlineText } from '@/utils/sanitizeInlineText';

import type {
  PickOptionsRequestParams,
  PickOptionsResult,
  PickOptionsRow,
} from '@factory/droid-sdk-core/protocol/droid';
import type { Dispatch, SetStateAction } from 'react';

interface OptionsPickerBaseProps {
  request: Omit<PickOptionsRequestParams, 'toolCallId'>;
  onComplete: (result: PickOptionsResult) => void;
  onCancel: () => void;
  /**
   * Set outside a session, where Esc cancels the command instead of stopping
   * the agent. `reloads` says whether the caller reloads the rows on a
   * `refresh` result; where it does not, Ctrl+R is unbound.
   */
  standalone?: { reloads: boolean };
  /**
   * Set by a session host that shows a reloaded picker as a new prompt, so
   * Ctrl+R starts the form over there, as it always does outside a session.
   */
  reloadResets?: boolean;
  width?: number;
  /** Without the focus, the picker takes no keys. */
  isFocused?: boolean;
  /**
   * Rows the picker may take, help line included: its list gives up rows to
   * fit, keeping one, and cuts each row to one line. Without it, the list
   * takes ten options and wraps long ones.
   */
  maxRows?: number;
}

interface OptionsPickerControlledProps {
  state: OptionsPickerState;
  onStateChange: Dispatch<SetStateAction<OptionsPickerState>>;
}

interface OptionsPickerUncontrolledProps {
  state?: never;
  onStateChange?: never;
}

type OptionsPickerProps = OptionsPickerBaseProps &
  (OptionsPickerControlledProps | OptionsPickerUncontrolledProps);

const VISIBLE_COUNT = 10;

export function createOptionsPickerState(
  request: Omit<PickOptionsRequestParams, 'toolCallId'>
): OptionsPickerState {
  return {
    search: request.initialSearch ?? '',
    selectedIds: new Set(request.preselectedIds),
    touched: false,
  };
}

/**
 * Interactive list behind picker requests (the Slack channel choice). The rows, title
 * and hints come from the request, so the same panel serves any picker the
 * daemon sends over `droid.pick_options`. Typing filters, Space toggles the
 * highlighted row (multi mode), Enter confirms, Ctrl+R asks the caller for
 * fresh rows (a session's tool re-issues the request for the same tool
 * call), and Esc cancels the tool call.
 *
 * Pass `state`/`onStateChange` to keep the form state alive across remounts;
 * without them the picker owns its state.
 */
export function OptionsPicker({
  request,
  onComplete,
  onCancel,
  standalone,
  reloadResets,
  width,
  isFocused = true,
  maxRows,
  state: controlledState,
  onStateChange,
}: OptionsPickerProps) {
  const { t } = useTranslation();
  const [internalState, setInternalState] = useState(() =>
    createOptionsPickerState(request)
  );
  const { search, selectedIds, touched } = controlledState ?? internalState;
  const updateState = onStateChange ?? setInternalState;
  const reloads = standalone?.reloads ?? true;

  // Row text comes from whatever directory the picker tool fetched (Slack
  // channel names, for one), so control bytes are stripped here, at the last
  // point that still knows the text is untrusted. Ids stay untouched: they
  // are echoed back and validated against the request, never rendered raw.
  const rows = useMemo(
    () =>
      request.rows.map((row) => ({
        ...row,
        label: sanitizeInlineText(row.label),
        ...(row.detail !== undefined
          ? { detail: sanitizeInlineText(row.detail) }
          : {}),
      })),
    [request.rows]
  );
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((row) => row.label.toLowerCase().includes(q));
  }, [rows, search]);

  // `enableCharKeys: false` keeps j/k/q as search input. The hook owns arrows
  // and Esc; Space, Enter and Ctrl+R are wired below so Enter can confirm a
  // multi-selection even while the filter matches nothing. In single mode the
  // highlight starts on the preselected row, so Enter keeps the current value
  // instead of swapping it for whichever row sorts first.
  const { selectedIndex, selectKey, hoverRow } =
    useMenuListSelection<PickOptionsRow>({
      rows: filtered,
      rowKey: (row) => row.id,
      epoch: search,
      anchorKey: request.multi ? null : (request.preselectedIds[0] ?? null),
      onCancel,
      enableCharKeys: false,
      wrapAround: false,
      isActive: isFocused,
    });
  const highlighted = filtered[selectedIndex];

  const setSearch = (next: string) => {
    updateState((prev) => ({ ...prev, search: next }));
  };

  const toggle = (row: PickOptionsRow) => {
    updateState((prev) => {
      const next = new Set(prev.selectedIds);
      if (next.has(row.id)) {
        next.delete(row.id);
      } else {
        next.add(row.id);
      }
      return { ...prev, selectedIds: next, touched: true };
    });
  };

  // Selected ids that are still listed, in display order. Preselected ids the
  // rows no longer contain cannot be toggled, so they are neither confirmed
  // nor reported as removed; the tool works that out against its own list.
  const listedSelection = () => rows.filter((row) => selectedIds.has(row.id));

  const confirm = () => {
    let chosen: PickOptionsRow[];
    if (!request.multi) {
      if (!highlighted) return;
      chosen = [highlighted];
    } else {
      chosen = listedSelection();
      // Enter on an untouched picker means "the highlighted row", but only
      // when nothing was preselected: a preselection whose ids are all absent
      // from the rows is an unchanged selection, not an invitation to swap in
      // whichever row sorts first.
      if (
        chosen.length === 0 &&
        !touched &&
        request.preselectedIds.length === 0
      ) {
        if (!highlighted) return;
        chosen = [highlighted];
      }
    }
    onComplete({ selectedIds: chosen.map((row) => row.id) });
  };

  // A click highlights its row and then confirms it, or toggles it in a
  // multi-select, as Space does there.
  const pressRow = (index: number) => {
    const row = filtered[index];
    if (!row) return;
    selectKey(row.id);
    if (request.multi) {
      toggle(row);
    } else {
      onComplete({ selectedIds: [row.id] });
    }
  };

  // An older daemon re-issues the picker with whatever is sent back as its
  // preselection, so a single-select keeps its highlighted row the way a
  // multi-select keeps its checks. The droid command runner reads none of it
  // and reloads the command's own panel.
  const refresh = () => {
    const kept = request.multi
      ? listedSelection()
      : highlighted
        ? [highlighted]
        : [];
    onComplete({ selectedIds: kept.map((row) => row.id), refresh: true });
  };

  useKeypressHandler(
    (event) => {
      const char = plainChar(event);
      if (reloads && matchKeyboardChord(event, 'ctrl-r')) {
        refresh();
        return true;
      }
      if (isKey(event, NamedKey.Return)) {
        confirm();
        return true;
      }
      // Space is the toggle key and must not reach the search input.
      if (char === ' ') {
        if (request.multi && highlighted) toggle(highlighted);
        return true;
      }
      return false;
    },
    { layer: KeypressLayer.Navigation, isActive: isFocused }
  );

  const items: SelectableListItem[] = useMemo(
    () =>
      filtered.map((row) => {
        let marker = '';
        if (request.multi) {
          marker = selectedIds.has(row.id) ? '[x] ' : '[ ] ';
        }
        return {
          label: `${marker}${row.label}`,
          value: row.id,
          ...(row.detail
            ? { suffix: `  ${row.detail}`, suffixColor: COLORS.text.muted }
            : {}),
        };
      }),
    [filtered, request.multi, selectedIds]
  );

  const selectedCount = listedSelection().length;
  const unavailableCount = request.preselectedIds.filter(
    (id) => !rows.some((row) => row.id === id)
  ).length;

  const title = sanitizeInlineText(request.title);
  const hint =
    request.hint !== undefined ? sanitizeInlineText(request.hint) : undefined;
  let helpText: string;
  if (!standalone && reloadResets) {
    helpText = request.multi
      ? t('common:optionsPicker.helpMultiReset')
      : t('common:optionsPicker.helpSingleReset');
  } else if (!standalone) {
    helpText = request.multi
      ? t('common:optionsPicker.helpMulti')
      : t('common:optionsPicker.helpSingle');
  } else if (reloads) {
    helpText = request.multi
      ? t('common:optionsPicker.helpMultiStandaloneRefresh')
      : t('common:optionsPicker.helpSingleStandaloneRefresh');
  } else {
    helpText = request.multi
      ? t('common:optionsPicker.helpMultiStandalone')
      : t('common:optionsPicker.helpSingleStandalone');
  }
  let visibleCount = VISIBLE_COUNT;
  if (maxRows !== undefined) {
    // A multi-select's count sits a row under the list.
    const frameRows =
      getFilterableMenuFrameRows({
        title,
        description: hint,
        helpText,
        width,
      }) + (request.multi ? 2 : 0);
    visibleCount = Math.max(1, Math.min(VISIBLE_COUNT, maxRows - frameRows));
  }

  let emptyText: string | null = null;
  if (rows.length === 0) {
    emptyText = request.emptyText
      ? sanitizeInlineText(request.emptyText)
      : t('common:optionsPicker.empty');
  } else if (filtered.length === 0) {
    emptyText = t('common:optionsPicker.noMatches', {
      query: search.trim(),
    });
  }

  return (
    <FilterableMenuContainer
      title={title}
      description={hint}
      helpText={helpText}
      searchValue={search}
      searchFocused={isFocused}
      onSearchChange={setSearch}
      searchPlaceholder={t('common:optionsPicker.searchPlaceholder')}
      width={width}
    >
      {emptyText ? (
        <Box height={visibleCount}>
          <Text color={COLORS.text.muted}>{emptyText}</Text>
        </Box>
      ) : (
        <SelectableList
          items={items}
          selectedIndex={selectedIndex}
          visibleCount={visibleCount}
          minVisibleCount={visibleCount}
          marginTop={0}
          noBorder
          width={width === undefined ? undefined : getMenuContentWidth(width)}
          truncateItems={maxRows !== undefined}
          // A list shorter than four rows anchors on its last row, so the
          // highlight never scrolls out of view.
          anchorRow={
            maxRows === undefined ? undefined : Math.min(3, visibleCount - 1)
          }
          onItemPress={isFocused ? pressRow : undefined}
          onItemHover={hoverRow}
        />
      )}
      {request.multi && (
        <Box marginTop={1} flexDirection="column">
          <Text color={COLORS.text.muted}>
            {t('common:optionsPicker.selectedCount', { count: selectedCount })}
            {unavailableCount > 0 &&
              ` · ${t('common:optionsPicker.unavailablePreselected', {
                count: unavailableCount,
              })}`}
          </Text>
        </Box>
      )}
    </FilterableMenuContainer>
  );
}

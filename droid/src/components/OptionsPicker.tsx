import { Box, Text } from 'ink';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { COLORS } from '@/components/chat/themedColors';
import { FilterableMenuContainer } from '@/components/common/FilterableMenuContainer';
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
  request: PickOptionsRequestParams;
  onComplete: (result: PickOptionsResult) => void;
  onCancel: () => void;
  width?: number;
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
  request: PickOptionsRequestParams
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
 * highlighted row (multi mode), Enter confirms, Ctrl+R asks the tool for
 * fresh rows (it re-issues the request for the same tool call), and Esc
 * cancels the tool call.
 *
 * Pass `state`/`onStateChange` to keep the form state alive across remounts;
 * without them the picker owns its state.
 */
export function OptionsPicker({
  request,
  onComplete,
  onCancel,
  width,
  state: controlledState,
  onStateChange,
}: OptionsPickerProps) {
  const { t } = useTranslation();
  const [internalState, setInternalState] = useState(() =>
    createOptionsPickerState(request)
  );
  const { search, selectedIds, touched } = controlledState ?? internalState;
  const updateState = onStateChange ?? setInternalState;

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
  const { selectedIndex } = useMenuListSelection<PickOptionsRow>({
    rows: filtered,
    rowKey: (row) => row.id,
    epoch: search,
    anchorKey: request.multi ? null : (request.preselectedIds[0] ?? null),
    onCancel,
    enableCharKeys: false,
    wrapAround: false,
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

  // The re-issued picker preselects whatever is sent back, so a single-select
  // keeps its highlighted row the way a multi-select keeps its checks.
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
      if (matchKeyboardChord(event, 'ctrl-r')) {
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
    { layer: KeypressLayer.Navigation }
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
      title={sanitizeInlineText(request.title)}
      description={
        request.hint !== undefined
          ? sanitizeInlineText(request.hint)
          : undefined
      }
      helpText={
        request.multi
          ? t('common:optionsPicker.helpMulti')
          : t('common:optionsPicker.helpSingle')
      }
      searchValue={search}
      onSearchChange={setSearch}
      searchPlaceholder={t('common:optionsPicker.searchPlaceholder')}
      width={width}
    >
      {emptyText ? (
        <Box height={VISIBLE_COUNT}>
          <Text color={COLORS.text.muted}>{emptyText}</Text>
        </Box>
      ) : (
        <SelectableList
          items={items}
          selectedIndex={selectedIndex}
          visibleCount={VISIBLE_COUNT}
          minVisibleCount={VISIBLE_COUNT}
          marginTop={0}
          noBorder
          width={width === undefined ? undefined : getMenuContentWidth(width)}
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

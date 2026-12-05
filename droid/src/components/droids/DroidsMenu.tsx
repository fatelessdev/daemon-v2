import { Box, Text } from 'ink';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { COLORS } from '@/components/chat/themedColors';
import {
  getBudgetedVisibleRowCount,
  getWindowedListSlice,
} from '@/components/common/getWindowedListSlice';
import { MenuContainer } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { ScrollableDetailView } from '@/components/common/ScrollableDetailView';
import { buildDroidDetailLines } from '@/components/droids/droidDetailLines';
import { DroidModelFallbackPicker } from '@/components/droids/DroidModelFallbackPicker';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { NamedKey } from '@/keyboard/enums';
import { isKey, plainChar } from '@/keyboard/keyEventMatcher';
import { getRunnableModelIds } from '@/models/availability';
import {
  DROID_DETAIL_CHROME_ROWS,
  DROID_DETAIL_WIDTH_PADDING,
} from '@/panes/constants';
import { DroidValidator } from '@/services/droids/DroidValidator';
import { DroidConfig } from '@/services/droids/types';

import type { CustomDroid } from '@factory/common/settings';

// Smallest scrollable-detail viewport we ever hand ScrollableDetailView, so a
// pane clamped tiny on a short terminal still renders at least a few rows
// instead of collapsing to nothing.
const MIN_DROID_DETAIL_VIEWPORT_ROWS = 3;

// Rows the MenuContainer frame consumes around the list (marginTop, border
// top/bottom, title, header marginBottom, help line). Subtracted from the pane
// height budget to size the scrolling window over the main menu.
const DROIDS_MENU_CHROME_ROWS = 6;
// Extra rows the empty-state hint occupies above the list (message + two hint
// lines + marginBottom) when no droids exist.
const DROIDS_MENU_EMPTY_STATE_ROWS = 4;
// Visible rows when no pane budget is threaded in (isolation render): large
// enough to show the whole menu unwindowed.
const DROIDS_MENU_FALLBACK_ROWS = 50;
const MIN_DROIDS_MENU_ROWS = 3;

interface DroidsMenuProps {
  onClose: () => void;
  onCreateDroid?: () => void;
  onEditDroid?: (droid: DroidConfig) => void;
  onDeleteDroid?: (droid: DroidConfig) => void;
  onImportDroids?: () => void;
  /** Effective pane height budget from PaneHost; sizes the visible-row count. */
  paneHeight?: number;
  /** Loaded droids, owned by the controller so the host can size the pane. */
  droids: CustomDroid[];
  /** Whether a droids load is in flight (controller-owned). */
  loading: boolean;
  /** Translated load-error message, or null (controller-owned). */
  error: string | null;
  /** Reload the droids list after a create/edit/delete/model-fix. */
  onReload: () => void;
  /**
   * The droid selected in the menu's action/detail sub-view, or null for the
   * list view. Controller-owned (lifted out of local state) so the host can
   * size the pane to the detail line count when the detail view is open.
   */
  selectedDroid: CustomDroid | null;
  setSelectedDroid: (droid: CustomDroid | null) => void;
  /** Whether the scrollable detail view is expanded for the selected droid. */
  showDroidDetails: boolean;
  setShowDroidDetails: (show: boolean) => void;
}

type MenuOption =
  | { type: 'droid'; droid: CustomDroid }
  | { type: 'action'; action: 'create' | 'import' }
  | { type: 'header'; label: string };

type DroidAction = 'view' | 'edit' | 'delete' | 'fixModel' | 'back';

interface DroidActionOption {
  action: DroidAction;
  label: string;
}

/**
 * Stable row identity for the main menu list: selection follows a droid
 * across reloads/reorders by `location:name` (the same name can exist in
 * both locations); actions and headers key by their fixed role/label.
 */
function menuOptionKey(option: MenuOption): string {
  if (option.type === 'droid') {
    return `droid:${option.droid.location}:${option.droid.metadata.name}`;
  }
  if (option.type === 'action') {
    return `action:${option.action}`;
  }
  return `header:${option.label}`;
}

export function DroidsMenu({
  onClose,
  onCreateDroid,
  onEditDroid,
  onDeleteDroid,
  onImportDroids,
  paneHeight,
  droids,
  loading,
  error,
  onReload,
  selectedDroid,
  setSelectedDroid,
  showDroidDetails,
  setShowDroidDetails,
}: DroidsMenuProps) {
  const { t } = useTranslation();
  const { width: terminalWidth, height: terminalHeight } =
    useTerminalDimensions();
  const [modelPickerDroid, setModelPickerDroid] = useState<CustomDroid | null>(
    null
  );

  // Calculate menu options based on droids
  const menuOptions = useMemo(() => {
    const options: MenuOption[] = [];

    // First option: create new droid
    options.push({ type: 'action', action: 'create' });

    // Separate droids by location
    const projectDroids = droids.filter((d) => d.location === 'project');
    const personalDroids = droids.filter((d) => d.location === 'personal');

    // Add project droids with header
    if (projectDroids.length > 0) {
      options.push({ type: 'header', label: t('common:droids.projectHeader') });
      projectDroids.forEach((droid) => {
        options.push({ type: 'droid', droid });
      });
    }

    // Add personal droids with header
    if (personalDroids.length > 0) {
      options.push({
        type: 'header',
        label: t('common:droids.personalHeader'),
      });
      personalDroids.forEach((droid) => {
        options.push({ type: 'droid', droid });
      });
    }

    // Import option for Claude Code subagents
    if (droids.length > 0) {
      options.push({ type: 'header', label: '' }); // Spacer
    }
    options.push({ type: 'action', action: 'import' });

    return options;
  }, [droids, t]);

  // Main menu navigation
  const { selectedIndex: mainSelectedIndex } = useMenuListSelection({
    rows: menuOptions,
    isSelectable: (option) => option.type !== 'header',
    rowKey: menuOptionKey,
    anchorKey: menuOptions[0] ? menuOptionKey(menuOptions[0]) : null,
    onSelect: (selected) => {
      if (selected.type === 'droid') {
        setSelectedDroid(selected.droid);
        setShowDroidDetails(false);
      } else if (selected.type === 'action') {
        switch (selected.action) {
          case 'create':
            onCreateDroid?.();
            break;
          case 'import':
            onImportDroids?.();
            break;
          default:
            break;
        }
      }
    },
    onCancel: onClose,
    isActive: !selectedDroid,
  });

  // Droid submenu options
  const droidActionOptions: DroidActionOption[] = useMemo(() => {
    const options: DroidActionOption[] = [
      { action: 'view', label: t('common:droids.viewDroid') },
    ];
    if (selectedDroid?.pluginId) {
      // Droids from plug-ins cannot be edited, except to fix invalid pinned model.
      if (
        !DroidValidator.validateModel(
          selectedDroid.metadata.model,
          getRunnableModelIds()
        ).valid
      ) {
        options.push({
          action: 'fixModel',
          label: t('common:droids.fixModel'),
        });
      }
    } else {
      options.push({ action: 'edit', label: t('common:droids.editDroid') });
      options.push({ action: 'delete', label: t('common:droids.deleteDroid') });
    }
    options.push({ action: 'back', label: t('common:droids.back') });
    return options;
  }, [selectedDroid, t]);

  // Droid submenu navigation. Disabled while a detail pane is open so that
  // ↑/↓ keys can scroll the preview instead of mutating the hidden submenu
  // selection.
  const { selectedIndex: droidActionIndex } = useMenuListSelection({
    rows: droidActionOptions,
    rowKey: (option) => option.action,
    anchorKey: droidActionOptions[0]?.action ?? null,
    onSelect: (option) => {
      if (!selectedDroid) return;

      switch (option.action) {
        case 'view':
          setShowDroidDetails(true);
          break;
        case 'edit':
          onEditDroid?.(selectedDroid);
          break;
        case 'delete':
          onDeleteDroid?.(selectedDroid);
          break;
        case 'fixModel':
          setModelPickerDroid(selectedDroid);
          break;
        case 'back':
          setSelectedDroid(null);
          break;
        default:
          break;
      }
    },
    onCancel: () => {
      setSelectedDroid(null);
    },
    isActive: !!selectedDroid && !showDroidDetails && !modelPickerDroid,
  });

  // Esc/q handler dedicated to the detail pane: returns to the action submenu
  // without unmounting the selected droid. `q` is the standard cancel shortcut
  // throughout the CLI (used by `useMenuListSelection`), so we honor it here too
  // since that hook is intentionally inactive while the detail pane is open.
  useKeypressHandler(
    (event) => {
      const char = plainChar(event);
      if (isKey(event, NamedKey.Escape) || char === 'q') {
        setShowDroidDetails(false);
      }
    },
    { isActive: !!selectedDroid && showDroidDetails }
  );

  const summarize = (s?: string): string => {
    if (!s) return t('common:droids.noDescription');
    const oneLine = s.replace(/\s+/g, ' ').trim();
    const max = 80;
    return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
  };

  const selectedDroidDetailLines = useMemo(
    () =>
      selectedDroid
        ? buildDroidDetailLines(
            selectedDroid,
            terminalWidth - DROID_DETAIL_WIDTH_PADDING,
            t
          )
        : null,
    [selectedDroid, terminalWidth, t]
  );

  if (loading) {
    return (
      <MenuContainer title={t('common:droids.title')}>
        <Text color={COLORS.text.muted}>{t('common:droids.loading')}</Text>
      </MenuContainer>
    );
  }

  if (error) {
    return (
      <MenuContainer title={t('common:droids.title')}>
        <Text color={COLORS.error}>
          {t('common:droids.errorPrefix', { error })}
        </Text>
      </MenuContainer>
    );
  }

  if (modelPickerDroid) {
    return (
      <DroidModelFallbackPicker
        droidNames={[modelPickerDroid.metadata.name]}
        originalModelId={modelPickerDroid.metadata.model ?? ''}
        droidLocation={modelPickerDroid.location}
        onComplete={() => {
          setModelPickerDroid(null);
          setSelectedDroid(null);
          onReload();
        }}
        onCancel={() => setModelPickerDroid(null)}
      />
    );
  }

  const emptyStateRows = droids.length === 0 ? DROIDS_MENU_EMPTY_STATE_ROWS : 0;
  const visibleCount = getBudgetedVisibleRowCount({
    paneHeight,
    chromeRows: DROIDS_MENU_CHROME_ROWS + emptyStateRows,
    fallbackRows: DROIDS_MENU_FALLBACK_ROWS,
    minRows: MIN_DROIDS_MENU_ROWS,
  });
  const {
    windowStart,
    visibleItems: visibleMenuOptions,
    padCount,
  } = getWindowedListSlice({
    items: menuOptions,
    selectedIndex: mainSelectedIndex,
    visibleCount,
    anchorRow:
      mainSelectedIndex < visibleCount
        ? mainSelectedIndex
        : Math.floor(visibleCount / 2),
  });

  return (
    <MenuContainer title={t('common:droids.title')}>
      {!selectedDroid ? (
        <>
          {droids.length === 0 && (
            <Box flexDirection="column" marginBottom={1}>
              <Text color={COLORS.text.muted}>
                {t('common:droids.noDroidsFound')}
              </Text>
              <Text color={COLORS.text.muted}>
                {t('common:droids.noDroidsDescription')}
              </Text>
              <Text color={COLORS.text.muted}>
                {t('common:droids.noDroidsSuggestion')}
              </Text>
            </Box>
          )}
          <Box flexDirection="column" height={visibleCount}>
            {visibleMenuOptions.map((option, index) => {
              const absoluteIndex = windowStart + index;
              const isSelected = absoluteIndex === mainSelectedIndex;
              const color = isSelected ? COLORS.primary : COLORS.text.primary;

              if (option.type === 'header') {
                return (
                  <Text
                    key={`header-${absoluteIndex}`}
                    color={COLORS.text.secondary}
                    wrap="truncate"
                  >
                    {option.label === '' ? ' ' : option.label}
                  </Text>
                );
              }

              if (option.type === 'action') {
                const labelMap = {
                  create: t('common:droids.createNewDroid'),
                  import: t('common:droids.importFromClaude'),
                } as const;

                return (
                  <Text
                    key={`action-${option.action}`}
                    color={color}
                    wrap="truncate"
                  >
                    {isSelected ? '> ' : '  '}
                    {labelMap[option.action]}
                  </Text>
                );
              }

              // Each droid occupies exactly one physical row: the description
              // is truncated rather than wrapped so the rendered line count
              // matches the item-count budget the pane height/windowing is
              // sized against. A wrapped (2-line) row would push the list past
              // its `height={visibleCount}` box and silently clip a trailing
              // droid off-screen.
              return (
                <Text
                  key={`droid-${option.droid.metadata.name}`}
                  color={color}
                  wrap="truncate"
                >
                  {isSelected ? '> ' : '  '}
                  {option.droid.metadata.name}
                  {' · '}
                  <Text color={COLORS.text.muted}>
                    {summarize(option.droid.metadata.description)}
                  </Text>
                </Text>
              );
            })}
            {Array.from({ length: padCount }).map((_, index) => (
              <Text key={`pad-${index}`}> </Text>
            ))}
          </Box>
        </>
      ) : (
        <Box flexDirection="column">
          {!showDroidDetails ? (
            <Box flexDirection="column">
              <Text>
                <Text color={COLORS.text.muted}>
                  {t('common:droids.selectedLabel')}
                </Text>
                {selectedDroid.metadata.name}{' '}
                <Text color={COLORS.text.muted}>
                  (
                  {selectedDroid.location === 'project'
                    ? t('common:droids.projectLabel')
                    : t('common:droids.personalLabel')}
                  )
                </Text>
              </Text>
              <Box marginTop={1} />
              {droidActionOptions.map((option, idx) => {
                const isSelected = idx === droidActionIndex;
                const color = isSelected ? COLORS.primary : COLORS.text.primary;
                return (
                  <Text key={option.label} color={color}>
                    {isSelected ? '> ' : '  '}
                    {option.label}
                  </Text>
                );
              })}
            </Box>
          ) : (
            (() => {
              // The pane is content-sized to this detail's line count (via
              // usePaneContentRows) whenever the detail view is open, so
              // deriving the viewport from paneHeight shows the whole detail;
              // computePaneHeight's anti-wipe ceiling windows it (ScrollableDetailView
              // scrolls) on terminals too short to fit it. Falls back to the
              // terminal height in the isolation render (no pane budget threaded in).
              const viewportHeight = Math.max(
                MIN_DROID_DETAIL_VIEWPORT_ROWS,
                (paneHeight ?? terminalHeight) - DROID_DETAIL_CHROME_ROWS
              );
              return (
                <ScrollableDetailView
                  key={`${selectedDroid.location}:${selectedDroid.metadata.name}`}
                  lines={selectedDroidDetailLines ?? []}
                  viewportHeight={viewportHeight}
                />
              );
            })()
          )}
        </Box>
      )}
    </MenuContainer>
  );
}

import { Box, Text } from 'ink';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { logException } from '@factory/logging';

import { COLORS } from '@/components/chat/themedColors';
import {
  getBudgetedVisibleRowCount,
  getWindowedListSlice,
} from '@/components/common/getWindowedListSlice';
import { getMenuContentWidth } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { FailedMarketplaceActionsFlow } from '@/components/plugin/FailedMarketplaceActionsFlow';
import { MissingMarketplaceActionsFlow } from '@/components/plugin/MissingMarketplaceActionsFlow';
import { usePluginBackend } from '@/components/plugin/pluginBackend';
import {
  getPluginTabsChrome,
  sanitizedMarketplaceSource,
  sanitizePluginText,
  scopeShortLabel,
} from '@/components/plugin/pluginDisplay';
import { PluginTabMessage } from '@/components/plugin/PluginListRow';
import { Spinner } from '@/components/Spinner';
import type { MarketplaceInfo, MissingMarketplaceInfo } from '@/hooks/types';
import { useEscapeHandler } from '@/hooks/useEscapeHandler';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { getWrappedRowCount } from '@/utils/displayWidth';

import type { UnregisteredMarketplace } from '@factory/common/settings';
import type { FailedMarketplaceInstall } from '@factory/runtime/plugins';

interface MarketplacesTabProps {
  onAddMarketplace: () => void;
  onDeleteMarketplace: (marketplace: MarketplaceInfo) => void;
  onClose: () => void;
  /** Reports whether Esc backs out of a marketplace view rather than closing /plugins. */
  onSubviewChange?: (escBacks: boolean) => void;
  /** Effective pane height budget from PaneHost; sizes the visible-row count. */
  paneHeight?: number;
}

type MenuOption =
  | ({ type: 'marketplace' } & MarketplaceInfo)
  | ({ type: 'missing' } & UnregisteredMarketplace)
  | ({ type: 'failed' } & FailedMarketplaceInstall)
  | { type: 'action'; action: 'add' }
  | { type: 'header'; label: string }
  // The blank row above a header, windowed like any row so the visible-row
  // budget counts it only while it is on screen.
  | { type: 'spacer'; label: string };

type MarketplaceAction = 'update' | 'toggle-auto-update' | 'delete' | 'back';

interface MarketplaceActionOption {
  action: MarketplaceAction;
  label: string;
}

/** Stable per-row identity for the selection hook: names are unique per section. */
function menuRowKey(option: MenuOption): string {
  switch (option.type) {
    case 'action':
      return `action:${option.action}`;
    case 'header':
    case 'spacer':
      return `${option.type}:${option.label}`;
    default:
      return `${option.type}:${option.name}`;
  }
}

type ActionState = 'idle' | 'updating' | 'success' | 'error';

// Fallback visible-row count when rendered outside a pane (no height budget).
const VISIBLE_COUNT = 10;
const SCROLL_ANCHOR = 5;
const MIN_MARKETPLACES_TAB_ROWS = 3;

export function MarketplacesTab({
  onAddMarketplace,
  onDeleteMarketplace,
  onClose,
  onSubviewChange,
  paneHeight,
}: MarketplacesTabProps) {
  const { t } = useTranslation();
  const { width: terminalWidth } = useTerminalDimensions();
  const backend = usePluginBackend();
  const { setMarketplaceAutoUpdate } = backend;
  const [marketplaces, setMarketplaces] = useState<MarketplaceInfo[]>([]);
  const [missingMarketplaces, setMissingMarketplaces] = useState<
    UnregisteredMarketplace[]
  >([]);
  const [failedMarketplaces, setFailedMarketplaces] = useState<
    FailedMarketplaceInstall[]
  >([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedMarketplace, setSelectedMarketplace] =
    useState<MarketplaceInfo | null>(null);
  const [selectedMissingMarketplace, setSelectedMissingMarketplace] =
    useState<MissingMarketplaceInfo | null>(null);
  const [selectedFailedMarketplace, setSelectedFailedMarketplace] =
    useState<FailedMarketplaceInstall | null>(null);
  const [actionState, setActionState] = useState<ActionState>('idle');
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Busy steps leave Esc to the app, which closes /plugins, so they report
  // the view closed. A busy step can end after Tab unmounted this tab, and
  // that late report must not reach PluginTabs.
  const reportEscBacks = (escBacks: boolean) => {
    if (mounted.current) onSubviewChange?.(escBacks);
  };
  const reportBusy = (busy: boolean) => reportEscBacks(!busy);
  const showMarketplace = (marketplace: MarketplaceInfo | null) => {
    setSelectedMarketplace(marketplace);
    reportEscBacks(marketplace !== null);
  };
  const closeMarketplace = () => {
    showMarketplace(null);
    setActionState('idle');
    setActionMessage(null);
  };
  const showMissingMarketplace = (missing: MissingMarketplaceInfo | null) => {
    setSelectedMissingMarketplace(missing);
    reportEscBacks(missing !== null);
  };
  const showFailedMarketplace = (failed: FailedMarketplaceInstall | null) => {
    setSelectedFailedMarketplace(failed);
    reportEscBacks(failed !== null);
  };

  const loadMarketplaces = async () => {
    try {
      setLoading(true);
      setError(null);
      const [list, missing] = await Promise.all([
        backend.listMarketplaces(),
        backend.getMissingMarketplaces(),
      ]);
      const failed = backend.getFailedMarketplaceInstalls();

      // Filter out failed marketplaces from missing list (they'll show in failed section)
      const failedNames = new Set(failed.map((f) => f.name));
      const filteredMissing = missing.filter((m) => !failedNames.has(m.name));

      setMarketplaces(list);
      setMissingMarketplaces(filteredMissing);
      setFailedMarketplaces(failed);
    } catch (err) {
      logException(err, 'Failed to load marketplaces');
      setError(t('common:marketplace.failedToLoadMarketplaces'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadMarketplaces();
  }, []);

  const menuOptions = useMemo(() => {
    const options: MenuOption[] = [];
    const pushSectionHeader = (label: string) => {
      options.push({ type: 'spacer', label }, { type: 'header', label });
    };

    options.push({ type: 'action', action: 'add' });

    if (marketplaces.length > 0) {
      pushSectionHeader(t('common:marketplace.registeredHeader'));
      marketplaces.forEach((marketplace) => {
        options.push({ type: 'marketplace', ...marketplace });
      });
    }

    if (missingMarketplaces.length > 0) {
      pushSectionHeader(t('common:marketplace.fromSettingsHeader'));
      missingMarketplaces.forEach(({ name, source, scope }) => {
        options.push({ type: 'missing', name, source, scope });
      });
    }

    if (failedMarketplaces.length > 0) {
      pushSectionHeader(t('common:marketplace.failedToAddHeader'));
      failedMarketplaces.forEach((failed) => {
        options.push({ type: 'failed', ...failed });
      });
    }

    return options;
  }, [marketplaces, missingMarketplaces, failedMarketplaces, t]);

  const visibleCount = getBudgetedVisibleRowCount({
    paneHeight,
    chromeRows: getPluginTabsChrome(paneHeight).rows,
    fallbackRows: VISIBLE_COUNT,
    minRows: MIN_MARKETPLACES_TAB_ROWS,
  });

  const marketplaceActionOptions: MarketplaceActionOption[] = useMemo(() => {
    const autoUpdateEnabled = selectedMarketplace?.autoUpdate;
    const options: MarketplaceActionOption[] = [
      { action: 'update', label: t('common:marketplace.updateMarketplace') },
    ];
    if (setMarketplaceAutoUpdate) {
      options.push({
        action: 'toggle-auto-update',
        label: autoUpdateEnabled
          ? t('common:marketplace.disableAutoUpdate')
          : t('common:marketplace.enableAutoUpdate'),
      });
    }
    // Offer Delete only on an affirmative removability verdict: provisioned
    // marketplaces are re-added from settings on the next startup, and when
    // provenance is unresolved a delete would fail downstream.
    if (selectedMarketplace?.removable === true) {
      options.push({
        action: 'delete',
        label: t('common:marketplace.deleteMarketplace'),
      });
    }
    options.push({ action: 'back', label: t('common:marketplace.back') });
    return options;
  }, [selectedMarketplace, setMarketplaceAutoUpdate, t]);

  const handleMarketplaceAction = async (action: MarketplaceAction) => {
    if (!selectedMarketplace) return;

    switch (action) {
      case 'update':
        setActionState('updating');
        setActionMessage(t('common:marketplace.updatingMarketplace'));
        reportBusy(true);
        try {
          const result = await backend.updateMarketplace(
            selectedMarketplace.name
          );
          if (result?.success) {
            setActionState('success');
            setActionMessage(t('common:marketplace.updateSuccess'));
            await loadMarketplaces();
          } else {
            setActionState('error');
            setActionMessage(
              result?.error
                ? sanitizePluginText(result.error)
                : t('common:marketplace.updateFailed')
            );
          }
        } catch (err) {
          logException(err, 'Failed to update marketplace in settings');
          setActionState('error');
          setActionMessage(t('common:marketplace.updateFailed'));
        }
        // Reset state after a delay
        setTimeout(() => {
          setActionState('idle');
          setActionMessage(null);
          reportBusy(false);
        }, 2000);
        break;

      case 'toggle-auto-update': {
        if (!setMarketplaceAutoUpdate) break;
        const newValue = !selectedMarketplace.autoUpdate;
        try {
          await setMarketplaceAutoUpdate(selectedMarketplace.name, newValue);
          // Update local state to reflect the change
          setSelectedMarketplace({
            ...selectedMarketplace,
            autoUpdate: newValue,
          });
          await loadMarketplaces();
        } catch (err) {
          logException(err, 'Failed to toggle auto-update');
        }
        break;
      }

      case 'delete':
        onDeleteMarketplace(selectedMarketplace);
        break;

      case 'back':
        closeMarketplace();
        break;

      default:
        break;
    }
  };

  const marketplaceActionsActive =
    !!selectedMarketplace && actionState === 'idle';
  // Overlay, not Navigation: the app's Esc handler, which closes /plugins,
  // is subscribed ahead of any view opened after the pane.
  useEscapeHandler(closeMarketplace, { isActive: marketplaceActionsActive });

  const { selectedIndex: actionSelectedIndex } = useMenuListSelection({
    rows: marketplaceActionOptions,
    rowKey: (option) => option.action,
    // Re-anchor on each newly opened marketplace: the submenu is
    // variable-length (Delete is withheld for non-removable marketplaces), so
    // a persisted selection would remap.
    epoch: selectedMarketplace?.name,
    onSelect: (option) => {
      void handleMarketplaceAction(option.action);
    },
    onCancel: closeMarketplace,
    isActive: marketplaceActionsActive,
  });

  const { selectedIndex: mainSelectedIndex } = useMenuListSelection({
    rows: menuOptions,
    isSelectable: (option) =>
      option.type !== 'header' && option.type !== 'spacer',
    rowKey: menuRowKey,
    onSelect: (selected) => {
      if (selected.type === 'marketplace') {
        showMarketplace({
          name: selected.name,
          displayName: selected.displayName,
          sourceLabel: selected.sourceLabel,
          pluginCount: selected.pluginCount,
          autoUpdate: selected.autoUpdate,
          provisionedBy: selected.provisionedBy,
          removable: selected.removable,
        });
      } else if (selected.type === 'action' && selected.action === 'add') {
        onAddMarketplace();
      } else if (selected.type === 'missing') {
        showMissingMarketplace({
          name: selected.name,
          source: selected.source,
          scope: selected.scope,
        });
      } else if (selected.type === 'failed') {
        showFailedMarketplace(selected);
      }
    },
    onCancel: onClose,
    isActive:
      !selectedMarketplace &&
      !selectedMissingMarketplace &&
      !selectedFailedMarketplace,
  });

  const bodyRows = paneHeight === undefined ? undefined : visibleCount;

  if (loading) {
    return (
      <PluginTabMessage
        message={t('common:marketplace.loadingMarketplaces')}
        rows={bodyRows}
      />
    );
  }

  if (error) {
    return (
      <PluginTabMessage
        message={t('common:plugins.errorPrefix', { error })}
        color={COLORS.error}
        rows={bodyRows}
      />
    );
  }

  // Show missing marketplace actions flow
  if (selectedMissingMarketplace) {
    return (
      <MissingMarketplaceActionsFlow
        missing={selectedMissingMarketplace}
        onComplete={() => {
          // Reload to pick up any changes (success or failure persisted to PluginMarketplaceManager)
          void loadMarketplaces();
          showMissingMarketplace(null);
        }}
        onCancel={() => showMissingMarketplace(null)}
        onBusyChange={reportBusy}
        bodyRows={bodyRows}
      />
    );
  }

  // Show failed marketplace actions flow
  if (selectedFailedMarketplace) {
    return (
      <FailedMarketplaceActionsFlow
        failed={selectedFailedMarketplace}
        onComplete={() => {
          // Reload to pick up any changes (retry success or dismiss persisted to PluginMarketplaceManager)
          void loadMarketplaces();
          showFailedMarketplace(null);
        }}
        onCancel={() => showFailedMarketplace(null)}
        onBusyChange={reportBusy}
        bodyRows={bodyRows}
      />
    );
  }

  if (!selectedMarketplace) {
    const { windowStart, visibleItems: visibleOptions } = getWindowedListSlice({
      items: menuOptions,
      selectedIndex: mainSelectedIndex,
      visibleCount,
      anchorRow: SCROLL_ANCHOR,
    });

    // The list, add action included, outranks the empty-state message.
    const emptyMessageRows =
      paneHeight === undefined
        ? undefined
        : visibleCount - visibleOptions.length;
    return (
      <>
        {marketplaces.length === 0 &&
          missingMarketplaces.length === 0 &&
          failedMarketplaces.length === 0 &&
          (emptyMessageRows === undefined || emptyMessageRows > 0) && (
            <PluginTabMessage
              message={t('common:marketplace.noMarketplacesRegistered')}
              rows={emptyMessageRows}
            />
          )}
        {visibleOptions.map((option, index) => {
          const globalIndex = windowStart + index;
          const isSelected = globalIndex === mainSelectedIndex;

          if (option.type === 'spacer') {
            return <Text key={`spacer-${index}`}> </Text>;
          }

          if (option.type === 'header') {
            return (
              <Box key={`header-${index}`}>
                <Text color={COLORS.text.muted} wrap="truncate-end">
                  {sanitizePluginText(option.label)}
                </Text>
              </Box>
            );
          }

          if (option.type === 'action') {
            const nameColor = isSelected ? COLORS.primary : COLORS.text.muted;
            return (
              <Box key="action-add">
                <Text color={nameColor} wrap="truncate-end">
                  {isSelected ? '> ' : '  '}
                  <Text bold={isSelected} color={nameColor}>
                    {t('common:marketplace.addNewMarketplace')}
                  </Text>
                </Text>
              </Box>
            );
          }

          if (option.type === 'missing' || option.type === 'failed') {
            const nameColor = isSelected
              ? COLORS.primary
              : option.type === 'failed'
                ? COLORS.warning
                : COLORS.text.muted;
            return (
              <Box key={`${option.type}-${option.name}`}>
                <Text color={nameColor} wrap="truncate-end">
                  {isSelected ? '> ' : '  '}
                  <Text bold={isSelected} color={nameColor}>
                    {sanitizePluginText(option.name)}
                  </Text>
                  <Text color={COLORS.text.muted}>
                    {`  [${scopeShortLabel(option.scope, t)}] · ${sanitizedMarketplaceSource(option.source)}`}
                  </Text>
                </Text>
              </Box>
            );
          }

          const label = sanitizePluginText(option.displayName ?? option.name);
          const nameColor = isSelected ? COLORS.primary : COLORS.text.primary;
          const countMeta = t('common:marketplace.pluginCountMeta', {
            count: option.pluginCount,
            source: option.sourceLabel,
          });
          const meta = option.provisionedBy
            ? `[${scopeShortLabel(option.provisionedBy, t)}] · ${countMeta}`
            : countMeta;
          return (
            <Box key={`marketplace-${option.name}`}>
              <Text color={nameColor} wrap="truncate-end">
                {isSelected ? '> ' : '  '}
                <Text bold={isSelected} color={nameColor}>
                  {label}
                </Text>
                <Text color={COLORS.text.muted}>{`  ${meta}`}</Text>
              </Text>
            </Box>
          );
        })}
      </>
    );
  }

  const selectedLabel = sanitizePluginText(
    selectedMarketplace.displayName ?? selectedMarketplace.name
  );

  // A short pane keeps one action or status row, then hands rows out in
  // render priority; Yoga would otherwise squeeze the rows into each other
  // and onto the bottom border.
  let spareRows =
    paneHeight === undefined ? Number.POSITIVE_INFINITY : visibleCount - 1;
  const takeRows = (rows: number) => {
    if (spareRows < rows) return false;
    spareRows -= rows;
    return true;
  };
  const showSelectedLabel = takeRows(1);
  // Kept rows truncate to one row; whatever budget is left lets them wrap.
  const contentWidth = getMenuContentWidth(terminalWidth);
  const wraps = (shown: boolean, text: string) =>
    shown && takeRows(getWrappedRowCount(text, contentWidth) - 1);
  const selectedLabelPrefix = t('common:marketplace.selectedLabel');

  // Show loading/status state for marketplace actions
  if (actionState !== 'idle' && selectedMarketplace) {
    const showStatusGap = takeRows(1);
    // The updating row leads with a spinner glyph and a space.
    const statusWrap = wraps(
      true,
      actionState === 'updating' ? `  ${actionMessage}` : (actionMessage ?? '')
    );
    const statusTextWrap = statusWrap ? 'wrap' : 'truncate-end';
    const busyLabelWrap = wraps(
      showSelectedLabel,
      `${selectedLabelPrefix}${selectedLabel}`
    );
    return (
      <Box flexDirection="column">
        {showSelectedLabel && (
          <Text wrap={busyLabelWrap ? 'wrap' : 'truncate-end'}>
            <Text color={COLORS.text.muted}>{selectedLabelPrefix}</Text>
            {selectedLabel}
          </Text>
        )}
        <Box marginTop={showStatusGap ? 1 : 0}>
          {actionState === 'updating' && (
            <Text color={COLORS.primary} wrap={statusTextWrap}>
              <Spinner /> {actionMessage}
            </Text>
          )}
          {actionState === 'success' && (
            <Text color={COLORS.success} wrap={statusTextWrap}>
              {actionMessage}
            </Text>
          )}
          {actionState === 'error' && (
            <Text color={COLORS.error} wrap={statusTextWrap}>
              {actionMessage}
            </Text>
          )}
        </Box>
      </Box>
    );
  }

  let actionRows = 1;
  while (actionRows < marketplaceActionOptions.length && takeRows(1)) {
    actionRows += 1;
  }
  const { windowStart: actionWindowStart, visibleItems: visibleActions } =
    getWindowedListSlice({
      items: marketplaceActionOptions,
      selectedIndex: actionSelectedIndex,
      visibleCount: actionRows,
    });
  // Each notice spends its top margin and one row.
  const showRemoteNotice = !setMarketplaceAutoUpdate && takeRows(2);
  const showProvisionedNotice =
    Boolean(selectedMarketplace.provisionedBy) && takeRows(2);
  const showSpacer = takeRows(1);
  const autoUpdateSuffix = selectedMarketplace.autoUpdate
    ? t('common:marketplace.autoUpdateLabel')
    : '';
  const remoteNoticeText = t('common:marketplace.autoUpdateRemoteUnavailable');
  const provisionedNoticeText = selectedMarketplace.provisionedBy
    ? t('common:marketplace.provisionedDeleteNotice', {
        scope: scopeShortLabel(selectedMarketplace.provisionedBy, t),
      })
    : '';
  const labelWrap = wraps(
    showSelectedLabel,
    `${selectedLabelPrefix}${selectedLabel}${autoUpdateSuffix}`
  );
  const remoteNoticeWrap = wraps(showRemoteNotice, remoteNoticeText);
  const provisionedNoticeWrap = wraps(
    showProvisionedNotice,
    provisionedNoticeText
  );

  return (
    <Box flexDirection="column">
      {showSelectedLabel && (
        <Text wrap={labelWrap ? 'wrap' : 'truncate-end'}>
          <Text color={COLORS.text.muted}>{selectedLabelPrefix}</Text>
          {selectedLabel}
          {autoUpdateSuffix && (
            <Text color={COLORS.text.muted}>{autoUpdateSuffix}</Text>
          )}
        </Text>
      )}
      {showSpacer && <Box marginTop={1} />}
      {visibleActions.map((option, index) => {
        const isSelected = actionWindowStart + index === actionSelectedIndex;
        return (
          <Text
            key={option.label}
            color={isSelected ? COLORS.primary : COLORS.text.primary}
            wrap="truncate-end"
          >
            {isSelected ? '> ' : '  '}
            {option.label}
          </Text>
        );
      })}
      {showRemoteNotice && (
        <Box marginTop={1}>
          <Text
            color={COLORS.text.muted}
            wrap={remoteNoticeWrap ? 'wrap' : 'truncate-end'}
          >
            {remoteNoticeText}
          </Text>
        </Box>
      )}
      {showProvisionedNotice && (
        <Box marginTop={1}>
          <Text
            color={COLORS.text.muted}
            wrap={provisionedNoticeWrap ? 'wrap' : 'truncate-end'}
          >
            {provisionedNoticeText}
          </Text>
        </Box>
      )}
    </Box>
  );
}

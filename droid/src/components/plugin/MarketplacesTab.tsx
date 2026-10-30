import { Box, Text } from 'ink';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { logException } from '@factory/logging';

import { COLORS } from '@/components/chat/themedColors';
import { getBudgetedVisibleRowCount } from '@/components/common/getWindowedListSlice';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { FailedMarketplaceActionsFlow } from '@/components/plugin/FailedMarketplaceActionsFlow';
import { MissingMarketplaceActionsFlow } from '@/components/plugin/MissingMarketplaceActionsFlow';
import { usePluginBackend } from '@/components/plugin/pluginBackend';
import {
  sanitizedMarketplaceSource,
  sanitizePluginText,
  scopeShortLabel,
} from '@/components/plugin/pluginDisplay';
import { Spinner } from '@/components/Spinner';
import type { MarketplaceInfo, MissingMarketplaceInfo } from '@/hooks/types';

import type { UnregisteredMarketplace } from '@factory/common/settings';
import type { FailedMarketplaceInstall } from '@factory/runtime/plugins';

interface MarketplacesTabProps {
  onAddMarketplace: () => void;
  onDeleteMarketplace: (marketplace: MarketplaceInfo) => void;
  onClose: () => void;
  /** Effective pane height budget from PaneHost; sizes the visible-row count. */
  paneHeight?: number;
}

type MenuOption =
  | ({ type: 'marketplace' } & MarketplaceInfo)
  | ({ type: 'missing' } & UnregisteredMarketplace)
  | ({ type: 'failed' } & FailedMarketplaceInstall)
  | { type: 'action'; action: 'add' }
  | { type: 'header'; label: string };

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
      return `header:${option.label}`;
    default:
      return `${option.type}:${option.name}`;
  }
}

type ActionState = 'idle' | 'updating' | 'success' | 'error';

// Fallback visible-row count when rendered outside a pane (no height budget).
const VISIBLE_COUNT = 10;
const SCROLL_ANCHOR = 5;
// Rows the frame consumes around the list (outer MenuContainer/tab-bar chrome,
// with slack for the "add" action row and the section header rows woven into
// the list), subtracted from the pane budget to size the visible-row count.
const MARKETPLACES_TAB_CHROME_ROWS = 11;
const MIN_MARKETPLACES_TAB_ROWS = 3;

export function MarketplacesTab({
  onAddMarketplace,
  onDeleteMarketplace,
  onClose,
  paneHeight,
}: MarketplacesTabProps) {
  const { t } = useTranslation();
  const backend = usePluginBackend();
  const { setMarketplaceAutoUpdate } = backend;
  const visibleCount = getBudgetedVisibleRowCount({
    paneHeight,
    chromeRows: MARKETPLACES_TAB_CHROME_ROWS,
    fallbackRows: VISIBLE_COUNT,
    minRows: MIN_MARKETPLACES_TAB_ROWS,
  });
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
  const [windowStart, setWindowStart] = useState(0);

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

    options.push({ type: 'action', action: 'add' });

    if (marketplaces.length > 0) {
      options.push({
        type: 'header',
        label: t('common:marketplace.registeredHeader'),
      });
      marketplaces.forEach((marketplace) => {
        options.push({ type: 'marketplace', ...marketplace });
      });
    }

    if (missingMarketplaces.length > 0) {
      options.push({
        type: 'header',
        label: t('common:marketplace.fromSettingsHeader'),
      });
      missingMarketplaces.forEach(({ name, source, scope }) => {
        options.push({ type: 'missing', name, source, scope });
      });
    }

    if (failedMarketplaces.length > 0) {
      options.push({
        type: 'header',
        label: t('common:marketplace.failedToAddHeader'),
      });
      failedMarketplaces.forEach((failed) => {
        options.push({ type: 'failed', ...failed });
      });
    }

    return options;
  }, [marketplaces, missingMarketplaces, failedMarketplaces, t]);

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
        setSelectedMarketplace(null);
        setActionState('idle');
        setActionMessage(null);
        break;

      default:
        break;
    }
  };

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
    onCancel: () => {
      setSelectedMarketplace(null);
      setActionState('idle');
      setActionMessage(null);
    },
    isActive: !!selectedMarketplace && actionState === 'idle',
  });

  const { selectedIndex: mainSelectedIndex } = useMenuListSelection({
    rows: menuOptions,
    isSelectable: (option) => option.type !== 'header',
    rowKey: menuRowKey,
    onSelect: (selected) => {
      if (selected.type === 'marketplace') {
        setSelectedMarketplace({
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
        setSelectedMissingMarketplace({
          name: selected.name,
          source: selected.source,
          scope: selected.scope,
        });
      } else if (selected.type === 'failed') {
        setSelectedFailedMarketplace(selected);
      }
    },
    onCancel: onClose,
    isActive:
      !selectedMarketplace &&
      !selectedMissingMarketplace &&
      !selectedFailedMarketplace,
    onIndexChange: (newIndex) => {
      const idealStart = newIndex - SCROLL_ANCHOR;
      const maxStart = Math.max(0, menuOptions.length - visibleCount);
      setWindowStart(Math.max(0, Math.min(idealStart, maxStart)));
    },
  });

  useEffect(() => {
    const maxStart = Math.max(0, menuOptions.length - visibleCount);
    setWindowStart((prev) => Math.min(prev, maxStart));
  }, [menuOptions.length, visibleCount]);

  if (loading) {
    return (
      <Text color={COLORS.text.muted}>
        {t('common:marketplace.loadingMarketplaces')}
      </Text>
    );
  }

  if (error) {
    return (
      <Text color={COLORS.error}>
        {t('common:plugins.errorPrefix', { error })}
      </Text>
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
          setSelectedMissingMarketplace(null);
        }}
        onCancel={() => setSelectedMissingMarketplace(null)}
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
          setSelectedFailedMarketplace(null);
        }}
        onCancel={() => setSelectedFailedMarketplace(null)}
      />
    );
  }

  if (!selectedMarketplace) {
    const end = Math.min(windowStart + visibleCount, menuOptions.length);
    const visibleOptions = menuOptions.slice(windowStart, end);

    return (
      <>
        {marketplaces.length === 0 &&
          missingMarketplaces.length === 0 &&
          failedMarketplaces.length === 0 && (
            <Text color={COLORS.text.muted}>
              {t('common:marketplace.noMarketplacesRegistered')}
            </Text>
          )}
        {visibleOptions.map((option, index) => {
          const globalIndex = windowStart + index;
          const isSelected = globalIndex === mainSelectedIndex;

          if (option.type === 'header') {
            return (
              <Box key={`header-${index}`} marginTop={1}>
                <Text color={COLORS.text.muted}>{option.label}</Text>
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

  // Show loading/status state for marketplace actions
  if (actionState !== 'idle' && selectedMarketplace) {
    return (
      <Box flexDirection="column">
        <Text>
          <Text color={COLORS.text.muted}>
            {t('common:marketplace.selectedLabel')}
          </Text>
          {selectedLabel}
        </Text>
        <Box marginTop={1}>
          {actionState === 'updating' && (
            <Text color={COLORS.primary}>
              <Spinner /> {actionMessage}
            </Text>
          )}
          {actionState === 'success' && (
            <Text color={COLORS.success}>{actionMessage}</Text>
          )}
          {actionState === 'error' && (
            <Text color={COLORS.error}>{actionMessage}</Text>
          )}
        </Box>
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      <Text>
        <Text color={COLORS.text.muted}>
          {t('common:marketplace.selectedLabel')}
        </Text>
        {selectedLabel}
        {selectedMarketplace.autoUpdate && (
          <Text color={COLORS.text.muted}>
            {t('common:marketplace.autoUpdateLabel')}
          </Text>
        )}
      </Text>
      <Box marginTop={1} />
      {marketplaceActionOptions.map((option, idx) => {
        const isSelected = idx === actionSelectedIndex;
        return (
          <Text
            key={option.label}
            color={isSelected ? COLORS.primary : COLORS.text.primary}
          >
            {isSelected ? '> ' : '  '}
            {option.label}
          </Text>
        );
      })}
      {!setMarketplaceAutoUpdate && (
        <Box marginTop={1}>
          <Text color={COLORS.text.muted}>
            {t('common:marketplace.autoUpdateRemoteUnavailable')}
          </Text>
        </Box>
      )}
      {selectedMarketplace.provisionedBy && (
        <Box marginTop={1}>
          <Text color={COLORS.text.muted}>
            {t('common:marketplace.provisionedDeleteNotice', {
              scope: scopeShortLabel(selectedMarketplace.provisionedBy, t),
            })}
          </Text>
        </Box>
      )}
    </Box>
  );
}

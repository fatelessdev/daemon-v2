import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { STANDARD_FILTERABLE_MENU_CONTENT_HEIGHT } from '@/components/common/constants';
import { FilterableMenuContainer } from '@/components/common/FilterableMenuContainer';
import { MenuContainer } from '@/components/common/MenuContainer';
import { TabHeader } from '@/components/common/TabHeader';
import { BrowseTab } from '@/components/plugin/BrowseTab';
import { InstalledTab } from '@/components/plugin/InstalledTab';
import { MarketplacesTab } from '@/components/plugin/MarketplacesTab';
import { PluginTab } from '@/hooks/enums';
import type {
  BrowsePluginInfo,
  InstalledPluginInfo,
  MarketplaceInfo,
} from '@/hooks/types';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { NamedKey } from '@/keyboard/enums';
import { isKey } from '@/keyboard/keyEventMatcher';
import { cleanPastedText } from '@/utils/pasteHandler';

import type { FailedPluginInstall } from '@factory/runtime/plugins';

const TABS: PluginTab[] = [
  PluginTab.Browse,
  PluginTab.Installed,
  PluginTab.Marketplaces,
];
const TAB_LABEL_KEYS: Record<PluginTab, string> = {
  [PluginTab.Browse]: 'common:plugins.tabBrowse',
  [PluginTab.Installed]: 'common:plugins.tabInstalled',
  [PluginTab.Marketplaces]: 'common:plugins.tabMarketplaces',
};

// Browse and Installed rows each have one outcome, so their footers name it;
// Marketplaces rows are heterogeneous (add, actions, repair) and keep the
// generic select hint.
const TAB_HELP_KEYS: Record<PluginTab, string> = {
  [PluginTab.Browse]: 'common:plugins.helpTabsBrowse',
  [PluginTab.Installed]: 'common:plugins.helpTabsInstalled',
  [PluginTab.Marketplaces]: 'common:plugins.helpTabs',
};

// Rows the container frame + tab bar consume around each tab body (margin +
// border, title, tab-bar header row, search box, help line). Subtracted from
// the pane height budget to size the content box each tab renders into.
const PLUGIN_TABS_OUTER_CHROME_ROWS = 8;
const MIN_PLUGIN_CONTENT_HEIGHT = 6;

interface PluginTabsProps {
  activeTab: PluginTab;
  onTabChange: (tab: PluginTab) => void;
  onClose: () => void;
  onAddMarketplace: () => void;
  onDeleteMarketplace: (marketplace: MarketplaceInfo) => void;
  onSelectBrowsePlugin: (plugin: BrowsePluginInfo) => void;
  onSelectInstalledPlugin: (plugin: InstalledPluginInfo) => void;
  onSelectFailedPlugin: (failed: FailedPluginInstall) => void;
  /** Effective pane height budget from PaneHost; sizes each tab's list. */
  paneHeight?: number;
}

export function PluginTabs({
  activeTab,
  onTabChange,
  onClose,
  onAddMarketplace,
  onDeleteMarketplace,
  onSelectBrowsePlugin,
  onSelectInstalledPlugin,
  onSelectFailedPlugin,
  paneHeight,
}: PluginTabsProps) {
  const { t } = useTranslation();
  const { width: terminalWidth } = useTerminalDimensions();
  const [searchQuery, setSearchQuery] = useState('');
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;

  const contentMinHeight =
    paneHeight !== undefined
      ? Math.max(
          MIN_PLUGIN_CONTENT_HEIGHT,
          paneHeight - PLUGIN_TABS_OUTER_CHROME_ROWS
        )
      : STANDARD_FILTERABLE_MENU_CONTENT_HEIGHT;

  useKeypressHandler((event) => {
    if (isKey(event, NamedKey.Escape)) {
      // Fallback close for tabs whose list navigation is inactive (empty,
      // loading, or error). Active lists consume Esc first on the Navigation
      // layer and close via their own useMenuListSelection.onCancel.
      onClose();
      return;
    }

    if (isKey(event, NamedKey.Tab)) {
      const currentIndex = TABS.indexOf(activeTabRef.current);
      const nextTab = TABS[(currentIndex + 1) % TABS.length];
      activeTabRef.current = nextTab;
      setSearchQuery('');
      onTabChange(nextTab);
    }
  });

  const tabs = TABS.map((tab) => ({ id: tab, label: t(TAB_LABEL_KEYS[tab]) }));
  const helpText = t(TAB_HELP_KEYS[activeTab]);

  // Marketplaces is an action menu rather than a filterable list, so it uses
  // the plain MenuContainer (no search box) like the skills Import tab.
  if (activeTab === PluginTab.Marketplaces) {
    return (
      <MenuContainer
        title={t('common:plugins.title')}
        titleBold={false}
        width={terminalWidth}
        headerTabs={<TabHeader tabs={tabs} activeTab={activeTab} />}
        helpText={helpText}
        minContentHeight={contentMinHeight}
        showDefaultHelp={false}
      >
        <MarketplacesTab
          paneHeight={paneHeight}
          onAddMarketplace={onAddMarketplace}
          onDeleteMarketplace={onDeleteMarketplace}
          onClose={onClose}
        />
      </MenuContainer>
    );
  }

  return (
    <FilterableMenuContainer<PluginTab>
      title={t('common:plugins.title')}
      width={terminalWidth}
      tabs={tabs}
      activeTab={activeTab}
      searchValue={searchQuery}
      onSearchChange={(value) => setSearchQuery(cleanPastedText(value))}
      searchPlaceholder={t('common:plugins.searchPlaceholder')}
      helpText={helpText}
      minContentHeight={contentMinHeight}
    >
      {activeTab === PluginTab.Browse ? (
        <BrowseTab
          paneHeight={paneHeight}
          searchQuery={searchQuery}
          onSelectPlugin={onSelectBrowsePlugin}
          onClose={onClose}
        />
      ) : (
        <InstalledTab
          paneHeight={paneHeight}
          searchQuery={searchQuery}
          onSelectPlugin={onSelectInstalledPlugin}
          onSelectFailedPlugin={onSelectFailedPlugin}
          onClose={onClose}
        />
      )}
    </FilterableMenuContainer>
  );
}

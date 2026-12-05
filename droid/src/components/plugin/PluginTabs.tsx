import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { STANDARD_FILTERABLE_MENU_CONTENT_HEIGHT } from '@/components/common/constants';
import { FilterableMenuContainer } from '@/components/common/FilterableMenuContainer';
import { MenuContainer } from '@/components/common/MenuContainer';
import { TabHeader } from '@/components/common/TabHeader';
import { BrowseTab } from '@/components/plugin/BrowseTab';
import {
  PLUGIN_SEARCH_ROWS,
  PLUGIN_TABS_MIN_PANE_ROWS,
} from '@/components/plugin/constants';
import { InstalledTab } from '@/components/plugin/InstalledTab';
import { MarketplacesTab } from '@/components/plugin/MarketplacesTab';
import { getPluginTabsChrome } from '@/components/plugin/pluginDisplay';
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
  const [marketplaceEscBacks, setMarketplaceEscBacks] = useState(false);
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;

  const chrome = getPluginTabsChrome(
    paneHeight,
    activeTab === PluginTab.Marketplaces ? 0 : PLUGIN_SEARCH_ROWS
  );
  // Never floor this above the rows the pane has left: a content box taller
  // than its pane makes Yoga shrink the title and tab rows to zero, and the
  // tab body then draws over the tab bar.
  const contentMinHeight =
    paneHeight !== undefined
      ? Math.max(0, paneHeight - chrome.rows)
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
      // Leaving the tab unmounts MarketplacesTab and drops its open view.
      setMarketplaceEscBacks(false);
      onTabChange(nextTab);
    }
  });

  const tabs = TABS.map((tab) => ({ id: tab, label: t(TAB_LABEL_KEYS[tab]) }));
  const helpText = t(
    activeTab === PluginTab.Marketplaces && marketplaceEscBacks
      ? 'common:plugins.helpTabsBack'
      : TAB_HELP_KEYS[activeTab]
  );

  // Marketplaces is an action menu rather than a filterable list, so it uses
  // the plain MenuContainer (no search box) like the skills Import tab.
  const title = chrome.showTitle ? t('common:plugins.title') : '';
  const footer = chrome.showHelp ? helpText : undefined;

  if (paneHeight !== undefined && paneHeight < PLUGIN_TABS_MIN_PANE_ROWS) {
    return null;
  }

  if (activeTab === PluginTab.Marketplaces) {
    return (
      <MenuContainer
        title={title}
        titleBold={false}
        width={terminalWidth}
        marginTop={chrome.marginTop}
        headerTabs={
          chrome.showTabs ? (
            <TabHeader tabs={tabs} activeTab={activeTab} />
          ) : undefined
        }
        helpText={footer}
        minContentHeight={contentMinHeight}
        showDefaultHelp={false}
      >
        <MarketplacesTab
          paneHeight={paneHeight}
          onAddMarketplace={onAddMarketplace}
          onDeleteMarketplace={onDeleteMarketplace}
          onClose={onClose}
          onSubviewChange={setMarketplaceEscBacks}
        />
      </MenuContainer>
    );
  }

  return (
    <FilterableMenuContainer<PluginTab>
      title={title}
      width={terminalWidth}
      marginTop={chrome.marginTop}
      tabs={chrome.showTabs ? tabs : undefined}
      activeTab={activeTab}
      searchValue={searchQuery}
      onSearchChange={(value) => setSearchQuery(cleanPastedText(value))}
      searchPlaceholder={t('common:plugins.searchPlaceholder')}
      searchMaxVisibleRows={1}
      helpText={footer}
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

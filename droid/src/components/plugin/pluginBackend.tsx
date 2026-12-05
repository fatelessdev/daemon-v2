import { createContext, useContext } from 'react';

import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { parseMarketplaceSource as parseLocalMarketplaceSource } from '@factory/runtime/plugins';
import { PluginMarketplaceManager } from '@factory/runtime/settings';
import { parseMarketplaceSource } from '@factory/utils/settings';

import {
  sanitizedMarketplaceSource,
  shortenHomePath,
} from '@/components/plugin/pluginDisplay';
import type {
  InstalledPluginStatus,
  PluginBackend,
  PluginInstallScope,
  PluginLoadWarningInfo,
} from '@/components/plugin/types';
import type { MarketplaceInfo } from '@/hooks/types';
import type { TuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';

import type { MarketplaceListItem } from '@factory/common/settings';
import type { ReactElement, ReactNode } from 'react';

const manager = () => PluginMarketplaceManager.getInstance();

function toMarketplaceInfo(item: MarketplaceListItem): MarketplaceInfo {
  return {
    name: item.name,
    displayName: item.displayName,
    sourceLabel: sanitizedMarketplaceSource(item.entry.source),
    pluginCount: item.pluginCount,
    // A missing flag means enabled, matching MarketplaceService.
    autoUpdate: item.entry.autoUpdate !== false,
    provisionedBy: item.provisionedBy,
    removable: item.removable,
  };
}

const localPluginBackend: PluginBackend = {
  isRemote: false,
  listCatalog: async () => {
    const { marketplaces, plugins } =
      await manager().listAvailablePluginsWithMarketplaces();
    return {
      marketplaces: marketplaces.map(({ name, displayName, entry }) => ({
        name,
        displayName,
        sourceLabel: sanitizedMarketplaceSource(entry.source),
      })),
      plugins,
    };
  },
  listInstalledPluginIds: () => manager().listInstalledPluginIds(),
  listInstalledPlugins: () => manager().listInstalledPluginStatuses(),
  getFailedPluginInstalls: () => manager().getFailedPluginInstalls(),
  getPluginLoadWarnings: () => manager().getPluginLoadWarningsByPlugin(),
  getInstallScopes: () => {
    const { userPath, projectPath } = manager().getSettingsScopePaths();
    const scopes: PluginInstallScope[] = [
      { scope: SettingsLevel.User, target: shortenHomePath(userPath) },
    ];
    // Project scope is offered only where the settings system resolves a
    // project (mirrors the toggle guard); without one the enabledPlugins
    // write has no target and the install would fail.
    if (projectPath) {
      scopes.push({
        scope: SettingsLevel.Project,
        target: shortenHomePath(projectPath),
      });
    }
    return scopes;
  },
  installPlugin: (marketplace, pluginName, scope) =>
    manager().installPlugin(marketplace, pluginName, scope),
  uninstallPlugin: async (pluginId, scope) => ({
    success: await manager().uninstallPlugin(pluginId, scope),
  }),
  setPluginEnabled: (pluginId, scope, enabled) =>
    manager().setPluginEnabled(pluginId, scope, enabled),
  updatePlugin: async (pluginId, scope) =>
    (await manager().updatePlugin(pluginId, scope))[0],
  listMarketplaces: async () =>
    (await manager().listMarketplaces()).map(toMarketplaceInfo),
  getMissingMarketplaces: () => manager().getMissingExtraMarketplaces(),
  getFailedMarketplaceInstalls: () => manager().getFailedMarketplaceInstalls(),
  addMarketplace: (input) =>
    manager().addMarketplace(parseLocalMarketplaceSource(input)),
  removeMarketplace: (name) => manager().removeMarketplace(name),
  updateMarketplace: async (name) =>
    (await manager().updateMarketplace(name))[0],
  setMarketplaceAutoUpdate: async (name, enabled) => {
    await manager().setMarketplaceAutoUpdate(name, enabled);
  },
};

type PluginDaemonApi = Pick<
  TuiDaemonAdapter,
  | 'listAvailablePlugins'
  | 'listInstalledPlugins'
  | 'installPlugin'
  | 'uninstallPlugin'
  | 'setPluginEnabled'
  | 'updatePlugin'
  | 'listMarketplaces'
  | 'addMarketplace'
  | 'removeMarketplace'
  | 'updateMarketplace'
>;

type RemoteMarketplaceSource = Awaited<
  ReturnType<PluginDaemonApi['listMarketplaces']>
>['marketplaces'][number]['source'];

function remoteMarketplaceSourceLabel(source: RemoteMarketplaceSource): string {
  // Daemons strip local paths before they cross the RPC boundary, so only the
  // source kind is known (the same token the local formatter prefixes).
  if (source.source === 'local') return 'local';
  return sanitizedMarketplaceSource(source);
}

function parseSettingsLevel(scope: string): SettingsLevel | undefined {
  return Object.values(SettingsLevel).find((level) => level === scope);
}

/**
 * Routes every operation to the daemon that owns `sessionId`. Load warnings
 * come from the latest listing. Failure records and marketplace auto-update
 * have no RPC, so those lists stay empty and auto-update is not offered.
 */
export function createDaemonPluginBackend(
  sessionId: string,
  daemon: PluginDaemonApi
): PluginBackend {
  let loadWarningsByPlugin = new Map<string, PluginLoadWarningInfo[]>();
  let latestListing = 0;
  const listMarketplaces = async () =>
    (await daemon.listMarketplaces(sessionId)).marketplaces;
  const listInstalledPlugins = async (): Promise<InstalledPluginStatus[]> => {
    const listing = ++latestListing;
    const { plugins, loadWarnings = [] } =
      await daemon.listInstalledPlugins(sessionId);
    // An older listing that resolves late must not replace newer warnings.
    if (listing === latestListing) {
      loadWarningsByPlugin = Map.groupBy(
        loadWarnings,
        (warning) => warning.pluginId
      );
    }
    return plugins.flatMap((plugin) => {
      const scope = parseSettingsLevel(plugin.scope);
      if (!scope) return [];
      return [
        {
          id: plugin.id,
          entry: {
            scope,
            installPath: plugin.installPath,
            version: plugin.version,
            installedAt: plugin.installedAt,
            lastUpdated: plugin.lastUpdated,
            source: plugin.source,
          },
          // Daemons that predate status reporting omit `active`; treat the
          // plugin as enabled, as the desktop app does.
          active: plugin.active !== false,
          managed: plugin.managed,
          reason: plugin.reason,
        },
      ];
    });
  };

  return {
    isRemote: true,
    listCatalog: async () => {
      const [{ plugins }, marketplaces] = await Promise.all([
        daemon.listAvailablePlugins(sessionId),
        listMarketplaces(),
      ]);
      return {
        marketplaces: marketplaces.map(({ name, displayName, source }) => ({
          name,
          displayName,
          sourceLabel: remoteMarketplaceSourceLabel(source),
        })),
        plugins,
      };
    },
    listInstalledPluginIds: async () =>
      (await listInstalledPlugins()).map(({ id }) => id),
    listInstalledPlugins,
    getFailedPluginInstalls: () => [],
    getPluginLoadWarnings: () => loadWarningsByPlugin,
    // The remote session's project directory is unknown here, so installs
    // target the remote user's settings (as the desktop app does).
    getInstallScopes: () => [{ scope: SettingsLevel.User }],
    installPlugin: (marketplace, pluginName, scope) =>
      daemon.installPlugin(sessionId, marketplace, pluginName, scope),
    uninstallPlugin: (pluginId, scope) =>
      daemon.uninstallPlugin(sessionId, pluginId, scope),
    setPluginEnabled: (pluginId, scope, enabled) =>
      daemon.setPluginEnabled(sessionId, pluginId, scope, enabled),
    updatePlugin: async (pluginId, scope) =>
      (await daemon.updatePlugin(sessionId, pluginId, scope)).results[0],
    listMarketplaces: async () =>
      (await listMarketplaces()).map((marketplace) => ({
        name: marketplace.name,
        displayName: marketplace.displayName,
        sourceLabel: remoteMarketplaceSourceLabel(marketplace.source),
        pluginCount: marketplace.pluginCount,
        autoUpdate: marketplace.autoUpdate,
        provisionedBy: marketplace.provisionedBy,
        removable: marketplace.removable,
      })),
    getMissingMarketplaces: async () => [],
    getFailedMarketplaceInstalls: () => [],
    // Local paths stay unexpanded: the remote daemon resolves them against
    // the session's working directory on its own machine.
    addMarketplace: (input) =>
      daemon.addMarketplace(sessionId, parseMarketplaceSource(input)),
    removeMarketplace: (name) => daemon.removeMarketplace(sessionId, name),
    updateMarketplace: async (name) =>
      (await daemon.updateMarketplace(sessionId, name)).results[0],
  };
}

const PluginBackendContext = createContext<PluginBackend>(localPluginBackend);

/** Without a backend, the plugin UI manages this machine's plugins. */
export function PluginBackendProvider({
  backend,
  children,
}: {
  backend?: PluginBackend;
  children: ReactNode;
}): ReactElement {
  return (
    <PluginBackendContext.Provider value={backend ?? localPluginBackend}>
      {children}
    </PluginBackendContext.Provider>
  );
}

export function usePluginBackend(): PluginBackend {
  return useContext(PluginBackendContext);
}

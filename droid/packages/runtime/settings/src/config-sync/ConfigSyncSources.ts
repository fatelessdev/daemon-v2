import * as path from 'node:path';

import { ConfigItemCategory } from '@factory/common/api/config-sync';
import {
  MARKETPLACE_MANIFEST_PATHS,
  MarketplaceSourceSchema,
  NpmMarketplacePluginSourceSchema,
} from '@factory/common/settings';
import { DaemonConfigSyncFailureReason as ConfigSyncFailureReason } from '@factory/droid-sdk-core/protocol/daemon';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import { isSupportedArchiveSource } from '../../../plugins/src/archivePluginInstaller';
import {
  areMarketplaceSourcesEqual,
  MarketplaceService,
  pinCommitRef,
} from '../../../plugins/src/MarketplaceService';
import { parsePluginId } from '../../../plugins/src/pluginId';
import { getPluginVersion } from '../../../plugins/src/PluginInstaller';
import { PluginRegistry } from '../../../plugins/src/PluginRegistry';
import { SettingsHookFileKind } from '../enums';
import { FactorySettingsFolder } from '../FactorySettingsFolder';
import { mergeHookFiles } from '../mergeHooks';
import { PluginMarketplaceManager } from '../PluginMarketplaceManager';
import { ConfigCaptureScope } from './capture';
import { ConfigSyncIdentity } from './ConfigSyncIdentity';
import { CONFIG_SYNC_PLUGIN_REFERENCE_FILE } from './constants';
import { ConfigSyncError } from './errors';
import {
  readConfigFileSync,
  parseConfigDocument,
  observeConfigInputs,
} from './files';
import { ConfigPluginReferenceSchema } from './schemas';
import { configPluginBindingPath, getConfigSyncFailure } from './utils';

import type {
  ConfigCaptureIssue,
  ConfigCaptureSource,
  ConfigSyncSourcesOptions,
} from './types';

/** Select from the canonical settings and instruction discoveries, never walk arbitrary source directories. */
export class ConfigSyncSources {
  private readonly options: ConfigSyncSourcesOptions;

  constructor(options: ConfigSyncSourcesOptions) {
    this.options = options;
  }

  async openCaptureScope(signal?: AbortSignal): Promise<ConfigCaptureScope> {
    signal?.throwIfAborted();
    const { manager, cwd } = this.options;
    // A review or reconciliation cannot rely on watcher-debounced discovery.
    manager.invalidateResolvedCache();
    const rootPath = manager.getUserPath();
    const skillDiscoveryRoots = manager.userSkillDirectories();
    const revision = manager.getSettingsRevision();
    const assertHooksCurrent = observeConfigInputs(
      new FactorySettingsFolder(rootPath).hookInputPaths()
    );
    const assertSettingsCurrent = observeConfigInputs(
      manager.localSettingsInputPaths()
    );
    const registry = new PluginRegistry(
      SettingsLevel.User,
      manager.getUserPath()
    );
    const registryInputs = registry.syncInputPaths();
    const assertRegistryCurrent = observeConfigInputs(
      registryInputs.files,
      registryInputs.entryDirs
    );
    const pluginChecks = new Map<string, (() => void)[]>();
    const settings = await manager.getLevelSettings(SettingsLevel.User);
    signal?.throwIfAborted();
    const installedPlugins = await registry.loadInstalledPlugins();
    signal?.throwIfAborted();
    const loadedSkills = settings.skills ?? [];
    const sources: ConfigCaptureSource[] = [];
    const issues: ConfigCaptureIssue[] = [];
    for (const skill of loadedSkills)
      sources.push({
        category: ConfigItemCategory.Skill,
        skill,
        rootPath: path.dirname(skill.filePath),
        supportingFiles: [],
      });
    for (const droid of settings.droids?.customDroids ?? []) {
      if (!droid.filePath) continue;
      sources.push({
        category: ConfigItemCategory.Droid,
        droid,
        rootPath: path.dirname(droid.filePath),
        supportingFiles: [],
      });
    }
    for (const command of settings.commands ?? [])
      sources.push({
        category: ConfigItemCategory.Command,
        command,
        rootPath: path.dirname(command.filePath),
        supportingFiles: [],
      });
    // settings.local.json hooks are machine-local and never published.
    const syncedHooks = mergeHookFiles(
      (await manager.getLevelHookFiles(SettingsLevel.User)).filter(
        (file) => file.kind !== SettingsHookFileKind.SettingsLocal
      )
    );
    signal?.throwIfAborted();
    if (syncedHooks && Object.keys(syncedHooks).length)
      sources.push({
        category: ConfigItemCategory.HookSet,
        hooks: syncedHooks,
        rootPath,
        supportingFiles: [],
      });
    const instructions = await this.options.instructions();
    signal?.throwIfAborted();
    for (const instruction of instructions) {
      if (!instruction.isPersonal) continue;
      sources.push({
        category: ConfigItemCategory.Instructions,
        filePath: instruction.path,
        rootPath: path.dirname(instruction.path),
        supportingFiles: [],
      });
    }
    const marketplaces = new MarketplaceService(registry, undefined);
    const plugins = new PluginMarketplaceManager(manager, {
      workingDirectory: cwd,
    });
    for (const plugin of await plugins.listInstalledPluginStatuses(
      SettingsLevel.User
    )) {
      signal?.throwIfAborted();
      try {
        const checks: (() => void)[] = [];
        pluginChecks.set(plugin.id, checks);
        const id = parsePluginId(plugin.id);
        if (!id) throw new MetaError('Installed plugin identity is invalid');
        // Publishing a guessed state would let a Pull elsewhere disable the plugin.
        if (plugin.reason === 'unknown')
          throw new ConfigSyncError(
            'Installed plugin enablement is unknown',
            ConfigSyncFailureReason.SettingsUnavailable
          );
        // Pull's immutable source need not match the mutable marketplace checkout.
        const identity = await new ConfigSyncIdentity().read(
          {
            directory: rootPath,
            bindingPath: configPluginBindingPath(plugin.id),
          },
          ConfigItemCategory.Plugin
        );
        signal?.throwIfAborted();
        if (identity) {
          checks.push(
            observeConfigInputs([
              path.join(
                rootPath,
                `plugins/config-items/${identity.itemId}/${CONFIG_SYNC_PLUGIN_REFERENCE_FILE}`
              ),
            ])
          );
          const file = readConfigFileSync({
            rootPath,
            relativePath: `plugins/config-items/${identity.itemId}/${CONFIG_SYNC_PLUGIN_REFERENCE_FILE}`,
            maxBytes: 1024 * 1024,
            allowMissing: true,
          });
          signal?.throwIfAborted();
          if (file) {
            const reference = parseConfigDocument(
              file.bytes,
              ConfigPluginReferenceSchema
            );
            const version =
              reference.source.source === 'npm' || reference.externalCommit
                ? reference.version
                : reference.version.slice(0, 12).toLowerCase();
            if (
              reference.pluginId === plugin.id &&
              version === plugin.entry.version
            ) {
              sources.push({
                category: ConfigItemCategory.Plugin,
                pluginId: plugin.id,
                entry: plugin.entry,
                source: reference.source,
                enabled: plugin.active,
                rootPath,
                supportingFiles: [],
              });
              continue;
            }
          }
        }
        const marketplace = await registry.getMarketplace(id.marketplace);
        signal?.throwIfAborted();
        if (marketplace)
          checks.push(
            observeConfigInputs(
              MARKETPLACE_MANIFEST_PATHS.map((file) =>
                path.join(marketplace.installLocation, file)
              )
            )
          );
        const info = await marketplaces.getPluginInfo(
          id.marketplace,
          id.pluginName
        );
        signal?.throwIfAborted();
        if (!marketplace || !info) continue;
        // Pinned materialization refuses archive sources, so Pull could not install one.
        if (isSupportedArchiveSource(info.source)) continue;
        const npm = NpmMarketplacePluginSourceSchema.safeParse(info.source);
        if (npm.success) {
          sources.push({
            category: ConfigItemCategory.Plugin,
            pluginId: plugin.id,
            entry: plugin.entry,
            source: npm.data,
            enabled: plugin.active,
            rootPath,
            supportingFiles: [],
          });
        } else if (marketplace.source.source !== 'local') {
          const sha = await getPluginVersion(marketplace.installLocation, {
            format: 'full',
            signal,
          });
          signal?.throwIfAborted();
          if (!sha) continue;
          if (plugin.entry.externalCommit) {
            // An external commit names the artifact, so any marketplace commit
            // can attest to it while its manifest still lists the source the
            // commit was fetched from. Pull fetches the commit from that source.
            const listed = MarketplaceSourceSchema.safeParse(info.source);
            if (
              !listed.success ||
              listed.data.source === 'local' ||
              !plugin.entry.externalSource ||
              !areMarketplaceSourcesEqual(
                pinCommitRef(listed.data),
                plugin.entry.externalSource
              )
            )
              continue;
          } else if (!sha.startsWith(plugin.entry.version)) continue;
          sources.push({
            category: ConfigItemCategory.Plugin,
            pluginId: plugin.id,
            entry: plugin.entry,
            source: { ...marketplace.source, sha },
            enabled: plugin.active,
            rootPath,
            supportingFiles: [],
          });
        }
      } catch (error) {
        signal?.throwIfAborted();
        const failure = getConfigSyncFailure(error);
        logWarn('Configuration plugin source is unavailable for publication', {
          reason: failure.reason,
          statusCode: failure.statusCode,
          phase: 'discovery',
        });
        issues.push({
          name: plugin.id,
          category: ConfigItemCategory.Plugin,
          location: {
            directory: rootPath,
            bindingPath: configPluginBindingPath(plugin.id),
          },
          message: failure.message,
          reason: failure.reason,
        });
      }
    }
    signal?.throwIfAborted();
    return new ConfigCaptureScope(
      {
        sources,
        issues,
        installedPlugins,
        loadedSkills,
        skillDiscoveryRoots,
      },
      (source) => {
        // Registry ownership constrains file-backed sources as well as plugins.
        assertRegistryCurrent();
        if (
          source.category !== ConfigItemCategory.HookSet &&
          source.category !== ConfigItemCategory.Plugin
        )
          return;
        if (manager.getSettingsRevision() !== revision)
          throw new ConfigSyncError(
            'Configuration settings changed during reconciliation',
            ConfigSyncFailureReason.LocalChanged
          );
        if (source.category === ConfigItemCategory.HookSet)
          assertHooksCurrent();
        else {
          assertSettingsCurrent();
          for (const check of pluginChecks.get(source.pluginId) ?? []) check();
        }
      }
    );
  }
}

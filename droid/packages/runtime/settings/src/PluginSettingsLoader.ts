import * as path from 'path';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { KnownMarketplacePluginSourceSchema } from '@factory/common/settings';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logWarnOnce, Metrics } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';

import { getFlag } from '../../feature-flags/src';
import {
  PLUGIN_SCOPE_PRECEDENCE,
  PLUGIN_SCOPE_PRECEDENCE_RANK,
} from '../../plugins/src/constants';
import { getMarketplaceNameFromSource } from '../../plugins/src/getMarketplaceNameFromSource';
import {
  getMarketplaceSourceIdentityHash,
  hasTrustedMarketplaceRegistration,
  isInstalledPluginProvenanceTrusted,
  isMarketplaceSourceAllowed,
  isMarketplaceSourceAllowedBy,
  isStableLocalMarketplaceSource,
  MarketplaceService,
} from '../../plugins/src/MarketplaceService';
import { parsePluginId } from '../../plugins/src/pluginId';
import { getExternalPluginSource } from '../../plugins/src/PluginInstaller';
import { PluginLoader } from '../../plugins/src/PluginLoader';
import {
  areMarketplaceNamesEquivalent,
  PluginRegistry,
} from '../../plugins/src/PluginRegistry';
import { expandTilde } from '../../shell/src';
import { SettingsOrigin } from './enums';
import { SettingsPaths } from './SettingsPaths';

import type {
  MarketplaceRegistration,
  PluginLoadWarning,
} from '../../plugins/src/types';
import type {
  ConfiguredMarketplace,
  MarketplaceManifestIndex,
  MarketplaceSettingsLevel,
  PluginEnablement,
  PluginEnablementDecision,
  PluginPolicyFlags,
  PluginSettingsLocalMetadata,
  PluginSettingsLoadOptions,
  PluginSettingsLoadResult,
  ResolvedMarketplaceConfiguration,
} from './types';
import type {
  InstalledPluginEntry,
  InstalledPluginsRegistry,
  MarketplacePluginEntry,
  MarketplaceSource,
  Settings,
} from '@factory/common/settings';

function resolveConfiguredMarketplaceSource(
  source: MarketplaceSource,
  levelFolderPath: string | undefined,
  workingDirectory: string
): MarketplaceSource {
  if (source.source !== 'local') return source;

  const raw = source.path;
  if (raw.trim() === '') return source;

  const expanded = expandTilde(raw);
  if (expanded !== raw) {
    return { ...source, path: expanded };
  }

  if (path.isAbsolute(raw)) return source;

  const base = levelFolderPath
    ? path.dirname(levelFolderPath)
    : workingDirectory;
  return { ...source, path: path.resolve(base, raw) };
}

const MARKETPLACE_SETTINGS_ORIGIN = new Map([
  [SettingsLevel.Org, SettingsOrigin.OrgRemote],
  [SettingsLevel.Project, SettingsOrigin.ProjectSettings],
  [SettingsLevel.User, SettingsOrigin.UserSettings],
]);

function getMarketplaceMapEntry<T>(
  marketplaces: ReadonlyMap<string, T>,
  name: string
): [string, T] | undefined {
  const exact = marketplaces.get(name);
  if (exact !== undefined) return [name, exact];
  return [...marketplaces.entries()].find(([configuredName]) =>
    areMarketplaceNamesEquivalent(configuredName, name)
  );
}

/**
 * Case- and normalization-tolerant lookup over resolved configured
 * marketplaces, falling back to `areMarketplaceNamesEquivalent` when no exact
 * key exists. Use this instead of `Map.get` whenever the name comes from
 * persisted state (a plugin ID or an on-disk registration), whose casing or
 * Unicode form may not match the configured spelling.
 */
export function getConfiguredMarketplaceByName(
  marketplaces: ReadonlyMap<string, ConfiguredMarketplace>,
  name: string
): ConfiguredMarketplace | undefined {
  return getMarketplaceMapEntry(marketplaces, name)?.[1];
}

/**
 * Whether a plugin's recorded marketplace location may be held against the
 * configured one. A relative declaration re-resolves per checkout and surface,
 * so a location from another base is expected; an org declaration or strict
 * allowlist authored what it resolved to. Revocation and
 * `getMissingEnabledPlugins` both ask here, so they agree.
 */
export function isMarketplaceLocationPinned(
  configured: ConfiguredMarketplace,
  strictPolicyEnabled: boolean
): boolean {
  return (
    configured.hasStableSource ||
    strictPolicyEnabled ||
    configured.scope === SettingsLevel.Org
  );
}

/**
 * Keeps only rows whose origin matches their level's canonical settings
 * source (org from remote org settings, project/user from their settings
 * files), so plugin-contributed rows cannot author marketplace or plugin
 * policy. Rows without an origin are trusted; callers that build levels from
 * bare settings objects pass the canonical origins explicitly. Levels with no
 * canonical source (runtime overlay, folder, dynamic config) never pass.
 */
function filterCanonicalSettingsLevels(
  levels: readonly MarketplaceSettingsLevel[]
): MarketplaceSettingsLevel[] {
  return levels.filter(({ level, origin }) => {
    const expectedOrigin = MARKETPLACE_SETTINGS_ORIGIN.get(level);
    return (
      expectedOrigin !== undefined &&
      (origin === undefined || origin === expectedOrigin)
    );
  });
}

/**
 * Resolves the effective marketplace configuration across settings levels.
 * Levels participate only when their origin matches their scope (org from
 * remote org settings, project/user from their settings files), and the first
 * level to configure a name wins, so callers pass levels in org > project >
 * user precedence order. Local source paths are tilde-expanded, and relative
 * ones resolve against the declaring level's settings folder, or
 * `workingDirectory` for levels without one. When a level declares a
 * `strictKnownMarketplaces` allowlist, configured entries outside it are
 * dropped, and the returned `strictPolicyEnabled` and
 * `strictPolicyUnresolvable` flags gate provenance revocation in
 * `PluginSettingsLoader.load`.
 */
export function resolveConfiguredMarketplaces(
  levels: readonly MarketplaceSettingsLevel[],
  workingDirectory: string
): ResolvedMarketplaceConfiguration {
  const configured = new Map<string, ConfiguredMarketplace>();
  const sources = new Map<string, ConfiguredMarketplace>();
  const validLevels = filterCanonicalSettingsLevels(levels);
  const strictLevel = validLevels.find(
    ({ settings }) => settings.general?.strictKnownMarketplaces !== undefined
  );
  const strictLevelIndex = strictLevel ? validLevels.indexOf(strictLevel) : -1;
  const strictSourcesByName = new Map<
    string,
    Array<{ source: MarketplaceSource; hasStableSource: boolean }>
  >();
  const allowedSources: MarketplaceSource[] | undefined = strictLevel
    ? []
    : undefined;

  if (strictLevel) {
    const { level, settings, folderPath } = strictLevel;
    for (const source of settings.general?.strictKnownMarketplaces ?? []) {
      if (
        level === SettingsLevel.Org &&
        !isStableLocalMarketplaceSource(source)
      ) {
        continue;
      }
      const resolved = resolveConfiguredMarketplaceSource(
        source,
        folderPath,
        workingDirectory
      );
      const name = getMarketplaceNameFromSource(resolved);
      const hasStableSource = isStableLocalMarketplaceSource(source);
      const sameName = getMarketplaceMapEntry(strictSourcesByName, name)?.[1];
      if (sameName) {
        sameName.push({ source: resolved, hasStableSource });
      } else {
        strictSourcesByName.set(name, [{ source: resolved, hasStableSource }]);
      }
      if (!getMarketplaceMapEntry(sources, name)) {
        sources.set(name, { source: resolved, scope: level, hasStableSource });
      }
      allowedSources?.push(resolved);
    }

    for (const candidate of validLevels) {
      if (
        candidate.level !== strictLevel.level &&
        candidate.level !== SettingsLevel.Org
      ) {
        continue;
      }
      for (const config of Object.values(
        candidate.settings.general?.extraKnownMarketplaces ?? {}
      )) {
        if (
          candidate.level === SettingsLevel.Org &&
          !isStableLocalMarketplaceSource(config.source)
        ) {
          continue;
        }
        allowedSources?.push(
          resolveConfiguredMarketplaceSource(
            config.source,
            candidate.folderPath,
            workingDirectory
          )
        );
      }
    }
  }

  for (const [
    levelIndex,
    { level, settings, folderPath },
  ] of validLevels.entries()) {
    for (const [name, config] of Object.entries(
      settings.general?.extraKnownMarketplaces ?? {}
    )) {
      if (getMarketplaceMapEntry(configured, name)) continue;
      const declaredSource = resolveConfiguredMarketplaceSource(
        config.source,
        folderPath,
        workingDirectory
      );
      const strictEntries =
        levelIndex >= strictLevelIndex
          ? getMarketplaceMapEntry(strictSourcesByName, name)?.[1]
          : undefined;
      // Any same-name entry that admits the declared source keeps the declared
      // spelling and ref, which is what an add of that source registers.
      const admittingEntry = strictEntries?.find((entry) =>
        isMarketplaceSourceAllowedBy(entry.source, declaredSource)
      );
      const strictOverride = admittingEntry ? undefined : strictEntries?.[0];
      const strictEntry = admittingEntry ?? strictOverride;
      const source = strictOverride?.source ?? declaredSource;
      const hasStableSource =
        strictEntry?.hasStableSource ??
        isStableLocalMarketplaceSource(config.source);
      if (
        allowedSources &&
        !allowedSources.some((allowed) =>
          isMarketplaceSourceAllowedBy(allowed, source)
        )
      ) {
        continue;
      }
      configured.set(name, {
        source,
        scope: level,
        hasStableSource,
      });
      const existingSource = getMarketplaceMapEntry(sources, name);
      const existingRank = existingSource
        ? PLUGIN_SCOPE_PRECEDENCE.indexOf(existingSource[1].scope)
        : -1;
      const candidateRank = PLUGIN_SCOPE_PRECEDENCE.indexOf(level);
      if (admittingEntry && existingSource) {
        // The admitted spelling is what registers, so provenance checks it,
        // while the strict entry keeps its scope and stability.
        sources.set(existingSource[0], { ...existingSource[1], source });
      } else if (
        !existingSource ||
        (candidateRank !== -1 &&
          (existingRank === -1 || candidateRank < existingRank))
      ) {
        sources.set(existingSource?.[0] ?? name, {
          source,
          scope: level,
          hasStableSource,
        });
      }
    }
  }

  // An authored allowlist whose entries are all unmatchable is not enforced
  // against already-installed plugins, while install-time policy stays denied
  // by the empty allowlist `getStrictMarketplaces` resolves to.
  const declaredStrictSources =
    strictLevel?.settings.general?.strictKnownMarketplaces?.length ?? 0;
  const strictPolicyUnresolvable =
    declaredStrictSources > 0 && allowedSources?.length === 0;

  return {
    marketplaces: configured,
    sources,
    strictPolicyEnabled: strictLevel !== undefined && !strictPolicyUnresolvable,
    strictPolicyUnresolvable,
    allowedSources,
  };
}

type RevocationReason =
  | 'unparseable-plugin-id'
  | 'marketplace-not-configured'
  | 'marketplace-not-org-configured'
  | 'marketplace-registration-untrusted'
  | 'marketplace-source-changed'
  | 'plugin-source-not-allowed'
  | 'plugin-source-unverified';

type ExternalSourceDenial = Extract<
  RevocationReason,
  'plugin-source-not-allowed' | 'plugin-source-unverified'
>;
// Rendered next to the plugin in the plugins UI, so each one has to say what to
// do about it without naming internals.
const REVOCATION_MESSAGES: Record<RevocationReason, string> = {
  'unparseable-plugin-id':
    'Blocked: this entry is not a valid marketplace plugin ID, so its origin cannot be checked. Reinstall it from a configured marketplace.',
  'marketplace-not-configured':
    'Blocked: its marketplace is not in the marketplaces allowed here. Ask an administrator to allow the marketplace, or install the plugin from one that is.',
  'marketplace-not-org-configured':
    'Blocked: plugins enabled for the whole organization have to come from a marketplace the organization configures.',
  'marketplace-registration-untrusted':
    'Blocked: the marketplace registered on this machine does not match the one configured for it. Re-add the marketplace to repair the registration.',
  'marketplace-source-changed':
    'Blocked: the marketplace it was installed from now points somewhere else. Reinstall the plugin to pick up the new source.',
  'plugin-source-not-allowed':
    "Blocked: your organization doesn't allow the repository this plugin installs from. Ask an administrator to allow it.",
  'plugin-source-unverified':
    'Blocked: its marketplace no longer lists this plugin, or its catalog could not be read, so where it installs from cannot be checked. Update the marketplace or reinstall the plugin.',
};
/**
 * A registered marketplace's manifest plugins by name, first entry winning, or
 * null when the marketplace or its manifest is missing.
 */
export async function indexMarketplaceManifest(
  service: MarketplaceService,
  registration: MarketplaceRegistration | null | undefined
): Promise<MarketplaceManifestIndex | null> {
  const manifest =
    registration && (await service.getMarketplaceManifest(registration.name));
  if (!registration || !manifest) return null;
  const plugins = new Map<string, MarketplacePluginEntry>();
  for (const plugin of manifest.plugins) {
    if (!plugins.has(plugin.name)) plugins.set(plugin.name, plugin);
  }
  return { marketplace: registration.entry, plugins };
}

/**
 * Install's external-source check against the marketplace's current entry
 * for the plugin, or the reason it fails. Without a readable manifest that
 * still lists the plugin there is no source to check, and strict policy
 * reads an input it cannot verify as a denial rather than a pass.
 */
async function checkManifestSource(
  allowlist: readonly MarketplaceSource[],
  index: MarketplaceManifestIndex | null,
  pluginId: string
): Promise<ExternalSourceDenial | null> {
  const pluginName = parsePluginId(pluginId)?.pluginName;
  const info = pluginName ? index?.plugins.get(pluginName) : undefined;
  if (!index || !info) return 'plugin-source-unverified';
  if (typeof info.source === 'string') return null;
  const known = KnownMarketplacePluginSourceSchema.safeParse(info.source);
  if (!known.success) return 'plugin-source-not-allowed';
  const external = await getExternalPluginSource(known.data, index.marketplace);
  return external === null || isMarketplaceSourceAllowed(allowlist, external)
    ? null
    : 'plugin-source-not-allowed';
}

/**
 * The installed entries whose artifact source install's external-source check
 * still admits, so removing that source from the allowlist revokes cached
 * copies too. An entry records the source it was cloned from; older entries
 * fall back to the manifest check. `denial` names why nothing was admitted.
 */
async function filterAllowedExternalSources(
  allowlist: readonly MarketplaceSource[],
  readManifestIndex: () => Promise<MarketplaceManifestIndex | null>,
  pluginId: string,
  entries: readonly InstalledPluginEntry[]
): Promise<{
  entries: InstalledPluginEntry[];
  denial: ExternalSourceDenial | null;
}> {
  const manifestDenial = entries.some(
    ({ externalSource }) => externalSource === undefined
  )
    ? await checkManifestSource(allowlist, await readManifestIndex(), pluginId)
    : null;
  const admitted = entries.filter(({ externalSource }) =>
    externalSource === undefined
      ? manifestDenial === null
      : externalSource === null ||
        isMarketplaceSourceAllowed(allowlist, externalSource)
  );
  return {
    entries: admitted,
    denial:
      admitted.length > 0
        ? null
        : (manifestDenial ?? 'plugin-source-not-allowed'),
  };
}

function filterInstalledPlugins(
  installed: InstalledPluginsRegistry,
  enabledPluginIds: ReadonlySet<string>
): InstalledPluginsRegistry {
  if (enabledPluginIds.size === 0) {
    return { ...installed, plugins: {} };
  }

  const plugins: InstalledPluginsRegistry['plugins'] = {};
  for (const [pluginId, entries] of Object.entries(installed.plugins)) {
    if (enabledPluginIds.has(pluginId)) {
      plugins[pluginId] = entries;
    }
  }

  return { ...installed, plugins };
}

/**
 * Single owner of the flag reads behind plugin policy, so the settings
 * manager can snapshot exactly what a resolution consumed and re-resolve
 * when a later flag commit changes any of it.
 *
 * `strictEnforcement` ignores `FACTORY_FEATURE_FLAGS_OVERRIDES`: the kill
 * switch guards an org/project policy boundary, so a local env pin must not
 * disable it. With no pin the read uses the normal tier chain; with a pin it
 * falls to the disk snapshot (which never stores pins), so a Statsig
 * kill-switch flip reaches pinned machines one fetch late instead of never.
 */
export function readPluginPolicyFlags(): PluginPolicyFlags {
  return {
    provenanceEnforcement: getFlag(
      FactoryFeatureFlags.MarketplaceProvenanceEnforcement
    ),
    strictEnforcement: getFlag(
      FactoryFeatureFlags.StrictEnabledPluginsEnforcement,
      { ignoreEnvOverrides: true }
    ),
  };
}

export class PluginSettingsLoader {
  private paths: SettingsPaths;

  constructor(paths: SettingsPaths = new SettingsPaths()) {
    this.paths = paths;
  }

  async loadLocalMetadata(): Promise<PluginSettingsLocalMetadata> {
    const registry = this.getUserPluginRegistry();
    const [installedPlugins, registeredMarketplaces] = await Promise.all([
      registry.loadInstalledPlugins(),
      registry.listMarketplaces(),
    ]);
    return { installedPlugins, registeredMarketplaces };
  }

  async load({
    scope,
    enabledPluginIds,
    localMetadata,
    configuredMarketplaces,
    strictPolicyEnabled,
    strictPolicyUnresolvable,
    allowedSources,
  }: PluginSettingsLoadOptions): Promise<PluginSettingsLoadResult> {
    const registry = this.getUserPluginRegistry();
    const installed =
      localMetadata?.installedPlugins ??
      (await registry.loadInstalledPlugins());
    const filtered = filterInstalledPlugins(installed, enabledPluginIds);
    const revocationWarnings: PluginLoadWarning[] = [];

    // An unresolvable allowlist authorizes nothing, so every scope -- Org
    // included, which revokes without waiting for strict policy -- would read a
    // working plugin as unconfigured. That is a defect in the authored policy
    // rather than evidence about the plugin, so installed plugins keep loading
    // until the org publishes an allowlist that resolves. Installs stay denied
    // meanwhile: `getStrictMarketplaces` resolves to the same empty allowlist.
    if (
      configuredMarketplaces &&
      !strictPolicyUnresolvable &&
      readPluginPolicyFlags().provenanceEnforcement
    ) {
      const registered =
        localMetadata?.registeredMarketplaces ??
        (await registry.listMarketplaces());

      // A revoked plugin stays listed as installed and still reads as enabled,
      // so surface the reason next to it in the plugins UI instead of leaving
      // the user with a plugin that silently does nothing.
      const revoke = (pluginId: string, reason: RevocationReason): void => {
        delete filtered.plugins[pluginId];
        revocationWarnings.push({
          pluginId,
          component: 'plugin',
          error: REVOCATION_MESSAGES[reason],
        });
        // Only static classifications here: plugin IDs and marketplace names
        // are user-generated content and must stay out of telemetry.
        Metrics.addToCounter(Metric.PLUGIN_OPERATION_COUNT, 1, {
          operation: 'revoke',
          status: 'success',
          settingsScope: scope,
          reason,
        });
        // Revocation is re-evaluated on every settings load, which a busy
        // daemon does every few seconds, so the log line is emitted once per
        // process per (scope, reason, plugin). The UI warning and metric above
        // still fire on every load.
        logWarnOnce(
          `plugin-revocation:${scope}\0${reason}\0${pluginId}`,
          'Revoked enabled plugin failing marketplace provenance',
          { reason, state: scope }
        );
      };

      const service = new MarketplaceService(registry, undefined);
      // Older entries without a recorded source each fall back to their
      // marketplace manifest, so it is read once per marketplace per load,
      // keyed by the registration's own name so plugin IDs that spell the
      // marketplace differently share the read.
      const manifestIndexes = new Map<
        string,
        Promise<MarketplaceManifestIndex | null>
      >();
      const readManifestIndex = (marketplaceName: string) => {
        const registration = registered.find(({ name }) =>
          areMarketplaceNamesEquivalent(name, marketplaceName)
        );
        const key = registration?.name ?? marketplaceName;
        let index = manifestIndexes.get(key);
        if (!index) {
          index = indexMarketplaceManifest(service, registration);
          manifestIndexes.set(key, index);
        }
        return index;
      };

      for (const [pluginId, installedEntries] of Object.entries(
        filtered.plugins
      )) {
        const marketplaceName = parsePluginId(pluginId)?.marketplace;
        if (!marketplaceName) {
          // A malformed key carries no provenance to verify, so strict/org
          // loading must fail closed rather than load it unchecked.
          if (scope === SettingsLevel.Org || strictPolicyEnabled) {
            revoke(pluginId, 'unparseable-plugin-id');
          }
          continue;
        }

        const configured = getConfiguredMarketplaceByName(
          configuredMarketplaces,
          marketplaceName
        );
        if (!configured) {
          if (scope === SettingsLevel.Org || strictPolicyEnabled) {
            revoke(pluginId, 'marketplace-not-configured');
          }
          continue;
        }
        if (scope === SettingsLevel.Org && configured.scope !== scope) {
          revoke(pluginId, 'marketplace-not-org-configured');
          continue;
        }
        const { source: expected } = configured;

        if (!isMarketplaceLocationPinned(configured, strictPolicyEnabled)) {
          continue;
        }

        if (
          !hasTrustedMarketplaceRegistration(registered, {
            name: marketplaceName,
            source: expected,
            scope,
          })
        ) {
          // Where the configured list is advisory, a registration that predates
          // canonical source identities is not evidence of tampering, so it
          // keeps loading instead of being revoked.
          if (scope === SettingsLevel.Org || strictPolicyEnabled) {
            revoke(pluginId, 'marketplace-registration-untrusted');
          }
          continue;
        }

        const expectedSourceHash = getMarketplaceSourceIdentityHash(expected);
        const entries = installedEntries.filter((entry) =>
          isInstalledPluginProvenanceTrusted({
            entry,
            expectedSourceHash,
            scope,
            strictPolicyEnabled,
          })
        );
        if (entries.length === 0) {
          revoke(pluginId, 'marketplace-source-changed');
          continue;
        }
        const allowed = strictPolicyEnabled
          ? await filterAllowedExternalSources(
              allowedSources ?? [],
              () => readManifestIndex(marketplaceName),
              pluginId,
              entries
            )
          : { entries, denial: null };
        if (allowed.denial) {
          revoke(pluginId, allowed.denial);
          continue;
        }
        filtered.plugins[pluginId] = allowed.entries;
      }
    }

    const loader = new PluginLoader(registry);
    const result = await loader.loadAllInstalledPlugins(filtered, scope);

    return {
      settings: result.settings,
      warnings: [...revocationWarnings, ...result.warnings],
    };
  }

  private getUserPluginRegistry(): PluginRegistry {
    const { userPath } = this.paths.getPathsSync();
    return new PluginRegistry(SettingsLevel.User, userPath);
  }
}

export function getEnabledPluginIds(settings: Settings): Set<string> {
  const enabledPlugins = settings.general?.enabledPlugins;
  if (!enabledPlugins) return new Set();

  return new Set(
    Object.entries(enabledPlugins)
      .filter(([, enabled]) => enabled)
      .map(([pluginId]) => pluginId)
  );
}

/**
 * The full per-plugin enablement map authored at one settings level, keeping
 * explicit `false` entries. Use `getEnabledPluginIds` when only truthy IDs
 * matter.
 */
function getExplicitPluginEnablement(settings: Settings): Map<string, boolean> {
  return new Map(Object.entries(settings.general?.enabledPlugins ?? {}));
}

/**
 * The `StrictEnabledPluginsEnforcement` kill switch. Callers that only need
 * to know whether enforcement can apply at all (for example, to skip a
 * settings-hierarchy fetch) consult this instead of re-reading the flag, so
 * the switch keeps a single name and `resolveStrictPluginPolicyLevel` stays
 * the one place that combines it with authored policy.
 */
export function isStrictPluginEnforcementEnabled(): boolean {
  return readPluginPolicyFlags().strictEnforcement;
}

/**
 * The strict plugin policy level, or undefined when no policy is in force.
 * The highest installable level (org > project > user) whose settings define
 * `strictEnabledPlugins` decides the policy; levels below it cannot re-enable
 * it, so an org `false` vetoes a project `true`. When the decided value is
 * `true`, the deciding level is returned and the `enabledPlugins` maps at and
 * above it become the complete enablement universe.
 *
 * Rows participate only when they pass `filterCanonicalSettingsLevels`, so
 * plugin-contributed rows cannot author policy.
 *
 * A user-level policy is inert by construction: the only scopes below it are
 * non-installable ones whose enablement entries never load plugins. It still
 * resolves, so the fingerprint and status surfaces see it, but it denies
 * nothing.
 *
 * The `StrictEnabledPluginsEnforcement` kill switch is checked here, at the
 * single computation chokepoint: with the gate off no policy level resolves
 * and every enforcement site reverts to additive semantics.
 */
export function resolveStrictPluginPolicyLevel(
  levels: readonly MarketplaceSettingsLevel[]
): SettingsLevel | undefined {
  if (!isStrictPluginEnforcementEnabled()) {
    return undefined;
  }

  const flagsByLevel = new Map<SettingsLevel, boolean>();
  for (const { level, settings } of filterCanonicalSettingsLevels(levels)) {
    const strict = settings.general?.strictEnabledPlugins;
    // The first row seen for a level wins, mirroring the per-level
    // first-row-wins rule used for `enabledPlugins`.
    if (strict !== undefined && !flagsByLevel.has(level)) {
      flagsByLevel.set(level, strict);
    }
  }

  for (const scope of PLUGIN_SCOPE_PRECEDENCE) {
    const value = flagsByLevel.get(scope);
    if (value !== undefined) {
      return value ? scope : undefined;
    }
  }
  return undefined;
}

/**
 * Builds `PluginEnablement` from hierarchy rows: explicit per-plugin
 * enablement at each installable scope, plus the strict policy level resolved
 * from the same rows, so the two fields cannot drift apart. Only org, project,
 * and user rows contribute enablement: other levels (runtime overlay, folder,
 * dynamic config) are not valid registry scopes, and auto-installing for them
 * would persist an entry that fails schema validation and wipes the registry
 * on the next read. The first row seen for a key within a level wins,
 * mirroring mergeGeneral's hierarchy-order merge.
 */
export function buildPluginEnablement(
  levels: readonly MarketplaceSettingsLevel[]
): PluginEnablement {
  const byScope = new Map<SettingsLevel, Map<string, boolean>>();

  for (const { level, settings } of levels) {
    if (
      level !== SettingsLevel.Org &&
      level !== SettingsLevel.User &&
      level !== SettingsLevel.Project
    ) {
      continue;
    }

    const enablement = getExplicitPluginEnablement(settings);
    if (enablement.size === 0) continue;

    const existing = byScope.get(level) ?? new Map<string, boolean>();
    for (const [pluginId, enabled] of enablement) {
      if (!existing.has(pluginId)) {
        existing.set(pluginId, enabled);
      }
    }
    byScope.set(level, existing);
  }

  return {
    byScope,
    strictPolicyLevel: resolveStrictPluginPolicyLevel(levels),
  };
}

/**
 * Whether `scope` falls outside the strict policy's enablement universe.
 * Scopes outside `PLUGIN_SCOPE_PRECEDENCE` (runtime overlay, folder, dynamic
 * config) are always below policy: they are not installable and their
 * enablement entries never load plugins.
 */
export function isScopeBelowPluginPolicy(
  scope: SettingsLevel,
  strictPolicyLevel: SettingsLevel
): boolean {
  const policyRank = PLUGIN_SCOPE_PRECEDENCE_RANK.get(strictPolicyLevel);
  if (policyRank === undefined) return false;
  const scopeRank =
    PLUGIN_SCOPE_PRECEDENCE_RANK.get(scope) ?? Number.MAX_SAFE_INTEGER;
  return scopeRank > policyRank;
}

/**
 * Resolves each plugin's highest-precedence explicit enablement value.
 * Explicit `false` values remain decisions so they can block lower scopes.
 * Under a strict policy (`strictPolicyLevel` defined), entries authored
 * `true` below the policy level resolve to a disable attributed to the
 * policy level via `policyAttributedScope`: the plugin surfaces as
 * policy-managed rather than vanishing, and nothing is written or
 * uninstalled, so the entry reactivates when the policy lifts. An entry the
 * user already authored `false` stays a plain disable, so surfaces do not
 * credit the policy for a choice the user made. `scope` always stays the
 * entry's real authored scope, so write paths can read it directly.
 */
export function resolvePluginEnablementDecisions({
  byScope,
  strictPolicyLevel,
}: PluginEnablement): Map<string, PluginEnablementDecision> {
  const decisions = new Map<string, PluginEnablementDecision>();

  for (const scope of PLUGIN_SCOPE_PRECEDENCE) {
    const belowPolicy =
      strictPolicyLevel !== undefined &&
      isScopeBelowPluginPolicy(scope, strictPolicyLevel);
    for (const [pluginId, enabled] of byScope.get(scope) ?? []) {
      if (!decisions.has(pluginId)) {
        decisions.set(
          pluginId,
          belowPolicy && enabled
            ? {
                scope,
                enabled: false,
                policyAttributedScope: strictPolicyLevel,
              }
            : { scope, enabled }
        );
      }
    }
  }

  return decisions;
}

/**
 * Resolves which scope, if any, loads each plugin. Mirrors merged-settings
 * semantics (`mergeGeneral` merges `enabledPlugins` per key, higher level
 * wins) across the installable scopes in `PLUGIN_SCOPE_PRECEDENCE`
 * (org/project/user): the highest-precedence scope with an explicit entry
 * decides, so an explicit `false` blocks lower-scope enablements and a `true`
 * loads the plugin exactly once, at the deciding scope. Non-installable
 * levels (runtime overlay, folder, dynamic config) are excluded from the
 * input and do not participate; see `getPluginEnablementByScope`. Under a
 * strict policy, entries below the policy level resolve to disabled (see
 * `resolvePluginEnablementDecisions`), so they load at no scope.
 */
export function resolveEnabledPluginIdsByScope(
  enablement: PluginEnablement
): Map<SettingsLevel, Set<string>> {
  const enabledPluginIdsByScope = new Map<SettingsLevel, Set<string>>();
  for (const scope of PLUGIN_SCOPE_PRECEDENCE) {
    enabledPluginIdsByScope.set(scope, new Set());
  }

  for (const [pluginId, { scope, enabled }] of resolvePluginEnablementDecisions(
    enablement
  )) {
    if (enabled) {
      enabledPluginIdsByScope.get(scope)?.add(pluginId);
    }
  }

  return enabledPluginIdsByScope;
}

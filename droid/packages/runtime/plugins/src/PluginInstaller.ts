import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { z } from 'zod';

import {
  GitSubdirMarketplaceSource,
  InstalledNpmMetadata,
  InstalledPluginEntry,
  MarketplacePluginEntry,
  MarketplaceSource,
  MarketplaceSourceSchema,
  NpmMarketplacePluginSource,
  NpmMarketplacePluginSourceSchema,
  UrlMarketplaceSource,
} from '@factory/common/settings';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logException, logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getErrorCode } from '@factory/utils/errors';
import { canonicalJsonStringify } from '@factory/utils/json';
import { toClassifiedError, toRedactedGitError } from '@factory/utils/settings';

import { PluginComponentAccess, PluginInstallOrigin } from './enums';
import { fetchGitRevision } from './gitCloneOptions';
import { createPromptlessGit } from './gitEnv';
import {
  areMarketplaceSourcesEqual,
  getMarketplaceSourceIdentityHash,
  MarketplaceService,
} from './MarketplaceService';
import { installNpmPluginSource } from './npmPluginInstaller';
import { pluginAccessAfterInstall, withPluginAccess } from './pluginAccess';
import { copyToCache } from './pluginCopy';
import { formatPluginId, parsePluginId } from './pluginId';
import { PluginRegistry } from './PluginRegistry';
import {
  OnPluginEnabledCallback,
  PluginInstallResult,
  type PluginOperationOptions,
  type PluginArtifact,
  type PluginMaterialization,
} from './types';
import { resolveRealPath } from '../../shell/src';
import {
  arePathsEqual,
  isPathDescendant,
  isPathEqualOrDescendant,
} from '../../shell/src/path-comparison';

type ExternalGitMarketplaceSource =
  | UrlMarketplaceSource
  | GitSubdirMarketplaceSource;

function isExternalGitSource(
  source: unknown
): source is ExternalGitMarketplaceSource {
  if (typeof source !== 'object' || source == null) return false;
  const s = source as { source?: string };
  return s.source === 'url' || s.source === 'git-subdir';
}

function isNpmPluginSource(
  source: unknown
): source is NpmMarketplacePluginSource {
  if (typeof source !== 'object' || source == null) return false;
  return (source as { source?: string }).source === 'npm';
}

/**
 * Plugin sources that require fetching from outside the marketplace working
 * copy and therefore can't be resolved via a marketplace-relative path.
 */
function isExternalSource(source: unknown): boolean {
  return isExternalGitSource(source) || isNpmPluginSource(source);
}

async function directoryExists(dirPath: string): Promise<boolean> {
  try {
    const stats = await fs.promises.stat(dirPath);
    return stats.isDirectory();
  } catch (error) {
    logWarn('Failed to check plugin directory existence', {
      errorName: error instanceof Error ? error.name : 'Unknown error',
    });
    return false;
  }
}

async function resolveContainedDirectory(
  rootPath: string,
  relativePath: string
): Promise<string | null> {
  const resolvedRoot = path.resolve(rootPath);
  const resolvedPath = path.resolve(rootPath, relativePath);
  if (!isPathEqualOrDescendant(resolvedPath, resolvedRoot)) {
    return null;
  }

  try {
    let currentPath = resolvedRoot;
    for (const segment of path
      .relative(resolvedRoot, resolvedPath)
      .split(path.sep)) {
      if (segment === '') continue;
      currentPath = path.join(currentPath, segment);
      if ((await fs.promises.lstat(currentPath)).isSymbolicLink()) {
        return null;
      }
    }
    return (await fs.promises.stat(resolvedPath)).isDirectory()
      ? resolvedPath
      : null;
  } catch (error) {
    logWarn('Failed to resolve contained plugin directory', {
      errorName: error instanceof Error ? error.name : 'Unknown error',
    });
    return null;
  }
}

async function resolvePluginSourcePath(
  marketplaceLocation: string,
  pluginInfo: MarketplacePluginEntry
): Promise<string | null> {
  if (typeof pluginInfo.source === 'string') {
    // Reject absolute paths to prevent escaping marketplace directory
    if (path.isAbsolute(pluginInfo.source)) {
      logWarn('Absolute plugin source paths are not allowed');
      return null;
    }

    const base = path.resolve(marketplaceLocation);
    const resolved = path.resolve(marketplaceLocation, pluginInfo.source);

    // Ensure resolved path stays within marketplace directory
    if (!isPathEqualOrDescendant(resolved, base)) {
      logWarn('Plugin source path escapes marketplace directory');
      return null;
    }

    try {
      const [baseRealPath, resolvedRealPath] = await Promise.all([
        resolveRealPath(base),
        resolveRealPath(resolved),
      ]);
      if (!isPathEqualOrDescendant(resolvedRealPath, baseRealPath)) {
        logWarn('Plugin source symlink escapes marketplace directory');
        return null;
      }
      return resolved;
    } catch (error) {
      logWarn('Failed to resolve plugin source path', {
        errorName: error instanceof Error ? error.name : 'Unknown error',
      });
      return null;
    }
  }

  // Handle object-based sources
  if (pluginInfo.source != null && typeof pluginInfo.source === 'object') {
    // External sources (url, git-subdir, npm) require cloning/fetching;
    // they're handled by cloneExternalPluginSource / installNpmPluginSource.
    if (isExternalSource(pluginInfo.source)) {
      return null;
    }

    // Known local source types (github, local) use the marketplace root.
    // Unknown source types return null -- they can't be resolved locally.
    if (MarketplaceSourceSchema.safeParse(pluginInfo.source).success) {
      return marketplaceLocation;
    }

    return null;
  }

  logWarn('External plugin sources not supported');
  return null;
}

function sanitizePathComponent(name: string): string {
  const readable =
    name.replace(/[/\\]/g, '-').replace(/\.\./g, '').replace(/^\.+/, '') ||
    'item';
  const identity = createHash('sha256').update(name).digest('hex').slice(0, 12);
  return `${readable}-${identity}`;
}

/** Share the canonical per-plugin namespace across marketplace and pinned installs. */
function getPluginCacheDirectory({
  registry,
  marketplace,
  pluginName,
}: {
  registry: PluginRegistry;
  marketplace: string;
  pluginName: string;
}): string {
  return path.join(
    registry.getPluginsCachePath(),
    sanitizePathComponent(marketplace),
    sanitizePathComponent(pluginName)
  );
}

export async function getPluginVersion(
  marketplacePath: string,
  {
    format = 'short',
    signal,
  }: { format?: 'short' | 'full'; signal?: AbortSignal } = {}
): Promise<string | null> {
  try {
    signal?.throwIfAborted();
    const { default: simpleGit } = await import('simple-git');
    const git = signal
      ? await createPromptlessGit({ baseDir: marketplacePath, signal })
      : simpleGit(marketplacePath);
    const result = await git.revparse(['HEAD']);
    return format === 'full' ? result.trim() : result.trim().substring(0, 12);
  } catch (err) {
    signal?.throwIfAborted();
    logWarn('Failed to get plugin version from git', { cause: err });
    return null;
  }
}

type PluginInstallOptions = PluginOperationOptions & {
  /**
   * The registered source the caller admitted. Checked under the marketplace
   * lock, since a concurrent move can change the registration before then.
   */
  expectedSource?: MarketplaceSource;
  updateEnabledPlugins?: boolean;
  componentAccess?: PluginComponentAccess;
};

type PluginUpdateOptions = {
  /** Repoint every scope so stale sibling provenance cannot force repeated refreshes. */
  shouldRepointSiblingScopes?: boolean;
  /** Refresh the marketplace only under the automatic update policy. */
  automatic?: boolean;
};

type LockedPluginInstallOptions = PluginInstallOptions & {
  mode: 'new-install' | 'replace-in-place';
};

const PLUGIN_CACHE_STAGING_PREFIX = '.plugin-staging-';
const PLUGIN_CACHE_PUBLICATION_MARKER = 'publication.json';

const PluginCachePublicationMarkerSchema = z.object({
  cachePath: z.string(),
});

type PluginCachePublicationMarker = z.infer<
  typeof PluginCachePublicationMarkerSchema
>;

type PluginCachePublicationMarkerReadResult =
  | { status: 'valid'; marker: PluginCachePublicationMarker }
  | { status: 'invalid' }
  | { status: 'missing' }
  | { status: 'unreadable' };

async function pathExists(candidatePath: string): Promise<boolean> {
  try {
    await fs.promises.lstat(candidatePath);
    return true;
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return false;
    throw error;
  }
}

async function directoryExistsWithoutLogging(
  candidatePath: string
): Promise<boolean> {
  try {
    return (await fs.promises.lstat(candidatePath)).isDirectory();
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return false;
    throw error;
  }
}

async function readPluginCachePublicationMarker(
  stagingRoot: string
): Promise<PluginCachePublicationMarkerReadResult> {
  let contents: string;
  try {
    contents = await fs.promises.readFile(
      path.join(stagingRoot, PLUGIN_CACHE_PUBLICATION_MARKER),
      'utf-8'
    );
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      return { status: 'missing' };
    }
    logWarn('Failed to read plugin cache publication marker', {
      errorName: error instanceof Error ? error.name : 'Unknown error',
    });
    return { status: 'unreadable' };
  }

  let markerInput: unknown;
  try {
    markerInput = JSON.parse(contents);
  } catch (error) {
    void error;
    logWarn('Malformed plugin cache publication marker');
    return { status: 'invalid' };
  }

  const parsed = PluginCachePublicationMarkerSchema.safeParse(markerInput);
  if (!parsed.success) {
    logWarn('Invalid plugin cache publication marker');
    return { status: 'invalid' };
  }
  return { status: 'valid', marker: parsed.data };
}

async function recoverInterruptedCachePublication(
  cachePath: string
): Promise<void> {
  const resolvedCachePath = path.resolve(cachePath);
  const cacheParent = path.dirname(resolvedCachePath);
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(cacheParent, {
      withFileTypes: true,
    });
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return;
    throw error;
  }

  for (const entry of entries) {
    if (
      !entry.isDirectory() ||
      !entry.name.startsWith(PLUGIN_CACHE_STAGING_PREFIX)
    ) {
      continue;
    }

    const stagingRoot = path.join(cacheParent, entry.name);
    const markerResult = await readPluginCachePublicationMarker(stagingRoot);
    if (markerResult.status === 'missing') {
      await fs.promises.rm(stagingRoot, { recursive: true, force: true });
      continue;
    }
    if (markerResult.status === 'invalid') {
      if (await pathExists(resolvedCachePath)) {
        await fs.promises.rm(stagingRoot, { recursive: true, force: true });
      }
      continue;
    }
    if (markerResult.status === 'unreadable') {
      continue;
    }
    if (path.resolve(markerResult.marker.cachePath) !== resolvedCachePath) {
      continue;
    }

    if (!(await pathExists(resolvedCachePath))) {
      const backupPath = path.join(stagingRoot, 'previous');
      const publishPath = path.join(stagingRoot, 'publish');
      const survivingPath = (await directoryExistsWithoutLogging(backupPath))
        ? backupPath
        : (await directoryExistsWithoutLogging(publishPath))
          ? publishPath
          : null;
      if (survivingPath) {
        await fs.promises.rename(survivingPath, resolvedCachePath);
        logWarn('Restored plugin cache after an interrupted publication', {
          outcome: survivingPath === backupPath ? 'backup' : 'staged',
        });
      }
    }

    if (await pathExists(resolvedCachePath)) {
      await fs.promises.rm(stagingRoot, { recursive: true, force: true });
    }
  }
}

async function replaceCacheFromSource(
  sourcePath: string,
  cachePath: string,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();
  const cacheParent = path.dirname(cachePath);
  await fs.promises.mkdir(cacheParent, { recursive: true });
  await recoverInterruptedCachePublication(cachePath);
  const stagingRoot = await fs.promises.mkdtemp(
    path.join(cacheParent, PLUGIN_CACHE_STAGING_PREFIX)
  );
  const publishPath = path.join(stagingRoot, 'publish');
  const backupPath = path.join(stagingRoot, 'previous');
  let preserveBackup = false;

  try {
    await copyToCache(sourcePath, publishPath, signal);
    await fs.promises.writeFile(
      path.join(stagingRoot, PLUGIN_CACHE_PUBLICATION_MARKER),
      JSON.stringify({
        cachePath: path.resolve(cachePath),
      } satisfies PluginCachePublicationMarker)
    );

    signal?.throwIfAborted();
    const hadPreviousCache = await fs.promises
      .rename(cachePath, backupPath)
      .then(
        () => true,
        (error: unknown) => {
          if (getErrorCode(error) === 'ENOENT') return false;
          throw error;
        }
      );

    try {
      await fs.promises.rename(publishPath, cachePath);
    } catch (publishError) {
      if (hadPreviousCache) {
        try {
          await fs.promises.rename(backupPath, cachePath);
        } catch (restoreError) {
          preserveBackup = true;
          logWarn('Failed to restore plugin cache after a failed publish', {
            errorName:
              restoreError instanceof Error
                ? restoreError.name
                : 'Unknown error',
          });
        }
      }
      throw publishError;
    }
  } finally {
    if (!preserveBackup) {
      await fs.promises
        .rm(stagingRoot, { recursive: true, force: true })
        .catch((cleanupError) => {
          logWarn('Failed to remove plugin cache staging directory', {
            errorName:
              cleanupError instanceof Error
                ? cleanupError.name
                : 'Unknown error',
          });
        });
    }
  }
}

type ExternalPluginCloneOptions = {
  source: ExternalGitMarketplaceSource;
  destPath: string;
  stagingRootPath: string;
  signal?: AbortSignal;
};

async function cloneExternalPluginSource({
  source,
  destPath,
  stagingRootPath,
  signal,
}: ExternalPluginCloneOptions): Promise<{
  success: boolean;
  error?: string;
}> {
  const { url } = source;
  let stagingPath: string | null = null;

  try {
    signal?.throwIfAborted();
    await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
    stagingPath = await fs.promises.mkdtemp(
      path.join(stagingRootPath, '.plugin-staging-')
    );
    const cloneDir = path.join(stagingPath, '_clone');

    logInfo('Cloning external plugin source', { type: source.source });
    // `url`/`git-subdir` sources encode their own transport (no HTTPS<->SSH
    // switch), so a single attempt is correct here; there is no meaningful
    // fallback URL to retry, unlike `github` marketplace sources.
    const { git, revision } = await fetchGitRevision({
      url,
      directory: cloneDir,
      ref: source.ref,
      sha: source.sha,
      signal,
    });
    await git.reset(['--hard', revision]);

    // If the source specifies a subdirectory path, navigate into it
    let pluginRoot = cloneDir;
    if (source.source === 'git-subdir') {
      const resolvedPluginRoot = await resolveContainedDirectory(
        cloneDir,
        source.path
      );
      if (!resolvedPluginRoot) {
        return {
          success: false,
          error: 'The plugin subdirectory was not found in the cloned repo.',
        };
      }
      pluginRoot = resolvedPluginRoot;
    }

    await replaceCacheFromSource(pluginRoot, destPath, signal);

    return { success: true };
  } catch (err) {
    signal?.throwIfAborted();
    logException(
      toRedactedGitError(err),
      'Failed to clone external plugin source',
      {
        type: source.source,
      }
    );
    return {
      success: false,
      error: 'Could not download plugin. Please check the source.',
    };
  } finally {
    if (stagingPath) {
      try {
        await fs.promises.rm(stagingPath, { recursive: true, force: true });
      } catch (cleanupError) {
        logWarn('Failed to remove plugin staging directory', {
          errorName:
            cleanupError instanceof Error ? cleanupError.name : 'Unknown error',
          type: source.source,
        });
      }
    }
  }
}

function pluginArtifact(
  data: Omit<PluginArtifact, 'installedAt' | 'lastUpdated'>
): PluginArtifact {
  const now = new Date().toISOString();
  return { ...data, installedAt: now, lastUpdated: now };
}

async function createArtifactDirectorySegment(
  directory: string
): Promise<void> {
  try {
    await fs.promises.mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if (getErrorCode(error) === 'EEXIST') return;
    throw error;
  }
}

async function createArtifactDirectory(
  directory: string,
  signal?: AbortSignal
): Promise<void> {
  if (!path.isAbsolute(directory))
    throw new MetaError('Plugin cache requires an absolute directory');
  const root = path.parse(directory).root;
  let current = root;
  for (const segment of path
    .relative(root, path.resolve(directory))
    .split(path.sep)
    .filter(Boolean)) {
    signal?.throwIfAborted();
    current = path.join(current, segment);
    await createArtifactDirectorySegment(current);
    const stat = await fs.promises.lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new MetaError('Plugin cache requires regular directories');
  }
}

export class PluginInstaller {
  /** Acquire immutable bytes in isolated cache storage. The caller owns policy and publication to its active registry. */
  static async materialize(
    options: PluginMaterialization
  ): Promise<PluginArtifact> {
    const { source, directory, scope, configuredSource } = options;
    const id = parsePluginId(options.pluginId);
    if (
      !id ||
      source.source === 'local' ||
      (source.source === 'npm'
        ? source.version !== options.version ||
          !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(
            options.version
          )
        : !source.sha ||
          !/^(?:[a-f0-9]{12}|[a-f0-9]{40})$/i.test(options.version) ||
          !source.sha.toLowerCase().startsWith(options.version.toLowerCase()))
    )
      throw new MetaError(
        'An immutable plugin identity and source are required'
      );
    const version =
      source.source === 'npm'
        ? options.version
        : options.version.slice(0, 12).toLowerCase();
    await createArtifactDirectory(directory, options.signal);
    const registry = new PluginRegistry(SettingsLevel.User, directory);
    const marketplaceSourceHash =
      source.source === 'npm'
        ? undefined
        : getMarketplaceSourceIdentityHash(configuredSource ?? source);
    const existing = await registry.getInstalledPlugin(options.pluginId, scope);
    if (existing?.version === version) {
      const real = await resolveRealPath(existing.installPath);
      if (!isPathDescendant(real, directory))
        throw new MetaError('Pinned plugin cache does not match its reference');
      if (
        source.source !== 'npm' &&
        configuredSource &&
        marketplaceSourceHash !== undefined &&
        existing.marketplaceSourceHash !== marketplaceSourceHash &&
        existing.marketplaceSourceHash !==
          getMarketplaceSourceIdentityHash(source)
      )
        throw new MetaError(
          'Pinned plugin cache source does not match its reference'
        );
      const { scope: _scope, portableOnly: _access, ...artifact } = existing;
      return {
        ...artifact,
        ...(marketplaceSourceHash ? { marketplaceSourceHash } : {}),
      };
    }
    if (!options.allowDownload)
      throw new MetaError('Plugin is unavailable locally; Pull to install it');
    if (source.source === 'npm') {
      const result = await installNpmPluginSource(
        source,
        id.pluginName,
        getPluginCacheDirectory({
          registry,
          marketplace: id.marketplace,
          pluginName: id.pluginName,
        }),
        { signal: options.signal }
      );
      if (!result.success || result.metadata.version !== version)
        throw new MetaError('Pinned npm plugin could not be materialized');
      return pluginArtifact({
        installPath: result.installPath,
        version,
        source: id.marketplace,
        npm: result.metadata,
      });
    }
    const pinnedRoot = path.join(
      directory,
      'plugins',
      'pinned',
      createHash('sha256').update(canonicalJsonStringify(source)).digest('hex')
    );
    await createArtifactDirectory(pinnedRoot, options.signal);
    const pinnedRegistry = new PluginRegistry(SettingsLevel.User, pinnedRoot);
    const service = new MarketplaceService(pinnedRegistry, [source]);
    if (!(await pinnedRegistry.getMarketplace(id.marketplace))) {
      const added = await service.addMarketplace(
        source,
        id.marketplace,
        options
      );
      if (!added.success)
        throw new MetaError('Pinned marketplace could not be materialized');
    }
    const info = await service.getPluginInfo(id.marketplace, id.pluginName);
    if (!info)
      throw new MetaError('Pinned plugin is missing from its marketplace');
    if (typeof info.source !== 'string') {
      const external = MarketplaceSourceSchema.safeParse(info.source);
      if (
        !external.success ||
        external.data.source === 'local' ||
        !external.data.sha
      )
        throw new MetaError('Pinned plugin has an unpinned external source');
    }
    const cached = await pinnedRegistry.getInstalledPlugin(
      options.pluginId,
      scope
    );
    const installed =
      cached?.version === version
        ? { success: true, entry: cached }
        : await new PluginInstaller(pinnedRegistry, null, service).install(
            id.marketplace,
            id.pluginName,
            scope,
            {
              ...options,
              updateEnabledPlugins: false,
              componentAccess: PluginComponentAccess.Portable,
            }
          );
    if (
      !installed.success ||
      !installed.entry ||
      installed.entry.version !== version
    )
      throw new MetaError('Installed plugin does not match its pinned version');
    const {
      scope: _scope,
      portableOnly: _access,
      ...artifact
    } = installed.entry;
    return { ...artifact, marketplaceSourceHash };
  }

  private userRegistry: PluginRegistry;

  private projectRegistry: PluginRegistry | null;

  private marketplaceService: MarketplaceService;

  private onPluginEnabled?: OnPluginEnabledCallback;

  constructor(
    userRegistry: PluginRegistry,
    projectRegistry: PluginRegistry | null,
    marketplaceService: MarketplaceService,
    onPluginEnabled?: OnPluginEnabledCallback
  ) {
    this.userRegistry = userRegistry;
    this.projectRegistry = projectRegistry;
    this.marketplaceService = marketplaceService;
    this.onPluginEnabled = onPluginEnabled;
  }

  install(
    marketplaceName: string,
    pluginName: string,
    scope: SettingsLevel,
    options: PluginInstallOptions = {}
  ): Promise<PluginInstallResult> {
    return this.userRegistry.withMarketplaceMutationLock(marketplaceName, () =>
      this.installLocked(marketplaceName, pluginName, scope, {
        ...options,
        mode: 'new-install',
      })
    );
  }

  private async installLocked(
    marketplaceName: string,
    pluginName: string,
    scope: SettingsLevel,
    options: LockedPluginInstallOptions
  ): Promise<PluginInstallResult> {
    options.signal?.throwIfAborted();
    // Always use user registry for cache and installed_plugins.json
    // Project scope only affects which settings.json gets enabledPlugins
    const registry = this.userRegistry;

    // The caller's name may be any case/Unicode alias of the registration, so
    // the plugin ID and cache key are derived from the persisted key instead:
    // two alias spellings must resolve to one installation.
    const registration =
      await this.userRegistry.getMarketplaceRegistration(marketplaceName);
    if (!registration) {
      return {
        success: false,
        error: `Marketplace "${marketplaceName}" not found. Run /marketplace add first.`,
      };
    }
    const { name: registeredMarketplaceName, entry: marketplace } =
      registration;
    await this.marketplaceService.recoverInterruptedPublication(
      registeredMarketplaceName
    );
    if (!this.marketplaceService.isMarketplaceAllowed(marketplace.source)) {
      return {
        success: false,
        error: 'This marketplace is not approved by your organization.',
      };
    }
    if (
      options.expectedSource &&
      !areMarketplaceSourcesEqual(options.expectedSource, marketplace.source)
    ) {
      return {
        success: false,
        error: `Marketplace "${marketplaceName}" does not match its configured source`,
      };
    }
    const pluginId = formatPluginId(pluginName, registeredMarketplaceName);

    if (options.mode === 'new-install') {
      const existingEntry = await registry.getInstalledPlugin(pluginId);
      if (existingEntry) {
        return {
          success: false,
          error: `Plugin "${pluginId}" is already installed at ${existingEntry.scope} scope. Uninstall it first to change scope.`,
        };
      }
    }

    const pluginInfo = await this.marketplaceService.getPluginInfo(
      registeredMarketplaceName,
      pluginName
    );

    if (!pluginInfo) {
      return {
        success: false,
        error: `Plugin "${pluginName}" not found in marketplace "${registeredMarketplaceName}"`,
      };
    }

    const version =
      (await getPluginVersion(marketplace.installLocation, {
        signal: options.signal,
      })) ?? Date.now().toString(36);
    const cacheBaseDir = getPluginCacheDirectory({
      registry,
      marketplace: registeredMarketplaceName,
      pluginName,
    });
    const cachePath = path.join(cacheBaseDir, version);

    // Populated by the npm-source branch so the registry entry's installPath
    // and version reflect the resolved package, not the wrapper marketplace
    // revision. The marketplace-rev `cachePath` above is still used for
    // git/local sources where it is the right cache identity.
    let npmOverride: {
      installPath: string;
      metadata: InstalledNpmMetadata;
    } | null = null;

    const isObjectSource =
      typeof pluginInfo.source === 'object' && pluginInfo.source != null;

    const isKnownObjectSource =
      isObjectSource &&
      (MarketplaceSourceSchema.safeParse(pluginInfo.source).success ||
        NpmMarketplacePluginSourceSchema.safeParse(pluginInfo.source).success);

    if (isObjectSource && !isKnownObjectSource) {
      const sourceType = (pluginInfo.source as { source: string }).source;
      // The manifest controls both the plugin name and the source label, so
      // neither is safe to record.
      logWarn('Cannot install plugin with unsupported source type');
      return {
        success: false,
        error: `Unsupported plugin source type "${sourceType}". Try updating Droid to the latest version.`,
      };
    }

    if (isObjectSource && isNpmPluginSource(pluginInfo.source)) {
      const result = await installNpmPluginSource(
        pluginInfo.source,
        pluginName,
        cacheBaseDir,
        { signal: options.signal }
      );
      if (!result.success) {
        return {
          success: false,
          error: result.error ?? 'Could not install plugin.',
        };
      }
      npmOverride = {
        installPath: result.installPath,
        metadata: result.metadata,
      };
    } else if (isObjectSource && isExternalGitSource(pluginInfo.source)) {
      const result = await cloneExternalPluginSource({
        source: pluginInfo.source,
        destPath: cachePath,
        stagingRootPath: registry.getPluginsCachePath(),
        signal: options.signal,
      });
      if (!result.success) {
        return {
          success: false,
          error: result.error ?? 'Could not install plugin.',
        };
      }
    } else {
      const pluginSourcePath = await resolvePluginSourcePath(
        marketplace.installLocation,
        pluginInfo
      );

      if (!pluginSourcePath) {
        return {
          success: false,
          error: 'Could not locate plugin in marketplace.',
        };
      }

      try {
        const exists = await directoryExists(pluginSourcePath);
        if (!exists) {
          return {
            success: false,
            error: 'Plugin files not found in marketplace.',
          };
        }
      } catch (err) {
        logException(err, 'Failed to check plugin source');
        return {
          success: false,
          error: 'Could not access plugin files.',
        };
      }

      try {
        if (options.mode === 'replace-in-place') {
          await replaceCacheFromSource(
            pluginSourcePath,
            cachePath,
            options.signal
          );
        } else {
          await copyToCache(pluginSourcePath, cachePath, options.signal);
        }
      } catch (err) {
        options.signal?.throwIfAborted();
        logException(
          toClassifiedError(err, 'Plugin copy failed'),
          'Failed to copy plugin to cache'
        );
        return {
          success: false,
          error: 'Could not install plugin. Please try again.',
        };
      }
    }

    const entry: InstalledPluginEntry = {
      scope,
      ...pluginArtifact({
        installPath: npmOverride?.installPath ?? cachePath,
        version: npmOverride?.metadata.version ?? version,
        source: registeredMarketplaceName,
        marketplaceSourceHash: getMarketplaceSourceIdentityHash(
          marketplace.source
        ),
        ...(npmOverride ? { npm: npmOverride.metadata } : {}),
      }),
    };

    // Update enabledPlugins in the appropriate settings.json (user or project)
    // This must happen before addInstalledPlugin to avoid partial state on disk
    // if the settings update throws (e.g., no project path when cwd is ~).
    await options.authorization?.prepare();
    options.signal?.throwIfAborted();
    options.authorization?.assertCurrent();
    if (options.updateEnabledPlugins !== false) {
      await this.updateEnabledPlugins(pluginId, true, scope);
    }

    // Register in user-level installed_plugins.json with scope field
    const installedEntry = await registry.updateInstalledPlugin(
      pluginId,
      scope,
      (previous) =>
        withPluginAccess(
          entry,
          options.componentAccess === PluginComponentAccess.Portable
            ? PluginComponentAccess.Portable
            : pluginAccessAfterInstall({
                previous,
                origin: PluginInstallOrigin.Local,
                locallyEnabled: true,
              })
        ),
      options
    );

    return {
      success: true,
      pluginId,
      entry: installedEntry,
    };
  }

  async uninstall(
    pluginId: string,
    scope: SettingsLevel,
    options: PluginInstallOptions = {}
  ): Promise<boolean> {
    // Always use user registry since all caches are at user level
    const registry = this.userRegistry;

    const entry = await registry.getInstalledPlugin(pluginId, scope);
    if (!entry) {
      return false;
    }

    return await registry.withMarketplaceMutationLock(
      entry.source,
      async () => {
        const currentEntry = await registry.getInstalledPlugin(pluginId, scope);
        if (!currentEntry) {
          return false;
        }

        const safeToContinue = await this.removeCacheIfUnreferenced(
          pluginId,
          currentEntry.installPath,
          scope
        );
        if (!safeToContinue) {
          return false;
        }

        // Remove from installed_plugins.json
        const removed = await registry.removeInstalledPlugin(pluginId, scope);

        // Remove from enabledPlugins in the appropriate settings.json
        if (options.updateEnabledPlugins !== false) {
          await this.updateEnabledPlugins(pluginId, false, scope);
        }

        return removed;
      }
    );
  }

  async update(
    pluginId: string,
    scope?: SettingsLevel,
    options: PluginUpdateOptions = {}
  ): Promise<PluginInstallResult> {
    // All plugins are in user-level registry (scope is stored in the entry)
    const entry = await this.userRegistry.getInstalledPlugin(pluginId, scope);

    if (!entry) {
      return {
        success: false,
        error: `Plugin "${pluginId}" is not installed${scope ? ` in ${scope} scope` : ''}`,
      };
    }

    const parsed = parsePluginId(pluginId);
    if (!parsed) {
      return {
        success: false,
        error: `Invalid plugin ID format: ${pluginId}`,
      };
    }
    const { pluginName, marketplace: marketplaceName } = parsed;

    const [updateResult] = await this.marketplaceService.updateMarketplace(
      marketplaceName,
      { automatic: options.automatic }
    );
    if (updateResult !== undefined && !updateResult.success) {
      return {
        success: false,
        error: updateResult.error ?? 'Failed to update marketplace',
      };
    }

    return await this.userRegistry.withMarketplaceMutationLock(
      marketplaceName,
      async () => {
        const currentEntry = await this.userRegistry.getInstalledPlugin(
          pluginId,
          scope
        );
        if (!currentEntry) {
          return {
            success: false,
            error: `Plugin "${pluginId}" is not installed${scope ? ` in ${scope} scope` : ''}`,
          };
        }

        const result = await this.installLocked(
          marketplaceName,
          pluginName,
          currentEntry.scope,
          {
            updateEnabledPlugins: false,
            mode: 'replace-in-place',
          }
        );
        if (result.success && result.entry) {
          const replacement = result.entry;
          const nextPath = path.resolve(result.entry.installPath);
          const orphanCandidates = new Set<string>();
          if (!arePathsEqual(currentEntry.installPath, nextPath)) {
            orphanCandidates.add(path.resolve(currentEntry.installPath));
          }
          if (options.shouldRepointSiblingScopes) {
            const installed = await this.userRegistry.loadInstalledPlugins();
            for (const sibling of installed.plugins[pluginId] ?? []) {
              const sharesReplacementCache = arePathsEqual(
                sibling.installPath,
                nextPath
              );
              if (
                sibling.scope === currentEntry.scope ||
                (sharesReplacementCache &&
                  sibling.marketplaceSourceHash ===
                    replacement.marketplaceSourceHash)
              ) {
                continue;
              }
              await this.userRegistry.updateInstalledPlugin(
                pluginId,
                sibling.scope,
                (previous) =>
                  withPluginAccess(
                    {
                      ...replacement,
                      scope: sibling.scope,
                      installedAt: sibling.installedAt,
                    },
                    pluginAccessAfterInstall({
                      previous,
                      origin: PluginInstallOrigin.Local,
                      locallyEnabled: true,
                    })
                  )
              );
              if (!sharesReplacementCache) {
                orphanCandidates.add(path.resolve(sibling.installPath));
              }
            }
          }
          for (const orphan of orphanCandidates) {
            await this.removeCacheIfUnreferenced(pluginId, orphan, null);
          }
        }
        return result;
      }
    );
  }

  private async removeCacheIfUnreferenced(
    pluginId: string,
    installPath: string,
    excludedScope: SettingsLevel | null
  ): Promise<boolean> {
    const cacheRoot = path.resolve(this.userRegistry.getPluginsCachePath());
    const resolvedInstallPath = path.resolve(installPath);
    if (!isPathDescendant(resolvedInstallPath, cacheRoot)) {
      logWarn('Refusing to delete path outside cache directory');
      return false;
    }

    const installed = await this.userRegistry.loadInstalledPlugins();
    const stillReferenced = (installed.plugins[pluginId] ?? []).some(
      (candidate) =>
        candidate.scope !== excludedScope &&
        arePathsEqual(candidate.installPath, resolvedInstallPath)
    );
    if (stillReferenced) return true;

    try {
      await fs.promises.rm(resolvedInstallPath, {
        recursive: true,
        force: true,
      });
    } catch (error) {
      logException(error, 'Failed to delete unreferenced plugin cache');
    }
    return true;
  }

  private async updateEnabledPlugins(
    pluginId: string,
    enabled: boolean,
    scope: SettingsLevel
  ): Promise<void> {
    if (this.onPluginEnabled) {
      await this.onPluginEnabled(pluginId, enabled, scope);
    }
  }
}

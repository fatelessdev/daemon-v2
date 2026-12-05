import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { z } from 'zod';

import {
  GitHubMarketplaceSource,
  InstalledNpmMetadata,
  InstalledPluginEntry,
  KnownMarketplacePluginSourceSchema,
  LocalMarketplaceSource,
  type MarketplaceEntry,
  type MarketplacePluginEntry,
  MarketplaceSource,
  MarketplaceSourceSchema,
} from '@factory/common/settings';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logException, logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getErrorCode } from '@factory/utils/errors';
import { canonicalJsonStringify } from '@factory/utils/json';
import { toClassifiedError, toRedactedGitError } from '@factory/utils/settings';

import { resolveRealPath } from '../../shell/src';
import {
  arePathsEqual,
  isPathDescendant,
  isPathEqualOrDescendant,
} from '../../shell/src/path-comparison';
import {
  installArchivePluginSource,
  isSupportedArchiveSource,
} from './archivePluginInstaller';
import {
  MARKETPLACE_NOT_APPROVED_ERROR,
  PLUGIN_DOWNLOAD_ERROR,
  SETTINGS_LEVEL_LABELS,
} from './constants';
import {
  GitProtocol,
  PluginComponentAccess,
  PluginFailureReason,
  PluginInstallOrigin,
} from './enums';
import {
  getGitSubdirGitHubRepo,
  getGitUrlFromSource,
} from './getGitUrlFromSource';
import { fetchGitRevision } from './gitCloneOptions';
import {
  boundGitOperation,
  createPromptlessGit,
  findGitOnPath,
} from './gitEnv';
import {
  acquireGitSource,
  areMarketplaceSourcesEqual,
  describeGitDownloadFailure,
  formatMarketplaceSourceForDisplay,
  getMarketplaceSourceIdentityHash,
  getReportedGitFailure,
  isMarketplaceSourceAllowed,
  MarketplaceService,
  pinCommitRef,
} from './MarketplaceService';
import { installNpmPluginSource } from './npmPluginInstaller';
import { pluginAccessAfterInstall, withPluginAccess } from './pluginAccess';
import { copyToCache } from './pluginCopy';
import {
  formatPluginId,
  invalidPluginIdError,
  parsePluginId,
} from './pluginId';
import { PluginRegistry } from './PluginRegistry';
import {
  OnPluginEnabledCallback,
  PluginInstallResult,
  type ArchiveSourceTag,
  type PluginOperationOptions,
  type PluginArtifact,
  type PluginMaterialization,
  type PluginTokenHosts,
} from './types';

type ExternalGitMarketplaceSource = Exclude<
  MarketplaceSource,
  LocalMarketplaceSource
>;

async function readOriginUrl(
  checkoutPath: string,
  signal?: AbortSignal
): Promise<string | null> {
  // Settings loads reach this too, so a missing or stalled git must not hang.
  if (findGitOnPath() === null) return null;
  try {
    return await boundGitOperation(async (attemptSignal) => {
      const git = await createPromptlessGit({
        baseDir: checkoutPath,
        signal: attemptSignal,
      });
      // A subfolder inherits the enclosing repository's origin, but GitHub
      // serves that repository from its root, not from the subfolder.
      if ((await git.revparse(['--show-prefix'])).trim()) return null;
      return (await git.remote(['get-url', 'origin']))?.trim() || null;
    }, signal);
  } catch (error) {
    signal?.throwIfAborted();
    logWarn('Failed to read the marketplace origin remote', {
      errorName: error instanceof Error ? error.name : 'Unknown error',
    });
    return null;
  }
}

/**
 * Whether a `github` repo is the last two path segments of the marketplace
 * URL on any host, or of the `origin` remote of a local folder at its
 * repository root, so a mirror matches only under the same owner and name.
 */
async function namesMarketplaceRepo(
  repo: string,
  marketplace: Pick<MarketplaceEntry, 'source' | 'installLocation'>,
  signal?: AbortSignal
): Promise<boolean> {
  const url =
    marketplace.source.source === 'local'
      ? await readOriginUrl(marketplace.installLocation, signal)
      : getGitUrlFromSource(marketplace.source);
  if (!url) return false;
  const repositoryPath = url
    .replace(/[?#].*$/, '')
    .replace(/[\\/]+$/, '')
    .replace(/\.git$/i, '')
    .split(/[\\/:]/)
    .slice(-2)
    .join('/');
  return repo.toLowerCase() === repositoryPath.toLowerCase();
}

/**
 * Only a `sha` pins a source; a branch or tag ref can move. Sources reach here
 * through `pinCommitRef`, which turns a ref naming a full commit SHA into one.
 */
function isPinned(source: ExternalGitMarketplaceSource): boolean {
  return source.sha !== undefined;
}

/**
 * An unpinned `github` source naming its own marketplace repo reads that
 * checkout. Pins and `git-subdir` marketplaces always clone.
 */
async function readsMarketplaceCheckout(
  pluginSource: GitHubMarketplaceSource,
  marketplace: Pick<MarketplaceEntry, 'source' | 'installLocation'>,
  signal?: AbortSignal
): Promise<boolean> {
  return (
    pluginSource.ref === undefined &&
    pluginSource.sha === undefined &&
    marketplace.source.source !== 'git-subdir' &&
    (await namesMarketplaceRepo(pluginSource.repo, marketplace, signal))
  );
}

type InstallablePluginSource =
  | z.infer<typeof KnownMarketplacePluginSourceSchema>
  | ArchiveSourceTag;

/**
 * The object plugin source this client can install, or null for a source type
 * it does not know, which includes `archive` while its gate is off.
 */
function parseInstallablePluginSource(
  source: unknown
): InstallablePluginSource | null {
  if (isSupportedArchiveSource(source)) return source;
  const known = KnownMarketplacePluginSourceSchema.safeParse(source);
  return known.success ? known.data : null;
}

/**
 * The source outside its marketplace that a plugin entry fetches, which the
 * org allowlist must admit on install and on every load, or null when the
 * entry reads the marketplace itself or installs from npm. An archive is
 * returned as is, and a strict allowlist refuses it.
 */
export async function getExternalPluginSource(
  source: InstallablePluginSource,
  marketplace: Pick<MarketplaceEntry, 'source' | 'installLocation'>,
  signal?: AbortSignal
): Promise<ExternalGitMarketplaceSource | ArchiveSourceTag | null> {
  if (source.source === 'local' || source.source === 'npm') return null;
  if (
    source.source === 'github' &&
    (await readsMarketplaceCheckout(source, marketplace, signal))
  ) {
    return null;
  }
  return source.source === 'archive' ? source : pinCommitRef(source);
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
  source: string
): Promise<string | null> {
  // Reject absolute paths to prevent escaping marketplace directory
  if (path.isAbsolute(source)) {
    logWarn('Absolute plugin source paths are not allowed');
    return null;
  }

  const base = path.resolve(marketplaceLocation);
  const resolved = path.resolve(marketplaceLocation, source);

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

// Plugin hooks get the plugin root inserted into shell text as written (see
// bindHooksToPlugin), so a name keeps only shell-inert characters; the hash
// keeps apart names that read alike.
function sanitizePathComponent(name: string): string {
  const readable =
    name
      .replace(/[^\w.@-]/g, '-')
      .replace(/\.\./g, '')
      .replace(/^\.+/, '') || 'item';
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
    // Plugin sync reads this for every marketplace, local ones included.
    if (findGitOnPath() === null) return null;
    const result = await boundGitOperation(async (attemptSignal) => {
      const git = await createPromptlessGit({
        baseDir: marketplacePath,
        signal: attemptSignal,
      });
      return await git.revparse(['HEAD']);
    }, signal);
    return format === 'full' ? result.trim() : result.trim().substring(0, 12);
  } catch (err) {
    signal?.throwIfAborted();
    logWarn('Failed to get plugin version from git', { cause: err });
    return null;
  }
}

/**
 * Every fetch restamps `lastUpdated`, even a no-op one, so the checkout commit
 * identifies the snapshot. Only a local directory may lack one.
 */
export function isRefreshSnapshotCurrent({
  refreshedMarketplace,
  refreshedVersion,
  liveVersion,
}: {
  refreshedMarketplace: MarketplaceEntry;
  refreshedVersion: string | null;
  liveVersion: string | null;
}): boolean {
  return (
    (refreshedVersion !== null ||
      refreshedMarketplace.source.source === 'local') &&
    liveVersion === refreshedVersion
  );
}

type PluginInstallOptions = PluginOperationOptions & {
  /**
   * The registered source the caller admitted. Checked under the marketplace
   * lock, since a concurrent move can change the registration before then.
   */
  expectedSource?: MarketplaceSource;
  updateEnabledPlugins?: boolean;
  componentAccess?: PluginComponentAccess;
  /** The commit to clone an unpinned external source at, instead of its tip. */
  externalCommit?: string;
};

function notInstalledError(
  pluginId: string,
  scope: SettingsLevel | undefined
): string {
  return `Plugin "${pluginId}" isn't installed${scope ? ` in your ${SETTINGS_LEVEL_LABELS[scope]}` : ''}.`;
}

type PluginUpdateOptions = {
  /** Repoint every scope so stale sibling provenance cannot force repeated refreshes. */
  shouldRepointSiblingScopes?: boolean;
  /**
   * Registration the caller refreshed this pass. Publication fails if its
   * source or checkout commit changes, or the registration is removed.
   * Refetching an unchanged checkout does not invalidate the snapshot.
   */
  refreshedMarketplace: MarketplaceEntry;
  /** Full checkout commit read when the refresh settled; `null` when the checkout has none. */
  refreshedVersion: string | null;
  /** The source the caller admitted; defaults to the refreshed source. */
  expectedSource?: MarketplaceSource;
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

/**
 * The short commit a clone of the source would check out: its ref, resolved
 * in git's order for a short name and peeled past an annotated tag, else the
 * remote HEAD. Null when no URL answers or the ref is not advertised; the
 * caller then leaves the installed version alone, so each null is logged with
 * its reason.
 */
async function readRemoteCommit(
  source: ExternalGitMarketplaceSource,
  baseDir: string,
  signal?: AbortSignal
): Promise<string | null> {
  if (findGitOnPath() === null) {
    logWarn('Plugin source remote commit unavailable without git', {
      type: source.source,
    });
    return null;
  }
  const ref = source.ref ?? 'HEAD';
  const candidates =
    source.ref === undefined
      ? ['HEAD']
      : [ref, `refs/${ref}`, `refs/tags/${ref}`, `refs/heads/${ref}`];
  const urls = new Set(
    [GitProtocol.HTTPS, GitProtocol.SSH].map((protocol) =>
      getGitUrlFromSource(source, protocol)
    )
  );
  let advertised = false;
  for (const url of urls) {
    try {
      const output = await boundGitOperation(async (attemptSignal) => {
        const git = await createPromptlessGit({
          baseDir,
          signal: attemptSignal,
        });
        return await git.listRemote(['--', url, ref, `${ref}^{}`]);
      }, signal);
      // Patterns match any ref ending in `/<ref>`, so pick the name git
      // itself would fetch.
      const commits = new Map(
        output.split('\n').map((line) => {
          const [commit = '', name = ''] = line.split('\t');
          return [name, commit];
        })
      );
      const commit = candidates
        .map((name) => commits.get(`${name}^{}`) ?? commits.get(name))
        .find((value) => value !== undefined);
      if (commit && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(commit)) {
        return commit.slice(0, 12).toLowerCase();
      }
      advertised = true;
    } catch (error) {
      signal?.throwIfAborted();
      logWarn('Failed to read the plugin source remote commit', {
        type: source.source,
        errorName: error instanceof Error ? error.name : 'Unknown error',
      });
    }
  }
  // A remote that answered without the ref is the one outcome the loop has
  // not logged yet.
  if (advertised) {
    logWarn('Plugin source remote commit not advertised', {
      type: source.source,
    });
  }
  return null;
}

function namesGitHubRepo(source: ExternalGitMarketplaceSource): boolean {
  return source.source === 'github' || getGitSubdirGitHubRepo(source) !== null;
}

/**
 * The repository and ref a remote answers for; sources sharing it share a
 * commit. GitHub names are case-insensitive, as the source identity already
 * treats them, while other URLs and the ref keep their spelling.
 */
function remoteRefKey(source: ExternalGitMarketplaceSource): string {
  const url = getGitUrlFromSource(source, GitProtocol.HTTPS);
  return `${namesGitHubRepo(source) ? url.toLowerCase() : url}\n${source.ref ?? 'HEAD'}`;
}

/**
 * The key one remote probe answers for: `remoteRefKey` plus the SSH address
 * the probe falls back to. A source with only its own URL to try must not
 * hand its failure to one naming the same repository that can also try SSH.
 */
function remoteProbeKey(source: ExternalGitMarketplaceSource): string {
  const sshUrl = getGitUrlFromSource(source, GitProtocol.SSH);
  return `${remoteRefKey(source)}\n${namesGitHubRepo(source) ? sshUrl.toLowerCase() : sshUrl}`;
}

/**
 * The source a clone actually checks out: a commit override is a `sha`, so
 * an allowlist entry naming only a ref refuses it.
 */
function withExternalCommit(
  source: ExternalGitMarketplaceSource,
  commit: string | undefined
): ExternalGitMarketplaceSource {
  return commit ? { ...source, sha: commit } : source;
}

type ExternalPluginCloneOptions = {
  source: ExternalGitMarketplaceSource;
  cacheBaseDir: string;
  marketplaceVersion: string;
  /** Replaces the moving tip of an unpinned source. */
  commit?: string;
  stagingRootPath: string;
  signal?: AbortSignal;
};

/**
 * An unpinned clone's version: its short commit, plus the subdirectory of a
 * `git-subdir` source, since one commit holds a different plugin per path.
 */
function getUnpinnedVersion(
  source: ExternalGitMarketplaceSource,
  commit: string
): string {
  return source.source === 'git-subdir'
    ? `${commit}-${createHash('sha256').update(source.path).digest('hex').slice(0, 8)}`
    : commit;
}

/**
 * An unpinned source is versioned by the commit it cloned, since its ref or
 * default branch moves without the marketplace. A pinned one keeps the
 * marketplace version, which moves whenever its pin does.
 */
async function cloneExternalPluginSource({
  source,
  cacheBaseDir,
  marketplaceVersion,
  commit: requestedCommit,
  stagingRootPath,
  signal,
}: ExternalPluginCloneOptions): Promise<
  | { success: true; installPath: string; version: string; commit?: string }
  | { success: false; error: string; reason?: PluginFailureReason }
> {
  const pinned = isPinned(source);
  let stagingPath: string | null = null;

  try {
    signal?.throwIfAborted();
    await fs.promises.mkdir(cacheBaseDir, { recursive: true });
    stagingPath = await fs.promises.mkdtemp(
      path.join(stagingRootPath, '.plugin-staging-')
    );
    const cloneDir = path.join(stagingPath, '_clone');

    logInfo('Cloning external plugin source', { type: source.source });
    const failures = await acquireGitSource(
      source,
      cloneDir,
      (url) =>
        boundGitOperation(async (attemptSignal) => {
          const { git, revision } = await fetchGitRevision({
            url,
            directory: cloneDir,
            ref: source.ref,
            sha: pinned ? source.sha : requestedCommit,
            subdirectory:
              source.source === 'git-subdir' ? source.path : undefined,
            signal: attemptSignal,
          });
          await git.reset(['--hard', revision]);
        }, signal),
      signal
    );
    const reportedFailure = getReportedGitFailure(failures);
    if (reportedFailure) throw reportedFailure.error;
    const commit = pinned
      ? undefined
      : await getPluginVersion(cloneDir, { format: 'full', signal });
    const version = pinned
      ? marketplaceVersion
      : commit && getUnpinnedVersion(source, commit.slice(0, 12));
    if (!version) throw new MetaError('The cloned plugin has no commit');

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

    const installPath = path.join(cacheBaseDir, version);
    await replaceCacheFromSource(pluginRoot, installPath, signal);

    return { success: true, installPath, version, commit: commit ?? undefined };
  } catch (err) {
    signal?.throwIfAborted();
    logException(
      toRedactedGitError(err),
      'Failed to clone external plugin source',
      {
        type: source.source,
      }
    );
    const failure = describeGitDownloadFailure(err, source);
    return {
      success: false,
      error: failure
        ? `Could not download plugin. ${failure.message}`
        : PLUGIN_DOWNLOAD_ERROR,
      reason: failure?.reason,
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
  /**
   * Acquire immutable bytes in isolated cache storage. The caller owns policy
   * and publication to its active registry. The result can name files that
   * registry's record already owns (a matching version) or a directory in its
   * shared cache (npm), so the caller holds that registry's
   * `withMarketplaceMutationLock` from this call to its publication.
   */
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
          (options.externalCommit
            ? !/^[a-f0-9]{12}(?:-[a-f0-9]{8})?$/.test(options.version) ||
              !options.externalCommit.startsWith(options.version.slice(0, 12))
            : !/^(?:[a-f0-9]{12}|[a-f0-9]{40})$/i.test(options.version) ||
              !source.sha
                .toLowerCase()
                .startsWith(options.version.toLowerCase())))
    )
      throw new MetaError(
        'An immutable plugin identity and source are required'
      );
    const version =
      source.source === 'npm' || options.externalCommit
        ? options.version
        : options.version.slice(0, 12).toLowerCase();
    await createArtifactDirectory(directory, options.signal);
    const registry = new PluginRegistry(SettingsLevel.User, directory);
    const marketplaceSourceHash =
      source.source === 'npm'
        ? undefined
        : getMarketplaceSourceIdentityHash(configuredSource ?? source);
    const pinnedRoot = path.join(
      directory,
      'plugins',
      'pinned',
      createHash('sha256')
        .update(
          canonicalJsonStringify(
            // One marketplace commit can reference several external commits.
            options.externalCommit
              ? { source, externalCommit: options.externalCommit }
              : source
          )
        )
        .digest('hex')
    );
    const pinnedRegistry = new PluginRegistry(SettingsLevel.User, pinnedRoot);
    const assertExternalAllowed = (
      info: Awaited<ReturnType<MarketplaceService['getPluginInfo']>>
    ) => {
      if (!info || typeof info.source === 'string') return undefined;
      const parsed = MarketplaceSourceSchema.safeParse(info.source);
      const external =
        parsed.success && parsed.data.source !== 'local'
          ? pinCommitRef(parsed.data)
          : null;
      // A reference pins the external source once: by the manifest's sha, or
      // by its own commit when the manifest leaves the source unpinned.
      if (!external || isPinned(external) === Boolean(options.externalCommit))
        throw new MetaError(
          'Pinned plugin external source does not match its reference'
        );
      const effective = withExternalCommit(external, options.externalCommit);
      if (!isMarketplaceSourceAllowed(options.strictMarketplaces, effective))
        throw new MetaError(
          'Pinned plugin external source is not allowed by organization policy',
          { reason: PluginFailureReason.OrgPolicyDenied }
        );
      return effective;
    };
    const existing = await registry.getInstalledPlugin(options.pluginId, scope);
    if (existing?.version === version) {
      if (
        source.source !== 'npm' &&
        options.strictMarketplaces !== undefined &&
        (await pinnedRegistry.getMarketplace(id.marketplace))
      )
        assertExternalAllowed(
          await new MarketplaceService(pinnedRegistry, [source]).getPluginInfo(
            id.marketplace,
            id.pluginName
          )
        );
      const [real, realDirectory] = await Promise.all([
        resolveRealPath(existing.installPath),
        resolveRealPath(directory),
      ]);
      if (!isPathDescendant(real, realDirectory))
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
    await createArtifactDirectory(pinnedRoot, options.signal);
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
    let installService = service;
    const external = assertExternalAllowed(info);
    if (external) {
      // The pinned marketplace commit attests to its plugin's external source.
      installService = new MarketplaceService(pinnedRegistry, [
        source,
        external,
      ]);
    }
    const cached = await pinnedRegistry.getInstalledPlugin(
      options.pluginId,
      scope
    );
    const installed =
      cached?.version === version
        ? { success: true, entry: cached }
        : await new PluginInstaller(
            pinnedRegistry,
            null,
            installService
          ).install(id.marketplace, id.pluginName, scope, {
            ...options,
            updateEnabledPlugins: false,
            componentAccess: PluginComponentAccess.Portable,
          });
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

  private getPluginTokenHosts: () => Promise<PluginTokenHosts>;

  /** Remote commits read by this installer, keyed by `remoteProbeKey`. */
  private readonly remoteCommits = new Map<string, Promise<string | null>>();

  constructor(
    userRegistry: PluginRegistry,
    projectRegistry: PluginRegistry | null,
    marketplaceService: MarketplaceService,
    onPluginEnabled?: OnPluginEnabledCallback,
    getPluginTokenHosts: () => Promise<PluginTokenHosts> = async () => ({})
  ) {
    this.userRegistry = userRegistry;
    this.projectRegistry = projectRegistry;
    this.marketplaceService = marketplaceService;
    this.onPluginEnabled = onPluginEnabled;
    this.getPluginTokenHosts = getPluginTokenHosts;
  }

  install(
    marketplaceName: string,
    pluginName: string,
    scope: SettingsLevel,
    options: PluginInstallOptions = {}
  ): Promise<PluginInstallResult> {
    return this.userRegistry.withMarketplaceMutationLock(
      marketplaceName,
      () =>
        this.installLocked(marketplaceName, pluginName, scope, {
          ...options,
          mode: 'new-install',
        }),
      options.signal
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
        error: await this.userRegistry.getMarketplaceNotFoundError(
          marketplaceName,
          pluginName
        ),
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
        error: MARKETPLACE_NOT_APPROVED_ERROR,
        reason: PluginFailureReason.OrgPolicyDenied,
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
    // npm and cloned sources replace this with what they resolved.
    let artifact: {
      installPath: string;
      version: string;
      externalCommit?: string;
      npm?: InstalledNpmMetadata;
    } = { installPath: path.join(cacheBaseDir, version), version };

    let objectSource: InstallablePluginSource | null = null;
    if (typeof pluginInfo.source === 'object') {
      objectSource = parseInstallablePluginSource(pluginInfo.source);
      if (!objectSource) {
        // The manifest controls both the plugin name and the source label, so
        // neither is safe to record.
        logWarn('Cannot install plugin with unsupported source type');
        return {
          success: false,
          error:
            "This plugin uses a source this version of Droid can't install. Update Droid and try again.",
        };
      }
    }

    const externalSource = objectSource
      ? await getExternalPluginSource(objectSource, marketplace, options.signal)
      : null;

    if (objectSource?.source === 'npm') {
      const result = await installNpmPluginSource(
        objectSource,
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
      artifact = {
        installPath: result.installPath,
        version: result.metadata.version,
        npm: result.metadata,
      };
    } else if (externalSource?.source === 'archive') {
      if (!this.marketplaceService.isMarketplaceAllowed(externalSource)) {
        return {
          success: false,
          error:
            "Your organization doesn't allow this plugin's download address. Ask an administrator to allow it.",
          reason: PluginFailureReason.OrgPolicyDenied,
        };
      }
      const result = await installArchivePluginSource(
        externalSource,
        cacheBaseDir,
        {
          signal: options.signal,
          tokenHosts: await this.getPluginTokenHosts(),
        }
      );
      if (!result.success) {
        return { success: false, error: result.error };
      }
      // Archive installs are content-addressed by the downloaded bytes. The
      // version stays the marketplace revision, which update detection compares.
      artifact = { installPath: result.installPath, version };
    } else if (externalSource) {
      if (
        !this.marketplaceService.isMarketplaceAllowed(
          withExternalCommit(externalSource, options.externalCommit)
        )
      ) {
        return {
          success: false,
          error: `Your organization doesn't allow plugins from "${formatMarketplaceSourceForDisplay(externalSource)}". Ask an administrator to allow it.`,
          reason: PluginFailureReason.OrgPolicyDenied,
        };
      }
      const result = await cloneExternalPluginSource({
        source: externalSource,
        cacheBaseDir,
        marketplaceVersion: version,
        commit: options.externalCommit,
        stagingRootPath: registry.getPluginsCachePath(),
        signal: options.signal,
      });
      if (!result.success) {
        return { success: false, error: result.error, reason: result.reason };
      }
      artifact = {
        installPath: result.installPath,
        version: result.version,
        ...(result.commit ? { externalCommit: result.commit } : {}),
      };
    } else {
      const pluginSourcePath = objectSource
        ? marketplace.installLocation
        : typeof pluginInfo.source === 'string'
          ? await resolvePluginSourcePath(
              marketplace.installLocation,
              pluginInfo.source
            )
          : null;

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
            artifact.installPath,
            options.signal
          );
        } else {
          await copyToCache(
            pluginSourcePath,
            artifact.installPath,
            options.signal
          );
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
        ...artifact,
        source: registeredMarketplaceName,
        marketplaceSourceHash: getMarketplaceSourceIdentityHash(
          marketplace.source
        ),
        // The stored record holds only git sources. Without one, load policy
        // checks the current manifest, which refuses an archive the same way.
        externalSource:
          externalSource?.source === 'archive' ? undefined : externalSource,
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

        if (!this.mayDeleteCachePath(currentEntry.installPath)) {
          return false;
        }

        // A refused settings edit must leave the plugin as it was, so the
        // edit runs before anything is removed. The cache goes last, after
        // the registry entry that points at it.
        if (options.updateEnabledPlugins !== false) {
          await this.updateEnabledPlugins(pluginId, false, scope);
        }
        const removed = await registry.removeInstalledPlugin(pluginId, scope);
        await this.removeCacheIfUnreferenced(
          pluginId,
          currentEntry.installPath
        );
        return removed;
      }
    );
  }

  /**
   * The version an update would record for an unpinned external plugin, read
   * from its remote without cloning, so an unchanged upstream can be skipped.
   * Undefined when the marketplace version is the plugin's version instead;
   * null when the source is not approved or its remote does not answer.
   * `marketplaceVersion` is the commit the marketplace checkout is at, which a
   * plugin tracking the same repository and ref shares, and each other remote
   * ref is asked once per installer, so a sync pass holding one installer
   * asks it once for all the plugins sharing it.
   */
  async readUpstreamVersion(
    marketplace: MarketplaceEntry,
    pluginSource: Exclude<MarketplacePluginEntry['source'], string>,
    marketplaceVersion: string | null
  ): Promise<string | null | undefined> {
    const installable = parseInstallablePluginSource(pluginSource);
    if (!installable) return undefined;
    const source = await getExternalPluginSource(installable, marketplace);
    // An archive's version is the marketplace revision.
    if (!source || source.source === 'archive' || isPinned(source)) {
      return undefined;
    }
    if (!this.marketplaceService.isMarketplaceAllowed(source)) return null;
    const key = remoteRefKey(source);
    if (
      marketplaceVersion &&
      marketplace.source.source !== 'local' &&
      !isPinned(marketplace.source) &&
      remoteRefKey(marketplace.source) === key
    ) {
      return getUnpinnedVersion(source, marketplaceVersion.slice(0, 12));
    }
    const probeKey = remoteProbeKey(source);
    let pending = this.remoteCommits.get(probeKey);
    if (pending === undefined) {
      pending = readRemoteCommit(
        source,
        this.userRegistry.getPluginsCachePath()
      );
      this.remoteCommits.set(probeKey, pending);
    }
    const commit = await pending;
    return commit && getUnpinnedVersion(source, commit);
  }

  /** The not-installed failure for `pluginId` in `scope`, or null when it is installed. */
  async checkInstalled(
    pluginId: string,
    scope: SettingsLevel | undefined
  ): Promise<PluginInstallResult | null> {
    if (await this.userRegistry.getInstalledPlugin(pluginId, scope)) {
      return null;
    }
    return {
      success: false,
      pluginId,
      error: notInstalledError(pluginId, scope),
    };
  }

  async update(
    pluginId: string,
    scope: SettingsLevel | undefined,
    options: PluginUpdateOptions
  ): Promise<PluginInstallResult> {
    const result = await this.performUpdate(pluginId, scope, options);
    return { ...result, pluginId };
  }

  private async performUpdate(
    pluginId: string,
    scope: SettingsLevel | undefined,
    options: PluginUpdateOptions
  ): Promise<PluginInstallResult> {
    const parsed = parsePluginId(pluginId);
    if (!parsed) {
      return {
        success: false,
        error: invalidPluginIdError(pluginId),
      };
    }
    const { pluginName, marketplace: marketplaceName } = parsed;

    const { refreshedMarketplace, refreshedVersion } = options;
    return await this.userRegistry.withMarketplaceMutationLock(
      marketplaceName,
      async () => {
        const currentEntry = await this.userRegistry.getInstalledPlugin(
          pluginId,
          scope
        );
        if (!currentEntry) {
          return { success: false, error: notInstalledError(pluginId, scope) };
        }
        const registration =
          await this.userRegistry.getMarketplaceRegistration(marketplaceName);
        if (
          !registration ||
          !isRefreshSnapshotCurrent({
            refreshedMarketplace,
            refreshedVersion,
            liveVersion: await getPluginVersion(
              registration.entry.installLocation,
              { format: 'full' }
            ),
          })
        ) {
          return {
            success: false,
            error: `Marketplace "${marketplaceName}" changed during the update. Run the update again.`,
          };
        }

        const result = await this.installLocked(
          marketplaceName,
          pluginName,
          currentEntry.scope,
          {
            updateEnabledPlugins: false,
            mode: 'replace-in-place',
            expectedSource:
              options.expectedSource ?? refreshedMarketplace.source,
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
            await this.removeCacheIfUnreferenced(pluginId, orphan);
          }
        }
        return result;
      }
    );
  }

  /** Only a path inside the plugins cache may be deleted; logs a refusal. */
  private mayDeleteCachePath(installPath: string): boolean {
    const inCache = isPathDescendant(
      path.resolve(installPath),
      path.resolve(this.userRegistry.getPluginsCachePath())
    );
    if (!inCache) logWarn('Refusing to delete path outside cache directory');
    return inCache;
  }

  private async removeCacheIfUnreferenced(
    pluginId: string,
    installPath: string
  ): Promise<void> {
    if (!this.mayDeleteCachePath(installPath)) return;

    const resolvedInstallPath = path.resolve(installPath);
    const installed = await this.userRegistry.loadInstalledPlugins();
    const stillReferenced = (installed.plugins[pluginId] ?? []).some(
      (candidate) => arePathsEqual(candidate.installPath, resolvedInstallPath)
    );
    if (stillReferenced) return;

    try {
      await fs.promises.rm(resolvedInstallPath, {
        recursive: true,
        force: true,
      });
    } catch (error) {
      logException(error, 'Failed to delete unreferenced plugin cache');
    }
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

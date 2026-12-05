import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  ArchiveMarketplacePluginSource,
  ArchiveMarketplacePluginSourceSchema,
} from '@factory/common/settings';
import { logException, logInfo, logWarn } from '@factory/logging';
import { toClassifiedError } from '@factory/utils/settings';

import { getProcessEnvironment } from '../../environment/src';
import { getFlag } from '../../feature-flags/src';
import { directoryExists } from '../../frontmatter/src';
import {
  downloadArchive,
  extractZipArchive,
  normalizedBindingHost,
  normalizedHost,
  resolveArchivePluginRoot,
} from './archivePluginInstaller.internals';
import { ArchiveFailureReason } from './enums';
import { ArchiveInstallError } from './errors';
import { copyToCache } from './pluginCopy';

import type { ArchiveSourceTag, PluginTokenHosts } from './types';

const SCRATCH_DIR_NAME = '_archive';
const DIGEST_PREFIX_LENGTH = 12;
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
/**
 * Only variables carrying this prefix may be named, so a marketplace cannot
 * point a download it controls at an unrelated secret such as
 * `FACTORY_API_KEY` or `GITHUB_TOKEN`.
 */
const AUTH_TOKEN_ENV_VAR_PREFIX = 'FACTORY_PLUGIN_TOKEN_';
const AUTH_TOKEN_ENV_VAR_PATTERN = new RegExp(
  `^${AUTH_TOKEN_ENV_VAR_PREFIX}[A-Za-z0-9_]+$`
);

interface ArchiveInstallSuccess {
  success: true;
  installPath: string;
}

interface ArchiveInstallFailure {
  success: false;
  error: string;
}

type ArchiveInstallResult = ArchiveInstallSuccess | ArchiveInstallFailure;

/**
 * The one test for whether a plugin source is handled as an archive. While the
 * gate is off it is false, so every caller treats an archive entry as an
 * unknown source type. It checks only the tag: the entry's fields are parsed
 * by {@link installArchivePluginSource}, which reports a malformed entry.
 */
export function isSupportedArchiveSource(
  source: unknown
): source is ArchiveSourceTag {
  return (
    getFlag(FactoryFeatureFlags.ArchivePluginSource) &&
    typeof source === 'object' &&
    source != null &&
    'source' in source &&
    source.source === 'archive'
  );
}

/** Rules on the manifest's own fields; the URL is checked on every hop by the download. */
function invalidSourceError(
  source: ArchiveMarketplacePluginSource
): string | undefined {
  if (
    source.authTokenEnvVar !== undefined &&
    !AUTH_TOKEN_ENV_VAR_PATTERN.test(source.authTokenEnvVar)
  ) {
    return `This plugin's archive token variable must start with ${AUTH_TOKEN_ENV_VAR_PREFIX}. Ask the marketplace owner to fix it.`;
  }
  if (source.sha256 !== undefined && !SHA256_PATTERN.test(source.sha256)) {
    return "The marketplace's checksum for this plugin is malformed. Ask the marketplace owner to fix it.";
  }
  if (URL.canParse(source.url) && new URL(source.url).hash !== '') {
    return 'Archive URLs cannot contain a fragment.';
  }
  return undefined;
}

/**
 * A marketplace names the token variable, so the token goes only to the host
 * the user or org bound that variable to in `pluginTokenHosts`.
 */
function resolveAuthHeaders(
  source: ArchiveMarketplacePluginSource,
  tokenHosts: PluginTokenHosts
): { headers: Record<string, string> } | ArchiveInstallFailure {
  if (!source.authTokenEnvVar) return { headers: {} };
  const boundHost = tokenHosts[source.authTokenEnvVar];
  const host = URL.canParse(source.url)
    ? normalizedHost(new URL(source.url))
    : undefined;
  if (
    boundHost === undefined ||
    host === undefined ||
    normalizedBindingHost(boundHost) !== host
  ) {
    return {
      success: false,
      error: `This plugin needs the token in "${source.authTokenEnvVar}", but your settings don't allow sending it to ${host ?? "this archive's server"}. Ask an administrator to allow it.`,
    };
  }
  const token = getProcessEnvironment()[source.authTokenEnvVar]?.trim();
  if (!token) {
    return {
      success: false,
      error: `This plugin's archive requires authentication but environment variable "${source.authTokenEnvVar}" is not set. Export it in your shell profile and restart Droid.`,
    };
  }
  return {
    headers: { Authorization: `Bearer ${token.replace(/[\r\n]/g, '')}` },
  };
}

/**
 * Install an `archive`-source plugin under `cacheBaseDir`: download the zip,
 * verify its pinned SHA-256 when one is set, extract it into a scratch
 * directory under extraction limits, then copy the plugin root into a
 * content-addressed cache directory (`archive-<sha256 prefix>`).
 */
export async function installArchivePluginSource(
  entry: ArchiveSourceTag,
  cacheBaseDir: string,
  options: { tokenHosts: PluginTokenHosts; signal?: AbortSignal }
): Promise<ArchiveInstallResult> {
  const { signal } = options;
  signal?.throwIfAborted();

  const parsed = ArchiveMarketplacePluginSourceSchema.safeParse(entry);
  if (!parsed.success) {
    return {
      success: false,
      error:
        "This plugin's archive source is malformed. Ask the marketplace owner to fix it.",
    };
  }
  const source = parsed.data;
  const invalid = invalidSourceError(source);
  if (invalid) return { success: false, error: invalid };

  const auth = resolveAuthHeaders(source, options.tokenHosts);
  if ('success' in auth) return auth;

  const scratchDir = path.join(
    cacheBaseDir,
    `${SCRATCH_DIR_NAME}-${process.pid}-${Date.now()}`
  );
  try {
    // The manifest controls the plugin name and URL, so neither is logged.
    logInfo('Installing archive plugin source');
    const data = await downloadArchive(source.url, {
      headers: auth.headers,
      signal,
    });
    signal?.throwIfAborted();

    const digest = createHash('sha256').update(data).digest('hex');
    if (source.sha256 && digest !== source.sha256.toLowerCase()) {
      throw new ArchiveInstallError(
        ArchiveFailureReason.ChecksumMismatch,
        "The downloaded archive doesn't match the checksum the marketplace expects. Ask the marketplace owner to update it."
      );
    }

    const extractDir = path.join(scratchDir, 'extract');
    await fs.promises.mkdir(extractDir, { recursive: true });
    extractZipArchive(data, extractDir);
    signal?.throwIfAborted();
    const pluginRoot = await resolveArchivePluginRoot(extractDir);

    const installPath = path.join(
      cacheBaseDir,
      `archive-${digest.slice(0, DIGEST_PREFIX_LENGTH)}`
    );
    // The same bytes always land at the same path, so an existing install is
    // reused instead of replaced; another scope may still reference it.
    if (!(await directoryExists(installPath))) {
      const stagingPath = path.join(scratchDir, 'staging');
      await copyToCache(pluginRoot, stagingPath, signal);
      signal?.throwIfAborted();
      await fs.promises.rename(stagingPath, installPath);
    }
    return { success: true, installPath };
  } catch (err) {
    signal?.throwIfAborted();
    if (err instanceof ArchiveInstallError) {
      logWarn('Archive plugin install failed', {
        reason: err.reason,
        ...(err.cause !== undefined && { cause: err.cause }),
      });
      return { success: false, error: err.message };
    }
    // Network errors can echo the request URL, including signed query data.
    logException(
      toClassifiedError(err, 'Archive plugin install failed'),
      'Failed to install archive plugin source'
    );
    return {
      success: false,
      error:
        'Could not download the plugin archive. Check your network and try again.',
    };
  } finally {
    await fs.promises
      .rm(scratchDir, { recursive: true, force: true })
      .catch((error) => {
        logWarn('Failed to clean archive plugin scratch directory', {
          cause: toClassifiedError(error, 'Archive scratch cleanup failed'),
        });
      });
  }
}

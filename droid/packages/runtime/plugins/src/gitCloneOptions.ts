import * as fs from 'fs';
import * as path from 'path';

import {
  MARKETPLACE_MANIFEST_PATHS,
  MarketplaceManifestSchema,
} from '@factory/common/settings';
import { logWarn } from '@factory/logging';

import { isSupportedArchiveSource } from './archivePluginInstaller';
import { createPromptlessGit, getGitVersion } from './gitEnv';

import type { GitCloneRefOptions } from './types';
import type { SimpleGit } from 'simple-git';

function isLiteralGitPath(value: string): boolean {
  return !/[:\\*?[\]\r\n\0]/.test(value);
}

/** `literalPath` as a gitignore-syntax pattern matching only that path. */
function escapeSparsePattern(literalPath: string): string {
  return literalPath.replace(/[\\*?[\]]/g, '\\$&');
}

/**
 * Patterns selecting `directory` and the `.gitattributes` of the root and of
 * every directory above it, which checkout reads before writing a file below
 * them. Undefined for the root itself and for a path this cannot name
 * literally; the caller's containment check still judges those.
 */
export function sparseCheckoutPatterns(
  directory: string
): string[] | undefined {
  const segments = directory.split('/');
  if (
    /[\\\r\n\0]/.test(directory) ||
    segments.some((segment) => ['', '.', '..'].includes(segment))
  ) {
    return undefined;
  }
  return [
    `/${escapeSparsePattern(directory)}/`,
    ...segments.map(
      (_, depth) =>
        `/${escapeSparsePattern(
          segments
            .slice(0, depth)
            .map((segment) => `${segment}/`)
            .join('')
        )}.gitattributes`
    ),
  ];
}

/**
 * Restrict the coming checkout to `patterns`, or to nothing when they are
 * undefined or this Git cannot apply them, in which case everything is
 * checked out; the caller must still perform normal manifest/path validation.
 */
async function configureSparseCheckout(
  git: SimpleGit,
  patterns: readonly string[] | undefined
): Promise<void> {
  if (patterns) {
    try {
      await git.raw(['sparse-checkout', 'set', '--no-cone', '--', ...patterns]);
      return;
    } catch (error) {
      // Git errors can contain authenticated URLs.
      logWarn('Falling back to a full checkout', {
        errorName: error instanceof Error ? error.name : 'Unknown error',
      });
    }
  }
  // A `sparse-checkout set` that failed partway may have enabled sparse
  // checkout with incomplete patterns. Older Git without sparse-checkout never
  // enabled it, so skip the command.
  const sparse = await git.getConfig('core.sparseCheckout');
  if (sparse.value === 'true') {
    await git.raw(['sparse-checkout', 'disable']);
  }
  await git.addConfig('core.sparseCheckout', 'false');
}

/** The first git that filters a fetch into a repository without a promisor remote. */
const PARTIAL_FETCH_GIT_VERSION = { major: 2, minor: 28 };

/**
 * Whether the git on PATH filters a fetch into a fresh repository. A probe
 * that fails answers no, since the unfiltered fetch works on every git. An
 * aborted caller is released without an answer.
 */
async function supportsPartialFetch(signal?: AbortSignal): Promise<boolean> {
  try {
    const { major, minor } = await getGitVersion(signal);
    return (
      major > PARTIAL_FETCH_GIT_VERSION.major ||
      (major === PARTIAL_FETCH_GIT_VERSION.major &&
        minor >= PARTIAL_FETCH_GIT_VERSION.minor)
    );
  } catch (error) {
    signal?.throwIfAborted();
    logWarn('Fetching the whole repository: git version unknown', {
      errorName: error instanceof Error ? error.name : 'Unknown error',
    });
    return false;
  }
}

/**
 * Fetch `url` into a new repository at `directory` and name the revision to
 * check out there: the SHA pin (which takes precedence over a ref), else the
 * ref, else the remote HEAD. Nothing is checked out.
 *
 * One revision is fetched at depth 1 over the protocol v2 every command of
 * `createPromptlessGit` speaks, which answers a want for a pinned commit no
 * ref advertises. Without `subdirectory` every object
 * arrives complete, so checking the revision out never returns to the
 * network and no promisor remote is left behind for later lazy fetches. With
 * it, blobs stay on the server and the checkout is narrowed to that directory
 * plus the `.gitattributes` files checkout consults above it, so the later
 * `reset --hard` fetches exactly those files in one batch. A server that
 * ignores filters sends everything, which the narrowed checkout still handles.
 * Git before PARTIAL_FETCH_GIT_VERSION refuses to filter a fetch into a
 * repository with no promisor remote, so there the subdirectory is fetched
 * and checked out with the whole repository, as before filtering.
 *
 * `--` must precede the URL and revision so neither can be read as an option
 * such as `--upload-pack`, which git accepts abbreviated.
 */
export async function fetchGitRevision({
  url,
  directory,
  ref,
  sha,
  subdirectory,
  signal,
}: GitCloneRefOptions & {
  url: string;
  directory: string;
  /** A `/`-separated path below the repository root; only it is checked out. */
  subdirectory?: string;
  signal?: AbortSignal;
}): Promise<{ git: SimpleGit; revision: string }> {
  await fs.promises.mkdir(directory, { recursive: true });
  const git = await createPromptlessGit({ baseDir: directory, signal });
  await git.init();
  const patterns =
    subdirectory !== undefined && (await supportsPartialFetch(signal))
      ? sparseCheckoutPatterns(subdirectory)
      : undefined;
  await git.raw([
    'fetch',
    '--depth=1',
    ...(patterns ? ['--filter=blob:none'] : []),
    '--no-tags',
    '--',
    url,
    sha ?? ref ?? 'HEAD',
  ]);
  if (patterns) await configureSparseCheckout(git, patterns);
  return { git, revision: sha ?? 'FETCH_HEAD' };
}

async function inferMarketplaceDirectories({
  git,
  revision,
  marketplacePath,
}: {
  git: SimpleGit;
  revision: string;
  marketplacePath: string;
}): Promise<string[] | undefined> {
  if (!isLiteralGitPath(marketplacePath)) return undefined;
  const root = marketplacePath === '.' ? '' : marketplacePath;
  const tree = await git.raw(['ls-tree', '-r', '-t', '-z', revision]);
  const modes = new Map<string, string>();
  for (const entry of tree.split('\0')) {
    const separator = entry.indexOf('\t');
    if (separator !== -1) {
      modes.set(entry.slice(separator + 1), entry.slice(0, 6));
    }
  }

  let manifestPath: string | undefined;
  for (const manifest of MARKETPLACE_MANIFEST_PATHS) {
    const candidate = path.posix.join(root, manifest);
    // A symlinked ancestor may hide a preferred manifest from ls-tree.
    const segments = candidate.split('/');
    if (
      segments.some(
        (_, index) =>
          modes.get(segments.slice(0, index + 1).join('/')) === '120000'
      )
    ) {
      return undefined;
    }
    const mode = modes.get(candidate);
    if (mode) {
      if (mode !== '100644' && mode !== '100755') return undefined;
      manifestPath = candidate;
      break;
    }
  }
  if (!manifestPath) return undefined;

  const contents = await git.show(`${revision}:${manifestPath}`);
  const manifest = MarketplaceManifestSchema.parse(JSON.parse(contents));
  const directories = new Set([path.posix.dirname(manifestPath)]);
  for (const plugin of manifest.plugins) {
    if (typeof plugin.source !== 'string') {
      // These sources are fetched independently; other objects may consume
      // the marketplace root or describe a layout this client cannot infer.
      if (
        ['url', 'git-subdir', 'npm'].includes(plugin.source.source) ||
        isSupportedArchiveSource(plugin.source)
      )
        continue;
      return undefined;
    }
    if (
      !isLiteralGitPath(plugin.source) ||
      path.posix.isAbsolute(plugin.source) ||
      plugin.source.split('/').includes('..')
    ) {
      return undefined;
    }
    const relative = path.posix.normalize(plugin.source);
    if (relative === '.') return undefined;
    const directory = path.posix.join(root, relative).replace(/\/+$/, '');
    if (modes.get(directory) !== '040000') return undefined;
    directories.add(directory);
  }

  // Preserve linked assets and submodule behavior instead of guessing their
  // dependencies. Plugin installation still applies its containment checks.
  for (const [entry, mode] of modes) {
    if (
      (mode === '120000' || mode === '160000') &&
      [...directories].some((directory) => entry.startsWith(`${directory}/`))
    ) {
      return undefined;
    }
  }
  return [...directories].sort();
}

/**
 * Select directories from the fetched revision before it is checked out.
 * Ambiguous layouts fall back to a full checkout.
 */
export async function configureMarketplaceSparseCheckout(
  git: SimpleGit,
  options: { revision: string; marketplacePath?: string }
): Promise<void> {
  let directories: string[] | undefined;
  try {
    directories = await inferMarketplaceDirectories({
      git,
      revision: options.revision,
      marketplacePath: options.marketplacePath ?? '',
    });
  } catch (error) {
    // Git errors can contain authenticated URLs or manifest contents.
    logWarn('Falling back to a full marketplace checkout', {
      errorName: error instanceof Error ? error.name : 'Unknown error',
    });
  }
  await configureSparseCheckout(
    git,
    directories?.map((directory) => `/${escapeSparsePattern(directory)}/`)
  );
}

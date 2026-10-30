import * as fs from 'fs';
import * as path from 'path';

import {
  MARKETPLACE_MANIFEST_PATHS,
  MarketplaceManifestSchema,
} from '@factory/common/settings';
import { logWarn } from '@factory/logging';

import { createPromptlessGit } from './gitEnv';

import type { GitCloneRefOptions } from './types';
import type { SimpleGit } from 'simple-git';

/**
 * Fetch `url` into a new repository at `directory` and name the revision to
 * check out there: the SHA pin (which takes precedence over a ref), else the
 * ref, else the remote HEAD. Nothing is checked out.
 *
 * Every fetched object is complete, so reading the revision's tree and
 * checking it out never return to the network, and no promisor remote is left
 * behind for later lazy fetches. A ref is fetched at depth 1. A SHA pin may
 * name a commit no ref advertises, which protocol v0 servers refuse to send
 * directly, so it is selected locally from the full history of every branch
 * and tag.
 */
export async function fetchGitRevision({
  url,
  directory,
  ref,
  sha,
  signal,
}: GitCloneRefOptions & {
  url: string;
  directory: string;
  signal?: AbortSignal;
}): Promise<{ git: SimpleGit; revision: string }> {
  await fs.promises.mkdir(directory, { recursive: true });
  const git = await createPromptlessGit({ baseDir: directory, signal });
  await git.init();
  if (sha) {
    await git.fetch(url, '+refs/heads/*:refs/remotes/source/*', ['--tags']);
    return { git, revision: sha };
  }
  await git.fetch(url, ref ?? 'HEAD', ['--depth', '1']);
  return { git, revision: 'FETCH_HEAD' };
}

function isLiteralGitPath(value: string): boolean {
  return !/[:\\*?[\]\r\n\0]/.test(value);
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
      if (['url', 'git-subdir', 'npm'].includes(plugin.source.source)) continue;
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
 * Ambiguous layouts and unsupported sparse Git fall back to a full checkout;
 * the caller must still perform normal manifest/path validation.
 */
export async function configureMarketplaceSparseCheckout(
  git: SimpleGit,
  options: { revision: string; marketplacePath?: string }
): Promise<void> {
  try {
    const directories = await inferMarketplaceDirectories({
      git,
      revision: options.revision,
      marketplacePath: options.marketplacePath ?? '',
    });
    if (directories) {
      await git.raw([
        'sparse-checkout',
        'set',
        '--no-cone',
        '--',
        ...directories.map((directory) => `/${directory}/`),
      ]);
      return;
    }
  } catch (error) {
    // Git errors can contain authenticated URLs or manifest contents.
    logWarn('Falling back to a full marketplace checkout', {
      errorName: error instanceof Error ? error.name : 'Unknown error',
    });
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

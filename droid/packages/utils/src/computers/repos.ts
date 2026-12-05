import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

import {
  ComputerRepositoryCheckoutSource,
  DEFAULT_REMOTE_USER,
} from '@factory/common/api/v0/computers';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { IntegrationType } from '@factory/common/integrations';

import { GENERATED_CHECKOUT_FOLDER_MAX_LENGTH } from './constants';

import type { ComputerRepositoryCheckoutPlan } from './types';
import type { ComputerRepositoryCheckout } from '@factory/common/api/v0/computers';
import type { FactoryRepository } from '@factory/common/repositories';

/**
 * Subdirectory under the remote user's home into which provisioning clones
 * the computer's selected repos. Single-sourced here so the backend cloning
 * step and the wire serialization that surfaces those directories to clients
 * (e.g. the new-session "Projects" dropdown) can never drift apart.
 */
const REPOS_SUBDIR = 'repos';

const SAFE_CLONE_URL_PATTERN = /^[a-zA-Z0-9+.\-@:/_]+$/;

/**
 * Checks whether a clone URL excludes credentials and shell syntax. Use before
 * constructing a clone command from an external URL.
 */
export function isSafeCloneUrl(url: string): boolean {
  if (url.length === 0) return false;
  if (!SAFE_CLONE_URL_PATTERN.test(url)) return false;
  if (!url.includes('://')) return true;

  try {
    const parsed = new URL(url);
    if (parsed.password !== '') return false;
    return parsed.protocol === 'ssh:' || parsed.username === '';
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
}

/** Preserve unknown path identity unless the caller establishes clone aliases. */
export function getRepositoryIdentity(
  url: string,
  {
    integration,
    allowCloneSuffixAlias = false,
  }: {
    integration?: IntegrationType;
    allowCloneSuffixAlias?: boolean;
  } = {}
): string {
  const trimmed = url.trim();
  const normalized = trimmed
    .replace(/^git@([^:]+):\/?(.+)$/i, 'https://$1/$2')
    .replace(
      /^(?:git\+)?ssh:\/\/(?:git@)?([^/]+)\/(.+)$/i,
      (_, authority: string, repositoryPath: string) =>
        `https://${authority.replace(/:22$/, '')}/${repositoryPath}`
    );
  const match = normalized.match(/^((?:https?|git):\/\/)([^/]+)(\/.*)?$/i);
  if (!match) return trimmed;
  const [, scheme, host, path = ''] = match;
  if (!scheme || !host) return trimmed;
  const lowerScheme = scheme.toLowerCase();
  const githubEnterpriseWeb =
    integration === IntegrationType.GITHUB_ES &&
    (lowerScheme === 'http://' || lowerScheme === 'https://');
  const parsedUrl = URL.canParse(normalized) ? new URL(normalized) : undefined;
  // Keep userinfo visible to callers' existing credential validation.
  const normalizedHost = (
    parsedUrl && !host.includes('@') ? parsedUrl.host : host
  ).toLowerCase();
  const lowerHost = githubEnterpriseWeb
    ? normalizedHost.replace(/:(?:80|443)$/, '')
    : lowerScheme === 'https://'
      ? normalizedHost.replace(/:443$/, '')
      : lowerScheme === 'http://'
        ? normalizedHost.replace(/:80$/, '')
        : lowerScheme === 'git://'
          ? normalizedHost.replace(/:9418$/, '')
          : normalizedHost;
  const publicProvider = ['github.com', 'gitlab.com'].includes(lowerHost);
  const hostname = lowerHost.replace(/:\d+$/, '');
  const azureDevOps =
    integration === IntegrationType.AZURE_DEVOPS ||
    integration === IntegrationType.AZURE_DEVOPS_SERVER ||
    hostname === 'dev.azure.com' ||
    hostname === 'ssh.dev.azure.com' ||
    hostname.endsWith('.visualstudio.com');
  const caseInsensitivePath =
    ['github.com', 'gitlab.com'].includes(hostname) ||
    integration === IntegrationType.GITHUB_ES ||
    integration === IntegrationType.GITLAB_SH ||
    (integration === IntegrationType.BITBUCKET &&
      lowerHost === 'bitbucket.org');
  const hasCloneAliases =
    !azureDevOps &&
    (caseInsensitivePath ||
      allowCloneSuffixAlias ||
      integration === IntegrationType.BITBUCKET ||
      integration === IntegrationType.BITBUCKET_DC);
  const identityPath = /^https?:\/\//i.test(trimmed)
    ? path.replace(/%[0-9a-f]{2}/gi, (escape) => {
        const decoded = String.fromCharCode(
          Number.parseInt(escape.slice(1), 16)
        );
        return /^[A-Za-z0-9._~-]$/.test(decoded) ? decoded : escape;
      })
    : path;
  // SSH can address the same nonbare repository through its Git directory.
  const cloneSuffix = /^(?:git@|(?:git\+)?ssh:\/\/)/i.test(trimmed)
    ? /\/?\.git(?:\/\.git)?$/i
    : /\.git$/i;
  const repositoryPath = hasCloneAliases
    ? identityPath.replace(/\/+$/, '').replace(cloneSuffix, '')
    : identityPath;
  const canonicalPath = caseInsensitivePath
    ? repositoryPath.toLowerCase()
    : integration === IntegrationType.AZURE_DEVOPS &&
        lowerHost === 'dev.azure.com'
      ? repositoryPath.replace(/^\/[^/]+/, (organization) =>
          organization.toLowerCase()
        )
      : repositoryPath;
  const canonicalScheme =
    publicProvider || githubEnterpriseWeb ? 'https://' : lowerScheme;
  return `${canonicalScheme}${lowerHost}${canonicalPath}`;
}

type RepositoryIdentityMetadata = readonly Pick<
  FactoryRepository,
  'url' | 'integration'
>[];

const EMPTY_REPOSITORY_IDENTITY_RESOLVER = (url: string): string =>
  getRepositoryIdentity(url);

const MIN_IDENTITY_CACHE_ENTRIES = 4096;

function extractRepositoryHost(identity: string): string | undefined {
  return identity.match(/^[a-z]+:\/\/([^/]+)/i)?.[1];
}

function buildRepositoryIdentityResolver(
  integrationsByHost: ReadonlyMap<string, IntegrationType | undefined>,
  allowCloneSuffixAlias: boolean,
  maxCacheEntries: number
): (url: string) => string {
  const resolvedByUrl = new Map<string, string>();
  return (url) => {
    const cached = resolvedByUrl.get(url);
    if (cached !== undefined) return cached;
    const baseIdentity = getRepositoryIdentity(url);
    const host = extractRepositoryHost(baseIdentity);
    const integration = host ? integrationsByHost.get(host) : undefined;
    const identity =
      integration === undefined
        ? baseIdentity
        : getRepositoryIdentity(url, {
            integration,
            // Discovery supplies provider identity, not permission to access another repository.
            // Missing or conflicting provider metadata cannot establish clone-suffix equivalence.
            allowCloneSuffixAlias,
          });
    if (resolvedByUrl.size < maxCacheEntries) {
      resolvedByUrl.set(url, identity);
    }
    return identity;
  };
}

/**
 * Builds a per-call URL identity resolver backed by host-scoped provider
 * metadata and a bounded lookup cache. Prefer this over calling
 * `getRepositoryIdentity` directly when matching or deduplicating a batch of
 * URLs against discovered account repositories.
 *
 * When `repositoryMetadata` maps a host to a single unambiguous
 * `IntegrationType`, the resolver applies that provider's identity rules and
 * optional clone-suffix aliasing (`allowCloneSuffixAlias`, enabled by default).
 * Hosts with missing or conflicting provider metadata fall back to base
 * `getRepositoryIdentity(url)` without extra host-specific aliasing.
 *
 * Identity equivalence only correlates repository URLs; it never authorizes
 * access to a repository.
 */
export function createRepositoryIdentityResolver(
  repositoryMetadata: RepositoryIdentityMetadata = [],
  allowCloneSuffixAlias = true
): (url: string) => string {
  if (repositoryMetadata.length === 0) {
    return EMPTY_REPOSITORY_IDENTITY_RESOLVER;
  }

  const integrationsByHost = new Map<string, IntegrationType | undefined>();
  for (const { url, integration } of repositoryMetadata) {
    const host = extractRepositoryHost(getRepositoryIdentity(url));
    if (!host) continue;
    integrationsByHost.set(
      host,
      !integrationsByHost.has(host) ||
        integrationsByHost.get(host) === integration
        ? integration
        : undefined
    );
  }

  const maxCacheEntries = Math.max(
    repositoryMetadata.length * 4,
    MIN_IDENTITY_CACHE_ENTRIES
  );
  return buildRepositoryIdentityResolver(
    integrationsByHost,
    allowCloneSuffixAlias,
    maxCacheEntries
  );
}

/**
 * Absolute base directory under which provisioning clones a managed
 * computer's selected repos.
 */
export function getReposBaseDir(
  remoteUser: string = DEFAULT_REMOTE_USER
): string {
  return `/home/${remoteUser}/${REPOS_SUBDIR}`;
}

/**
 * Derive the directory name `git clone` would create for a clone URL: the
 * final path segment with a trailing `.git` removed. Template builds historically
 * strip the suffix case-insensitively and pass an explicit checkout path. Opt
 * into case-sensitive stripping for clones that let Git choose the directory.
 *
 * Handles https/git/ssh URLs as well as scp-like `git@host:org/repo.git`.
 * Returns undefined when no usable name can be derived.
 */
export function deriveClonedRepoName(
  cloneUrl: string,
  { caseSensitiveGitSuffix = false }: { caseSensitiveGitSuffix?: boolean } = {}
): string | undefined {
  const trimmed = cloneUrl.trim().replace(/\/+$/, '');
  if (trimmed.length === 0) return undefined;

  // Drop query/fragment so we never surface tokens or other metadata that
  // may ride along on the clone URL in the derived directory path.
  const withoutQueryOrFragment = trimmed.replace(/[?#].*$/, '');
  // Git treats a URL ending in /.git as its parent repository directory.
  const repositoryPath = caseSensitiveGitSuffix
    ? withoutQueryOrFragment.replace(/\/+\.git$/, '')
    : withoutQueryOrFragment;

  let lastSegment = repositoryPath.split('/').pop() ?? '';
  // scp-like syntax with no path slash (`git@host:repo.git`) keeps the
  // host:repo in one segment; take the part after the last colon. Only
  // apply to scp-like inputs — scheme URLs can legally contain ':' in the
  // path, so splitting on it would mis-parse the repo name.
  if (!withoutQueryOrFragment.includes('://') && lastSegment.includes(':')) {
    lastSegment = lastSegment.split(':').pop() ?? '';
  }

  const name = lastSegment.replace(
    caseSensitiveGitSuffix ? /\.git$/ : /\.git$/i,
    ''
  );
  // Reject traversal-friendly names so a crafted URL can't produce a path
  // that escapes the repos base directory.
  if (name === '.' || name === '..') return undefined;
  return name.length > 0 ? name : undefined;
}

/**
 * Resolve the absolute working directories of the repos a managed computer
 * cloned during provisioning, in clone order and de-duplicated. Used to
 * pre-fill the new-session "Projects" dropdown so a freshly provisioned
 * computer surfaces its repos before any session has run there.
 */
export function getClonedRepoDirectories(
  repos: ReadonlyArray<string> | undefined,
  remoteUser: string = DEFAULT_REMOTE_USER
): string[] {
  if (!repos || repos.length === 0) return [];

  const baseDir = getReposBaseDir(remoteUser);
  const seen = new Set<string>();
  const directories: string[] = [];
  for (const url of repos) {
    const name = deriveClonedRepoName(url);
    if (!name) continue;
    const dir = `${baseDir}/${name}`;
    if (seen.has(dir)) continue;
    seen.add(dir);
    directories.push(dir);
  }
  return directories;
}

/** Assigned paths are authoritative, including an explicitly empty manifest. */
export function resolveClonedRepoDirectories(
  provisioning: {
    repos?: ReadonlyArray<string>;
    repositoryCheckouts?: ReadonlyArray<ComputerRepositoryCheckout>;
  },
  remoteUser: string = DEFAULT_REMOTE_USER
): string[] {
  return (
    provisioning.repositoryCheckouts?.map((checkout) => checkout.path) ??
    getClonedRepoDirectories(provisioning.repos, remoteUser)
  );
}

/** Record existing clone semantics, without assigning a different destination. */
export function buildComputerRepositoryCheckouts({
  templateCheckouts = [],
  additionalRepositories = [],
}: {
  templateCheckouts?: ReadonlyArray<ComputerRepositoryCheckout>;
  additionalRepositories?: ReadonlyArray<string>;
}): ComputerRepositoryCheckout[] {
  const baseDir = getReposBaseDir();
  return [
    ...templateCheckouts,
    ...additionalRepositories.flatMap((repoUrl) => {
      const name = deriveClonedRepoName(repoUrl, {
        caseSensitiveGitSuffix: true,
      });
      return name
        ? [
            {
              repoUrl,
              path: `${baseDir}/${name}`,
              source: ComputerRepositoryCheckoutSource.Addition,
            },
          ]
        : [];
    }),
  ];
}

// ASCII-only components keep this filesystem byte limit unambiguous. Valid
// ordinary Git-native folders must not inherit Environment's shorter name limit.
const CHECKOUT_COMPONENT_MAX_LENGTH = 255;

type CheckoutCandidate = {
  repoUrl: string;
  source: ComputerRepositoryCheckoutSource;
  identity: string;
  host: string;
  withoutHost: string;
  namespace: string;
  name: string;
  qualifiedName: string;
  qualification: 'ordinary' | 'namespace' | 'host';
  hashLength: number;
};

function isSafeCheckoutSegment(segment: string): boolean {
  return (
    segment !== '.' &&
    segment !== '..' &&
    segment.length <= CHECKOUT_COMPONENT_MAX_LENGTH &&
    /^[A-Za-z0-9+._-]+$/.test(segment)
  );
}

/** Validate the raw path before URL parsing can erase dot segments. */
function checkoutRepositoryParts(
  repoUrl: string,
  {
    allowCloneSuffixAlias = true,
    identity = getRepositoryIdentity(repoUrl, { allowCloneSuffixAlias }),
  }: { allowCloneSuffixAlias?: boolean; identity?: string } = {}
):
  | {
      identity: string;
      host: string;
      withoutHost: string;
      segments: string[];
    }
  | undefined {
  if (
    repoUrl.length > 4096 ||
    /[\s\\?#]/.test(repoUrl) ||
    [...repoUrl].some(
      (character) =>
        character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
    )
  )
    return undefined;

  const match = identity.match(/^((?:https?|git):\/\/)([^/]+)\/(.+)$/i);
  const rawPath = repoUrl.includes('://')
    ? repoUrl.match(/^[a-z][a-z0-9+.-]*:\/\/[^/]+\/(.+)$/i)?.[1]
    : repoUrl.match(/^git@[^:]+:\/?(.+)$/i)?.[1];
  if (!match || !rawPath || !URL.canParse(identity)) return undefined;
  const parsed = new URL(identity);
  if (
    parsed.username ||
    parsed.password ||
    (!parsed.hostname.startsWith('[') &&
      !/^[A-Za-z0-9._-]+$/.test(parsed.hostname))
  )
    return undefined;

  let segments: string[];
  try {
    segments = rawPath.replace(/\/$/, '').split('/').map(decodeURIComponent);
  } catch (error) {
    if (error instanceof URIError) return undefined;
    throw error;
  }
  if (
    segments.some(
      (segment) =>
        segment === '' ||
        segment === '.' ||
        segment === '..' ||
        /[\\/]|%[0-9a-f]{2}/i.test(segment) ||
        [...segment].some(
          (character) =>
            character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
        )
    )
  )
    return undefined;

  const repositorySegment = segments.at(-1);
  if (
    repositorySegment === undefined ||
    (!isSafeCheckoutSegment(repositorySegment) &&
      !(
        /\.git$/i.test(repositorySegment) &&
        isSafeCheckoutSegment(repositorySegment.slice(0, -4))
      ))
  )
    return undefined;

  // Only generated namespace labels are sanitized. Repository identities,
  // clone URLs, and ordinary Git-native checkout names remain unchanged.
  segments = segments.map((segment, index) =>
    index < segments.length - 1
      ? segment.replace(/[^A-Za-z0-9._-]/g, '-')
      : segment
  );

  const [, scheme, host, path] = match;
  if (!scheme || !host || !path) return undefined;
  return {
    identity,
    host,
    withoutHost: `${scheme}${path}`,
    segments,
  };
}

/** New paths avoid case-folded collisions; frozen Linux paths keep their case. */
export function checkoutPathsOverlap(
  first: string,
  second: string,
  { caseSensitive = false }: { caseSensitive?: boolean } = {}
): boolean {
  const firstPath = first.replace(/\/+$/, '');
  const secondPath = second.replace(/\/+$/, '');
  const a = caseSensitive ? firstPath : firstPath.toLowerCase();
  const b = caseSensitive ? secondPath : secondPath.toLowerCase();
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function isValidPinnedCheckoutPath(path: string): boolean {
  const prefix = `${getReposBaseDir()}/`;
  return (
    path.length < 4096 &&
    path.startsWith(prefix) &&
    path.slice(prefix.length).split('/').every(isSafeCheckoutSegment)
  );
}

function withCheckoutIdentitySuffix(
  candidate: CheckoutCandidate,
  hashLength: number
): CheckoutCandidate {
  const suffix = bytesToHex(sha256(candidate.identity)).slice(0, hashLength);
  return {
    ...candidate,
    hashLength,
    name: `${candidate.qualifiedName.slice(0, GENERATED_CHECKOUT_FOLDER_MAX_LENGTH - hashLength - 2)}--${suffix}`,
  };
}

function qualifyCheckout(
  candidate: CheckoutCandidate,
  name: string,
  qualification: CheckoutCandidate['qualification']
): CheckoutCandidate {
  const qualified = { ...candidate, name, qualifiedName: name, qualification };
  return qualification !== 'ordinary' &&
    name.length > GENERATED_CHECKOUT_FOLDER_MAX_LENGTH
    ? withCheckoutIdentitySuffix(qualified, 12)
    : qualified;
}

/**
 * Pure, browser-safe allocation. A caller supplies the resolved value of the
 * single rollout flag; omission stays off. Only providers that can execute
 * explicit destinations may call this. Existing manifests are
 * pinned reservations, never inputs to rename.
 */
export function planComputerRepositoryCheckouts({
  repositories,
  repositoryMetadata,
  pinnedCheckouts = [],
  collisionHandlingEnabled = FactoryFeatureFlags
    .RepositoryCheckoutCollisionHandling.defaultValue,
}: {
  repositories: ReadonlyArray<{
    repoUrl: string;
    source: ComputerRepositoryCheckoutSource;
  }>;
  pinnedCheckouts?: ReadonlyArray<ComputerRepositoryCheckout>;
  repositoryMetadata?: readonly Pick<
    FactoryRepository,
    'url' | 'integration'
  >[];
  collisionHandlingEnabled?: boolean;
}): ComputerRepositoryCheckoutPlan {
  const pinnedPaths = pinnedCheckouts.map(({ path }) => path);
  if (pinnedPaths.some((path) => !isValidPinnedCheckoutPath(path))) {
    return { success: false, reason: 'invalid_pinned_path' };
  }
  if (
    pinnedPaths.some((checkout, index) =>
      pinnedPaths
        .slice(index + 1)
        .some((path) =>
          checkoutPathsOverlap(checkout, path, { caseSensitive: true })
        )
    )
  )
    return { success: false, reason: 'overlapping_pinned_paths' };

  const identityFor = createRepositoryIdentityResolver(repositoryMetadata);
  const identities = new Set<string>();
  const pinnedUrls = new Set<string>();
  for (const { repoUrl } of pinnedCheckouts) {
    // Frozen manifests keep the identity contract under which they were saved.
    // Only exact repeated URLs are duplicates in a saved manifest.
    const parts = checkoutRepositoryParts(repoUrl, {
      allowCloneSuffixAlias: false,
    });
    if (!parts) return { success: false, reason: 'invalid_repository' };
    if (pinnedUrls.has(repoUrl))
      return { success: false, reason: 'duplicate_repository' };
    pinnedUrls.add(repoUrl);
    identities.add(identityFor(repoUrl));
  }
  const initial: CheckoutCandidate[] = [];
  for (const { repoUrl, source } of repositories) {
    const parts = checkoutRepositoryParts(repoUrl, {
      identity: identityFor(repoUrl),
    });
    if (!parts) return { success: false, reason: 'invalid_repository' };
    if (identities.has(parts.identity))
      return { success: false, reason: 'duplicate_repository' };
    identities.add(parts.identity);
    const caseSensitiveGitSuffix =
      source === ComputerRepositoryCheckoutSource.Addition;
    const name = deriveClonedRepoName(repoUrl, { caseSensitiveGitSuffix });
    if (!name || !isSafeCheckoutSegment(name))
      return { success: false, reason: 'invalid_repository' };
    const segments =
      caseSensitiveGitSuffix && parts.segments.at(-1) === '.git'
        ? parts.segments.slice(0, -1)
        : parts.segments;
    initial.push({
      identity: parts.identity,
      host: parts.host,
      withoutHost: parts.withoutHost,
      namespace: [...segments.slice(0, -1), name].join('--'),
      name,
      repoUrl,
      source,
      qualifiedName: name,
      qualification: 'ordinary',
      hashLength: 0,
    });
  }
  const baseDir = getReposBaseDir();
  const conflictsWithPinned = (name: string) =>
    pinnedPaths.some((path) =>
      checkoutPathsOverlap(`${baseDir}/${name}`, path)
    );
  const ordinaryColliders = initial.map(
    (candidate, index) =>
      conflictsWithPinned(candidate.name) ||
      initial.some(
        (other, otherIndex) =>
          index !== otherIndex &&
          checkoutPathsOverlap(candidate.name, other.name)
      )
  );
  if (!collisionHandlingEnabled && ordinaryColliders.some(Boolean)) {
    return { success: false, reason: 'collision_handling_disabled' };
  }
  let candidates = initial.map((candidate, index) =>
    qualifyCheckout(
      candidate,
      ordinaryColliders[index] ? candidate.namespace : candidate.name,
      ordinaryColliders[index] ? 'namespace' : 'ordinary'
    )
  );

  // Every pass upgrades all affected candidates together. A noncolliding
  // ordinary folder is a reservation too, so generated names cannot claim it.
  // Namespace -> host (only host/port differs) -> increasingly long stable ID.
  for (let pass = 0; pass < 20; pass++) {
    const current = candidates;
    const conflicts = current.map((candidate, index) => ({
      pinned: conflictsWithPinned(candidate.name),
      others: current.filter(
        (other, otherIndex) =>
          index !== otherIndex &&
          checkoutPathsOverlap(candidate.name, other.name)
      ),
    }));
    if (
      conflicts.every(({ pinned, others }) => !pinned && others.length === 0)
    ) {
      return {
        success: true,
        checkouts: [
          ...pinnedCheckouts,
          ...candidates.map(({ repoUrl, source, name }) => ({
            repoUrl,
            source,
            path: `${baseDir}/${name}`,
          })),
        ],
      };
    }
    const next: CheckoutCandidate[] = [];
    for (const [index, candidate] of candidates.entries()) {
      const conflict = conflicts[index];
      if (
        !conflict ||
        (!conflict.pinned && conflict.others.length === 0) ||
        (candidate.qualification === 'ordinary' && candidate.hashLength === 0)
      ) {
        next.push(candidate);
      } else if (
        candidate.qualification === 'namespace' &&
        candidate.hashLength === 0 &&
        !conflict.pinned &&
        conflict.others.every(
          (other) =>
            other.qualification !== 'ordinary' &&
            other.withoutHost === candidate.withoutHost &&
            other.host !== candidate.host
        )
      ) {
        const host = candidate.host
          .replace(/:/g, '--')
          .replace(/[^A-Za-z0-9._-]/g, '-');
        next.push(
          qualifyCheckout(candidate, `${host}--${candidate.namespace}`, 'host')
        );
      } else if (candidate.hashLength < 64) {
        next.push(
          withCheckoutIdentitySuffix(
            candidate,
            candidate.hashLength === 0 ? 12 : candidate.hashLength + 4
          )
        );
      } else {
        return { success: false, reason: 'unresolvable_collision' };
      }
    }
    candidates = next;
  }
  return { success: false, reason: 'unresolvable_collision' };
}

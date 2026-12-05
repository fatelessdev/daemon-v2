import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { writeFile as writeFileAtomic } from 'atomically';
import { z } from 'zod';

import {
  GIT_SUBDIR_ROOT_PATHS,
  LocalMarketplaceSource,
  MARKETPLACE_MANIFEST_PATHS,
  MarketplaceEntry,
  MarketplaceManifest,
  MarketplaceManifestSchema,
  MarketplacePluginEntry,
  MarketplaceSource,
  MarketplaceSourceSchema,
  NpmMarketplacePluginSourceSchema,
} from '@factory/common/settings';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logException, logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getRemoteHost } from '@factory/utils/git';
import {
  getGitHubRepoFromGitUrl,
  parseMarketplaceSource as parseMarketplaceSourceCanonical,
  redactGitUrl,
  redactGitUrlsInText,
  stripQueryAndFragment,
  toClassifiedError,
  toRedactedGitError,
} from '@factory/utils/settings';

import { directoryExists } from '../../frontmatter/src';
import { expandTilde, resolveRealPath } from '../../shell/src';
import {
  isPathDescendant,
  isPathEqualOrDescendant,
} from '../../shell/src/path-comparison';
import { isSupportedArchiveSource } from './archivePluginInstaller';
import {
  GITHUB_REPOSITORY_ACCESS_DENIED_PATTERN,
  MARKETPLACE_NOT_APPROVED_ERROR,
  MARKETPLACE_UPDATE_ERROR,
} from './constants';
import { GitProtocol, PluginFailureReason } from './enums';
import { getGitUrlFromSource } from './getGitUrlFromSource';
import { getMarketplaceNameFromSource } from './getMarketplaceNameFromSource';
import {
  configureMarketplaceSparseCheckout,
  fetchGitRevision,
} from './gitCloneOptions';
import { boundGitOperation, findGitOnPath, isGitTimeoutError } from './gitEnv';
import {
  classifyPluginFailure,
  isDurablePluginFailure,
} from './pluginFailureReason';
import { parsePluginId } from './pluginId';
import {
  areMarketplaceNamesEquivalent,
  PluginRegistry,
} from './PluginRegistry';
import {
  GitCloneRefOptions,
  MarketplaceOperationResult,
  MarketplaceRegistration,
  type ArchiveSourceTag,
  type PluginOperationOptions,
} from './types';

function getErrorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Unknown error';
}

function getFileSystemErrorCode(error: unknown): string | undefined {
  return error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
}

function redactUrl(url: string): string {
  return redactGitUrl(url, () =>
    logWarn('Unable to parse URL while redacting credentials')
  );
}

/**
 * Coerce a git/network failure into text that is safe to display, stripping
 * credentials (and queries/fragments) from any remote URL git echoed into the
 * message. Apply to git errors before they are classified, logged, or stored
 * on failure records surfaced to users.
 */
export function sanitizeGitError(error: unknown): string {
  return redactGitUrlsInText(
    error instanceof Error ? error.message : String(error ?? 'unknown')
  );
}

/**
 * The single canonical rendering of a marketplace source for display:
 * `github:`/`local:` prefixed forms, or the credential-redacted git URL
 * (git-subdir sources append `:<path>` unless the subdir is a repo root).
 * Use for user-facing output only: it removes credentials, queries and
 * fragments but is neither a terminal-safe string (CLI callers sanitize on
 * top) nor a source identity (see `getMarketplaceSourceIdentityHash`).
 */
export function formatMarketplaceSourceForDisplay(
  source: MarketplaceSource
): string {
  if (source.source === 'github') {
    return `github:${stripQueryAndFragment(source.repo)}`;
  }
  if (source.source === 'local') {
    return `local:${source.path}`;
  }
  if (source.source === 'git-subdir') {
    const subdir = GIT_SUBDIR_ROOT_PATHS.has(source.path)
      ? ''
      : `:${source.path}`;
    return `${redactUrl(source.url)}${subdir}`;
  }
  return redactUrl(source.url);
}

const GIT_ACCESS_FAILURE_MESSAGE =
  "The repository does not exist, or you don't have access to it.";

const GIT_DOWNLOAD_TIMEOUT_MESSAGE = 'The download timed out.';
const GIT_DOWNLOAD_FAILURE_MESSAGE = 'The download failed.';

/**
 * Conditional because the same 403 reaches a personal token without the
 * repository, and nothing here can tell which credential Git used.
 */
const GITHUB_APP_ACCESS_HINT =
  " If Git on this computer uses Factory's GitHub connection, the Factory GitHub App installation must have access to this repository. Ask a GitHub organization owner to grant it, or reconnect GitHub in Factory if the grant is already in place.";

const SSH_HOST_KEY_FAILURE_MESSAGE =
  "The server's SSH host key doesn't match the one in known_hosts. Someone may be intercepting the connection. Confirm the new key with your Git host before you update known_hosts.";

/**
 * The credential hint, led by a space, for a source on a remote host;
 * credentials cannot repair a local repository.
 */
function getGitAccessHint(source: MarketplaceSource): string {
  const url = getGitUrlFromSource(source, GitProtocol.HTTPS);
  return getRemoteHost(redactGitUrl(url))
    ? ' Check the repository URL and your Git credentials.'
    : '';
}

function getGitAccessGuidance(
  sanitizedError: string,
  source: MarketplaceSource
): string {
  const appHint = GITHUB_REPOSITORY_ACCESS_DENIED_PATTERN.test(sanitizedError)
    ? GITHUB_APP_ACCESS_HINT
    : '';
  return `${getGitAccessHint(source)}${appHint}`;
}

type MarketplaceAcquisitionFailure = {
  label: string;
  safeUrl: string;
  message: string;
  reason: PluginFailureReason;
  error: unknown;
};

const PRE_ACCESS_FAILURE_REASONS: ReadonlySet<PluginFailureReason> = new Set([
  PluginFailureReason.AuthDenied,
  PluginFailureReason.RepoNotFound,
  PluginFailureReason.Network,
  PluginFailureReason.Timeout,
]);

function failedBeforeRepositoryAccess(
  failure: MarketplaceAcquisitionFailure
): boolean {
  return (
    isGitTimeoutError(failure.error) ||
    PRE_ACCESS_FAILURE_REASONS.has(failure.reason)
  );
}

/**
 * Whether a git failure gets the access message and credential guidance. A
 * private repository reads as not found to an unauthenticated client, so both
 * reasons count.
 */
function isGitAccessFailure(reason: PluginFailureReason): boolean {
  return (
    reason === PluginFailureReason.AuthDenied ||
    reason === PluginFailureReason.RepoNotFound
  );
}

/**
 * The failure to report from a source's git attempts. A rejected SSH host key
 * outranks everything, since it may mean interception. Otherwise an HTTPS
 * access rejection is the actionable one when the SSH fallback never reached
 * the repository either. A failure after SSH got in, such as a full disk
 * during checkout, is reported as it is.
 */
export function getReportedGitFailure(
  failures: readonly MarketplaceAcquisitionFailure[]
): MarketplaceAcquisitionFailure | undefined {
  const hostKeyFailure = failures.find(
    (failure) => failure.reason === PluginFailureReason.HostKey
  );
  if (hostKeyFailure) return hostKeyFailure;
  const lastFailure = failures.at(-1);
  const accessFailure = failures.find((failure) =>
    isGitAccessFailure(failure.reason)
  );
  return accessFailure &&
    lastFailure &&
    failedBeforeRepositoryAccess(lastFailure)
    ? accessFailure
    : lastFailure;
}

/**
 * User-facing text for an actionable git download failure: a rejected SSH
 * host key (a possible interception) or an access failure with the credential
 * hint. Returns undefined otherwise, so callers keep their own wording.
 */
export function describeGitDownloadFailure(
  error: unknown,
  source: MarketplaceSource
): { message: string; reason: PluginFailureReason } | undefined {
  const sanitizedError = sanitizeGitError(error);
  const reason = classifyPluginFailure(sanitizedError);
  if (reason === PluginFailureReason.HostKey) {
    return { message: SSH_HOST_KEY_FAILURE_MESSAGE, reason };
  }
  if (!isGitAccessFailure(reason)) {
    return undefined;
  }
  return {
    message: `${GIT_ACCESS_FAILURE_MESSAGE}${getGitAccessGuidance(sanitizedError, source)}`,
    reason,
  };
}

/** Read Git checkout options off a marketplace source (local has none). */
function getSourceGitOptions(source: MarketplaceSource): GitCloneRefOptions {
  if (source.source === 'local') {
    return {};
  }
  return { ref: source.ref, sha: source.sha };
}

/**
 * How long a marketplace's last successful update suppresses the next
 * automatic one. A sync triggered by unrelated config drift (a rebound
 * relative marketplace, a newly enabled plugin) would otherwise re-fetch every
 * registered marketplace. An explicit `droid plugin marketplace update` is not
 * automatic and always fetches.
 */
const MARKETPLACE_AUTO_UPDATE_MIN_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * Whether the automatic update policy would refresh this marketplace now: its
 * auto-update is on (absent reads as on) and its last update aged out of the
 * freshness window. A missing, unparseable or future `lastUpdated` (clock
 * skew, restored VM snapshot) reads as due so a bad timestamp cannot pin an
 * entry forever.
 */
export function isMarketplaceAutoUpdateDue(entry: MarketplaceEntry): boolean {
  if (entry.autoUpdate === false) return false;
  const age = Date.now() - Date.parse(entry.lastUpdated);
  return !(age >= 0 && age < MARKETPLACE_AUTO_UPDATE_MIN_INTERVAL_MS);
}

/**
 * Fetch the source's revision into `directory` and check out only the
 * directories its manifest needs; tree inference and checkout stay local.
 */
async function acquireMarketplaceCheckout({
  url,
  directory,
  source,
  signal,
}: {
  url: string;
  directory: string;
  source: MarketplaceSource;
  signal?: AbortSignal;
}): Promise<void> {
  signal?.throwIfAborted();
  const { git, revision } = await fetchGitRevision({
    url,
    directory,
    signal,
    ...getSourceGitOptions(source),
  });
  await configureMarketplaceSparseCheckout(git, {
    revision,
    marketplacePath: source.source === 'git-subdir' ? source.path : undefined,
  });
  await git.reset(['--hard', revision]);
}

async function attemptMarketplaceCheckout({
  label,
  url,
  directory,
  source,
  checkout,
  signal,
}: {
  label: string;
  url: string;
  directory: string;
  source: MarketplaceSource;
  checkout: (cloneUrl: string) => Promise<void>;
  signal?: AbortSignal;
}): Promise<MarketplaceAcquisitionFailure | undefined> {
  try {
    await checkout(url);
    logInfo('Git clone succeeded', { type: source.source, state: label });
    return undefined;
  } catch (error) {
    await fs.promises.rm(directory, { recursive: true, force: true });
    signal?.throwIfAborted();
    const sanitizedError = sanitizeGitError(error);
    const reason = isGitTimeoutError(error)
      ? PluginFailureReason.Timeout
      : classifyPluginFailure(sanitizedError);
    const message =
      reason === PluginFailureReason.Timeout
        ? GIT_DOWNLOAD_TIMEOUT_MESSAGE
        : reason === PluginFailureReason.HostKey
          ? SSH_HOST_KEY_FAILURE_MESSAGE
          : isGitAccessFailure(reason)
            ? GIT_ACCESS_FAILURE_MESSAGE
            : GIT_DOWNLOAD_FAILURE_MESSAGE;
    logWarn('Git clone attempt failed', {
      type: source.source,
      state: label,
      errorMessage: message,
    });
    return { label, safeUrl: redactUrl(url), message, reason, error };
  }
}

/**
 * Failures a second transport cannot repair: the checkout's own prerequisites
 * (a git executable, a writable directory) failed before the remote mattered,
 * so another URL would redo the same local work.
 */
const LOCAL_CHECKOUT_FAILURE_REASONS: ReadonlySet<PluginFailureReason> =
  new Set([PluginFailureReason.Filesystem, PluginFailureReason.GitMissing]);

/**
 * Run `checkout` into an empty `directory` from the source's own URL, not an
 * existing checkout's `origin`, since the registry, provenance hash and org
 * allowlist attest to the source. Only a GitHub repository named without a
 * transport (a `github` source, or a `git-subdir` source whose `url` is the
 * `owner/repo` shorthand) has a real HTTPS<->SSH switch, so only it gets a
 * second attempt, and a local checkout failure ends the attempts early.
 */
export async function acquireGitSource(
  source: MarketplaceSource,
  directory: string,
  checkout: (cloneUrl: string) => Promise<void>,
  signal?: AbortSignal
): Promise<MarketplaceAcquisitionFailure[]> {
  const httpsUrl = getGitUrlFromSource(source, GitProtocol.HTTPS);
  const sshUrl = getGitUrlFromSource(source, GitProtocol.SSH);
  const attempts = [{ label: 'HTTPS', url: httpsUrl }];
  if (sshUrl !== httpsUrl) {
    attempts.push({ label: 'SSH', url: sshUrl });
  }
  logInfo('Starting git clone', {
    type: source.source,
    count: attempts.length,
  });

  const failures: MarketplaceAcquisitionFailure[] = [];
  for (const { label, url } of attempts) {
    const failure = await attemptMarketplaceCheckout({
      label,
      url,
      directory,
      source,
      checkout,
      signal,
    });
    if (!failure) return [];
    failures.push(failure);
    if (LOCAL_CHECKOUT_FAILURE_REASONS.has(failure.reason)) break;
  }
  return failures;
}

function acquireMarketplace(
  source: MarketplaceSource,
  directory: string,
  signal?: AbortSignal
): ReturnType<typeof acquireGitSource> {
  return acquireGitSource(
    source,
    directory,
    (url) =>
      boundGitOperation(
        (attemptSignal) =>
          acquireMarketplaceCheckout({
            url,
            directory,
            source,
            signal: attemptSignal,
          }),
        signal
      ),
    signal
  );
}

function expandPath(inputPath: string): string {
  const expanded = expandTilde(inputPath);
  return expanded === inputPath ? path.resolve(inputPath) : expanded;
}

function normalizeLocalMarketplacePath(inputPath: string): string {
  return path.resolve(expandPath(inputPath));
}

/**
 * Whether a configured source names one fixed location: non-local sources
 * always do, and a local source only when its tilde-expanded path is absolute
 * on this platform (a relative path resolves against the live cwd).
 */
export function isStableLocalMarketplaceSource(
  source: MarketplaceSource
): boolean {
  return source.source !== 'local' || path.isAbsolute(expandTilde(source.path));
}

function serializeMarketplaceSourceIdentity(source: MarketplaceSource): string {
  switch (source.source) {
    case 'github':
      return JSON.stringify([
        source.source,
        source.repo.toLowerCase(),
        source.ref,
        source.sha?.toLowerCase(),
      ]);
    case 'url':
      return JSON.stringify([
        source.source,
        source.url,
        source.ref,
        source.sha?.toLowerCase(),
      ]);
    case 'local':
      return JSON.stringify([
        source.source,
        normalizeLocalMarketplacePath(source.path),
      ]);
    case 'git-subdir':
      return JSON.stringify([
        source.source,
        source.url,
        source.path,
        source.ref,
        source.sha?.toLowerCase(),
      ]);
    default: {
      const exhaustiveCheck: never = source;
      return exhaustiveCheck;
    }
  }
}

/**
 * SHA-256 of a source's canonical identity, recorded on installed plugin
 * entries at install time and compared on load by
 * `isInstalledPluginProvenanceTrusted`. Use the hash whenever the comparison
 * has to survive persistence; compare in-memory sources with
 * `areMarketplaceSourcesEqual`.
 */
export function getMarketplaceSourceIdentityHash(
  source: MarketplaceSource
): string {
  return createHash('sha256')
    .update(serializeMarketplaceSourceIdentity(source))
    .digest('hex');
}

/**
 * Whether two in-memory sources address the same repository/path/pin (source
 * identity). Distinct from `areMarketplaceNamesEquivalent`, which compares
 * registration names only.
 */
export function areMarketplaceSourcesEqual(
  left: MarketplaceSource,
  right: MarketplaceSource
): boolean {
  return (
    left.source === right.source &&
    serializeMarketplaceSourceIdentity(left) ===
      serializeMarketplaceSourceIdentity(right)
  );
}

/** Repository a remote source names; a GitHub clone URL names its shorthand. */
function getAllowlistRepositoryKey(
  source: Exclude<MarketplaceSource, { source: 'local' }>
): string {
  if (source.source === 'github') {
    return JSON.stringify(['github', source.repo.toLowerCase()]);
  }
  const repo = getGitHubRepoFromGitUrl(source.url);
  return repo
    ? JSON.stringify(['github', repo.toLowerCase()])
    : JSON.stringify(['url', source.url]);
}

/** A full commit SHA given as a ref names that commit, so it is the `sha` pin. */
export function pinCommitRef(
  source: Exclude<MarketplaceSource, { source: 'local' }>
): Exclude<MarketplaceSource, { source: 'local' }> {
  const { ref, ...rest } = source;
  if (
    rest.sha !== undefined ||
    ref === undefined ||
    !/^[a-f0-9]{40}$/i.test(ref)
  ) {
    return source;
  }
  return { ...rest, sha: ref.toLowerCase() };
}

/**
 * Whether an organization allowlist entry admits `source`. Every field the
 * entry sets must match, and a GitHub clone URL matches its `owner/repo`
 * shorthand. An entry naming only a ref refuses a `sha`: git checks out the
 * SHA without proving the ref contains it.
 */
export function isMarketplaceSourceAllowedBy(
  allowedEntry: MarketplaceSource,
  candidate: MarketplaceSource | ArchiveSourceTag
): boolean {
  // Entries name repositories and folders, never download URLs, so a strict
  // allowlist admits no archive.
  if (candidate.source === 'archive') return false;
  if (!MarketplaceSourceSchema.safeParse(candidate).success) return false;
  if (allowedEntry.source === 'local' || candidate.source === 'local') {
    return areMarketplaceSourcesEqual(allowedEntry, candidate);
  }
  const allowed = pinCommitRef(allowedEntry);
  const source = pinCommitRef(candidate);
  const allowedSubdir =
    allowed.source === 'git-subdir' ? allowed.path : undefined;
  const sourceSubdir = source.source === 'git-subdir' ? source.path : undefined;
  return (
    allowedSubdir === sourceSubdir &&
    (allowed.ref === undefined || allowed.ref === source.ref) &&
    (allowed.sha === undefined
      ? allowed.ref === undefined || source.sha === undefined
      : allowed.sha.toLowerCase() === source.sha?.toLowerCase()) &&
    getAllowlistRepositoryKey(allowed) === getAllowlistRepositoryKey(source)
  );
}

/**
 * Whether an organization allowlist admits `source`: an absent allowlist
 * admits everything and an empty one admits nothing.
 */
export function isMarketplaceSourceAllowed(
  allowlist: readonly MarketplaceSource[] | undefined,
  source: MarketplaceSource | ArchiveSourceTag
): boolean {
  return (
    allowlist === undefined ||
    allowlist.some((allowed) => isMarketplaceSourceAllowedBy(allowed, source))
  );
}

/**
 * A configured marketplace trusts exactly one case-equivalent registration
 * whose source identity matches; org scope additionally requires the exact
 * configured name.
 */
export function hasTrustedMarketplaceRegistration(
  registrations: ReadonlyArray<MarketplaceRegistration>,
  configured: { name: string; source: MarketplaceSource; scope: SettingsLevel }
): boolean {
  const matching = registrations.filter(({ name }) =>
    areMarketplaceNamesEquivalent(name, configured.name)
  );
  if (matching.length !== 1) {
    return false;
  }
  const [registration] = matching;
  if (registration === undefined) return false;
  if (
    configured.scope === SettingsLevel.Org &&
    registration.name !== configured.name
  ) {
    return false;
  }
  return areMarketplaceSourcesEqual(
    configured.source,
    registration.entry.source
  );
}

/**
 * An installed entry is trusted when its recorded source hash matches the
 * configured source; a hash-less (pre-provenance) entry stays trusted only
 * outside org scope and outside a strict policy.
 */
export function isInstalledPluginProvenanceTrusted(options: {
  entry: { marketplaceSourceHash?: string };
  expectedSourceHash: string;
  scope: SettingsLevel;
  strictPolicyEnabled: boolean;
}): boolean {
  const { entry, expectedSourceHash, scope, strictPolicyEnabled } = options;
  if (entry.marketplaceSourceHash === expectedSourceHash) {
    return true;
  }

  return (
    entry.marketplaceSourceHash === undefined &&
    scope !== SettingsLevel.Org &&
    !strictPolicyEnabled
  );
}

/**
 * Node-side canonical parser: the shared browser-safe parser from
 * `@factory/utils/settings` plus tilde/absolute resolution for `local` paths.
 * Browser callers use the shared parser directly.
 */
export function parseMarketplaceSource(input: string): MarketplaceSource {
  return parseMarketplaceSourceCanonical(input, expandPath);
}

async function fileExistsWithinDirectory(
  directoryPath: string,
  filePath: string
): Promise<boolean> {
  try {
    const [directoryRealPath, fileRealPath, stats] = await Promise.all([
      resolveRealPath(directoryPath),
      resolveRealPath(filePath),
      fs.promises.stat(filePath),
    ]);
    return stats.isFile() && isPathDescendant(fileRealPath, directoryRealPath);
  } catch (error) {
    logWarn('Failed to check marketplace file existence', {
      errorName: error instanceof Error ? error.name : 'Unknown error',
    });
    return false;
  }
}

async function readMarketplaceManifestFromPath(
  installLocation: string
): Promise<MarketplaceManifest | null> {
  let manifestPath: string | undefined;
  for (const manifest of MARKETPLACE_MANIFEST_PATHS) {
    const candidate = path.join(installLocation, manifest);
    if (await fileExistsWithinDirectory(installLocation, candidate)) {
      manifestPath = candidate;
      break;
    }
  }
  if (!manifestPath) {
    logWarn('No marketplace manifest found');
    return null;
  }

  try {
    const content = await fs.promises.readFile(manifestPath, 'utf-8');
    // A UTF-8 BOM is legal in a text file and illegal in JSON, so a manifest
    // saved by a BOM-writing editor would fail every clone of its repository.
    const parsed = JSON.parse(content.replace(/^\uFEFF/, ''));
    const validated = MarketplaceManifestSchema.safeParse(parsed);

    if (!validated.success) {
      logWarn('Invalid marketplace manifest', {
        reason: 'invalid_marketplace_manifest',
      });
      return null;
    }

    for (const plugin of validated.data.plugins) {
      if (
        typeof plugin.source === 'object' &&
        !MarketplaceSourceSchema.safeParse(plugin.source).success &&
        !NpmMarketplacePluginSourceSchema.safeParse(plugin.source).success &&
        !isSupportedArchiveSource(plugin.source)
      ) {
        // The manifest controls both the plugin name and the source label, so
        // neither is safe to record.
        logWarn('Plugin uses unsupported source type and cannot be installed');
      }
    }

    return validated.data;
  } catch (error) {
    // Filesystem error messages and stacks quote the user's manifest path, so
    // telemetry gets a classification instead of either.
    logException(
      toClassifiedError(error, 'Reading a marketplace manifest failed'),
      'Failed to read marketplace manifest',
      { code: getFileSystemErrorCode(error) }
    );
    return null;
  }
}

const STAGING_DIR = '.staging';

const PUBLICATION_MARKER_FILE = 'publication.json';

const PublicationMarkerSchema = z.object({
  name: z.string(),
  repositoryLocation: z.string(),
  backupLocation: z.string(),
  stagedRepositoryLocation: z.string(),
  // Set when the publication also changes the registered source. Until the
  // registration names that source, the backup is the checkout it describes.
  // Cleared once a rollback has removed the replacement, so a restored
  // checkout is never mistaken for it.
  replacementSourceHash: z.string().optional(),
});

type PublicationMarker = z.infer<typeof PublicationMarkerSchema>;

// An interrupted rewrite must never leave a backup behind an unreadable marker.
async function writePublicationMarker(
  stagingRoot: string,
  marker: PublicationMarker
): Promise<void> {
  await writeFileAtomic(
    path.join(stagingRoot, PUBLICATION_MARKER_FILE),
    JSON.stringify(marker)
  );
}

function isMissingFileError(error: unknown): boolean {
  return getFileSystemErrorCode(error) === 'ENOENT';
}

async function readPublicationMarker(
  stagingRoot: string
): Promise<{ exists: boolean; marker: PublicationMarker | null }> {
  try {
    const contents = await fs.promises.readFile(
      path.join(stagingRoot, PUBLICATION_MARKER_FILE),
      'utf-8'
    );
    const marker = PublicationMarkerSchema.safeParse(JSON.parse(contents));
    return { exists: true, marker: marker.success ? marker.data : null };
  } catch (error) {
    const exists = !isMissingFileError(error);
    if (exists) {
      logWarn('Failed to read marketplace publication marker', {
        errorName: getErrorName(error),
      });
    }
    return { exists, marker: null };
  }
}

async function resolveGitMarketplaceRoot(
  cloneLocation: string,
  source: MarketplaceSource
): Promise<string | null> {
  if (source.source !== 'git-subdir') return cloneLocation;

  const resolvedClone = path.resolve(cloneLocation);
  const resolvedRoot = path.resolve(cloneLocation, source.path);
  if (!isPathEqualOrDescendant(resolvedRoot, resolvedClone)) {
    return null;
  }

  try {
    let currentPath = resolvedClone;
    for (const segment of path
      .relative(resolvedClone, resolvedRoot)
      .split(path.sep)) {
      if (segment === '') continue;
      currentPath = path.join(currentPath, segment);
      if ((await fs.promises.lstat(currentPath)).isSymbolicLink()) {
        return null;
      }
    }

    const [cloneRealPath, rootRealPath, stats] = await Promise.all([
      resolveRealPath(resolvedClone),
      resolveRealPath(resolvedRoot),
      fs.promises.stat(resolvedRoot),
    ]);
    if (
      !stats.isDirectory() ||
      !isPathEqualOrDescendant(rootRealPath, cloneRealPath)
    ) {
      return null;
    }
    return resolvedRoot;
  } catch (error) {
    logWarn('Failed to resolve marketplace subdirectory', {
      errorName: error instanceof Error ? error.name : 'Unknown error',
    });
    return null;
  }
}

export class MarketplaceService {
  private registry: PluginRegistry;

  private readonly strictMarketplaces: readonly MarketplaceSource[] | undefined;

  constructor(
    registry: PluginRegistry,
    strictMarketplaces: readonly MarketplaceSource[] | undefined
  ) {
    this.registry = registry;
    this.strictMarketplaces = strictMarketplaces;
  }

  isMarketplaceAllowed(source: MarketplaceSource | ArchiveSourceTag): boolean {
    return isMarketplaceSourceAllowed(this.strictMarketplaces, source);
  }

  async addMarketplace(
    source: MarketplaceSource,
    requestedName?: string,
    options: PluginOperationOptions = {}
  ): Promise<MarketplaceOperationResult> {
    options.signal?.throwIfAborted();
    if (!this.isMarketplaceAllowed(source)) {
      return {
        success: false,
        error: MARKETPLACE_NOT_APPROVED_ERROR,
        reason: PluginFailureReason.OrgPolicyDenied,
      };
    }

    const name = requestedName ?? getMarketplaceNameFromSource(source);

    // Validate name is safe (prevent path traversal and, for `__proto__`,
    // prototype pollution of the known-marketplaces registry object)
    if (
      !name ||
      name === '.' ||
      name === '..' ||
      name === '__proto__' ||
      name.includes('/') ||
      name.includes('\\')
    ) {
      return {
        success: false,
        error: 'Invalid marketplace name derived from input',
      };
    }

    return await this.registry.withMarketplaceMutationLock(
      name,
      async () => {
        options.signal?.throwIfAborted();
        const existing = await this.registry.getMarketplace(name);
        if (existing) {
          return {
            success: false,
            error: areMarketplaceSourcesEqual(existing.source, source)
              ? `Marketplace "${name}" already exists`
              : `Marketplace "${name}" is already registered from a different source (${formatMarketplaceSourceForDisplay(existing.source)}). To switch, run \`droid plugin marketplace remove ${name}\` and add it again.`,
          };
        }

        // Handle local marketplace sources
        if (source.source === 'local') {
          await options.authorization?.prepare();
          options.signal?.throwIfAborted();
          return await this.addLocalMarketplace(
            source.path,
            name,
            source,
            options
          );
        }

        // Handle git-based marketplace sources (github, url)
        await this.recoverInterruptedPublication(name);
        return await this.addGitMarketplace(name, source, options);
      },
      options.signal
    );
  }

  private async addLocalMarketplace(
    localPath: string,
    name: string,
    source: MarketplaceSource,
    options: PluginOperationOptions
  ): Promise<MarketplaceOperationResult> {
    const validationError =
      await this.getLocalMarketplaceValidationError(localPath);
    if (validationError) {
      return { success: false, error: validationError };
    }

    const entry: MarketplaceEntry = {
      source,
      installLocation: localPath,
      lastUpdated: new Date().toISOString(),
      autoUpdate: true,
    };

    await this.registry.addMarketplace(name, entry, options);

    return { success: true, name };
  }

  private async getLocalMarketplaceValidationError(
    localPath: string
  ): Promise<string | null> {
    try {
      const stats = await fs.promises.stat(localPath);
      if (!stats.isDirectory()) {
        return 'The local marketplace path is not a directory.';
      }
    } catch (err) {
      logWarn('Failed to stat local marketplace path', {
        errorName: err instanceof Error ? err.name : 'Unknown error',
      });
      return 'The local marketplace directory was not found.';
    }

    const manifest = await readMarketplaceManifestFromPath(localPath);
    if (!manifest) {
      return "This doesn't appear to be a valid marketplace.";
    }

    return null;
  }

  /**
   * Moves an existing local registration to another local checkout while
   * preserving its registration options. A remote registration is never
   * replaced through this path.
   */
  async rebindLocalMarketplace(
    name: string,
    source: LocalMarketplaceSource
  ): Promise<MarketplaceOperationResult> {
    if (!this.isMarketplaceAllowed(source)) {
      return {
        success: false,
        error: MARKETPLACE_NOT_APPROVED_ERROR,
        reason: PluginFailureReason.OrgPolicyDenied,
      };
    }

    return this.registry.withMarketplaceMutationLock(name, async () => {
      const registration = await this.registry.getMarketplaceRegistration(name);
      if (!registration) {
        return {
          success: false,
          name,
          error: `Marketplace "${name}" not found`,
        };
      }

      const { name: registeredName, entry } = registration;
      if (entry.source.source !== 'local') {
        return {
          success: false,
          name: registeredName,
          error: `Marketplace "${registeredName}" is not a local marketplace`,
        };
      }
      if (areMarketplaceSourcesEqual(entry.source, source)) {
        return { success: true, name: registeredName };
      }

      const validationError = await this.getLocalMarketplaceValidationError(
        source.path
      );
      if (validationError) {
        return {
          success: false,
          name: registeredName,
          error: validationError,
        };
      }

      await this.registry.addMarketplace(registeredName, {
        ...entry,
        source,
        installLocation: source.path,
        lastUpdated: new Date().toISOString(),
      });
      return { success: true, name: registeredName };
    });
  }

  /**
   * Moves an existing remote registration to another remote source, keeping
   * its name and registration options. The new source must pass the
   * organization allowlist before anything is cloned, and a failed clone
   * leaves the current registration and checkout in place. Callers decide which
   * configuration may redirect a remote registration.
   */
  async rebindRemoteMarketplace(
    name: string,
    source: MarketplaceSource
  ): Promise<MarketplaceOperationResult> {
    if (source.source === 'local') {
      return {
        success: false,
        name,
        error: `Marketplace "${name}" cannot be moved to a local source`,
      };
    }
    if (!this.isMarketplaceAllowed(source)) {
      return {
        success: false,
        name,
        error: MARKETPLACE_NOT_APPROVED_ERROR,
        reason: PluginFailureReason.OrgPolicyDenied,
      };
    }

    return this.registry.withMarketplaceMutationLock(name, async () => {
      const registration = await this.registry.getMarketplaceRegistration(name);
      if (!registration) {
        return {
          success: false,
          name,
          error: `Marketplace "${name}" not found`,
        };
      }

      const { name: registeredName, entry } = registration;
      if (entry.source.source === 'local') {
        return {
          success: false,
          name: registeredName,
          error: `Marketplace "${registeredName}" is a local marketplace`,
        };
      }
      if (areMarketplaceSourcesEqual(entry.source, source)) {
        return { success: true, name: registeredName };
      }

      await this.recoverInterruptedPublication(registeredName);
      // Marking must precede publication: once the registration names the
      // new source, a retry returns early and never marks these installs.
      await this.markInstallsFromSource(registeredName, entry.source);
      const result = await this.addGitMarketplace(
        registeredName,
        source,
        {},
        entry
      );
      return { ...result, name: registeredName };
    });
  }

  /**
   * Records the replaced source on installs that predate source hashes, so a
   * plugin refresh that fails after a move is still owed on later syncs
   * instead of trusting content from the replaced source.
   */
  private async markInstallsFromSource(
    name: string,
    source: MarketplaceSource
  ): Promise<void> {
    const marketplaceSourceHash = getMarketplaceSourceIdentityHash(source);
    const { plugins } = await this.registry.loadInstalledPlugins();
    for (const [pluginId, entries] of Object.entries(plugins)) {
      const parsed = parsePluginId(pluginId);
      if (!parsed || !areMarketplaceNamesEquivalent(parsed.marketplace, name)) {
        continue;
      }
      for (const entry of entries) {
        if (entry.marketplaceSourceHash !== undefined) continue;
        await this.registry.updateInstalledPlugin(
          pluginId,
          entry.scope,
          (current) =>
            current && current.marketplaceSourceHash === undefined
              ? { ...current, marketplaceSourceHash }
              : (current ?? entry)
        );
      }
    }
  }

  /**
   * Moves a replaced checkout back after a failed publication. On false the
   * caller must keep its staging root, so the marker and backup survive for
   * the next update's recovery pass.
   */
  private async restoreReplacedCheckout(
    backupLocation: string,
    repositoryLocation: string
  ): Promise<boolean> {
    try {
      await fs.promises.rename(backupLocation, repositoryLocation);
      return true;
    } catch (restoreError) {
      logException(
        toRedactedGitError(restoreError),
        'Failed to restore marketplace after publication failure',
        {}
      );
      return false;
    }
  }

  private async addGitMarketplace(
    name: string,
    source: MarketplaceSource,
    options: PluginOperationOptions,
    preservedEntry?: MarketplaceEntry
  ): Promise<MarketplaceOperationResult> {
    const marketplacesPath = this.registry.getMarketplacesPath();
    const installLocation = path.join(marketplacesPath, name);

    // Ensure installLocation stays under marketplacesPath. `addMarketplace`
    // already rejects empty, `.`, `..` and separator names, so the root
    // itself is unreachable here.
    if (!isPathDescendant(installLocation, marketplacesPath)) {
      return {
        success: false,
        error: 'Invalid marketplace location',
      };
    }

    // Fail fast on hosts without git: spawning git there can hang the whole
    // plugin sync (and every session-bootstrap caller waiting on it).
    if (findGitOnPath() === null) {
      logWarn('Skipping marketplace clone: git executable not found on PATH', {
        type: source.source,
      });
      return {
        success: false,
        error:
          'Could not download marketplace: the "git" executable was not found on PATH.',
        reason: PluginFailureReason.GitMissing,
      };
    }

    const stagingPath = this.getStagingPath();
    await Promise.all([
      fs.promises.mkdir(marketplacesPath, { recursive: true }),
      fs.promises.mkdir(stagingPath, { recursive: true }),
    ]);
    const stagingRoot = await fs.promises.mkdtemp(
      path.join(stagingPath, 'marketplace-')
    );
    const cloneLocation = path.join(stagingRoot, 'marketplace');
    let shouldPreserveStaging = false;

    try {
      const failures = await acquireMarketplace(
        source,
        cloneLocation,
        options.signal
      );
      const reportedFailure = getReportedGitFailure(failures);
      if (failures.length > 0) {
        if (reportedFailure === undefined) {
          throw new MetaError('Marketplace acquisition failure is missing');
        }
        logException(
          toRedactedGitError(reportedFailure.error, reportedFailure.message),
          'Failed to clone marketplace repository',
          {
            count: failures.length,
          }
        );
        // An access failure on the primary transport omits the URL so
        // user-facing toast filters keep the guidance visible. If the fallback
        // failed transiently (such as a timeout or network error), surface it
        // alongside the denial guidance and keep its transient reason so
        // automatic sync keeps retrying. A denial from the fallback alone
        // falls through to show both transports.
        const accessFailure =
          reportedFailure === failures[0] &&
          isGitAccessFailure(reportedFailure.reason)
            ? describeGitDownloadFailure(reportedFailure.error, source)
            : undefined;
        if (accessFailure) {
          const fallbackFailure = failures.at(-1);
          const transientFallback =
            fallbackFailure &&
            fallbackFailure !== reportedFailure &&
            !isDurablePluginFailure(fallbackFailure.reason)
              ? fallbackFailure
              : undefined;
          if (transientFallback) {
            const guidance = getGitAccessGuidance(
              sanitizeGitError(reportedFailure.error),
              source
            );
            return {
              success: false,
              error: `Could not download marketplace. ${reportedFailure.label}: ${reportedFailure.message} ${transientFallback.label}: ${transientFallback.message}${guidance}`,
              reason: transientFallback.reason,
            };
          }
          return {
            success: false,
            error: `Could not download marketplace. ${accessFailure.message}`,
            reason: accessFailure.reason,
          };
        }
        // Protocol labels are shown only when the attempts failed differently.
        const firstFailure = failures[0] ?? reportedFailure;
        const detail = failures.every(
          (failure) => failure.message === firstFailure.message
        )
          ? ` from ${firstFailure.safeUrl}. ${firstFailure.message.slice(0, 300)}`
          : `. ${failures
              .map(
                (failure) =>
                  `${failure.label} (${failure.safeUrl}): ${failure.message.slice(0, 300)}`
              )
              .join(' | ')}`;
        // Credentials cannot fix a rejected host key, so its warning stands alone.
        const guidance =
          reportedFailure.reason === PluginFailureReason.HostKey
            ? ''
            : isGitAccessFailure(reportedFailure.reason)
              ? getGitAccessHint(source)
              : isGitTimeoutError(reportedFailure.error)
                ? ' Check your network connection and try again.'
                : ' Check the source and your network connection, then try again.';
        const transientFailure = isDurablePluginFailure(reportedFailure.reason)
          ? failures.find((failure) => !isDurablePluginFailure(failure.reason))
          : undefined;
        return {
          success: false,
          error: `Could not download marketplace${detail}${guidance}`,
          reason: transientFailure?.reason ?? reportedFailure.reason,
        };
      }

      const marketplaceRoot = await resolveGitMarketplaceRoot(
        cloneLocation,
        source
      );
      const manifest = marketplaceRoot
        ? await readMarketplaceManifestFromPath(marketplaceRoot)
        : null;
      if (!manifest) {
        return {
          success: false,
          error: "This doesn't appear to be a valid marketplace.",
          reason: PluginFailureReason.ManifestInvalid,
        };
      }

      await options.authorization?.prepare();
      options.signal?.throwIfAborted();
      options.authorization?.assertCurrent();
      // The replaced checkout waits in staging until the registration is
      // written, so a failed write never leaves the prior entry on new content.
      // The marker lets the next update restore it if this process dies first.
      const previousLocation = path.join(stagingRoot, 'previous');
      const marker: PublicationMarker = {
        name,
        repositoryLocation: installLocation,
        backupLocation: previousLocation,
        stagedRepositoryLocation: cloneLocation,
        replacementSourceHash: getMarketplaceSourceIdentityHash(source),
      };
      await writePublicationMarker(stagingRoot, marker);
      const hadPrevious = await fs.promises
        .rename(installLocation, previousLocation)
        .then(
          () => true,
          (error: unknown) => {
            if (isMissingFileError(error)) return false;
            throw error;
          }
        );
      // Staging holds the only copy of the prior checkout until it is back in
      // place or the new registration is written.
      shouldPreserveStaging = hadPrevious;
      try {
        await fs.promises.rename(cloneLocation, installLocation);
        const entry: MarketplaceEntry = {
          autoUpdate: true,
          ...preservedEntry,
          source,
          installLocation:
            source.source === 'git-subdir'
              ? path.resolve(installLocation, source.path)
              : installLocation,
          lastUpdated: new Date().toISOString(),
        };
        await this.registry.addMarketplace(name, entry, options);
        shouldPreserveStaging = false;
      } catch (error) {
        await fs.promises.rm(installLocation, { recursive: true, force: true });
        if (hadPrevious) {
          await writePublicationMarker(stagingRoot, {
            ...marker,
            replacementSourceHash: undefined,
          });
          shouldPreserveStaging = !(await this.restoreReplacedCheckout(
            previousLocation,
            installLocation
          ));
        }
        throw error;
      }

      return { success: true, name };
    } finally {
      if (!shouldPreserveStaging) {
        await fs.promises.rm(stagingRoot, { recursive: true, force: true });
      }
    }
  }

  async removeMarketplace(name: string): Promise<MarketplaceOperationResult> {
    return await this.registry.withMarketplaceMutationLock(name, () =>
      this.removeMarketplaceLocked(name)
    );
  }

  private async removeMarketplaceLocked(
    name: string
  ): Promise<MarketplaceOperationResult> {
    const registration = await this.registry.getMarketplaceRegistration(name);

    if (!registration) {
      return {
        success: false,
        error: `Marketplace "${name}" not found`,
      };
    }
    const { name: registeredName, entry } = registration;

    // Only delete directory for git-based marketplaces (not local ones)
    if (entry.source.source !== 'local') {
      try {
        await fs.promises.rm(
          path.join(this.registry.getMarketplacesPath(), registeredName),
          {
            recursive: true,
            force: true,
          }
        );
      } catch (err) {
        logWarn('Failed to remove marketplace directory', {
          errorName: err instanceof Error ? err.name : 'Unknown error',
        });
      }
    }

    await this.registry.removeMarketplace(registeredName);
    await this.recoverInterruptedPublication(registeredName);

    return { success: true, name: registeredName };
  }

  /**
   * Update one marketplace, or every registered one when `name` is omitted.
   * An `automatic` update leaves a marketplace alone unless
   * `isMarketplaceAutoUpdateDue`, decided under the mutation lock from the
   * registration as it stands then: concurrent processes that all saw a stale
   * entry fetch it once, and the rest find it fresh once they hold the lock.
   */
  async updateMarketplace(
    name?: string,
    options: { automatic?: boolean } = {}
  ): Promise<MarketplaceOperationResult[]> {
    if (name) {
      const result = await this.updateSingleMarketplace(name, options);
      return [result];
    }

    const marketplaces = await this.registry.listMarketplaces();
    const results: MarketplaceOperationResult[] = [];
    for (const { name: marketplaceName } of marketplaces) {
      results.push(
        await this.updateSingleMarketplace(marketplaceName, options)
      );
    }

    return results;
  }

  private async updateSingleMarketplace(
    name: string,
    options: { automatic?: boolean }
  ): Promise<MarketplaceOperationResult> {
    return await this.registry.withMarketplaceMutationLock(name, () =>
      this.updateSingleMarketplaceLocked(name, options)
    );
  }

  private getStagingPath(): string {
    return path.join(this.registry.getPluginsBasePath(), STAGING_DIR);
  }

  /**
   * Moves this marketplace's checkout back from a staging root whose
   * publication marker records a swap that never finished. Callers hold the
   * marketplace mutation lock and must run this before reading the checkout or
   * touching staging, because the stranded checkout is the only copy left. A
   * journal for an unregistered name is discarded.
   */
  async recoverInterruptedPublication(registeredName: string): Promise<void> {
    const repositoryLocation = path.join(
      this.registry.getMarketplacesPath(),
      registeredName
    );
    const stagingPath = this.getStagingPath();
    let stagingEntries: string[];
    try {
      stagingEntries = await fs.promises.readdir(stagingPath);
    } catch (error) {
      if (isMissingFileError(error)) return;
      throw error;
    }

    for (const stagingEntry of stagingEntries) {
      const stagingRoot = path.join(stagingPath, stagingEntry);
      const markerResult = await readPublicationMarker(stagingRoot);
      // The marker is written before the live checkout is moved. An
      // unmarked directory can therefore only be a disposable copy left by a
      // process that exited during cp/fetch, and is safe to remove while the
      // global marketplace mutation lock is held.
      if (!markerResult.exists) {
        await fs.promises.rm(stagingRoot, { recursive: true, force: true });
        continue;
      }
      const { marker } = markerResult;
      // A marker for another marketplace may belong to an update holding its
      // own mutation lock right now, so only this marketplace's is actionable.
      if (
        !marker ||
        !areMarketplaceNamesEquivalent(marker.name, registeredName) ||
        path.resolve(marker.repositoryLocation) !==
          path.resolve(repositoryLocation)
      ) {
        continue;
      }

      const registered = await this.registry.getMarketplace(registeredName);
      if (!registered) {
        await fs.promises.rm(stagingRoot, { recursive: true, force: true });
        continue;
      }
      // The registration still names another source, so the staged
      // replacement must never become the live checkout. Once the staged copy
      // is gone the live directory holds it; without a backup the checkout is
      // refetched from the registered source.
      const isReplacementUncommitted =
        marker.replacementSourceHash !== undefined &&
        getMarketplaceSourceIdentityHash(registered.source) !==
          marker.replacementSourceHash;
      if (
        isReplacementUncommitted &&
        !(await directoryExists(marker.stagedRepositoryLocation))
      ) {
        await fs.promises.rm(repositoryLocation, {
          recursive: true,
          force: true,
        });
        await writePublicationMarker(stagingRoot, {
          ...marker,
          replacementSourceHash: undefined,
        });
      }

      if (!(await directoryExists(repositoryLocation))) {
        let survivingCheckout: string | null = null;
        for (const location of isReplacementUncommitted
          ? [marker.backupLocation]
          : [marker.backupLocation, marker.stagedRepositoryLocation]) {
          if (
            isPathDescendant(location, stagingRoot) &&
            (await directoryExists(location))
          ) {
            survivingCheckout = location;
            break;
          }
        }

        if (survivingCheckout) {
          await fs.promises.mkdir(path.dirname(repositoryLocation), {
            recursive: true,
          });
          await fs.promises.rename(survivingCheckout, repositoryLocation);
          logWarn('Restored marketplace after an interrupted publication', {
            outcome:
              survivingCheckout === marker.backupLocation ? 'backup' : 'staged',
          });
        }
      }

      await fs.promises.rm(stagingRoot, { recursive: true, force: true });
    }
  }

  private async updateSingleMarketplaceLocked(
    name: string,
    { automatic = false }: { automatic?: boolean }
  ): Promise<MarketplaceOperationResult> {
    const registration = await this.registry.getMarketplaceRegistration(name);

    if (!registration) {
      return {
        success: false,
        name,
        error: `Marketplace "${name}" not found`,
      };
    }
    const { name: registeredName, entry } = registration;

    // Check if marketplace is still allowed by org policy
    if (!this.isMarketplaceAllowed(entry.source)) {
      return {
        success: false,
        name: registeredName,
        error: MARKETPLACE_NOT_APPROVED_ERROR,
        reason: PluginFailureReason.OrgPolicyDenied,
      };
    }

    // Local marketplaces are always "live" - just update timestamp
    if (entry.source.source === 'local') {
      // Re-check if marketplace still exists (could have been removed)
      const currentEntry = await this.registry.getMarketplace(registeredName);
      if (!currentEntry) {
        return {
          success: false,
          name: registeredName,
          error: 'Marketplace was removed',
        };
      }
      // Re-validate org policy in case source was modified concurrently
      if (!this.isMarketplaceAllowed(currentEntry.source)) {
        return {
          success: false,
          name: registeredName,
          error: MARKETPLACE_NOT_APPROVED_ERROR,
          reason: PluginFailureReason.OrgPolicyDenied,
        };
      }
      const updatedEntry: MarketplaceEntry = {
        ...currentEntry,
        lastUpdated: new Date().toISOString(),
      };
      await this.registry.addMarketplace(registeredName, updatedEntry);
      return { success: true, name: registeredName };
    }

    const repositoryLocation = path.join(
      this.registry.getMarketplacesPath(),
      registeredName
    );
    let stagingRoot: string | null = null;
    let shouldPreserveStaging = false;

    try {
      await this.recoverInterruptedPublication(registeredName);
      // Checked after recovery, which may have just restored the checkout. A
      // fresh timestamp lets an automatic update skip only a published
      // checkout; a missing one is acquired again whatever the timestamp says.
      const hasLiveCheckout = await directoryExists(repositoryLocation);
      const isFreshForAutomaticUpdate =
        automatic && !isMarketplaceAutoUpdateDue(entry);
      if (isFreshForAutomaticUpdate && hasLiveCheckout) {
        return { success: true, name: registeredName };
      }

      // Same fail-fast as the clone path: never spawn git on a host without it.
      if (findGitOnPath() === null) {
        logWarn(
          'Skipping marketplace update: git executable not found on PATH',
          { type: entry.source.source }
        );
        return {
          success: false,
          name: registeredName,
          error:
            'Could not update marketplace: the "git" executable was not found on PATH.',
        };
      }

      const stagingPath = this.getStagingPath();
      await fs.promises.mkdir(stagingPath, { recursive: true });
      stagingRoot = await fs.promises.mkdtemp(
        path.join(stagingPath, 'marketplace-update-')
      );
      const stagedRepositoryLocation = path.join(stagingRoot, 'marketplace');
      const backupLocation = path.join(stagingRoot, 'previous');

      // A SHA pin is immutable, so a published checkout of one is only
      // revalidated. Anything else is acquired afresh rather than fetched into
      // the live repository: no update reads that repository's objects or
      // config, so a checkout written by an older client (a blobless partial
      // clone with a promisor remote) can never trigger lazy fetches.
      const isRevalidated =
        hasLiveCheckout && getSourceGitOptions(entry.source).sha !== undefined;
      if (!isRevalidated) {
        const failures = await acquireMarketplace(
          entry.source,
          stagedRepositoryLocation
        );
        const reportedFailure = getReportedGitFailure(failures);
        if (failures.length > 0) {
          if (reportedFailure === undefined) {
            throw new MetaError('Marketplace acquisition failure is missing');
          }
          throw reportedFailure.error;
        }
      }

      const marketplaceRoot = await resolveGitMarketplaceRoot(
        isRevalidated ? repositoryLocation : stagedRepositoryLocation,
        entry.source
      );
      if (
        !marketplaceRoot ||
        !(await readMarketplaceManifestFromPath(marketplaceRoot))
      ) {
        return {
          success: false,
          name: registeredName,
          error: 'The updated marketplace is invalid.',
        };
      }

      const currentEntry = await this.registry.getMarketplace(registeredName);
      if (!currentEntry) {
        return {
          success: false,
          name: registeredName,
          error: 'Marketplace was removed',
        };
      }
      // Re-validate org policy in case source was modified concurrently
      if (!this.isMarketplaceAllowed(currentEntry.source)) {
        return {
          success: false,
          name: registeredName,
          error: MARKETPLACE_NOT_APPROVED_ERROR,
          reason: PluginFailureReason.OrgPolicyDenied,
        };
      }

      if (!isRevalidated) {
        await fs.promises.writeFile(
          path.join(stagingRoot, PUBLICATION_MARKER_FILE),
          JSON.stringify({
            name: registeredName,
            repositoryLocation,
            backupLocation,
            stagedRepositoryLocation,
          } satisfies PublicationMarker)
        );
        if (hasLiveCheckout) {
          await fs.promises.rename(repositoryLocation, backupLocation);
        }
        try {
          await fs.promises.rename(
            stagedRepositoryLocation,
            repositoryLocation
          );
        } catch (publishError) {
          if (
            hasLiveCheckout &&
            !(await this.restoreReplacedCheckout(
              backupLocation,
              repositoryLocation
            ))
          ) {
            shouldPreserveStaging = true;
          }
          throw publishError;
        }
      }

      const updatedEntry: MarketplaceEntry = {
        ...currentEntry,
        installLocation:
          currentEntry.source.source === 'git-subdir'
            ? path.resolve(repositoryLocation, currentEntry.source.path)
            : repositoryLocation,
        lastUpdated: new Date().toISOString(),
      };
      await this.registry.addMarketplace(registeredName, updatedEntry);

      return { success: true, name: registeredName };
    } catch (err) {
      // A git timeout carries no git output to classify, so it is named
      // explicitly, mirroring the clone path.
      const failure = isGitTimeoutError(err)
        ? {
            message: `Could not update marketplace. ${GIT_DOWNLOAD_TIMEOUT_MESSAGE} Check your network connection and try again.`,
            reason: PluginFailureReason.Timeout,
          }
        : describeGitDownloadFailure(err, entry.source);
      // Git's message and stack quote the paths inside the checkout, which URL
      // redaction does not cover, so neither telemetry nor the user gets them:
      // an unclassified failure is reported as itself and nothing more.
      logException(
        toClassifiedError(err, failure?.message ?? 'Git update failed.'),
        'Failed to update marketplace (marketplace service)',
        {}
      );
      return {
        success: false,
        name: registeredName,
        error: failure?.message ?? MARKETPLACE_UPDATE_ERROR,
        reason: failure?.reason,
      };
    } finally {
      if (stagingRoot && !shouldPreserveStaging) {
        await fs.promises.rm(stagingRoot, { recursive: true, force: true });
      }
    }
  }

  async getMarketplaceManifest(
    name: string
  ): Promise<MarketplaceManifest | null> {
    const entry = await this.registry.getMarketplace(name);

    if (!entry) {
      return null;
    }

    return readMarketplaceManifestFromPath(entry.installLocation);
  }

  async listAllPlugins(): Promise<
    Array<MarketplacePluginEntry & { marketplace: string }>
  > {
    const marketplaces = await this.registry.listMarketplaces();

    const pluginLists = await Promise.all(
      marketplaces.map(async ({ name }) => {
        const manifest = await this.getMarketplaceManifest(name);
        if (!manifest?.plugins) return [];
        return manifest.plugins.map((plugin) => ({
          ...plugin,
          marketplace: name,
        }));
      })
    );

    return pluginLists.flat();
  }

  async searchPlugins(
    query: string
  ): Promise<Array<MarketplacePluginEntry & { marketplace: string }>> {
    const allPlugins = await this.listAllPlugins();
    const lowerQuery = query.toLowerCase();

    return allPlugins.filter(
      (plugin) =>
        plugin.name.toLowerCase().includes(lowerQuery) ||
        plugin.description?.toLowerCase().includes(lowerQuery) ||
        plugin.category?.toLowerCase().includes(lowerQuery) ||
        plugin.tags?.some((tag) => tag.toLowerCase().includes(lowerQuery))
    );
  }

  async getPluginInfo(
    marketplace: string,
    pluginName: string
  ): Promise<MarketplacePluginEntry | null> {
    const manifest = await this.getMarketplaceManifest(marketplace);

    if (!manifest) {
      return null;
    }

    return manifest.plugins.find((p) => p.name === pluginName) ?? null;
  }

  async setAutoUpdate(
    name: string,
    enabled: boolean
  ): Promise<MarketplaceOperationResult> {
    return await this.registry.withMarketplaceMutationLock(name, () =>
      this.setAutoUpdateLocked(name, enabled)
    );
  }

  private async setAutoUpdateLocked(
    name: string,
    enabled: boolean
  ): Promise<MarketplaceOperationResult> {
    const registration = await this.registry.getMarketplaceRegistration(name);

    if (!registration) {
      return {
        success: false,
        error: `Marketplace "${name}" not found`,
      };
    }
    const { name: registeredName, entry } = registration;

    const updatedEntry: MarketplaceEntry = {
      ...entry,
      autoUpdate: enabled,
    };

    await this.registry.addMarketplace(registeredName, updatedEntry);

    return { success: true, name: registeredName };
  }
}

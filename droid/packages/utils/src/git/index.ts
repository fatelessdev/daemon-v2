import { GitProvider } from '@factory/droid-sdk-core/protocol/daemon';

import {
  GENERATED_BRANCH_PREFIX,
  GIT_REMOTE_HOST_PROVIDERS,
  GIT_REMOTE_HOSTS,
  MAX_GENERATED_BRANCH_NAME_LENGTH,
  PROVIDER_CLIS,
  PULL_REQUEST_TERMS,
} from './constants';

import type {
  GitRemoteHost,
  PullRequestReference,
  PullRequestRemote,
  ResolvedPullRequest,
} from './types';

export { GitProvider } from '@factory/droid-sdk-core/protocol/daemon';
export {
  AZURE_DEVOPS_CLOUD_HOST,
  GENERATED_BRANCH_PREFIX,
  GIT_GLOBAL_VALUE_OPTIONS,
  GIT_REMOTE_HOSTS,
  MAX_GENERATED_BRANCH_NAME_LENGTH,
  SAFE_GIT_READ_GLOBAL_OPTIONS,
  SHORT_COMMIT_SHA_LENGTH,
} from './constants';
export {
  addMissingScmUrlScheme,
  getScmInstanceBaseUrl,
  isGitlabSHPersonalConnectionRequired,
  isGitProxyIntegration,
  isValidGitProxyAddress,
  normalizeScmBaseUrl,
  parseScmInstanceUrl,
} from './scm';
export type {
  PullRequestReference,
  PullRequestRemote,
  ResolvedPullRequest,
} from './types';

const REMOTE_HOST_PATTERN = GIT_REMOTE_HOSTS.map((host) =>
  host.replaceAll('.', '\\.')
).join('|');

const SCHEME_REMOTE_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i;

/** `[user@]host:path`, the scp-like syntax git accepts without a scheme. */
const SCP_REMOTE_PATTERN = /^(?:[^/@:]+@)?([^/@:]+):(.+)$/;

/** Transports git can clone over that identify a host the same way. */
const REMOTE_PROTOCOLS = new Set([
  'git+ssh:',
  'git:',
  'http:',
  'https:',
  'ssh:',
]);

/**
 * A repository path segment. Both providers restrict namespace and project
 * names to this set, and the parsed path is interpolated into agent prompts.
 */
const REPOSITORY_PATH_SEGMENT_PATTERN = /^[\w.-]+$/;

const PULL_REQUEST_PATH_PATTERNS: Record<GitProvider, RegExp> = {
  [GitProvider.GitHub]: /^\/[^/]+\/[^/]+\/pull\/\d+(?:\/|$)/,
  [GitProvider.GitLab]: /^\/.+\/-\/merge_requests\/\d+(?:\/|$)/,
};

const GITLAB_MERGE_REQUEST_PATH_PATTERN =
  /^\/([^/]+(?:\/[^/]+)+)\/-\/merge_requests\/(\d+)$/;

/** `|` ends a URL so Slack's `<url|label>` link syntax yields the bare URL. */
const PULL_REQUEST_URL_PATTERN = new RegExp(
  `https:\\/\\/(?:${REMOTE_HOST_PATTERN})\\/[^\\s)\\]"'<>|\`]+`,
  'gi'
);

/** User-facing explanation for Git's one-worktree-per-branch constraint. */
export function formatOccupiedWorktreeMessage(worktreePath?: string): string {
  const location = worktreePath ? ` (${worktreePath})` : '';
  return `That branch is checked out in another worktree${location}. Open it there, or pick a different branch.`;
}

/**
 * Parses Git's current and legacy wording for its one-worktree-per-branch
 * constraint. The path is absent when Git reports only the constraint.
 */
export function matchOccupiedWorktreeError(
  errorText: string
): { worktreePath: string | undefined } | undefined {
  const occupiedMatch =
    /already (?:used by worktree|checked out) at '([^']+)'/i.exec(errorText);
  if (occupiedMatch) {
    return { worktreePath: occupiedMatch[1] };
  }
  return /already (?:used by worktree|checked out)\b/i.test(errorText)
    ? { worktreePath: undefined }
    : undefined;
}

/** Characters a POSIX shell reads literally, so such a word needs no quoting. */
const SHELL_SAFE_ARGUMENT_PATTERN = /^[\w@%+=:,./-]+$/;

/** Long enough for any real request title, short enough to render as a label. */
const PULL_REQUEST_TITLE_MAX_LENGTH = 200;

/**
 * A request title is provider-controlled text that ends up in a single-line
 * label, so it is folded onto one line and bounded wherever it enters the app.
 */
export function normalizePullRequestTitle(
  title: string | null | undefined
): string | undefined {
  const singleLine = title?.replace(/\s+/g, ' ').trim();
  if (!singleLine) return undefined;

  return singleLine.slice(0, PULL_REQUEST_TITLE_MAX_LENGTH);
}

/**
 * The words joined with `-` into a branch name of at most `maxLength`
 * characters, giving up whole words from the end until it fits. The words are
 * the opening of a prompt or a session title, so the ones that survive still
 * read as the start of what was asked for, where a name cut to the character
 * would read as a typo.
 *
 * A single word longer than `maxLength` is the one place a word is cut: there is
 * nothing else to give up, and its first characters still say more than the
 * fallback words would.
 */
export function joinBranchWordsWithinLength(
  words: string[],
  maxLength: number
): string {
  let joined = '';
  for (const word of words) {
    const grown = joined ? `${joined}-${word}` : word;
    if (grown.length > maxLength) break;
    joined = grown;
  }
  return joined || (words[0] ?? '').slice(0, maxLength);
}

/**
 * The words of the prompt that name the branch a worktree session is cut on.
 * Bounded by what `MAX_GENERATED_BRANCH_NAME_LENGTH` leaves once the daemon adds
 * its `droid/` namespace, on whole words, so the slug that goes out is the branch
 * name that comes back. The daemon holds the name to the same ceiling for the
 * sessions that reach it without passing through here.
 */
export function buildWorktreePromptSlug(userInput: string): string {
  const words = userInput
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .split('-')
    .filter(Boolean)
    .slice(0, 5);
  const fallbackWords = ['session', 'worktree', 'task'];
  words.push(...fallbackWords.slice(words.length, 3));
  return joinBranchWordsWithinLength(
    words,
    MAX_GENERATED_BRANCH_NAME_LENGTH - GENERATED_BRANCH_PREFIX.length
  );
}

export function normalizeBranchName(branch: string): string {
  return branch
    .replace(/^refs\/heads\//, '')
    .replace(/^refs\/remotes\/origin\//, '')
    .replace(/^origin\//, '');
}

/**
 * Prose and Markdown that can trail a URL. A backtick is excluded from the
 * match itself because a fenced URL ends at it, while emphasis markers are
 * legal URL characters and so can only be stripped from the end.
 */
const TRAILING_DELIMITER_PATTERN = /[.,;:!?*_~]+$/;

/**
 * Splits a remote URL into its host and repository path. Schemed URLs go
 * through `URL`, so userinfo and ports are dropped rather than parsed into the
 * host by hand; everything else is treated as git's scp-like syntax.
 */
function splitRemoteUrl(
  remoteUrl: string
): { host: string; path: string } | null {
  if (SCHEME_REMOTE_PATTERN.test(remoteUrl)) {
    if (!URL.canParse(remoteUrl)) return null;

    const url = new URL(remoteUrl);
    return REMOTE_PROTOCOLS.has(url.protocol)
      ? { host: url.hostname, path: url.pathname }
      : null;
  }

  const match = remoteUrl.match(SCP_REMOTE_PATTERN);
  const host = match?.[1];
  const path = match?.[2];
  return host !== undefined && path !== undefined ? { host, path } : null;
}

function isKnownRemoteHost(host: string): host is GitRemoteHost {
  return GIT_REMOTE_HOSTS.some((known) => known === host);
}

/** The host a remote URL points at, whoever turns out to be serving it. */
export function getRemoteHost(remoteUrl: string | null): string | null {
  if (!remoteUrl) return null;

  return splitRemoteUrl(remoteUrl)?.host.toLowerCase() ?? null;
}

/**
 * Git's hasconfig condition sees the stored remote URL, before insteadOf.
 * Include HTTP(S) userinfo and the different slash boundary of SCP remotes.
 */
export function getGitAliasIdentityPatterns(alias: string): string[] {
  const scheme = /^https?:\/\//.exec(alias)?.[0];
  if (scheme) {
    return [`${alias}**`, `${scheme}*@${alias.slice(scheme.length)}**`];
  }
  return [alias.startsWith('ssh://') ? `${alias}**` : `${alias}*/**`];
}

/**
 * SSH remotes use a portless host, so a custom HTTPS port must not claim them.
 */
export function getSshIdentityPatterns(host: string): string[] {
  return host.includes(':') ? [] : [`git@${host}:*/**`, `ssh://git@${host}/**`];
}

/**
 * The provider a value names, for a provider that crossed a boundary as a
 * plain string because the protocol cannot depend on this package.
 */
function parseGitProvider(
  value: string | null | undefined
): GitProvider | null {
  return (
    Object.values(GitProvider).find((provider) => provider === value) ?? null
  );
}

/**
 * The provider's wording for a change request. GitHub's stands in wherever the
 * provider is not known, which is what every surface said before any of them
 * could tell the two apart.
 */
export function getPullRequestTerms(
  provider: GitProvider | null | undefined
): (typeof PULL_REQUEST_TERMS)[GitProvider] {
  return PULL_REQUEST_TERMS[provider ?? GitProvider.GitHub];
}

/** The host's provider when the host alone settles it, as `github.com` does. */
export function getKnownHostProvider(host: string): GitProvider | null {
  const normalized = host.toLowerCase();
  return isKnownRemoteHost(normalized)
    ? GIT_REMOTE_HOST_PROVIDERS[normalized]
    : null;
}

/**
 * Only a hostname is ever handed to a provider CLI, so anything a remote URL
 * could smuggle through as one is refused before it becomes an argument.
 */
const PROBEABLE_HOST_PATTERN =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

/**
 * Asked in this order, so a host that somehow answers to both CLIs resolves
 * the same way the CLI's own pull request detection resolves it.
 */
const PROBE_ORDER = [GitProvider.GitHub, GitProvider.GitLab] as const;

/**
 * Command that asks a provider CLI whether it is configured to serve `host`.
 * Authentication is the question rather than any repository or request state,
 * so the answer is the same before a repository has its first request, and it
 * covers enterprise and self-hosted installs, whose hostname on its own says
 * nothing about who serves them.
 */
function getProviderProbeCommand({
  host,
  provider,
}: {
  host: string;
  provider: GitProvider;
}): string[] {
  return [PROVIDER_CLIS[provider], 'auth', 'status', `--hostname=${host}`];
}

/**
 * The provider serving `host` according to the provider CLIs on this machine.
 * `runProbe` reports whether a command exited cleanly; a CLI that is missing,
 * unauthenticated, or unaware of the host must read as `false`.
 */
export async function probeRemoteProvider({
  host,
  runProbe,
}: {
  host: string;
  runProbe: (command: string[]) => Promise<boolean>;
}): Promise<GitProvider | null> {
  const normalized = host.toLowerCase();
  if (!PROBEABLE_HOST_PATTERN.test(normalized)) return null;

  for (const provider of PROBE_ORDER) {
    if (
      await runProbe(getProviderProbeCommand({ host: normalized, provider }))
    ) {
      return provider;
    }
  }

  return null;
}

/**
 * Splits a remote URL into the provider, host, and repository path that drive
 * every pull request action. The provider is read off the host unless the
 * caller has established it some other way, which is what lets a remote on an
 * enterprise or self-hosted host resolve at all.
 */
export function parsePullRequestRemote(
  remoteUrl: string | null,
  knownProvider?: GitProvider | null
): PullRequestRemote | null {
  if (!remoteUrl) return null;

  const split = splitRemoteUrl(remoteUrl);
  if (!split) return null;

  const host = split.host.toLowerCase();
  // A host that speaks for itself outranks the hint: a stale or wrong hint must
  // not be able to relabel `github.com` as GitLab.
  const provider = getKnownHostProvider(host) ?? knownProvider;
  if (!provider) return null;

  const repositoryPath = split.path
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
  const pathSegments = repositoryPath.split('/');
  // GitHub repositories are always `owner/repo`; GitLab allows nested groups.
  const hasValidPath =
    pathSegments.every((segment) =>
      REPOSITORY_PATH_SEGMENT_PATTERN.test(segment)
    ) &&
    (provider === GitProvider.GitHub
      ? pathSegments.length === 2
      : pathSegments.length >= 2);

  return hasValidPath ? { provider, host, repositoryPath } : null;
}

/**
 * The remote a git diff payload describes. The daemon reports the provider for
 * a host whose name does not identify it; a well-known host still needs nothing
 * beyond the remote URL.
 */
export function parseDiffPullRequestRemote(
  diffData:
    | { pullRequestProvider?: string; remoteUrl: string | null }
    | null
    | undefined
): PullRequestRemote | null {
  if (!diffData) return null;

  return parsePullRequestRemote(
    diffData.remoteUrl,
    parseGitProvider(diffData.pullRequestProvider)
  );
}

/**
 * Callers of this reach `api.github.com`, so it stays pinned to `github.com`
 * itself rather than to the GitHub provider, whose enterprise hosts serve
 * their own API from their own domain.
 */
export function parseGitHubRemoteUrl(
  remoteUrl: string | null
): { owner: string; repo: string } | null {
  const remote = parsePullRequestRemote(remoteUrl);
  if (remote?.host !== 'github.com') return null;

  const [owner, repo] = remote.repositoryPath.split('/');
  return owner !== undefined && repo !== undefined ? { owner, repo } : null;
}

/**
 * GitLab's external_url can name an unreachable host behind a tunnel. Only
 * remap an exact MR path for this remote's project, retaining any context
 * prefix in the remote path. Non-web transports use HTTPS without SSH ports;
 * web remotes retain their scheme and port, but never their credentials.
 */
export function canonicalizeGitlabMergeRequestUrl(
  rawUrl: string,
  remoteUrl: string | null
): string {
  const remote = parsePullRequestRemote(remoteUrl, GitProvider.GitLab);
  if (
    remote?.provider !== GitProvider.GitLab ||
    !remoteUrl ||
    !URL.canParse(rawUrl)
  ) {
    return rawUrl;
  }

  const url = new URL(rawUrl);
  if (
    url.hostname === remote.host ||
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username ||
    url.password
  ) {
    return rawUrl;
  }

  const match = GITLAB_MERGE_REQUEST_PATH_PATTERN.exec(url.pathname);
  const projectPath = match?.[1];
  const iid = match?.[2];
  if (
    !projectPath ||
    !iid ||
    (remote.repositoryPath !== projectPath &&
      !remote.repositoryPath.endsWith(`/${projectPath}`))
  ) {
    return rawUrl;
  }

  const remoteWebUrl = /^https?:\/\//i.test(remoteUrl)
    ? new URL(remoteUrl)
    : new URL(`https://${remote.host}`);
  remoteWebUrl.username = '';
  remoteWebUrl.password = '';
  remoteWebUrl.pathname = `/${remote.repositoryPath}/-/merge_requests/${iid}`;
  remoteWebUrl.search = url.search;
  remoteWebUrl.hash = url.hash;
  return remoteWebUrl.toString();
}

/**
 * Returns an HTTPS request URL pinned to the given remote. A GitLab URL from
 * the remote's CLI may use its external_url host; when the source remote URL
 * is known, canonicalize a matching project path before checking the host.
 */
export function validatePullRequestUrl(
  rawUrl: string,
  remote: { provider: GitProvider; host: string },
  remoteUrl?: string | null
): string | null {
  if (!URL.canParse(rawUrl)) return null;

  const original = new URL(rawUrl);
  if (
    original.protocol !== 'https:' ||
    original.username ||
    original.password
  ) {
    return null;
  }

  const url = new URL(
    remote.provider === GitProvider.GitLab && remoteUrl
      ? canonicalizeGitlabMergeRequestUrl(rawUrl, remoteUrl)
      : rawUrl
  );

  // Query strings and fragments name a view, not a different pull request.
  url.search = '';
  url.hash = '';
  url.pathname = url.pathname.replace(/\/$/, '');

  const requestPath = url.pathname.match(
    PULL_REQUEST_PATH_PATTERNS[remote.provider]
  )?.[0];
  // Files, commits, and other provider views share the root request identity,
  // as do spellings of its number with leading zeros.
  if (requestPath)
    url.pathname = requestPath.replace(/\/$/, '').replace(/\/0+(?=\d+$)/, '/');

  return url.protocol === 'https:' &&
    url.hostname === remote.host &&
    !url.username &&
    !url.password &&
    requestPath
    ? url.toString()
    : null;
}

/**
 * The canonical URL together with the provider hosting it, for callers that
 * label a request as well as link to it. Only the well-known hosts are tried,
 * since a bare URL carries nothing that would identify an enterprise host.
 */
export function resolveSupportedPullRequest(
  rawUrl: string | null | undefined,
  remote?: { provider: GitProvider; host: string } | null
): ResolvedPullRequest | null {
  if (!rawUrl) return null;

  // The session's own remote first, and only that one: an enterprise host is
  // trusted because this repository is served from it, never on its own say-so.
  if (remote) {
    const url = validatePullRequestUrl(rawUrl, remote);
    if (url) return { provider: remote.provider, host: remote.host, url };
  }

  for (const host of GIT_REMOTE_HOSTS) {
    const provider = GIT_REMOTE_HOST_PROVIDERS[host];
    const url = validatePullRequestUrl(rawUrl, { provider, host });
    if (url) return { provider, host, url };
  }

  return null;
}

/**
 * Parsing a request URL builds several `URL`s for each known host, and list
 * views parse the same few URLs for every row on every render. A parse
 * depends only on its input, so results are kept, up to a bound because
 * servers parse URLs from arbitrary input.
 */
const PULL_REQUEST_PARSE_CACHE_SIZE = 500;

function memoizeUrlParse<T>(
  parse: (rawUrl: string) => T
): (rawUrl: string) => T {
  const cache = new Map<string, { value: T }>();
  return (rawUrl) => {
    const cached = cache.get(rawUrl);
    if (cached) return cached.value;
    const value = parse(rawUrl);
    if (cache.size >= PULL_REQUEST_PARSE_CACHE_SIZE) {
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
    cache.set(rawUrl, { value });
    return value;
  };
}

function parsePullRequestReference(
  rawUrl: string,
  remote?: { provider: GitProvider; host: string }
): PullRequestReference | null {
  const pullRequest = resolveSupportedPullRequest(rawUrl, remote);
  if (!pullRequest) return null;

  const pathSegments = new URL(pullRequest.url).pathname
    .split('/')
    .filter(Boolean);
  const requestSegment =
    pullRequest.provider === GitProvider.GitHub ? 'pull' : 'merge_requests';
  const requestIndex = pathSegments.lastIndexOf(requestSegment);
  const number = Number(pathSegments[requestIndex + 1]);
  const repositorySegments =
    pullRequest.provider === GitProvider.GitHub
      ? pathSegments.slice(0, requestIndex)
      : pathSegments.slice(0, requestIndex - 1);

  if (
    requestIndex < 0 ||
    (pullRequest.provider === GitProvider.GitLab &&
      pathSegments[requestIndex - 1] !== '-') ||
    repositorySegments.length < 2 ||
    !Number.isSafeInteger(number)
  ) {
    return null;
  }

  return {
    host: pullRequest.host,
    number,
    provider: pullRequest.provider,
    repositoryPath: repositorySegments.join('/'),
    url: pullRequest.url,
  };
}

// Frozen because every caller shares the kept reference.
const parseKnownHostPullRequest = memoizeUrlParse((rawUrl) => {
  const reference = parsePullRequestReference(rawUrl);
  return reference && Object.freeze(reference);
});

/** Provider, repository, and request number for a supported PR URL. */
export function parseSupportedPullRequest(
  rawUrl: string | null | undefined,
  remote?: { provider: GitProvider; host: string } | null
): PullRequestReference | null {
  if (!rawUrl) return null;
  // Only the parse against the well-known hosts is kept; one against a
  // session's remote would also need the remote in its key.
  return remote
    ? parsePullRequestReference(rawUrl, remote)
    : parseKnownHostPullRequest(rawUrl);
}

/**
 * A supported PR URL, or else a merge request on any other host read as
 * GitLab's on that host. It trusts the URL's own host, so use it only for a
 * URL already matched to the organization's instance, or for display and
 * path arithmetic.
 */
export function parseSupportedOrSelfHostedPullRequest(
  rawUrl: string
): PullRequestReference | null {
  const pullRequest = parseSupportedPullRequest(rawUrl);
  if (pullRequest || !URL.canParse(rawUrl)) return pullRequest;
  return parseSupportedPullRequest(rawUrl, {
    provider: GitProvider.GitLab,
    host: new URL(rawUrl).hostname,
  });
}

/**
 * The provider's own short reference for a request. GitHub numbers issues
 * and pull requests from one sequence, so `#12` is unambiguous; GitLab
 * issues and merge requests have independent IIDs, so merge requests take
 * GitLab's `!12` to keep the ids distinct.
 */
export function formatPullRequestReference(
  reference: Pick<PullRequestReference, 'provider' | 'number'>
): string {
  const sigil = reference.provider === GitProvider.GitLab ? '!' : '#';
  return `${sigil}${reference.number}`;
}

/** {@link getPullRequestIdentityKey} of a request already parsed. */
export function toPullRequestIdentityKey(
  reference: PullRequestReference | null
): string | undefined {
  // The URL's authority keeps a non-default port, so self-hosted instances
  // that share a hostname stay distinct.
  return reference
    ? `${reference.provider}:${new URL(reference.url).host}/${reference.repositoryPath.toLowerCase()}#${reference.number}`
    : undefined;
}

const getKnownHostPullRequestIdentityKey = memoizeUrlParse((rawUrl) =>
  toPullRequestIdentityKey(parseSupportedPullRequest(rawUrl))
);

/** Case-insensitive comparison identity; never replaces a provider or persisted URL. */
export function getPullRequestIdentityKey(
  rawUrl: string | null | undefined,
  remote?: { provider: GitProvider; host: string } | null
): string | undefined {
  if (!rawUrl) return undefined;
  return remote
    ? toPullRequestIdentityKey(parseSupportedPullRequest(rawUrl, remote))
    : getKnownHostPullRequestIdentityKey(rawUrl);
}

const getSupportedOrSelfHostedIdentityKey = memoizeUrlParse((rawUrl) =>
  toPullRequestIdentityKey(parseSupportedOrSelfHostedPullRequest(rawUrl))
);

/**
 * {@link getPullRequestIdentityKey} of a request
 * {@link parseSupportedOrSelfHostedPullRequest} reads, so it trusts a
 * self-hosted request's own host the same way: only for a URL already known
 * to name a request, such as a session's record or its daemon's read.
 */
export function getSupportedOrSelfHostedPullRequestIdentityKey(
  rawUrl: string | null | undefined
): string | undefined {
  return rawUrl ? getSupportedOrSelfHostedIdentityKey(rawUrl) : undefined;
}

export function resolveSupportedPullRequestUrl(
  rawUrl: string | null | undefined,
  remote?: { provider: GitProvider; host: string } | null
): string | null {
  return resolveSupportedPullRequest(rawUrl, remote)?.url ?? null;
}

/**
 * `text` with every supported pull/merge request URL replaced by what
 * `replace` returns for its canonical URL; any other URL is left as written.
 */
export function replaceSupportedPullRequestUrls(
  text: string,
  replace: (url: string) => string
): string {
  return text.replace(PULL_REQUEST_URL_PATTERN, (match) => {
    // Trailing punctuation belongs to the surrounding prose, not to the URL.
    const written = match.replace(TRAILING_DELIMITER_PATTERN, '');
    const url = resolveSupportedPullRequestUrl(written);
    return url ? `${replace(url)}${match.slice(written.length)}` : match;
  });
}

/**
 * Every supported pull/merge request link in `text`, one per request: `url`
 * is the request's root URL and `link` the first link to it as written,
 * which can name a view or a comment.
 */
export function findSupportedPullRequestLinks(
  text: string
): Array<{ url: string; link: string }> {
  const links = new Map<string, string>();

  for (const [match] of text.matchAll(PULL_REQUEST_URL_PATTERN)) {
    // Trailing punctuation belongs to the surrounding prose, not to the URL.
    const link = match.replace(TRAILING_DELIMITER_PATTERN, '');
    const url = resolveSupportedPullRequestUrl(link);
    if (url && !links.has(url)) links.set(url, new URL(link).toString());
  }

  return [...links].map(([url, link]) => ({ url, link }));
}

/** Every supported pull/merge request URL contained in `text`, deduplicated. */
export function findSupportedPullRequestUrls(text: string): string[] {
  return findSupportedPullRequestLinks(text).map(({ url }) => url);
}

/**
 * Quotes a value as one literal POSIX shell word. Single quotes prevent all
 * expansion; an embedded single quote becomes `'\''`.
 */
export function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Leaves a word bare when quoting would not change its meaning. */
function quoteShellArgument(value: string): string {
  return SHELL_SAFE_ARGUMENT_PATTERN.test(value)
    ? value
    : shellSingleQuote(value);
}

/** Renders an argument list as a shell command line that is safe to paste. */
export function formatShellCommand(command: readonly string[]): string {
  return command.map(quoteShellArgument).join(' ');
}

/** The `gh --json` fields every GitHub request command reads, in one order. */
function getGitHubPullRequestFields({
  includeTitle,
  includeDraft,
  includeBaseBranch,
  includeHeadSha = false,
}: {
  includeTitle: boolean;
  includeDraft: boolean;
  includeBaseBranch: boolean;
  includeHeadSha?: boolean;
}): string {
  return [
    'state',
    ...(includeTitle ? ['title'] : []),
    'url',
    ...(includeDraft ? ['isDraft'] : []),
    ...(includeBaseBranch ? ['baseRefName'] : []),
    ...(includeHeadSha ? ['headRefOid'] : []),
  ].join(',');
}

/**
 * Command that lists the pull/merge request(s) for `branch`, as JSON. The
 * branch is bound to the flag it belongs to, so neither a dash-leading nor a
 * numeric branch name can be read as a flag or as a request number.
 */
export function getPullRequestLookupCommand({
  branch,
  provider,
  includeTitle = false,
  includeDraft = false,
  includeBaseBranch = false,
  includeHeadSha = false,
  states = 'open',
}: {
  branch: string;
  provider: GitProvider;
  /**
   * Whether the request's title is needed. A caller that labels the request
   * asks for it; a caller that only needs to know whether one exists does not.
   * `glab` answers with the whole request either way.
   */
  includeTitle?: boolean;
  includeDraft?: boolean;
  includeBaseBranch?: boolean;
  /**
   * Whether the commit the request's head points at is needed. `glab`
   * answers with it either way.
   */
  includeHeadSha?: boolean;
  /**
   * Which request states answer the question. `open` asks for the single
   * request that could still take changes; `all` also surfaces a merged or
   * closed one, for a caller reporting where a branch's work ended up, and so
   * asks for several because the states are only separable after parsing.
   */
  states?: 'open' | 'all';
}): string[] {
  const limit = states === 'open' ? '1' : '10';
  return provider === GitProvider.GitLab
    ? [
        PROVIDER_CLIS[provider],
        'mr',
        'list',
        `--source-branch=${branch}`,
        ...(states === 'all' ? ['--all'] : []),
        '--output',
        'json',
        '--per-page',
        limit,
      ]
    : [
        PROVIDER_CLIS[provider],
        'pr',
        'list',
        `--head=${branch}`,
        '--state',
        states,
        '--json',
        getGitHubPullRequestFields({
          includeTitle,
          includeDraft,
          includeBaseBranch,
          includeHeadSha,
        }),
        '--limit',
        limit,
      ];
}

/**
 * Command that reads one pull/merge request by number, as JSON, with the
 * title, draft, and base-branch fields the list command can ask for. It never
 * asks for the head commit (`headRefOid`), which only the list command
 * requests. The repository is named with its host, so the answer never
 * depends on which remote the working directory tracks.
 */
export function getPullRequestViewCommand({
  number,
  provider,
  repositoryPath,
  url,
}: Omit<PullRequestReference, 'host'>): string[] {
  // The URL's authority keeps a non-default port. `gh` reads one from
  // `HOST:PORT/OWNER/REPO`; `glab` reads one only from a full URL.
  const { host, origin, port } = new URL(url);
  const repository = `${host}/${repositoryPath}`;
  return provider === GitProvider.GitLab
    ? [
        PROVIDER_CLIS[provider],
        'mr',
        'view',
        String(number),
        '--repo',
        port ? `${origin}/${repositoryPath}` : repository,
        '--output',
        'json',
      ]
    : [
        PROVIDER_CLIS[provider],
        'pr',
        'view',
        String(number),
        '--repo',
        repository,
        '--json',
        getGitHubPullRequestFields({
          includeTitle: true,
          includeDraft: true,
          includeBaseBranch: true,
        }),
      ];
}

/** Command that opens a pull/merge request for the current branch. */
export function getPullRequestCreateCommand({
  baseBranch,
  draft,
  provider,
}: {
  baseBranch?: string;
  draft?: boolean;
  provider: GitProvider;
}): string {
  const isGitLab = provider === GitProvider.GitLab;
  const parts = [PROVIDER_CLIS[provider], isGitLab ? 'mr' : 'pr', 'create'];
  if (baseBranch) {
    parts.push(
      isGitLab ? `--target-branch=${baseBranch}` : `--base=${baseBranch}`
    );
  }
  if (draft) {
    parts.push('--draft');
  }

  return formatShellCommand(parts);
}

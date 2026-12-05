import { MetaError } from '@factory/common/errors';

import type { LocalPathResolver } from '../types';
import type { MarketplaceSource } from '@factory/common/settings';

/**
 * Strip query strings and fragments so tokens carried as query parameters or
 * fragments never reach logs, telemetry, or the UI.
 */
export function stripQueryAndFragment(value: string): string {
  const queryIndex = value.indexOf('?');
  const fragmentIndex = value.indexOf('#');
  const indexes = [queryIndex, fragmentIndex].filter((index) => index >= 0);
  return indexes.length === 0 ? value : value.slice(0, Math.min(...indexes));
}

// `host:path` tail of an SCP-style git address, with no scheme and no userinfo.
const SCP_HOST_PATH_PATTERN = /^[^@\s/:]+:\S+$/;
// A bare SSH username, the only userinfo that is part of the address rather
// than a credential (e.g. the `git` in `git@github.com:owner/repo.git`).
const SCP_BARE_USERNAME_PATTERN = /^[^@\s/:]+$/;

/**
 * Split an SCP-style git address (`user[:password]@host:path`) into its
 * userinfo and `host:path` tail, or `null` when the input is not one.
 *
 * The split is on the final `@` so a password containing `@` stays inside the
 * userinfo; a `://` scheme disqualifies the input so real URLs reach `URL`.
 */
function parseScpAddress(
  url: string
): { userinfo: string; hostPath: string } | null {
  if (url.includes('://') || /\s/.test(url)) return null;

  const userinfoEnd = url.lastIndexOf('@');
  if (userinfoEnd <= 0) return null;

  const hostPath = url.slice(userinfoEnd + 1);
  if (!SCP_HOST_PATH_PATTERN.test(hostPath)) return null;

  return { userinfo: url.slice(0, userinfoEnd), hostPath };
}

/**
 * Remove credential userinfo, queries, and fragments from a git remote so it is
 * safe to log or hand back across an RPC boundary.
 *
 * `onUnparseable` only fires for input that is neither an SCP-style address nor
 * a parseable URL, so callers can log there without warning on routine remotes
 * such as `git@github.com:owner/repo.git`.
 */
export function redactGitUrl(url: string, onUnparseable?: () => void): string {
  // SCP-style git addresses are routine inputs that `new URL` cannot parse.
  // Anything richer than a bare username is dropped, so a password keeps its
  // credential status however many `@` or `:` characters it contains.
  const scp = parseScpAddress(url);
  if (scp) {
    const userinfo = SCP_BARE_USERNAME_PATTERN.test(scp.userinfo)
      ? `${scp.userinfo}@`
      : '';
    return stripQueryAndFragment(`${userinfo}${scp.hostPath}`);
  }

  // `URL.canParse` (Node 22+) keeps this module free of a catch clause it
  // could not log from: `@factory/utils` cannot depend on `@factory/logging`.
  if (!URL.canParse(url)) {
    onUnparseable?.();
    return stripQueryAndFragment(
      url
        .replace(/\/\/[^@/\s]+@/g, '//')
        .replace(/(^|[\s'"])[^@\s/:]+:[^@\s]+@(?=[^@\s/:]+:)/g, '$1')
    );
  }

  const parsed = new URL(url);
  parsed.username = '';
  parsed.password = '';
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

// Quotes delimit addresses in git messages, so host and path never consume one
// and a rewritten message stays balanced. Passwords may contain quotes and `@`,
// so only whitespace bounds the SCP password span.
const GIT_URL_IN_TEXT_PATTERN =
  /[a-z][a-z0-9+.-]*:\/\/(?:[^\s@/]+@)?[^\s'"]+|git@[^\s:]+:[^\s'"]+|[^@\s/:'"]+:\S+@[^@\s/:'"]+:[^\s'"]+/gi;

/**
 * Rewrite every git remote URL or SCP address that appears in free text, such
 * as the clone URLs git echoes into error messages.
 */
export function replaceGitUrlsInText(
  text: string,
  replace: (url: string) => string
): string {
  return text.replace(GIT_URL_IN_TEXT_PATTERN, replace);
}

/**
 * Redact every URL-looking substring in free text. Git echoes clone URLs into
 * error messages and stacks, which for `url` sources may embed credentials.
 */
export function redactGitUrlsInText(text: string): string {
  return replaceGitUrlsInText(text, (match) => redactGitUrl(match));
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? 'unknown');
}

/**
 * Rebuild an error with its message and stack redacted so it can be handed to
 * `logException` as a real Error without leaking credentials git echoed back.
 * Pass `message` to log an already classified or user-facing message instead of
 * git's raw text.
 */
export function toRedactedGitError(
  error: unknown,
  message?: string
): MetaError {
  const safeMessage = redactGitUrlsInText(message ?? getErrorMessage(error));
  const redacted = new MetaError(safeMessage);
  if (error instanceof Error) {
    redacted.name = error.name;
    // A stack repeats the original message in its header lines, so keeping
    // those would ship the very text `message` was passed to replace. Only the
    // frames carry information the message does not.
    if (error.stack) {
      const frames = error.stack
        .split('\n')
        .filter((line) => /^\s+at\s/.test(line));
      redacted.stack = redactGitUrlsInText(
        [`${error.name}: ${safeMessage}`, ...frames].join('\n')
      );
    }
  }
  return redacted;
}

/**
 * Reduce an error to a static classification for failures whose message and
 * stack may quote user content such as a local filesystem path, which URL
 * redaction does not cover. The returned error still carries a stack from the
 * frame that caught the original.
 */
export function toClassifiedError(
  error: unknown,
  classification: string
): MetaError {
  const classified = new MetaError(classification);
  if (error instanceof Error) classified.name = error.name;
  return classified;
}

/**
 * Whether a marketplace source names a local directory rather than a GitHub
 * repository or a git URL.
 */
export function isLocalMarketplaceSource(input: string): boolean {
  // Unix absolute path
  if (input.startsWith('/')) return true;
  // Home directory expansion
  if (input.startsWith('~')) return true;
  // Relative paths
  if (input.startsWith('./') || input.startsWith('../')) return true;
  // Windows relative paths with backslash
  if (input.startsWith('.\\') || input.startsWith('..\\')) return true;
  // Windows absolute path (e.g., C:\ or D:\)
  if (/^[A-Za-z]:[/\\]/.test(input)) return true;
  return false;
}

/**
 * The marketplace a `pluginName@marketplaceName` plugin id names, or
 * undefined when it names none. Mirrors `parsePluginId` in
 * @factory/runtime/plugins: the separator is the first `@` at index >= 1, so
 * scoped plugin names (`@scope/name`) keep their leading `@`.
 */
export function getPluginIdMarketplace(pluginId: string): string | undefined {
  const atIndex = pluginId.indexOf('@', 1);
  if (atIndex === -1) return undefined;
  return pluginId.slice(atIndex + 1) || undefined;
}

interface ParsedRefSpec {
  base: string;
  ref?: string;
  sha?: string;
}

/**
 * Split a marketplace source string into its base URL and an optional pin.
 * A trailing `@<40-hex>` is treated as a commit SHA; a trailing `#<value>` is
 * treated as a branch/tag ref. The 40-hex requirement keeps SSH-style URLs
 * (`git@github.com:owner/repo.git`) from being misread as a SHA pin.
 */
function parseRefSpec(input: string): ParsedRefSpec {
  const shaMatch = input.match(/^(.*)@([0-9a-fA-F]{40})$/);
  if (shaMatch?.[1] !== undefined && shaMatch[2] !== undefined) {
    return { base: shaMatch[1], sha: shaMatch[2].toLowerCase() };
  }

  const hashIndex = input.indexOf('#');
  if (hashIndex !== -1) {
    const ref = input.slice(hashIndex + 1);
    if (ref.length > 0) {
      return { base: input.slice(0, hashIndex), ref };
    }
  }

  return { base: input };
}

// Bare `owner/repo` shorthand: exactly one slash, no scheme, no SSH `@host:`.
// Segments allow letters, digits, dots, underscores and hyphens.
const BARE_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * The `owner/repo` a bare GitHub shorthand names, or `null` for anything
 * else. A trailing `.git` (a common paste format) is dropped, since clone
 * URLs built from the result append their own.
 */
export function getGitHubRepoFromShorthand(input: string): string | null {
  const repo = input.replace(/\.git$/i, '');
  return BARE_REPO_PATTERN.test(repo) ? repo : null;
}

function parseGitHubRepoUrl(input: string): string | null {
  if (!URL.canParse(input)) return null;

  const parsed = new URL(input);
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.hostname.toLowerCase() !== 'github.com' ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    return null;
  }

  const pathSegments = parsed.pathname.split('/').filter(Boolean);
  if (pathSegments.length !== 2 || pathSegments[1] === undefined) return null;
  const repoName = pathSegments[1].replace(/\.git$/i, '');
  const repo = `${pathSegments[0]}/${repoName}`;
  return BARE_REPO_PATTERN.test(repo) ? repo : null;
}

// Matched literally rather than through `URL`: WHATWG repairs spellings such
// as `https:github.com/...` that git reads as an SCP remote on another host.
const GITHUB_CLONE_URL_PATTERN =
  /^(https:\/\/|ssh:\/\/git@)([^/]+)\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/;
const GITHUB_DEFAULT_PORT_HOSTS: Record<string, string> = {
  'https://': 'github.com:443',
  'ssh://git@': 'github.com:22',
};

/**
 * The `owner/repo` a GitHub clone URL names, or `null` for any other URL.
 * Accepts the HTTPS form and both SSH forms (`git@github.com:owner/repo.git`
 * and `ssh://git@github.com/owner/repo.git`), with or without the scheme's
 * default port, which address the same repository as the `github` shorthand.
 * Plain HTTP is excluded because git fetches that URL as written,
 * unauthenticated.
 *
 * Not the settings schema's canonicalizeGitHubRepository: that parser also
 * accepts browser links, HTTP and any userinfo, and this result keys the
 * allowlist, so it may only equate URLs that fetch the same repository.
 */
export function getGitHubRepoFromGitUrl(url: string): string | null {
  const scp = parseScpAddress(url);
  if (scp) {
    if (scp.userinfo !== 'git') return null;
    const repo = scp.hostPath.match(/^github\.com:(.+?)(?:\.git)?\/?$/i)?.[1];
    return repo !== undefined && BARE_REPO_PATTERN.test(repo) ? repo : null;
  }
  const [, prefix, host, owner, name] =
    url.match(GITHUB_CLONE_URL_PATTERN) ?? [];
  if (prefix === undefined || host === undefined) return null;
  const hostname = host.toLowerCase();
  if (
    hostname !== 'github.com' &&
    hostname !== GITHUB_DEFAULT_PORT_HOSTS[prefix]
  ) {
    return null;
  }
  const repo = `${owner}/${name}`;
  return BARE_REPO_PATTERN.test(repo) ? repo : null;
}

/**
 * The single canonical parser mapping raw user input to a `MarketplaceSource`.
 * Use it wherever a user or script supplies a marketplace, so every entrypoint
 * interprets the same string the same way.
 *
 * Accepted forms:
 * - `owner/repo` shorthand or a plain `github.com` repository URL -> `github`,
 *   with any trailing `.git` dropped
 * - a path starting with `/`, `~`, `./`, `../`, or a Windows drive -> `local`
 * - everything else, including SSH addresses and non-GitHub clone URLs -> `url`
 * - `npm:<package>` is rejected: it names a plugin source, not a marketplace
 *
 * A trailing `@<40-hex>` pins a commit and a trailing `#<value>` pins a branch
 * or tag; both apply to `github` and `url` forms only. `local` paths carry no
 * pin and are resolved by `resolveLocalPath`, which defaults to identity so the
 * parser stays browser-safe. Node callers inject tilde expansion and resolution
 * against the process working directory, so a relative path names a different
 * marketplace depending on where the caller was invoked.
 */
export function parseMarketplaceSource(
  input: string,
  resolveLocalPath: LocalPathResolver = (inputPath) => inputPath
): MarketplaceSource {
  // Rejected here because parsing `npm:<pkg>` as a `url` would fail later
  // with a confusing git-clone error.
  if (/^npm:/i.test(input)) {
    throw new MetaError('npm is a plugin source, not a marketplace source');
  }

  // Local paths are working directories and never carry a ref/sha pin.
  if (isLocalMarketplaceSource(input)) {
    return {
      source: 'local',
      path: resolveLocalPath(input),
    };
  }

  const { base, ref, sha } = parseRefSpec(input);

  const repo = parseGitHubRepoUrl(base) ?? getGitHubRepoFromShorthand(base);

  if (repo) {
    return {
      source: 'github',
      repo,
      ...(ref ? { ref } : {}),
      ...(sha ? { sha } : {}),
    };
  }

  return {
    source: 'url',
    url: base,
    ...(ref ? { ref } : {}),
    ...(sha ? { sha } : {}),
  };
}

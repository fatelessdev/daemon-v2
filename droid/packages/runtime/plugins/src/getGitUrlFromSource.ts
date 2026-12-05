import { MarketplaceSource } from '@factory/common/settings';
import { getGitHubRepoFromShorthand } from '@factory/utils/settings';

import { GitProtocol } from './enums';

/**
 * The `owner/repo` a `git-subdir` source names when its `url` is the GitHub
 * shorthand the marketplace format allows there, without any trailing `.git`,
 * or `null` for a real URL. Git itself reads the shorthand as a relative
 * local path, so it must never reach git as written. A `.` or `..` segment
 * is a path, not a shorthand.
 */
export function getGitSubdirGitHubRepo(
  source: MarketplaceSource
): string | null {
  if (source.source !== 'git-subdir') return null;
  const repo = getGitHubRepoFromShorthand(source.url);
  return repo?.split('/').some((segment) => segment === '.' || segment === '..')
    ? null
    : repo;
}

/**
 * Resolve the clone URL for a marketplace source under a given protocol.
 *
 * Only a GitHub repository named without a transport (a `github` source, or a
 * `git-subdir` source whose `url` is the `owner/repo` shorthand) has a
 * meaningful HTTPS<->SSH switch: we synthesize the transport-specific URL.
 * Other `url`, `git-subdir` and `local` sources already encode their own
 * transport, so the `protocol` argument is a no-op for them and the same
 * string is returned regardless. Callers deciding whether to attempt an SSH
 * fallback must therefore compare the HTTPS and SSH results and skip the
 * fallback when they are identical.
 */
export function getGitUrlFromSource(
  source: MarketplaceSource,
  protocol: GitProtocol = GitProtocol.HTTPS
): string {
  if (source.source === 'local') {
    return source.path;
  }

  const repo =
    source.source === 'github' ? source.repo : getGitSubdirGitHubRepo(source);
  if (source.source !== 'github' && repo === null) {
    return source.url;
  }
  return protocol === GitProtocol.SSH
    ? `git@github.com:${repo}.git`
    : `https://github.com/${repo}.git`;
}

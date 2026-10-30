import { MarketplaceSource } from '@factory/common/settings';

import { GitProtocol } from './enums';

/**
 * Resolve the clone URL for a marketplace source under a given protocol.
 *
 * Only `github` sources have a meaningful HTTPS<->SSH switch (the repo is
 * abstract and we synthesize the transport-specific URL). `url` and `local`
 * sources already encode their own transport, so the `protocol` argument is a
 * no-op for them and the same string is returned regardless. Callers deciding
 * whether to attempt an SSH fallback must therefore compare the HTTPS and SSH
 * results and skip the fallback when they are identical.
 */
export function getGitUrlFromSource(
  source: MarketplaceSource,
  protocol: GitProtocol = GitProtocol.HTTPS
): string {
  if (source.source === 'github') {
    if (protocol === GitProtocol.SSH) {
      return `git@github.com:${source.repo}.git`;
    }
    return `https://github.com/${source.repo}.git`;
  }

  if (source.source === 'local') {
    return source.path;
  }

  return source.url;
}

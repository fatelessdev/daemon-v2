import { matchesWildcard } from '../text/glob';

import type { McpPolicy, McpServerConfig } from '@factory/common/settings';

function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/, '');
}

/**
 * Whether an organization MCP policy allows the server: remote servers by
 * hostname, local servers by their command and arguments. `decodeHostname`
 * turns a punycode hostname into Unicode; the caller passes it because the
 * decoder is platform specific.
 */
export function isMcpServerAllowedByPolicy(
  config: McpServerConfig,
  policy: McpPolicy | undefined,
  decodeHostname: (hostname: string) => string
): boolean {
  if (!policy?.enabled) return true;

  const allowlist = policy.allowlist ?? [];
  if (allowlist.length === 0) return false;

  if (config.type === 'http' || config.type === 'sse') {
    const url = URL.parse(config.url);
    if (!url) return false;

    const hostname = normalizeHostname(url.hostname);
    if (!hostname) return false;

    return allowlist.some((entry) => {
      let allowedHostname = normalizeHostname(entry.trim());
      const entryUrl = URL.parse(entry);
      if (entryUrl) {
        if (
          (entryUrl.protocol !== 'http:' && entryUrl.protocol !== 'https:') ||
          !entryUrl.hostname
        ) {
          return false;
        }
        allowedHostname = normalizeHostname(entryUrl.hostname);
      }
      if (!allowedHostname) return false;

      // Keep every legacy hostname match before adding wildcard support.
      if (
        hostname === allowedHostname ||
        hostname.endsWith(`.${allowedHostname}`)
      ) {
        return true;
      }
      if (!allowedHostname.includes('*')) return false;

      if (!entryUrl && /[:/?#@\\\s]/.test(allowedHostname)) return false;

      const patternUrl = entryUrl ? entry : `http://${allowedHostname}`;
      // Any "*" left after replacing raw stars came from URL normalization,
      // such as "%2A" or a fullwidth star, and must remain literal.
      const literalHostname = URL.parse(
        patternUrl.replaceAll('*', 'x')
      )?.hostname;
      if (!literalHostname || literalHostname.includes('*')) return false;

      const wildcardHostname =
        entryUrl?.hostname ?? URL.parse(patternUrl)?.hostname ?? '';
      // Match decoded labels so punycode cannot move an embedded wildcard.
      return matchesWildcard(
        decodeHostname(hostname),
        normalizeHostname(decodeHostname(wildcardHostname))
      );
    });
  }

  const strip = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  return allowlist.some((entry) => {
    const pattern = strip(entry);
    if (pattern.length === 0) return false;
    const cmd = strip(config.command);
    const args = (config.args ?? []).map((a) => strip(a));
    return cmd.includes(pattern) || args.some((a) => a.includes(pattern));
  });
}

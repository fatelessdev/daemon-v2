import type { WebSocketProxyEnvironment } from './types';

type ProxyEnvironmentKey =
  | 'ALL_PROXY'
  | 'HTTP_PROXY'
  | 'HTTPS_PROXY'
  | 'NO_PROXY'
  | 'WS_PROXY'
  | 'WSS_PROXY';

const SECURE_PROXY_KEYS: ProxyEnvironmentKey[] = [
  'WSS_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
];
const INSECURE_PROXY_KEYS: ProxyEnvironmentKey[] = [
  'WS_PROXY',
  'HTTP_PROXY',
  'ALL_PROXY',
];

function getEnvironmentValue(
  environment: WebSocketProxyEnvironment,
  key: ProxyEnvironmentKey
): string | undefined {
  const lowercaseValue = environment[key.toLowerCase()]?.trim();
  if (lowercaseValue) return lowercaseValue;
  return environment[key]?.trim() || undefined;
}

function noProxyEntryMatches(url: URL, rawEntry: string): boolean {
  let entry = rawEntry.trim().toLowerCase();
  if (!entry) return false;
  if (entry === '*') return true;

  entry = entry.replace(/^https?:\/\//, '');
  const matchesSubdomains = entry.startsWith('.') || entry.startsWith('*.');
  entry = entry.replace(/^\*\./, '').replace(/^\./, '');

  let entryHostname = entry;
  let entryPort: string | undefined;
  if (entry.startsWith('[')) {
    const closingBracket = entry.indexOf(']');
    if (closingBracket === -1) return false;
    entryHostname = entry.slice(1, closingBracket);
    const suffix = entry.slice(closingBracket + 1);
    if (suffix) {
      if (!/^:\d+$/.test(suffix)) return false;
      entryPort = suffix.slice(1);
    }
  } else {
    const firstColon = entry.indexOf(':');
    const lastColon = entry.lastIndexOf(':');
    if (firstColon !== -1 && firstColon === lastColon) {
      const candidatePort = entry.slice(lastColon + 1);
      if (!/^\d+$/.test(candidatePort)) return false;
      entryHostname = entry.slice(0, lastColon);
      entryPort = candidatePort;
    }
  }
  if (!entryHostname || entryHostname.includes('/')) return false;

  const hostname = url.hostname
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .toLowerCase();
  const effectivePort = url.port || (url.protocol === 'wss:' ? '443' : '80');
  if (entryPort && entryPort !== effectivePort) {
    return false;
  }

  return matchesSubdomains
    ? hostname === entryHostname || hostname.endsWith(`.${entryHostname}`)
    : hostname === entryHostname;
}

/**
 * Resolves the HTTP(S) proxy Bun should use for a WebSocket destination.
 *
 * Use this at WebSocket construction time when the runtime does not consume
 * standard proxy environment variables automatically.
 */
export function resolveWebSocketProxy(
  targetUrl: string | URL,
  environment: WebSocketProxyEnvironment
): string | undefined {
  const url = new URL(targetUrl);
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    return undefined;
  }

  const noProxy = getEnvironmentValue(environment, 'NO_PROXY');
  if (
    noProxy?.split(/[,\s]+/).some((entry) => noProxyEntryMatches(url, entry))
  ) {
    return undefined;
  }

  const proxyKeys =
    url.protocol === 'wss:' ? SECURE_PROXY_KEYS : INSECURE_PROXY_KEYS;
  const defaultProxyProtocol = url.protocol === 'wss:' ? 'https://' : 'http://';
  for (const key of proxyKeys) {
    const proxy = getEnvironmentValue(environment, key);
    if (proxy) {
      return proxy.includes('://') ? proxy : `${defaultProxyProtocol}${proxy}`;
    }
  }
  return undefined;
}

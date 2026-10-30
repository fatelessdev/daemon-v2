import { DROID_SANDBOXED_ENV } from '@/sandbox/constants';

// Proxy/no-proxy env vars (any case) that could disable SRT's filtering proxy.
export const PROXY_ENV_VAR_NAMES = new Set([
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'ftp_proxy',
  'no_proxy',
]);

// Drops inherited proxy/no-proxy vars and the DROID_SANDBOXED marker so they
// can't shadow or disable the sandbox proxy env injected afterward.
export function stripInheritedProxyEnv(
  env: NodeJS.ProcessEnv
): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      continue;
    }
    if (PROXY_ENV_VAR_NAMES.has(key.toLowerCase())) {
      continue;
    }
    if (key === DROID_SANDBOXED_ENV) {
      continue;
    }
    cleaned[key] = value;
  }
  return cleaned;
}

// Mirrors proxy env to lowercase so stacks that only read the lowercase form
// still route through the proxy.
export function withLowercaseProxyMirror(
  proxyEnv: Record<string, string>
): Record<string, string> {
  const mirrored: Record<string, string> = {};
  for (const [key, value] of Object.entries(proxyEnv)) {
    mirrored[key] = value;
    mirrored[key.toLowerCase()] = value;
  }
  return mirrored;
}

import * as Effect from 'effect/Effect';

import {
  DiagnosticStatus,
  type DiagnosticResult,
} from '@factory/runtime/diagnostics';

import { PROXY_ENV_VAR_NAMES } from '@/constants/constants';
import { DoctorCategory } from '@/entrypoints/doctor/enums';
import { describeNetworkError } from '@/entrypoints/doctor/probe';
import { DoctorHost, SystemProxy } from '@/entrypoints/doctor/services';
import type {
  ProcessEnvSnapshot,
  ProxyEnvVarName,
  SystemProxyInfo,
} from '@/entrypoints/doctor/types';

/** Hide credentials embedded in URL and Windows proxy-list formats. */
export function redactProxyUrl(value: string): string {
  return value.replace(/(^|[=;/])[^@/=;\s]+@/g, '$1***@');
}

/**
 * Parse `scutil --proxy` output (macOS). Lines look like:
 *   HTTPSEnable : 1
 *   HTTPSProxy : proxy.corp.example.com
 *   HTTPSPort : 8080
 *   ProxyAutoConfigEnable : 1
 *   ProxyAutoConfigURLString : http://pac.corp.example.com/proxy.pac
 */
export function parseScutilProxyOutput(output: string): SystemProxyInfo {
  const values = new Map<string, string>();
  for (const line of output.split('\n')) {
    const match = line.match(/^\s*(\w+)\s*:\s*(.+?)\s*$/);
    if (match) {
      values.set(match[1], match[2]);
    }
  }

  const httpEnabled = values.get('HTTPEnable') === '1';
  const httpsEnabled = values.get('HTTPSEnable') === '1';
  const pacEnabled = values.get('ProxyAutoConfigEnable') === '1';

  let proxyServer: string | undefined;
  if (httpsEnabled && values.get('HTTPSProxy')) {
    proxyServer = `${values.get('HTTPSProxy')}:${values.get('HTTPSPort') ?? '443'}`;
  } else if (httpEnabled && values.get('HTTPProxy')) {
    proxyServer = `${values.get('HTTPProxy')}:${values.get('HTTPPort') ?? '80'}`;
  }

  return {
    platform: 'darwin',
    supported: true,
    proxyEnabled: httpEnabled || httpsEnabled || pacEnabled,
    proxyServer,
    pacUrl: pacEnabled ? values.get('ProxyAutoConfigURLString') : undefined,
  };
}

/**
 * Parse `reg query "HKCU\...\Internet Settings"` output (Windows). Lines look
 * like:
 *   ProxyEnable    REG_DWORD    0x1
 *   ProxyServer    REG_SZ       proxy.corp.example.com:8080
 *   AutoConfigURL  REG_SZ       http://pac.corp.example.com/proxy.pac
 */
export function parseWindowsProxyRegistryOutput(
  output: string
): SystemProxyInfo {
  const readValue = (name: string): string | undefined => {
    const match = output.match(
      new RegExp(`^\\s*${name}\\s+REG_\\w+\\s+(.+?)\\s*$`, 'm')
    );
    return match?.[1];
  };

  const proxyEnable = readValue('ProxyEnable');
  const proxyServer = readValue('ProxyServer');
  const pacUrl = readValue('AutoConfigURL');
  const isManualProxyEnabled =
    proxyEnable !== undefined && proxyEnable !== '0x0';

  return {
    platform: 'win32',
    supported: true,
    proxyEnabled:
      (isManualProxyEnabled && Boolean(proxyServer)) || Boolean(pacUrl),
    proxyServer: isManualProxyEnabled ? proxyServer : undefined,
    pacUrl,
  };
}

const NO_PROXY_NAMES: ReadonlySet<ProxyEnvVarName> = new Set([
  PROXY_ENV_VAR_NAMES.NoProxy,
  PROXY_ENV_VAR_NAMES.NoProxyLowercase,
]);

/** Names only: proxy environment values can contain credentials. */
export function readProxyEnvironment(
  env: ProcessEnvSnapshot
): ProxyEnvVarName[] {
  return Object.values(PROXY_ENV_VAR_NAMES).filter((name) => env[name]?.trim());
}

/** Whether a variable that can send requests through a proxy is set. */
export function requestProxySet(
  variables: readonly ProxyEnvVarName[]
): boolean {
  return variables.some((name) => !NO_PROXY_NAMES.has(name));
}

/** Pure evaluation so the proxy diagnosis logic is unit-testable. */
export function evaluateProxyChecks(
  variables: readonly ProxyEnvVarName[],
  system: SystemProxyInfo
): DiagnosticResult[] {
  const results: DiagnosticResult[] = [];

  results.push({
    id: 'proxy.env',
    category: DoctorCategory.Proxy,
    label: 'Proxy environment variables',
    status: DiagnosticStatus.Pass,
    detail: variables.join(', ') || 'none set',
  });

  if (!system.supported) {
    results.push({
      id: 'proxy.system',
      category: DoctorCategory.Proxy,
      label: 'System proxy configuration',
      status: DiagnosticStatus.Skip,
      detail: `no OS-level proxy store on ${system.platform}; only proxy environment variables apply`,
    });
    return results;
  }

  if (system.error) {
    results.push({
      id: 'proxy.system',
      category: DoctorCategory.Proxy,
      label: 'System proxy configuration',
      status: DiagnosticStatus.Warn,
      detail: `could not read system proxy settings: ${system.error}`,
    });
    return results;
  }

  const isProxyConfigured = requestProxySet(variables);
  const systemParts: string[] = [];
  if (system.proxyServer) {
    systemParts.push(`proxy ${redactProxyUrl(system.proxyServer)}`);
  }
  if (system.pacUrl) {
    systemParts.push(`PAC ${redactProxyUrl(system.pacUrl)}`);
  }

  if (system.proxyEnabled && !isProxyConfigured) {
    // The most common corporate failure mode: the browser (and hence the web
    // app) follows the OS proxy/PAC, while droid's fetch only honors the
    // HTTP(S)_PROXY environment variables and tries to connect directly.
    results.push({
      id: 'proxy.system',
      category: DoctorCategory.Proxy,
      label: 'System proxy configuration',
      status: DiagnosticStatus.Warn,
      detail: `system proxy is configured (${systemParts.join(', ')}) but no proxy environment variable is set`,
      remediation:
        'Droid only uses the HTTPS_PROXY, HTTP_PROXY and ALL_PROXY environment variables and ignores the OS proxy/PAC settings. If your network requires the proxy, set HTTPS_PROXY to it (ask IT for the proxy host if only a PAC URL is configured), e.g. HTTPS_PROXY=http://proxy.example.com:8080',
      data: {
        ...(system.proxyServer
          ? { proxyServer: redactProxyUrl(system.proxyServer) }
          : {}),
        ...(system.pacUrl ? { pacUrl: redactProxyUrl(system.pacUrl) } : {}),
      },
    });
  } else if (system.proxyEnabled) {
    results.push({
      id: 'proxy.system',
      category: DoctorCategory.Proxy,
      label: 'System proxy configuration',
      status: DiagnosticStatus.Pass,
      detail: `${systemParts.join(', ')} (a proxy environment variable is set)`,
    });
  } else {
    results.push({
      id: 'proxy.system',
      category: DoctorCategory.Proxy,
      label: 'System proxy configuration',
      status: DiagnosticStatus.Pass,
      detail: 'no system proxy configured',
    });
  }

  return results;
}

export const runProxyChecks = Effect.fn('runProxyChecks')(function* () {
  const env = yield* (yield* DoctorHost).env;
  const system = yield* (yield* SystemProxy).read.pipe(
    Effect.catchTag('SystemProxyReadError', (error) =>
      Effect.succeed<SystemProxyInfo>({
        platform: error.platform,
        supported: true,
        error: describeNetworkError(error.cause),
      })
    )
  );
  return evaluateProxyChecks(readProxyEnvironment(env), system);
});

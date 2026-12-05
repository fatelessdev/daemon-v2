import {
  DEFAULT_INHERITED_ENV_VARS,
  getDefaultEnvironment,
} from '@modelcontextprotocol/client/stdio';

import { SandboxMode } from '@factory/droid-sdk-core/protocol/settings';
import { logInfo } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import { fetchWithMcpToolDispatchGuard } from '@/mcp/utils';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { DROID_SANDBOXED_ENV } from '@/sandbox/constants';
import { stripWholeProcessSandboxBridgeEnv } from '@/sandbox/env';
import {
  PROXY_ENV_VAR_NAMES,
  withLowercaseProxyMirror,
} from '@/sandbox/proxyEnv';
import type {
  SandboxLaunch,
  SandboxLaunchRequest,
  SandboxViolation,
} from '@/sandbox/types';
import { getSandboxService } from '@/services/SandboxService';

import type { SandboxSettings } from '@factory/common/settings';
import type { FetchLike } from '@modelcontextprotocol/client';

/** cmd.exe metacharacters, escaped with ^ as cross-spawn does. */
const CMD_META_CHARS = /([()\][%!^"`<>&|;, *?])/g;
const MAX_SANDBOXED_MCP_REDIRECTS = 20;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
// On a cross-origin redirect we replay only these non-secret protocol headers.
// Everything else (Authorization, Cookie, and arbitrary configured secrets such
// as x-api-key / x-goog-api-key / server session tokens) is dropped so
// server-scoped credentials never reach a different origin. A denylist cannot
// guarantee that, since MCP servers can be configured with arbitrary secret
// headers, so we allowlist instead.
const SAFE_CROSS_ORIGIN_HEADERS = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'content-type',
  'content-length',
  'user-agent',
]);
// Operational env vars allowlisted on top of the SDK's DEFAULT_INHERITED_ENV_VARS.
const SANDBOX_ENV_EXTRAS = [
  // Temp dirs
  'PWD',
  'TMPDIR',
  'TMP',
  'TEMP',
  // Locale / time
  'LANG',
  'LANGUAGE',
  'TZ',
  // TLS trust roots
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'NODE_USE_SYSTEM_CA',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
  // Runtime tuning
  'NODE_OPTIONS',
  'PYTHONPATH',
  'PYTHONHOME',
  'PYTHONUNBUFFERED',
  'PYTHONIOENCODING',
  'VIRTUAL_ENV',
];

// Ambient env var names allowed into a sandboxed stdio MCP server (case-insensitive).
const SANDBOX_ENV_ALLOWLIST = new Set(
  [...DEFAULT_INHERITED_ENV_VARS, ...SANDBOX_ENV_EXTRAS].map((key) =>
    key.toUpperCase()
  )
);

function isAllowedSandboxEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return SANDBOX_ENV_ALLOWLIST.has(upper) || upper.startsWith('LC_');
}

/**
 * Filters ambient env to the allowlist plus keys configured in `mcp.json`
 * (`keepKeys`). Returns the filtered env and the dropped keys.
 */
function allowlistSandboxedEnv(
  env: Record<string, string>,
  keepKeys: ReadonlySet<string>
): { env: Record<string, string>; dropped: string[] } {
  const cleaned: Record<string, string> = {};
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    // Always dropped even if configured; SRT re-injects its own proxy/marker.
    if (
      PROXY_ENV_VAR_NAMES.has(key.toLowerCase()) ||
      key === DROID_SANDBOXED_ENV
    ) {
      dropped.push(key);
      continue;
    }
    // Explicit mcp.json config is the intended credential channel.
    if (keepKeys.has(key)) {
      cleaned[key] = value;
      continue;
    }
    // Drop ambient exported shell functions (values like "() { ... }").
    if (value.startsWith('()')) {
      dropped.push(key);
      continue;
    }
    if (isAllowedSandboxEnvKey(key)) {
      cleaned[key] = value;
      continue;
    }
    dropped.push(key);
  }
  return { env: cleaned, dropped };
}

/**
 * Run scripts through cmd.exe, as cross-spawn (the SDK's spawner) does.
 * Native executables use direct argv instead.
 */
function buildWindowsCmdInvocation(
  command: string,
  args: string[]
): Pick<SandboxLaunchRequest, 'file' | 'args' | 'windowsVerbatimArguments'> {
  // A node_modules/.bin shim introduces a second cmd.exe parse.
  const doubleEscape =
    /(?:^|[\\/])node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i.test(command);
  const escapeArgument = (arg: string) => {
    const escaped =
      `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`.replace(
        CMD_META_CHARS,
        '^$1'
      );
    return doubleEscape ? escaped.replace(CMD_META_CHARS, '^$1') : escaped;
  };
  const line = [`"${command}"`, ...args.map(escapeArgument)].join(' ');
  return {
    file: 'cmd.exe',
    args: ['/d', '/s', '/c', `"${line}"`],
    windowsVerbatimArguments: true,
  };
}

function createSandboxSetupUnavailableError(serverName: string): MetaError {
  return new MetaError(
    'Sandbox propagation unavailable: active MCP parent sandbox settings could not be established',
    { name: serverName }
  );
}

function getActiveSandboxSettingsSnapshot(serverName: string): SandboxSettings {
  const sandboxSettings = getSandboxService().getSandboxSettingsSnapshot();
  if (!sandboxSettings?.enabled) {
    throw createSandboxSetupUnavailableError(serverName);
  }
  return sandboxSettings;
}

/**
 * Wraps stdio MCP launch args with the active sandbox runtime state.
 *
 * When the sandbox is enabled this injects the proxy env and the
 * `DROID_SANDBOXED` marker so the child process inherits egress enforcement, and
 * fails closed (throws) if the parent sandbox settings cannot be established. In
 * per-command mode the original command is additionally wrapped via the sandbox
 * runner. Returns the args unchanged when the sandbox is disabled.
 */
export async function prepareSandboxedMcpStdioServerArgs(serverArgs: {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  configuredEnvKeys?: string[];
  cwd?: string;
}): Promise<{
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
  targetCommand?: string;
  release?: SandboxLaunch['release'];
}> {
  const sandboxService = getSandboxService();
  const { configuredEnvKeys, ...baseArgs } = serverArgs;
  if (!sandboxService.isEnabled()) {
    return baseArgs;
  }

  getActiveSandboxSettingsSnapshot(baseArgs.name);

  const keepKeys = new Set(configuredEnvKeys ?? []);
  const { env: allowedEnv, dropped } = allowlistSandboxedEnv(
    baseArgs.env ?? {},
    keepKeys
  );
  if (dropped.length > 0) {
    logInfo(
      'Dropped non-allowlisted env vars from sandboxed stdio MCP server',
      {
        name: baseArgs.name,
        count: dropped.length,
      }
    );
  }
  const env = {
    ...stripWholeProcessSandboxBridgeEnv(allowedEnv),
    ...withLowercaseProxyMirror(sandboxService.getProxyEnv()),
    [DROID_SANDBOXED_ENV]: '1',
  };

  if (sandboxService.getMode() !== SandboxMode.PerCommand) {
    return {
      ...baseArgs,
      env,
    };
  }

  const workingDirectory = baseArgs.cwd ?? getAgentWorkingDirectory();
  // Preserve the SDK's ordinary default environment, after filtering.
  const childEnv = { ...getDefaultEnvironment(), ...env };
  let invocation: Pick<
    SandboxLaunchRequest,
    'file' | 'args' | 'windowsVerbatimArguments'
  > = { file: baseArgs.command, args: baseArgs.args };
  if (process.platform === 'win32') {
    const executable =
      Bun.which(baseArgs.command, {
        cwd: workingDirectory,
        PATH: Object.entries(childEnv).findLast(
          ([key]) => key.toLowerCase() === 'path'
        )?.[1],
      }) ?? baseArgs.command;
    invocation = /\.(?:exe|com)$/i.test(executable)
      ? { file: executable, args: baseArgs.args }
      : buildWindowsCmdInvocation(executable, baseArgs.args);
  }
  const launch = await sandboxService.prepareLaunch({
    ...invocation,
    cwd: workingDirectory,
    env: childEnv,
  });
  return {
    ...baseArgs,
    cwd: launch.cwd,
    command: launch.file,
    args: launch.args,
    ...(launch.file !== baseArgs.command
      ? { targetCommand: baseArgs.command }
      : {}),
    env: Object.fromEntries(
      Object.entries(launch.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined
      )
    ),
    ...(launch.release ? { release: launch.release } : {}),
  };
}

function getUrlForFetchInput(input: unknown, baseUrl: URL): string {
  if (typeof input === 'string') {
    return new URL(input, baseUrl).toString();
  }
  if (input instanceof URL) {
    return input.toString();
  }
  if (typeof Request !== 'undefined' && input instanceof Request) {
    return new URL(input.url, baseUrl).toString();
  }
  return new URL(String(input), baseUrl).toString();
}

function shouldFollowRedirect(response: Response): boolean {
  return REDIRECT_STATUSES.has(response.status);
}

function stripCrossOriginHeaders(headers: HeadersInit | undefined): Headers {
  const source = new Headers(headers ?? {});
  const safe = new Headers();
  source.forEach((value, name) => {
    if (SAFE_CROSS_ORIGIN_HEADERS.has(name.toLowerCase())) {
      safe.set(name, value);
    }
  });
  return safe;
}

function createRedirectInit(
  init: RequestInit | undefined,
  status: number,
  isCrossOrigin: boolean,
  preserveNativePolicy: boolean
): RequestInit {
  const nextInit: RequestInit = {
    ...(init ?? {}),
    redirect: 'manual',
  };
  const method = nextInit.method?.toUpperCase();
  if (
    (status === 303 &&
      (!preserveNativePolicy || (method !== 'GET' && method !== 'HEAD'))) ||
    ((status === 301 || status === 302) && method === 'POST')
  ) {
    nextInit.method = 'GET';
    delete nextInit.body;
    if (preserveNativePolicy) {
      const headers = new Headers(nextInit.headers);
      for (const name of [
        'content-encoding',
        'content-language',
        'content-location',
        'content-type',
        'content-length',
      ]) {
        headers.delete(name);
      }
      nextInit.headers = headers;
    }
  }
  // Native transports retain their fetch header policy. Sandbox and OAuth
  // callers keep the stricter allowlist for arbitrary server-scoped secrets.
  if (isCrossOrigin) {
    if (preserveNativePolicy) {
      const headers = new Headers(nextInit.headers);
      for (const name of [
        'authorization',
        'proxy-authorization',
        'cookie',
        'cookie2',
      ]) {
        headers.delete(name);
      }
      nextInit.headers = headers;
    } else {
      nextInit.headers = stripCrossOriginHeaders(nextInit.headers);
    }
  }
  return nextInit;
}

function createMcpSandboxViolationError({
  serverName,
  phase,
  violation,
}: {
  serverName: string;
  phase: string;
  violation: SandboxViolation;
}): MetaError {
  return new MetaError(`Sandbox blocked MCP ${phase}: ${violation.message}`, {
    name: serverName,
    cause: violation.message,
    domain: violation.domain,
    path: violation.path,
  });
}

/**
 * Throws a {@link MetaError} if sandbox network policy denies `url` for the given
 * MCP server. No-ops when the sandbox is disabled or when the URL is not
 * http(s); `phase` is surfaced in the error message to identify which step
 * (initial request, effective endpoint, or redirect target) was blocked.
 */
export function assertMcpNetworkAccess({
  serverName,
  url,
  phase,
}: {
  serverName: string;
  url: string;
  phase: string;
}): void {
  const sandboxService = getSandboxService();
  if (!sandboxService.isEnabled()) {
    return;
  }

  if (!URL.canParse(url)) {
    throw new MetaError('Invalid MCP transport URL', { name: serverName });
  }

  const parsedUrl = new URL(url);
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return;
  }

  const violation = sandboxService.checkNetworkAccess(parsedUrl.toString());
  if (violation) {
    throw createMcpSandboxViolationError({
      serverName,
      phase,
      violation,
    });
  }
}

/**
 * Follows HTTP redirects manually, enforcing sandbox network policy on the
 * initial URL, the effective response URL, and every redirect target. Drops the
 * credentialed `baseFetch` and secret headers once a redirect crosses origin,
 * and refuses a body-preserving cross-origin 307/308 so request bodies are not
 * replayed to another host. With `preserveUnsandboxedPolicy`, a non-OAuth
 * transport keeps native fetch redirect semantics while every send is still
 * checked.
 *
 * @param baseUrl Resolves a relative initial request input.
 * @param baseFetch Credentialed fetch for same-origin hops; defaults to global fetch.
 * @param phases Sandbox-violation labels for the request, effective endpoint, and redirect-target checks.
 */
export function followSandboxedMcpRedirects({
  serverName,
  baseUrl,
  baseFetch,
  phases,
  preserveUnsandboxedPolicy = false,
}: {
  serverName: string;
  baseUrl: URL;
  baseFetch?: FetchLike;
  phases: { request: string; effective: string; redirect: string };
  /**
   * Keeps native fetch redirect semantics for a non-OAuth transport. Applies
   * only without a `baseFetch` and without an active sandbox, which always
   * gets the strict policy.
   */
  preserveUnsandboxedPolicy?: boolean;
}): FetchLike {
  const rawFetch: FetchLike = fetchWithMcpToolDispatchGuard;
  const credentialedFetch: FetchLike = baseFetch ?? rawFetch;

  return async (input, init) => {
    const shouldReturnRedirect = init?.redirect === 'manual';
    let redirectCount = 0;
    let requestInput: Parameters<FetchLike>[0] = input;
    let requestInit: RequestInit | undefined = {
      ...(init ?? {}),
      redirect: 'manual',
    };
    // Downgrade to the un-credentialed fetch once a redirect crosses origin.
    let activeFetch = credentialedFetch;

    while (true) {
      const requestedUrl = getUrlForFetchInput(requestInput, baseUrl);
      assertMcpNetworkAccess({
        serverName,
        url: requestedUrl,
        phase: phases.request,
      });

      const response = await activeFetch(requestInput, requestInit);
      const effectiveUrl = response.url || requestedUrl;
      assertMcpNetworkAccess({
        serverName,
        url: effectiveUrl,
        phase: phases.effective,
      });

      const redirectLocation = response.headers.get('location');
      if (
        shouldReturnRedirect ||
        !shouldFollowRedirect(response) ||
        !redirectLocation
      ) {
        return response;
      }

      if (redirectCount >= MAX_SANDBOXED_MCP_REDIRECTS) {
        await response.body?.cancel();
        throw new MetaError(
          'Sandbox blocked MCP redirect handling: exceeded maximum redirect count',
          {
            name: serverName,
          }
        );
      }

      const redirectUrl = new URL(redirectLocation, effectiveUrl).toString();
      assertMcpNetworkAccess({
        serverName,
        url: redirectUrl,
        phase: phases.redirect,
      });

      const isCrossOrigin =
        new URL(redirectUrl).origin !== new URL(effectiveUrl).origin;
      const preserveNativePolicy =
        preserveUnsandboxedPolicy &&
        !baseFetch &&
        !getSandboxService().isEnabled();

      // Refuse a body-preserving cross-origin redirect rather than replay the
      // request body to another origin.
      if (
        !preserveNativePolicy &&
        isCrossOrigin &&
        (response.status === 307 || response.status === 308) &&
        requestInit?.body != null
      ) {
        await response.body?.cancel();
        throw new MetaError(
          `Sandbox blocked MCP ${phases.redirect}: refusing to replay request body across origin`,
          {
            name: serverName,
          }
        );
      }

      // Release the redirect response so its socket returns to the pool.
      await response.body?.cancel();

      redirectCount += 1;
      requestInput = redirectUrl;
      requestInit = createRedirectInit(
        requestInit,
        response.status,
        isCrossOrigin,
        preserveNativePolicy
      );
      if (isCrossOrigin) {
        activeFetch = rawFetch;
      }
    }
  };
}

/**
 * Builds a sandbox-aware `fetch` for remote MCP transports (HTTP/SSE).
 *
 * Returns `undefined` when the sandbox is disabled so callers fall back to their
 * default fetch; otherwise delegates to {@link followSandboxedMcpRedirects}.
 *
 * @param baseFetch Optional credentialed fetch for same-origin requests; defaults to global fetch.
 */
export function createSandboxedMcpFetch({
  serverName,
  connectionUrl,
  baseFetch,
}: {
  serverName: string;
  connectionUrl: URL;
  baseFetch?: FetchLike;
}): FetchLike | undefined {
  if (!getSandboxService().isEnabled()) {
    return undefined;
  }

  // MCP transports target arbitrary third-party servers rather than the Factory
  // backend, so the region-routed fetchBackend wrapper does not apply here.
  return followSandboxedMcpRedirects({
    serverName,
    baseUrl: connectionUrl,
    baseFetch,
    phases: {
      request: 'transport request',
      effective: 'effective transport endpoint',
      redirect: 'redirect target',
    },
  });
}

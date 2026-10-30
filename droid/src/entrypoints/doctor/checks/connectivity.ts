import net from 'net';

import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as HttpClient from 'effect/http/HttpClient';
import * as HttpClientRequest from 'effect/http/HttpClientRequest';
import * as Option from 'effect/Option';

import {
  DiagnosticStatus,
  type DiagnosticContext,
  type DiagnosticResult,
} from '@factory/runtime/diagnostics';

import {
  readProxyEnvironment,
  redactProxyUrl,
} from '@/entrypoints/doctor/checks/proxy';
import {
  DoctorCategory,
  DoctorProbeTargetId,
  FactoryApiReachability,
} from '@/entrypoints/doctor/enums';
import {
  describeNetworkError,
  describeProbeFailure,
  failAfter,
  toMillis,
  withDuration,
} from '@/entrypoints/doctor/probe';
import { DoctorHost, NetworkProbe } from '@/entrypoints/doctor/services';
import type {
  ConnectivityCheckReport,
  DoctorProbeTarget,
  ProxyEnvVar,
  TlsHandshakeInfo,
} from '@/entrypoints/doctor/types';

const HTTPS_PORT = 443;
/** Warn when the API server clock and the local clock diverge more than this. */
const CLOCK_SKEW_WARN_MS = 5 * 60 * 1000;

const TLS_INTERCEPTION_VENDOR_KEYWORDS = [
  'zscaler',
  'netskope',
  'blue coat',
  'bluecoat',
  'palo alto',
  'forcepoint',
  'fortinet',
  'fortigate',
  'mcafee',
  'sophos',
  'watchguard',
  'barracuda',
  'umbrella',
  'menlo',
  'symantec',
  'check point',
  'checkpoint',
  'mitmproxy',
  'charles proxy',
  'fiddler',
];

/**
 * Detect a TLS-inspection appliance from certificate issuer names. Returns
 * the matched issuer string so the report can name the vendor.
 */
export function detectTlsInterception(issuers: string[]): string | undefined {
  for (const issuer of issuers) {
    const lowered = issuer.toLowerCase();
    if (
      TLS_INTERCEPTION_VENDOR_KEYWORDS.some((keyword) =>
        lowered.includes(keyword)
      )
    ) {
      return issuer;
    }
  }
  return undefined;
}

function checkDns({
  target,
  ctx,
  isProxyConfigured,
}: {
  target: DoctorProbeTarget;
  ctx: DiagnosticContext;
  isProxyConfigured: boolean;
}) {
  const host = target.url.hostname;
  const base = {
    id: `dns.${target.id}`,
    category: DoctorCategory.Connectivity,
    label: `DNS lookup ${host}`,
    data: { host, step: 'DNS' },
  };
  return withDuration(
    NetworkProbe.use((network) => network.lookup(host)).pipe(
      failAfter(ctx.timeoutMs, 'DNS lookup'),
      Effect.match({
        onSuccess: (addresses): DiagnosticResult => ({
          ...base,
          status: DiagnosticStatus.Pass,
          detail: addresses.join(', '),
        }),
        onFailure: (error): DiagnosticResult => ({
          ...base,
          // Some locked-down networks only resolve names on the proxy itself,
          // so a local resolution failure is not fatal when a proxy is
          // configured.
          status: isProxyConfigured
            ? DiagnosticStatus.Warn
            : DiagnosticStatus.Fail,
          detail: describeProbeFailure(error),
          remediation: isProxyConfigured
            ? 'Local DNS resolution failed, but that can be expected when all egress goes through the proxy.'
            : 'Check DNS settings, VPN state, and whether this host is blocked by your network.',
        }),
      })
    )
  );
}

function checkTcp(target: DoctorProbeTarget, ctx: DiagnosticContext) {
  const host = target.url.hostname;
  const base = {
    id: `tcp.${target.id}`,
    category: DoctorCategory.Connectivity,
    label: `TCP connect ${host}:${HTTPS_PORT}`,
    data: { host, step: 'TCP' },
  };
  return withDuration(
    NetworkProbe.use((network) => network.connectTcp(host, HTTPS_PORT)).pipe(
      failAfter(ctx.timeoutMs, 'TCP connect'),
      Effect.match({
        onSuccess: (): DiagnosticResult => ({
          ...base,
          status: DiagnosticStatus.Pass,
        }),
        onFailure: (error): DiagnosticResult => ({
          ...base,
          status: DiagnosticStatus.Fail,
          detail: describeProbeFailure(error),
          remediation:
            'Outbound port 443 to this host appears blocked. Check firewall/egress rules, or set HTTPS_PROXY if your network requires a proxy.',
        }),
      })
    )
  );
}

function evaluateTlsHandshake(
  base: Pick<DiagnosticResult, 'id' | 'category' | 'label' | 'data'>,
  handshake: TlsHandshakeInfo
): DiagnosticResult {
  const interceptedBy = detectTlsInterception(
    handshake.chain.map((link) => link.issuer)
  );
  const data = {
    ...base.data,
    ...(handshake.protocol ? { protocol: handshake.protocol } : {}),
    chain: handshake.chain.map(
      (link) => `${link.subject} \u2190 ${link.issuer}`
    ),
    ...(interceptedBy ? { interceptedBy } : {}),
  };

  if (!handshake.authorized) {
    return {
      ...base,
      status: DiagnosticStatus.Fail,
      detail: `certificate chain not trusted: ${handshake.authorizationError ?? 'unknown reason'}${interceptedBy ? ` (TLS interception by "${interceptedBy}")` : ''}`,
      remediation:
        'Your network appears to re-sign TLS traffic with a certificate droid does not trust. Export the appliance root CA (PEM) and point FACTORY_EXTRA_CA_CERTS at it. On Windows, also delete the certificate cache under ~/.factory/certs to pick up newly pushed roots.',
      data,
    };
  }

  return {
    ...base,
    status: DiagnosticStatus.Pass,
    detail: `${handshake.protocol ?? 'TLS'}, issued by ${handshake.chain[0]?.issuer ?? '(unknown)'}${interceptedBy ? ` (TLS interception by "${interceptedBy}", trusted via loaded CAs)` : ''}`,
    data,
  };
}

function checkTls(target: DoctorProbeTarget, ctx: DiagnosticContext) {
  const host = target.url.hostname;
  const base = {
    id: `tls.${target.id}`,
    category: DoctorCategory.Connectivity,
    label: `TLS handshake ${host}`,
    data: { host, step: 'TLS' },
  };
  return withDuration(
    NetworkProbe.use((network) => network.tlsHandshake(host, HTTPS_PORT)).pipe(
      failAfter(ctx.timeoutMs, 'TLS handshake'),
      Effect.match({
        onSuccess: (handshake) => evaluateTlsHandshake(base, handshake),
        onFailure: (error): DiagnosticResult => ({
          ...base,
          status: DiagnosticStatus.Fail,
          detail: describeProbeFailure(error),
          remediation:
            'The TLS handshake failed before a certificate was presented. This usually means a firewall or proxy is dropping the connection.',
        }),
      })
    )
  );
}

export function getHttpsDiagnosticStatus(
  targetId: DoctorProbeTargetId,
  httpStatus: number
): DiagnosticStatus {
  return targetId === DoctorProbeTargetId.FactoryApi && httpStatus >= 500
    ? DiagnosticStatus.Warn
    : DiagnosticStatus.Pass;
}

/** Compares the `date` header of the Factory API with the local clock. */
const checkClockSkew = Effect.fnUntraced(function* (serverDate: string) {
  const server = DateTime.make(serverDate);
  if (Option.isNone(server)) {
    return Option.none<DiagnosticResult>();
  }
  const now = yield* DateTime.now;
  const skewMs = Math.abs(
    DateTime.toEpochMillis(now) - DateTime.toEpochMillis(server.value)
  );
  const skewed = skewMs > CLOCK_SKEW_WARN_MS;
  return Option.some<DiagnosticResult>({
    id: 'clock.skew',
    category: DoctorCategory.Connectivity,
    label: 'System clock vs Factory API',
    status: skewed ? DiagnosticStatus.Warn : DiagnosticStatus.Pass,
    detail: `${Math.round(skewMs / 1000)}s skew`,
    remediation: skewed
      ? 'A large clock skew breaks TLS validation and token expiry checks. Enable automatic time sync.'
      : undefined,
  });
});

const checkHttps = Effect.fnUntraced(function* (
  target: DoctorProbeTarget,
  ctx: DiagnosticContext
) {
  const client = yield* HttpClient.HttpClient;
  const base = {
    id: `https.${target.id}`,
    category: DoctorCategory.Connectivity,
    label: `HTTPS request ${target.url}`,
    data: { host: target.url.hostname, step: 'HTTPS' },
  };
  // Use the plain HTTP client because fetchBackend's region routing would
  // change the arbitrary app and WorkOS endpoints being diagnosed.
  const [elapsed, outcome] = yield* Effect.timed(
    client.execute(HttpClientRequest.get(target.url)).pipe(
      // A redirect is a response too, and following it would probe a
      // different host than the one this check names.
      Effect.provideService(FetchHttpClient.RequestInit, {
        redirect: 'manual',
      }),
      failAfter(ctx.timeoutMs, 'HTTPS request'),
      Effect.result
    )
  );
  const durationMs = toMillis(elapsed);

  if (outcome._tag === 'Failure') {
    const error = outcome.failure;
    const timedOut = error._tag === 'ProbeTimeout';
    return [
      {
        ...base,
        status: DiagnosticStatus.Fail,
        detail: timedOut
          ? `no response within ${ctx.timeoutMs}ms`
          : describeNetworkError(error.reason.cause ?? error.reason),
        remediation: timedOut
          ? 'The request hung without a response, which matches the CLI getting stuck at "Checking authentication...". A proxy or firewall is likely silently dropping the connection; review the proxy checks above.'
          : 'The request failed outright; compare with the DNS/TCP/TLS results above to locate the failing layer.',
        durationMs,
      },
    ] satisfies DiagnosticResult[];
  }

  const response = outcome.success;
  const status = getHttpsDiagnosticStatus(target.id, response.status);
  const results: DiagnosticResult[] = [
    {
      ...base,
      // Any HTTP response proves the network path, but a Factory API 5xx
      // cannot establish that a subsequent auth rejection is authoritative.
      status,
      detail: `HTTP ${response.status}`,
      remediation:
        status === DiagnosticStatus.Warn
          ? 'The Factory API is responding with a server error. Retry after the service recovers.'
          : undefined,
      data: { ...base.data, statusCode: response.status },
      durationMs,
    },
  ];

  const serverDate = response.headers.date;
  if (target.id === DoctorProbeTargetId.FactoryApi && serverDate) {
    const skew = yield* checkClockSkew(serverDate);
    if (Option.isSome(skew)) {
      results.push(skew.value);
    }
  }
  return results;
});

/**
 * Extract the host/port a proxy URL points at. Accepts bare `host:port`
 * values (common in Windows-derived configs) by assuming `http://`.
 */
export function parseProxyEndpoint(
  value: string
): { host: string; port: number } | undefined {
  try {
    const url = new URL(value.includes('://') ? value : `http://${value}`);
    if (!url.hostname) {
      return undefined;
    }
    const port = url.port
      ? Number(url.port)
      : url.protocol === 'https:'
        ? 443
        : 80;
    return { host: url.hostname, port };
  } catch {
    return undefined;
  }
}

export function getFactoryApiReachability(
  httpsResult: DiagnosticResult | undefined
): ConnectivityCheckReport['factoryApiReachability'] {
  if (httpsResult?.status === DiagnosticStatus.Pass) {
    return FactoryApiReachability.Reachable;
  }
  if (httpsResult?.status === DiagnosticStatus.Warn) {
    return FactoryApiReachability.Degraded;
  }
  return FactoryApiReachability.Unreachable;
}

/**
 * When a proxy is configured, every HTTPS request depends on it, so probe
 * the proxy itself: distinguishes "proxy is down/unreachable" from "proxy
 * blocks Factory endpoints".
 */
const checkProxyReachability = Effect.fnUntraced(function* (
  proxyVar: ProxyEnvVar,
  ctx: DiagnosticContext
) {
  const endpoint = parseProxyEndpoint(proxyVar.value);
  if (!endpoint) {
    return [
      {
        id: 'proxy.url',
        category: DoctorCategory.Connectivity,
        label: `Proxy server from ${proxyVar.name}`,
        status: DiagnosticStatus.Fail,
        detail: `could not parse ${redactProxyUrl(proxyVar.value)} as a proxy URL`,
        remediation: `Set ${proxyVar.name} to a URL like http://proxy.example.com:8080.`,
      },
    ] satisfies DiagnosticResult[];
  }

  const network = yield* NetworkProbe;
  const { host, port } = endpoint;
  const tcpBase = {
    id: 'proxy.tcp',
    category: DoctorCategory.Connectivity,
    label: `TCP connect ${host}:${port} (proxy)`,
    data: { host: `${host}:${port} (proxy)`, step: 'TCP' },
  };
  const results: DiagnosticResult[] = [];

  if (net.isIP(host) === 0) {
    const dnsBase = {
      id: 'proxy.dns',
      category: DoctorCategory.Connectivity,
      label: `DNS lookup ${host} (proxy)`,
      data: { host: `${host}:${port} (proxy)`, step: 'DNS' },
    };
    const dnsResult = yield* withDuration(
      network.lookup(host).pipe(
        failAfter(ctx.timeoutMs, 'proxy DNS lookup'),
        Effect.match({
          onSuccess: (addresses): DiagnosticResult => ({
            ...dnsBase,
            status: DiagnosticStatus.Pass,
            detail: addresses.join(', '),
          }),
          onFailure: (error): DiagnosticResult => ({
            ...dnsBase,
            status: DiagnosticStatus.Fail,
            detail: describeProbeFailure(error),
            remediation: `The proxy hostname in ${proxyVar.name} does not resolve. All droid traffic routes through this proxy, so nothing can connect until it does.`,
          }),
        })
      )
    );
    results.push(dnsResult);
    if (dnsResult.status === DiagnosticStatus.Fail) {
      results.push({
        ...tcpBase,
        status: DiagnosticStatus.Skip,
        detail: 'skipped: proxy hostname did not resolve',
      });
      return results;
    }
  }

  results.push(
    yield* withDuration(
      network.connectTcp(host, port).pipe(
        failAfter(ctx.timeoutMs, 'proxy TCP connect'),
        Effect.match({
          onSuccess: (): DiagnosticResult => ({
            ...tcpBase,
            status: DiagnosticStatus.Pass,
          }),
          onFailure: (error): DiagnosticResult => ({
            ...tcpBase,
            status: DiagnosticStatus.Fail,
            detail: describeProbeFailure(error),
            remediation: `The proxy configured in ${proxyVar.name} is not accepting connections. All droid HTTPS traffic routes through it, so the HTTPS checks below will fail until it is reachable.`,
          }),
        })
      )
    )
  );
  return results;
});

/** Probes one target layer by layer, so each result explains the next. */
const checkTarget = Effect.fnUntraced(function* (
  target: DoctorProbeTarget,
  ctx: DiagnosticContext,
  proxyVar: ProxyEnvVar | undefined
) {
  const results: DiagnosticResult[] = [
    yield* checkDns({ target, ctx, isProxyConfigured: proxyVar !== undefined }),
  ];

  if (proxyVar) {
    // Direct socket probes bypass the proxy and would report misleading
    // failures; the HTTPS request below honors the proxy env and is the real
    // signal.
    const detail = `skipped: ${proxyVar.name} is set, direct connections are not used`;
    results.push(
      {
        id: `tcp.${target.id}`,
        category: DoctorCategory.Connectivity,
        label: `TCP connect ${target.url.hostname}:${HTTPS_PORT}`,
        data: { host: target.url.hostname, step: 'TCP' },
        status: DiagnosticStatus.Skip,
        detail,
      },
      {
        id: `tls.${target.id}`,
        category: DoctorCategory.Connectivity,
        label: `TLS handshake ${target.url.hostname}`,
        data: { host: target.url.hostname, step: 'TLS' },
        status: DiagnosticStatus.Skip,
        detail,
      }
    );
  } else {
    results.push(yield* checkTcp(target, ctx), yield* checkTls(target, ctx));
  }

  results.push(...(yield* checkHttps(target, ctx)));
  return results;
});

/**
 * Probes the proxy and every target concurrently, so the category takes about
 * as long as its slowest target. The results keep the target order.
 */
export const runConnectivityChecks = Effect.fn('runConnectivityChecks')(
  function* (targets: DoctorProbeTarget[], ctx: DiagnosticContext) {
    const proxyEnv = readProxyEnvironment(yield* (yield* DoctorHost).env);
    const proxyVar = proxyEnv.httpsProxy ?? proxyEnv.httpProxy;

    const [proxyResults, targetResults] = yield* Effect.all(
      [
        proxyVar
          ? checkProxyReachability(proxyVar, ctx)
          : Effect.succeed<DiagnosticResult[]>([]),
        Effect.forEach(
          targets,
          (target) => checkTarget(target, ctx, proxyVar),
          { concurrency: 'unbounded' }
        ),
      ],
      { concurrency: 'unbounded' }
    );
    const results = [...proxyResults, ...targetResults.flat()];

    const factoryApiHttps = results.find(
      (result) => result.id === 'https.factory-api'
    );
    return {
      results,
      factoryApiReachability: getFactoryApiReachability(factoryApiHttps),
    } satisfies ConnectivityCheckReport;
  }
);

import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as HttpClient from 'effect/http/HttpClient';
import * as HttpClientRequest from 'effect/http/HttpClientRequest';
import * as Option from 'effect/Option';

import {
  PREM_AUTH_ENDPOINT_PATHS,
  PremAuthEndpoint,
} from '@factory/common/api/prem';
import { FactoryBinaryS3Prefix } from '@factory/common/cli';
import { FactoryRegion } from '@factory/common/shared';
import {
  getCustomerPremOrigin,
  getWorkOSApiBaseUrl,
  resolveCliApiBaseUrl,
} from '@factory/runtime/auth';
import {
  DiagnosticStatus,
  skippedDiagnostic,
  type DiagnosticContext,
  type DiagnosticResult,
} from '@factory/runtime/diagnostics';
import { getManagedPremBaseUrl } from '@factory/utils/environment';

import { Env } from '@/entrypoints/bootstrap/effect/services';
import {
  readProxyEnvironment,
  requestProxySet,
} from '@/entrypoints/doctor/checks/proxy';
import {
  DoctorCategory,
  FactoryApiReachability,
} from '@/entrypoints/doctor/enums';
import {
  DROID_HOSTS,
  ORIGIN_PLACEHOLDERS,
} from '@/entrypoints/doctor/hosts/constants';
import type { DroidHostId } from '@/entrypoints/doctor/hosts/types';
import { droidHostEntries, portOf } from '@/entrypoints/doctor/hosts/utils';
import {
  causeCode,
  describeProbeFailure,
  failAfter,
  toMillis,
  withDuration,
} from '@/entrypoints/doctor/probe';
import {
  AuthProbe,
  DoctorHost,
  NetworkProbe,
} from '@/entrypoints/doctor/services';
import type {
  ConnectivityCheckReport,
  DoctorProbeTarget,
  TlsHandshakeInfo,
} from '@/entrypoints/doctor/types';

/** Warn when the API server clock and the local clock diverge more than this. */
const CLOCK_SKEW_WARN_MS = 5 * 60 * 1000;

const REQUIRED_HOST_REASON = 'Droid needs this host.';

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

/** The scheme a published WebSocket row is requested over. */
const WEBSOCKET_REQUEST_PROTOCOLS: Readonly<Record<string, string>> = {
  'wss:': 'https:',
  'ws:': 'http:',
};

/** The schemes doctor sends a request over. */
const REQUEST_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:']);

const REGION_NAMES: Readonly<Record<FactoryRegion, string>> = {
  [FactoryRegion.Global]: 'Global',
  [FactoryRegion.Eu]: 'EU',
};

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

/** Why doctor reports a row without requesting it, if it does. */
function probeSkipReason(origin: string): string | undefined {
  if (
    Object.values(ORIGIN_PLACEHOLDERS).some((placeholder) =>
      origin.includes(placeholder)
    )
  ) {
    return 'not probed: model or AWS profile sets the host; run `droid doctor --checks custom-models`.';
  }
  const { hostname, protocol } = new URL(origin);
  if (/^169\.254\.\d+\.\d+$/.test(hostname)) {
    return 'not probed: AWS link-local credential endpoint; run `droid doctor --checks custom-models`.';
  }
  if (protocol === 'ssh:') {
    return 'not probed: doctor opens no SSH connections; `ssh -T git@github.com` checks this host.';
  }
  return undefined;
}

/** `path` on `base`, or undefined when the configured base is not a URL. */
function parseUrl(path: string, base?: string): URL | undefined {
  return URL.parse(path, base) ?? undefined;
}

/** A row whose configured address doctor cannot request. */
interface UnrequestableHost extends Omit<DoctorProbeTarget, 'url'> {
  /** Undefined when the configured address is not a URL. */
  url: URL | undefined;
}

/** A row's production origin as doctor requests it, on the same host and port. */
function requestUrl(origin: string): URL {
  const url = new URL(origin);
  url.protocol = WEBSOCKET_REQUEST_PROTOCOLS[url.protocol] ?? url.protocol;
  return url;
}

/**
 * The hosts to request, and the rows reported without a request. The eight
 * Factory hosts dev doctor probes use the addresses this run routes to,
 * overrides included; every other row uses its production origin, and a
 * published WebSocket row is requested over HTTP(S). A configured address
 * keeps its scheme, so one the CLI cannot request either is reported rather
 * than repaired. A customer deployment sends the CLI's API, Prem and update
 * traffic to its own origin and reaches no Factory host, so doctor requests
 * that origin alone.
 */
export const planProbes = Effect.fnUntraced(function* () {
  const { get, authConfig } = yield* Env;
  const env = yield* get;
  const config = yield* authConfig;
  const customerOrigin = getCustomerPremOrigin(config);
  if (customerOrigin) {
    const target: DoctorProbeTarget = {
      id: 'factory-api',
      url: new URL(
        PREM_AUTH_ENDPOINT_PATHS[PremAuthEndpoint.Whoami],
        customerOrigin
      ),
      requiredReason: REQUIRED_HOST_REASON,
    };
    return { targets: [target], unrequestable: [], skipped: [] };
  }
  const premUrl = (region: FactoryRegion) =>
    parseUrl(
      '/api/external/health/live',
      getManagedPremBaseUrl(env.deploymentEnv, region)
    );
  const configured: Partial<Record<DroidHostId, URL | undefined>> = {
    'factory-api': parseUrl(
      '/api/cli/whoami',
      resolveCliApiBaseUrl(config, FactoryRegion.Global)
    ),
    'factory-api-eu': parseUrl(
      '/api/cli/whoami',
      resolveCliApiBaseUrl(config, FactoryRegion.Eu)
    ),
    'factory-prem': premUrl(FactoryRegion.Global),
    'factory-prem-eu': premUrl(FactoryRegion.Eu),
    'factory-app': parseUrl(env.appBaseUrl),
    'factory-downloads': parseUrl(
      `/${FactoryBinaryS3Prefix.Droid}/LATEST`,
      env.publicDownloadsBaseUrl
    ),
    'factory-telemetry': parseUrl(env.telemetryIngestBaseUrl),
    workos: parseUrl(getWorkOSApiBaseUrl(config)),
  };
  const targets: DoctorProbeTarget[] = [];
  const unrequestable: UnrequestableHost[] = [];
  const skipped: DiagnosticResult[] = [];
  for (const [id, row] of droidHostEntries()) {
    const skipReason = probeSkipReason(row.origin);
    if (skipReason) {
      const origin = new URL(row.origin);
      skipped.push(
        skippedDiagnostic({
          id: `probe.${id}`,
          category: DoctorCategory.Connectivity,
          label: `Host ${origin.hostname}:${portOf(origin)}`,
          detail: skipReason,
        })
      );
      continue;
    }
    const url = id in configured ? configured[id] : requestUrl(row.origin);
    const host = {
      id,
      requiredReason:
        id === 'workos' && !config.apiKey?.trim()
          ? row.sends
          : row.required && !row.region
            ? REQUIRED_HOST_REASON
            : undefined,
      region: row.region,
    };
    if (!url || !REQUEST_PROTOCOLS.has(url.protocol)) {
      unrequestable.push({ ...host, url });
      continue;
    }
    targets.push({ ...host, url });
  }
  return { targets, unrequestable, skipped };
});

/** Where a socket probe connects: the URL's host, without IPv6 brackets. */
function socketHost(url: URL): string {
  return url.hostname.replace(/^\[(.*)\]$/, '$1');
}

function checkDns(target: DoctorProbeTarget, ctx: DiagnosticContext) {
  const host = target.url.hostname;
  const base = {
    id: `dns.${target.id}`,
    category: DoctorCategory.Connectivity,
    label: `DNS lookup ${host}`,
    data: { host, step: 'DNS' },
  };
  return withDuration(
    NetworkProbe.use((network) => network.lookup(socketHost(target.url))).pipe(
      failAfter(ctx.timeoutMs, 'DNS lookup'),
      Effect.match({
        onSuccess: (addresses): DiagnosticResult => ({
          ...base,
          status: DiagnosticStatus.Pass,
          detail: addresses.join(', '),
        }),
        onFailure: (error): DiagnosticResult => ({
          ...base,
          status: DiagnosticStatus.Fail,
          detail: describeProbeFailure(error),
          remediation:
            'Check DNS settings, VPN state, and whether this host is blocked by your network. Some networks resolve names only on their proxy.',
        }),
      })
    )
  );
}

function checkTcp(target: DoctorProbeTarget, ctx: DiagnosticContext) {
  const host = target.url.hostname;
  const port = portOf(target.url);
  const base = {
    id: `tcp.${target.id}`,
    category: DoctorCategory.Connectivity,
    label: `TCP connect ${host}:${port}`,
    data: { host, step: 'TCP' },
  };
  return withDuration(
    NetworkProbe.use((network) =>
      network.connectTcp(socketHost(target.url), port)
    ).pipe(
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
          remediation: `Outbound port ${port} to this host appears blocked. Check firewall/egress rules, or set HTTPS_PROXY if your network requires a proxy.`,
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
    NetworkProbe.use((network) =>
      network.tlsHandshake(socketHost(target.url), portOf(target.url))
    ).pipe(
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

/**
 * A failed request and an address doctor cannot request have the same
 * verdict. A regional host is required unless the organization is known
 * to be in another region.
 */
function unansweredVerdict(
  host: Pick<DoctorProbeTarget, 'id' | 'requiredReason' | 'region'>,
  region: FactoryRegion | undefined
): Required<Pick<DiagnosticResult, 'status' | 'reason'>> {
  if (host.requiredReason) {
    return { status: DiagnosticStatus.Fail, reason: host.requiredReason };
  }
  if (!host.region) {
    return {
      status: DiagnosticStatus.Warn,
      reason: `What reaches this host: ${DROID_HOSTS[host.id].sends} Nothing else needs it, so this result does not fail the run.`,
    };
  }
  const hostRegion = REGION_NAMES[host.region];
  if (region === host.region) {
    return {
      status: DiagnosticStatus.Fail,
      reason: `Your organization is in the ${hostRegion} region, which needs this host.`,
    };
  }
  if (region) {
    return {
      status: DiagnosticStatus.Warn,
      reason: `Only organizations in the ${hostRegion} region need this host, and yours is in the ${REGION_NAMES[region]} region, so this result does not fail the run.`,
    };
  }
  return {
    status: DiagnosticStatus.Fail,
    reason: `Only organizations in the ${hostRegion} region need this host, and doctor could not read your organization's region, so this result fails the run.`,
  };
}

/**
 * A configured address doctor cannot request, reported on its row with the
 * verdict a failed request to the row would have. The address itself stays
 * out of the report, since a configured URL can carry credentials.
 */
function unrequestableResult(
  host: UnrequestableHost,
  region: FactoryRegion | undefined
): DiagnosticResult {
  return {
    id: `probe.${host.id}`,
    category: DoctorCategory.Connectivity,
    label: `Host ${host.url?.hostname || host.id}`,
    ...unansweredVerdict(host, region),
    detail: host.url
      ? `not probed: the configured address uses ${host.url.protocol}, not http: or https:`
      : 'not probed: the configured address is not a URL',
    remediation: 'Configure this host with an http:// or https:// URL.',
  };
}

/**
 * A request's result, or for a request that failed everything but the
 * verdict, which depends on the organization's region.
 */
type RequestOutcome =
  | { readonly answered: true; readonly result: DiagnosticResult }
  | {
      readonly answered: false;
      readonly result: Omit<DiagnosticResult, 'status' | 'reason'>;
    };

function requestResult(
  target: DoctorProbeTarget,
  request: RequestOutcome,
  region: FactoryRegion | undefined
): DiagnosticResult {
  if (request.answered) return request.result;
  return { ...request.result, ...unansweredVerdict(target, region) };
}

/**
 * The request a client makes, which decides the host's result: the layer
 * results only explain it. A plain-HTTP response can come from a proxy or
 * other intermediary instead of the host, so it does not count as the host
 * answering.
 */
const checkRequest = Effect.fnUntraced(function* (
  target: DoctorProbeTarget,
  ctx: DiagnosticContext,
  proxied: boolean
) {
  const client = yield* HttpClient.HttpClient;
  const secure = target.url.protocol === 'https:';
  const step = secure ? 'HTTPS' : 'HTTP';
  const base = {
    id: `${secure ? 'https' : 'http'}.${target.id}`,
    category: DoctorCategory.Connectivity,
    // The origin and path only: a configured URL's credentials and query
    // stay out of the report.
    label: `${step} request ${target.url.origin}${target.url.pathname}`,
    data: { host: target.url.hostname, step },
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
      failAfter(ctx.timeoutMs, `${step} request`),
      Effect.result
    )
  );
  const durationMs = toMillis(elapsed);

  if (outcome._tag === 'Failure') {
    const error = outcome.failure;
    const timedOut = error._tag === 'ProbeTimeout';
    const code = timedOut ? undefined : causeCode(error.reason);
    return {
      request: {
        answered: false,
        result: {
          ...base,
          detail: timedOut
            ? `no response within ${ctx.timeoutMs}ms`
            : `${step} request failed${code ? ` (${code})` : ''}`,
          durationMs,
          // A set proxy variable does not show that this request went
          // through the proxy, since NO_PROXY can send it direct, so no text
          // here says a proxy carried it.
          remediation: timedOut
            ? 'The request hung without a response, so a proxy or firewall between this machine and the host is likely dropping the connection silently.'
            : proxied
              ? 'The request failed outright. A proxy variable is set, so doctor did not measure TCP or TLS to this host; check the network path to this host, including any proxy on that path.'
              : `The request failed outright; the ${secure ? 'DNS, TCP and TLS' : 'DNS and TCP'} results for this host can locate the failing layer.`,
        },
      } satisfies RequestOutcome,
      reachability: FactoryApiReachability.Unreachable,
      extra: [],
    } as const;
  }

  const response = outcome.success;
  // A Factory API 5xx cannot establish that a later auth rejection is
  // authoritative.
  const serverError = target.id === 'factory-api' && response.status >= 500;
  const request: DiagnosticResult = {
    ...base,
    status: serverError ? DiagnosticStatus.Warn : DiagnosticStatus.Pass,
    detail: secure
      ? `HTTP ${response.status}`
      : `HTTP ${response.status} over plain HTTP, from the host or from a proxy or other intermediary on the path`,
    remediation: serverError
      ? 'The Factory API is responding with a server error. Retry after the service recovers.'
      : undefined,
    data: { ...base.data, statusCode: response.status },
    durationMs,
  };
  const serverDate = response.headers.date;
  const skew =
    target.id === 'factory-api' && serverDate
      ? yield* checkClockSkew(serverDate)
      : Option.none<DiagnosticResult>();
  return {
    request: { answered: true, result: request } satisfies RequestOutcome,
    reachability: !secure
      ? FactoryApiReachability.Unverified
      : serverError
        ? FactoryApiReachability.Degraded
        : FactoryApiReachability.Reachable,
    extra: Option.toArray(skew),
  } as const;
});

/**
 * A layer result explains its host's request and fails the run only beside
 * a failed request: a proxy can reach a host that a direct socket cannot.
 */
function explainRequest(
  layer: DiagnosticResult,
  request: DiagnosticResult
): DiagnosticResult {
  if (
    layer.status !== DiagnosticStatus.Fail ||
    request.status === DiagnosticStatus.Fail
  ) {
    return layer;
  }
  return {
    ...layer,
    status: DiagnosticStatus.Warn,
    reason: 'The request to this host decides whether the run fails.',
  };
}

/** The socket layers a set proxy leaves unmeasured. */
function unmeasuredSockets(target: DoctorProbeTarget): DiagnosticResult[] {
  const host = target.url.hostname;
  const layers = [
    { step: 'TCP', label: `TCP connect ${host}:${portOf(target.url)}` },
    ...(target.url.protocol === 'https:'
      ? [{ step: 'TLS', label: `TLS handshake ${host}` }]
      : []),
  ];
  return layers.map(({ step, label }) => ({
    id: `${step.toLowerCase()}.${target.id}`,
    category: DoctorCategory.Connectivity,
    label,
    data: { host, step },
    status: DiagnosticStatus.Skip,
    detail:
      'not measured: a proxy variable is set, so a request may not connect to this host directly',
  }));
}

/**
 * Probes one target's layers beside its request, so a slow layer never
 * delays the request that decides the result. Direct sockets are not
 * measured while a proxy is set, since a request may not use them.
 */
const checkTarget = Effect.fnUntraced(function* (
  target: DoctorProbeTarget,
  ctx: DiagnosticContext,
  proxied: boolean
) {
  const secure = target.url.protocol === 'https:';
  const sockets = proxied
    ? unmeasuredSockets(target).map((result) => Effect.succeed(result))
    : [checkTcp(target, ctx), ...(secure ? [checkTls(target, ctx)] : [])];

  const [layers, { request, reachability, extra }] = yield* Effect.all(
    [
      Effect.all([checkDns(target, ctx), ...sockets], {
        concurrency: 'unbounded',
      }),
      checkRequest(target, ctx, proxied),
    ],
    { concurrency: 'unbounded' }
  );
  return { target, layers, request, extra, reachability };
});

/**
 * The organization's region as the newest backend answer for the credential
 * names it once this run's answer lands or the timeout passes: a pin or seed
 * an earlier answer wrote still stands while the backend has not answered.
 */
const readAcceptedRegion = Effect.fnUntraced(function* (
  ctx: DiagnosticContext
) {
  const config = yield* (yield* Env).authConfig;
  return yield* AuthProbe.use((auth) =>
    auth.acceptedRegion(config, AbortSignal.timeout(ctx.timeoutMs))
  ).pipe(Effect.orElseSucceed(() => undefined));
});

/**
 * Probes every target alongside the region read and reports in target order.
 */
export const runConnectivityChecks = Effect.fn('runConnectivityChecks')(
  function* (ctx: DiagnosticContext) {
    const proxied = requestProxySet(
      readProxyEnvironment(yield* (yield* DoctorHost).env)
    );
    const { targets, unrequestable, skipped } = yield* planProbes();
    const [checked, region] = yield* Effect.all(
      [
        Effect.forEach(targets, (target) => checkTarget(target, ctx, proxied), {
          concurrency: 'unbounded',
        }),
        readAcceptedRegion(ctx),
      ],
      { concurrency: 'unbounded' }
    );
    const requested = checked.flatMap(({ target, layers, request, extra }) => {
      const result = requestResult(target, request, region);
      return [
        ...layers.map((layer) => explainRequest(layer, result)),
        result,
        ...extra,
      ];
    });

    return {
      results: [
        ...requested,
        ...unrequestable.map((host) => unrequestableResult(host, region)),
        ...skipped,
      ],
      factoryApiReachability:
        checked[targets.findIndex(({ id }) => id === 'factory-api')]
          ?.reachability ?? FactoryApiReachability.Unreachable,
    } satisfies ConnectivityCheckReport;
  }
);

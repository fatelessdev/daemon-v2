import * as DateTime from 'effect/DateTime';
import * as Effect from 'effect/Effect';
import * as HttpClient from 'effect/http/HttpClient';
import * as HttpClientRequest from 'effect/http/HttpClientRequest';

import {
  AuthFailureReason,
  getCustomerPremOrigin,
  getTokenExpiration,
  getWorkOSApiBaseUrl,
  getWorkOSClientId,
  isTokenExpired,
  TokenSourceType,
} from '@factory/runtime/auth';
import {
  DiagnosticStatus,
  skippedDiagnostic,
  type DiagnosticContext,
  type DiagnosticResult,
} from '@factory/runtime/diagnostics';
import { assertNever } from '@factory/utils/errors';

import { Env } from '@/entrypoints/bootstrap/effect/services';
import {
  DoctorCategory,
  FactoryApiReachability,
} from '@/entrypoints/doctor/enums';
import {
  describeNetworkError,
  failAfter,
  toMillis,
} from '@/entrypoints/doctor/probe';
import { AuthProbe, DoctorHost } from '@/entrypoints/doctor/services';
import commonEn from '@/i18n/locales/en/common.json';

import type { AuthIdentity, RuntimeAuthConfig } from '@factory/runtime/auth';

// The auth chain in runtime/auth has no timeouts of its own (a hung keyring
// read or WorkOS refresh blocks forever), so every stage below is bounded
// with failAfter, or the doctor would hang in exactly the scenario it
// diagnoses.

function maskEmail(email: string): string {
  const separatorIndex = email.lastIndexOf('@');
  if (separatorIndex <= 0) {
    return '***';
  }
  return `${email[0]}***${email.slice(separatorIndex)}`;
}

function toIsoString(date: Date): string {
  return DateTime.formatIso(DateTime.fromDateUnsafe(date));
}

// Connectivity can guide a retry, but it cannot distinguish a 5xx identity
// response from an identity request that got no response.
const UNVALIDATED_API_KEY: Record<
  FactoryApiReachability,
  Pick<DiagnosticResult, 'detail' | 'remediation'>
> = {
  [FactoryApiReachability.Unreachable]: {
    detail:
      'FACTORY_API_KEY could not be validated because the Factory API is unreachable',
    remediation:
      'Resolve the Factory API connectivity failure above, then run `droid doctor` again.',
  },
  [FactoryApiReachability.Degraded]: {
    detail:
      'FACTORY_API_KEY validation was inconclusive because the Factory API returned a server error',
    remediation:
      'Retry after the Factory API service recovers before replacing the API key.',
  },
  [FactoryApiReachability.Unverified]: {
    detail:
      'FACTORY_API_KEY validation was inconclusive because the Factory API URL uses plain HTTP, so a proxy or other intermediary could have sent the response instead of the Factory API',
    remediation:
      'Before replacing the API key, check that the Factory API URL points to your deployment and that no proxy intercepts requests to that URL.',
  },
  [FactoryApiReachability.Unknown]: {
    detail:
      'FACTORY_API_KEY validation was inconclusive because connectivity was not checked',
    remediation:
      'Run `droid doctor` with connectivity checks before replacing the API key.',
  },
  [FactoryApiReachability.Reachable]: {
    detail:
      'FACTORY_API_KEY could not be validated because the Factory API identity service was unavailable',
    remediation:
      'Run `droid doctor` again before replacing the API key; the key was not rejected.',
  },
};

function describeIdentity({
  identity,
  credentialSource,
  factoryApiReachability,
  id,
  label,
  durationMs,
}: {
  identity: AuthIdentity;
  credentialSource: string;
  factoryApiReachability: FactoryApiReachability;
  id: string;
  label: string;
  durationMs: number;
}): DiagnosticResult {
  const base = { id, category: DoctorCategory.Auth, label, durationMs };
  if (identity.authenticated) {
    return {
      ...base,
      status: DiagnosticStatus.Pass,
      detail:
        identity.user.authority === 'customer-prem'
          ? `authenticated to the customer deployment via ${credentialSource}`
          : identity.user.email
            ? `authenticated as ${maskEmail(identity.user.email)} via ${credentialSource}`
            : `authenticated to Factory via ${credentialSource}`,
    };
  }

  const reachable = factoryApiReachability === FactoryApiReachability.Reachable;
  // A reachable Factory API that did not vouch for the key fails the check.
  const status = reachable ? DiagnosticStatus.Fail : DiagnosticStatus.Warn;
  switch (identity.reason) {
    case AuthFailureReason.Unauthenticated:
      return {
        ...base,
        status: DiagnosticStatus.Warn,
        detail: 'no usable credentials found (not logged in)',
        remediation: 'Run `droid` and complete the login flow.',
      };
    case AuthFailureReason.InvalidApiKey:
      if (reachable) {
        return {
          ...base,
          status: DiagnosticStatus.Fail,
          detail: 'FACTORY_API_KEY is set but the Factory API rejected it',
          remediation:
            'Generate a new API key in the Factory app, or unset FACTORY_API_KEY to use browser login instead.',
        };
      }
      break;
    case AuthFailureReason.ValidationFailed:
      return {
        ...base,
        status,
        detail: commonEn.appMessages.factoryApiValidationFailed,
      };
    case AuthFailureReason.FactoryUnavailable:
      break;
    default:
      return assertNever(identity.reason);
  }
  return {
    ...base,
    status,
    ...UNVALIDATED_API_KEY[factoryApiReachability],
  };
}

/**
 * Stage 1: read stored credentials WITHOUT refreshing.
 *
 * This isolates the OS credential store (Keychain / Windows Credential
 * Manager / libsecret) from the network stages that follow, so a timeout
 * here means the hang happens before any network request is made.
 */
const checkCredentialStorage = Effect.fnUntraced(function* ({
  ctx,
  config,
  usingApiKey,
}: {
  ctx: DiagnosticContext;
  config: RuntimeAuthConfig;
  usingApiKey: boolean;
}) {
  const authProbe = yield* AuthProbe;
  const base = {
    id: 'auth.credentials',
    category: DoctorCategory.Auth,
    label: 'Credential storage read',
  };
  const [elapsed, outcome] = yield* Effect.timed(
    authProbe
      .storedToken(config)
      .pipe(failAfter(ctx.timeoutMs, 'credential storage read'), Effect.result)
  );
  const durationMs = toMillis(elapsed);

  if (outcome._tag === 'Failure') {
    const error = outcome.failure;
    const result: DiagnosticResult =
      error._tag === 'ProbeTimeout'
        ? {
            ...base,
            status: DiagnosticStatus.Fail,
            detail: `credential storage read did not complete within ${ctx.timeoutMs}ms`,
            remediation:
              'The OS credential store is blocking before any network request is made; endpoint security or policy software may be intercepting it. As a workaround, set FACTORY_DISABLE_KEYRING=1 to store credentials on disk instead.',
            durationMs,
          }
        : {
            ...base,
            status: DiagnosticStatus.Fail,
            detail: describeNetworkError(error.cause),
            remediation:
              'Credential storage could not be read. As a workaround, set FACTORY_DISABLE_KEYRING=1 to store credentials on disk instead.',
            durationMs,
          };
    return { result };
  }

  const token = outcome.success ?? undefined;
  const secureStorageFailure = yield* authProbe.secureStorageFailure(config);
  if (secureStorageFailure) {
    const { platform } = yield* (yield* DoctorHost).info;
    return {
      token,
      result: {
        ...base,
        status: DiagnosticStatus.Warn,
        detail: `OS credential store is unusable in this session (${secureStorageFailure}); logins made here are saved to disk instead`,
        remediation:
          platform === 'darwin'
            ? 'To keep new logins in the macOS Keychain, run `security unlock-keychain ~/Library/Keychains/login.keychain-db` before starting droid.'
            : 'To keep new logins in the OS credential store, unlock it before starting droid.',
        durationMs,
      } satisfies DiagnosticResult,
    };
  }

  return {
    token,
    result: {
      ...base,
      status: DiagnosticStatus.Pass,
      detail: usingApiKey
        ? 'using FACTORY_API_KEY (overrides any stored login session)'
        : token
          ? 'stored login session loaded from credential storage'
          : 'credential storage responded; no stored login found',
      durationMs,
    } satisfies DiagnosticResult,
  };
});

/**
 * Stage 2: disclose whether the stored access token is expired.
 *
 * The product only refreshes an EXPIRED token, so this determines whether
 * the auth verification below exercises the WorkOS refresh POST or decodes
 * the JWT locally with no network at all. Without this disclosure a passing
 * auth check gives false reassurance about the refresh path.
 */
function describeTokenExpiry({
  token,
  expired,
  workosHost,
}: {
  token: string;
  expired: boolean;
  workosHost: string;
}): DiagnosticResult {
  const expiresAt = getTokenExpiration(token);
  return {
    id: 'auth.tokenExpiry',
    category: DoctorCategory.Auth,
    label: 'Access token expiry',
    status: DiagnosticStatus.Pass,
    detail: expired
      ? `access token expired${expiresAt ? ` at ${toIsoString(expiresAt)}` : ' (unparseable expiry)'}; auth verification below exercises the ${workosHost} token refresh`
      : `access token valid until ${expiresAt ? toIsoString(expiresAt) : 'unknown'}; this run does not exercise the ${workosHost} token refresh`,
  };
}

/**
 * Stage 3: probe the WorkOS token refresh endpoint with the SAME request
 * shape the product uses (POST + form body to /authenticate), but with an
 * intentionally invalid refresh token. A healthy network answers with a fast
 * HTTP 4xx; a proxy that drops the POST reproduces the exact request the CLI
 * hangs on at "Checking authentication..." when the stored token is expired.
 *
 * The connectivity category only GETs this host, and inspection proxies
 * treat method/body differently, so GET-reachable does not imply this passes.
 */
const probeWorkOSRefresh = Effect.fnUntraced(function* (
  ctx: DiagnosticContext,
  config: RuntimeAuthConfig
) {
  const client = yield* HttpClient.HttpClient;
  const base = {
    id: 'auth.workosRefresh',
    category: DoctorCategory.Auth,
    label: 'WorkOS token refresh endpoint',
  };
  const url = `${getWorkOSApiBaseUrl(config)}/authenticate`;
  const host = new URL(url).host;

  const [elapsed, outcome] = yield* Effect.timed(
    client
      .execute(
        HttpClientRequest.post(url).pipe(
          HttpClientRequest.bodyUrlParams({
            grant_type: 'refresh_token',
            refresh_token: 'droid-doctor-invalid-probe',
            client_id: getWorkOSClientId(),
          })
        )
      )
      .pipe(
        Effect.tap((response) => Effect.ignore(response.text)),
        failAfter(ctx.timeoutMs, 'WorkOS token refresh'),
        Effect.result
      )
  );
  const durationMs = toMillis(elapsed);

  if (outcome._tag === 'Failure') {
    const error = outcome.failure;
    return {
      ...base,
      status: DiagnosticStatus.Fail,
      detail:
        error._tag === 'ProbeTimeout'
          ? `POST ${host}/authenticate got no response within ${ctx.timeoutMs}ms`
          : describeNetworkError(error.reason.cause ?? error.reason),
      remediation: `This is the request the CLI hangs on at "Checking authentication..." when the stored token needs refresh. ${host} is NOT covered by a *.factory.ai proxy exemption; add it to the SSL-inspection/DLP exemptions as well.`,
      durationMs,
    } satisfies DiagnosticResult;
  }

  const { status } = outcome.success;
  if (status >= 500) {
    return {
      ...base,
      status: DiagnosticStatus.Warn,
      detail: `POST ${host}/authenticate returned HTTP ${status}`,
      remediation:
        'The WorkOS service returned a server error; retry after it recovers.',
      durationMs,
    } satisfies DiagnosticResult;
  }
  return {
    ...base,
    status: DiagnosticStatus.Pass,
    detail: `POST ${host}/authenticate answered HTTP ${status} (invalid-credential probe; any response proves the refresh request transits the network)`,
    durationMs,
  } satisfies DiagnosticResult;
});

/** Stage 4: resolve the identity the way the CLI does at startup. */
const verifyIdentity = Effect.fnUntraced(function* ({
  ctx,
  config,
  credentialSource,
  factoryApiReachability,
  tokenExpired,
  workosHost,
}: {
  ctx: DiagnosticContext;
  config: RuntimeAuthConfig;
  credentialSource: string;
  factoryApiReachability: FactoryApiReachability;
  tokenExpired: boolean | undefined;
  workosHost: string;
}) {
  const authProbe = yield* AuthProbe;
  const id = 'auth.verify';
  const label = 'Auth verification';
  const [elapsed, outcome] = yield* Effect.timed(
    authProbe
      .identity(config)
      .pipe(failAfter(ctx.timeoutMs, 'auth verification'), Effect.result)
  );
  const durationMs = toMillis(elapsed);

  if (outcome._tag === 'Success') {
    return describeIdentity({
      identity: outcome.success,
      credentialSource,
      factoryApiReachability,
      id,
      label,
      durationMs,
    });
  }

  const base = { id, category: DoctorCategory.Auth, label, durationMs };
  const error = outcome.failure;
  if (error._tag === 'ProbeTimeout') {
    return {
      ...base,
      status: DiagnosticStatus.Fail,
      detail: `did not complete within ${ctx.timeoutMs}ms`,
      remediation:
        tokenExpired === true
          ? `This matches the CLI hanging at "Checking authentication...". Credential storage responded, so the hang is the ${workosHost} token refresh; see the "WorkOS token refresh endpoint" result above.`
          : tokenExpired === false
            ? 'This matches the CLI hanging at "Checking authentication...". The stored token was still fresh, so the hang is in Factory API user/org resolution (/api/cli/whoami or /api/cli/org); review the proxy and connectivity results above.'
            : 'This matches the CLI hanging at "Checking authentication...". The auth request to the Factory API is being silently dropped; review the proxy and connectivity results above.',
    } satisfies DiagnosticResult;
  }
  return {
    ...base,
    status: DiagnosticStatus.Fail,
    detail: describeNetworkError(error.cause),
    remediation:
      'Auth verification threw before completing; compare with the connectivity results above.',
  } satisfies DiagnosticResult;
});

export const runAuthChecks = Effect.fn('runAuthChecks')(function* (
  ctx: DiagnosticContext,
  factoryApiReachability: FactoryApiReachability = FactoryApiReachability.Unknown
) {
  const config = yield* (yield* Env).authConfig;
  const customerPremOrigin = getCustomerPremOrigin(config);
  const usingApiKey = Boolean(config.apiKey?.trim());
  const credentialSource = usingApiKey
    ? 'FACTORY_API_KEY environment variable'
    : 'stored login session';
  const workosHost = !customerPremOrigin
    ? new URL(getWorkOSApiBaseUrl(config)).host
    : '';

  const results: DiagnosticResult[] = [];

  const storage = yield* checkCredentialStorage({ ctx, config, usingApiKey });
  results.push(storage.result);
  if (storage.result.status === DiagnosticStatus.Fail) {
    // Everything below re-reads credential storage and would hang the same
    // way; report the isolated failure instead of piling on timeouts.
    results.push(
      skippedDiagnostic({
        id: 'auth.verify',
        category: DoctorCategory.Auth,
        label: 'Auth verification',
        detail: 'Skipped because credential storage could not be read.',
      })
    );
    return results;
  }

  let tokenExpired: boolean | undefined;
  if (storage.token?.type === TokenSourceType.WorkOS) {
    tokenExpired = isTokenExpired(storage.token.token);
    results.push(
      describeTokenExpiry({
        token: storage.token.token,
        expired: tokenExpired,
        workosHost,
      })
    );
  }

  if (customerPremOrigin || usingApiKey) {
    results.push(
      skippedDiagnostic({
        id: 'auth.workosRefresh',
        category: DoctorCategory.Auth,
        label: 'WorkOS token refresh endpoint',
        detail: customerPremOrigin
          ? 'Skipped because customer deployment auth does not use WorkOS.'
          : 'Skipped because FACTORY_API_KEY auth does not use WorkOS.',
      })
    );
  } else {
    results.push(yield* probeWorkOSRefresh(ctx, config));
  }

  results.push(
    yield* verifyIdentity({
      ctx,
      config,
      credentialSource,
      factoryApiReachability,
      tokenExpired,
      workosHost,
    })
  );
  return results;
});

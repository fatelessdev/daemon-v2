import {
  PREM_AUTH_ENDPOINT_PATHS,
  PremAuthEndpoint,
  PremAuthConfigSchema,
  PremAuthExchangeResponseSchema,
  PremAuthLogoutResponseSchema,
  PremAuthRefreshResponseSchema,
  PremUserAuthProvider,
  PremWhoamiResponseSchema,
} from '@factory/common/api/prem';
import { ACTIVE_ORGANIZATION_HEADER } from '@factory/droid-sdk-core/protocol/droid';
import { logWarn } from '@factory/logging';
import {
  MetaError,
  ResponseError,
  ResponseError400BadRequest,
  ResponseError401Unauthorized,
  ResponseError403Forbidden,
  ResponseError502BadGateway,
} from '@factory/logging/errors';
import { assertCustomerRelayUrl } from '@factory/utils/computers';

import { parseJsonResponse } from '../common/parse-response';
import {
  assertPremNetworkEnabled,
  canonicalizePremOrigin,
  getCustomerPremOrigin,
  validatePremIdpUrl,
} from './config';
import {
  PREM_ACCESS_TOKEN_EXPIRY_BUFFER_MS,
  PREM_AUTH_REQUEST_TIMEOUT_MS,
} from './constants';
import { PremAuthSnapshotSchema } from './schemas';
import { PremCredentialStore } from './storage';

import type { CustomerPremUser } from '../common/types';
import type { PremAuthSnapshot, PremCredentials } from './schemas';
import type {
  PremAuthTargetConfig,
  ExternalPremAuthProvider,
  PremCredentialTransaction,
  PremRuntimeConfig,
  PremCredentialReadOptions,
} from './types';
import type {
  PremAuthExchangeResponse,
  PremAuthRefreshResponse,
  PremWhoamiResponse,
} from '@factory/common/api/prem';
import type { z } from 'zod';

/** Shared transport only: callers own destination validation, headers, and encoding. */
export async function authRequest(
  config: PremAuthTargetConfig,
  endpoint: string | URL,
  init: NonNullable<Parameters<typeof fetch>[1]>
): Promise<Response> {
  assertPremNetworkEnabled(config);
  const timeout = AbortSignal.timeout(PREM_AUTH_REQUEST_TIMEOUT_MS);
  return await fetch(endpoint, {
    ...init,
    redirect: 'error',
    signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
  });
}

/** One store per immutable host snapshot; credentials themselves are never cached here. */
const runtimeStores = new WeakMap<PremRuntimeConfig, PremCredentialStore>();
let externalPremAuthProvider: ExternalPremAuthProvider | undefined;

/** Install a fail-closed supervisor boundary before customer auth is read. */
export function setExternalPremAuthProvider(
  provider: ExternalPremAuthProvider | undefined
): void {
  externalPremAuthProvider = provider;
}

export function getRuntimePremStore(config: PremRuntimeConfig): {
  store: PremCredentialStore;
  config: PremAuthTargetConfig;
} {
  if (externalPremAuthProvider) {
    throw new MetaError('Customer credentials are owned by the supervisor.');
  }
  const origin = getCustomerPremOrigin(config);
  if (!origin) throw new MetaError('A customer deployment is required.');
  let store = runtimeStores.get(config);
  if (store && store.origin !== origin) {
    throw new MetaError('A runtime auth snapshot cannot change deployments.');
  }
  if (!store) {
    store = new PremCredentialStore(origin, {
      disableKeyring: config.disableKeyring,
    });
    runtimeStores.set(config, store);
  }
  return {
    store,
    config: {
      origin,
      airgapEnabled: config.airgapEnabled,
    },
  };
}

async function premRequest<T>({
  config,
  endpoint,
  schema,
  body,
  accessToken,
  activeOrganizationId,
  signal,
}: {
  config: PremAuthTargetConfig;
  endpoint: PremAuthEndpoint;
  schema: z.ZodType<T, z.ZodTypeDef, unknown>;
  body?: object;
  accessToken?: string;
  activeOrganizationId?: string;
  signal?: AbortSignal;
}): Promise<T> {
  const origin = canonicalizePremOrigin(config.origin);
  const response = await authRequest(
    config,
    new URL(PREM_AUTH_ENDPOINT_PATHS[endpoint], origin),
    {
      method: body === undefined ? 'GET' : 'POST',
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: {
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        ...(activeOrganizationId
          ? { [ACTIVE_ORGANIZATION_HEADER]: activeOrganizationId }
          : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      signal,
    }
  );
  const text = await response.text();
  if (!response.ok) {
    // The deployment's answer stays out of the error: a log merges an error's
    // metadata, and a customer deployment's text must not reach one.
    throw new ResponseError(
      'The Prem authentication request failed.',
      response.status,
      {
        endpoint: PREM_AUTH_ENDPOINT_PATHS[endpoint],
        statusCode: response.status,
      }
    );
  }
  return parseJsonResponse(text, schema, `Prem ${endpoint} response`, 502);
}

/** Discover only the selected authority; never reinterpret hosted mode as customer auth. */
export async function fetchPremAuthConfig(
  config: PremAuthTargetConfig,
  signal?: AbortSignal
) {
  const captured = { ...config };
  const discovery = await premRequest({
    config: captured,
    endpoint: PremAuthEndpoint.Config,
    schema: PremAuthConfigSchema,
    signal,
  });
  if (
    discovery.provider !== PremUserAuthProvider.Oidc ||
    !discovery.scopes.includes('openid')
  ) {
    throw new ResponseError400BadRequest(
      'This deployment does not support native OIDC authentication.'
    );
  }
  validatePremIdpUrl(discovery.deviceAuthorizationEndpoint, captured);
  validatePremIdpUrl(discovery.tokenEndpoint, captured);
  return discovery;
}

/** Validate customer Relay destinations before reading credentials or opening a connection. */
export async function assertCustomerPremRelayUrl(
  relayUrl: string,
  config: PremRuntimeConfig
): Promise<void> {
  const origin = getCustomerPremOrigin(config);
  if (!origin) return;
  assertPremNetworkEnabled({ origin, airgapEnabled: config.airgapEnabled });
  assertCustomerRelayUrl(relayUrl, origin);
}

function sameIdentity(
  left: PremWhoamiResponse,
  right: PremWhoamiResponse
): boolean {
  return (
    left.userId === right.userId &&
    left.idpIssuer === right.idpIssuer &&
    left.sessionId === right.sessionId
  );
}

function createPremCredentials(
  config: PremAuthTargetConfig,
  response: PremAuthExchangeResponse
): PremCredentials {
  const now = Date.now();
  if (
    response.accessTokenExpiresAt <= now ||
    response.sessionExpiresAt <= now
  ) {
    throw new ResponseError502BadGateway('Prem returned expired credentials.', {
      timestamp: now,
      body: {
        accessTokenExpiresAt: response.accessTokenExpiresAt,
        sessionExpiresAt: response.sessionExpiresAt,
      },
    });
  }
  const grants = response.identity.organizationGrants;
  return {
    ...response,
    origin: canonicalizePremOrigin(config.origin),
    // A multiple-grant login remains unselected until an explicit org choice.
    activeOrganizationId:
      grants.length === 1 ? grants[0]?.organizationId : undefined,
  };
}

/** Only an IdP ID token is sent across the Prem exchange boundary. */
export async function exchangePremIdentityToken(
  config: PremAuthTargetConfig,
  input: { idToken: string; signal?: AbortSignal }
): Promise<PremCredentials> {
  const captured = { ...config };
  const response = await premRequest({
    config: captured,
    endpoint: PremAuthEndpoint.Exchange,
    schema: PremAuthExchangeResponseSchema,
    body: { idToken: input.idToken },
    signal: input.signal,
  });
  return createPremCredentials(captured, response);
}

/** Verify through pinned Prem, not an invented JWKS endpoint or unverified JWT claims. */
export async function fetchPremWhoami(
  config: PremAuthTargetConfig,
  input: {
    accessToken: string;
    activeOrganizationId?: string;
    signal?: AbortSignal;
  }
): Promise<PremWhoamiResponse> {
  return await premRequest({
    config,
    endpoint: PremAuthEndpoint.Whoami,
    schema: PremWhoamiResponseSchema,
    ...input,
  });
}

/** Revocation does not imply immediate invalidation of already issued access JWTs. */
async function revokePremSession(
  config: PremAuthTargetConfig,
  accessToken: string
): Promise<void> {
  await premRequest({
    config,
    endpoint: PremAuthEndpoint.Logout,
    schema: PremAuthLogoutResponseSchema,
    body: {},
    accessToken,
  });
}

function captureConfig(
  store: PremCredentialStore,
  config: PremAuthTargetConfig
): Readonly<PremAuthTargetConfig> {
  const captured = {
    ...config,
    origin: canonicalizePremOrigin(config.origin),
  };
  if (captured.origin !== store.origin)
    throw new ResponseError400BadRequest(
      'The Prem credential store belongs to a different deployment.'
    );
  return Object.freeze(captured);
}

async function getFreshCredentialsLocked(
  transaction: PremCredentialTransaction,
  config: PremAuthTargetConfig
): Promise<PremCredentials | null> {
  const current = transaction.snapshot.credentials;
  if (!current || current.refreshToken === null) return null;
  const now = Date.now();
  if (current.sessionExpiresAt <= now) {
    await transaction.save(null);
    return null;
  }
  if (current.accessTokenExpiresAt > now + PREM_ACCESS_TOKEN_EXPIRY_BUFFER_MS) {
    return current;
  }

  // Keep the original secret durable until the complete replacement is saved.
  const refreshToken = current.refreshToken;
  let response: PremAuthRefreshResponse;
  try {
    response = await premRequest({
      config,
      endpoint: PremAuthEndpoint.Refresh,
      schema: PremAuthRefreshResponseSchema,
      body: { refreshToken },
    });
  } catch (error) {
    if (error instanceof ResponseError && error.statusCode === 401) {
      await transaction.save(null);
      return null;
    }
    throw error;
  }
  if (
    !sameIdentity(current.identity, response.identity) ||
    response.sessionExpiresAt !== current.sessionExpiresAt ||
    response.refreshToken === refreshToken
  ) {
    throw new ResponseError502BadGateway(
      'Prem refresh returned a different session. Sign in again.'
    );
  }
  const replacement = createPremCredentials(config, response);
  replacement.activeOrganizationId =
    current.activeOrganizationId !== undefined &&
    response.identity.organizationGrants.some(
      (grant) => grant.organizationId === current.activeOrganizationId
    )
      ? current.activeOrganizationId
      : undefined;
  await transaction.save(replacement);
  if (replacement.accessTokenExpiresAt <= Date.now()) {
    throw new ResponseError502BadGateway(
      'Prem refresh returned an expired access token.'
    );
  }
  return replacement;
}

/** Demand-driven credentials, serialized across CLI/Desktop/daemon processes. */
export async function getPremCredentials(
  store: PremCredentialStore,
  config: PremAuthTargetConfig
): Promise<PremCredentials | null> {
  const captured = captureConfig(store, config);
  assertPremNetworkEnabled(captured);
  return await store.withSessionLock(
    async (transaction) =>
      await getFreshCredentialsLocked(transaction, captured)
  );
}

/** Project the verified Prem identity while preserving an explicit unselected state. */
export function getPremUser(
  snapshot: Pick<
    PremAuthSnapshot,
    'origin' | 'identity' | 'activeOrganizationId'
  >
): CustomerPremUser {
  const { identity, activeOrganizationId, origin } = snapshot;
  if (
    activeOrganizationId !== undefined &&
    !identity.organizationGrants.some(
      (grant) => grant.organizationId === activeOrganizationId
    )
  ) {
    throw new MetaError('The selected organization is not authorized.');
  }
  return {
    authority: 'customer-prem',
    origin,
    idpIssuer: identity.idpIssuer,
    userId: identity.userId,
    orgId: activeOrganizationId,
    organizationGrants: identity.organizationGrants,
    principalKind: identity.kind,
  };
}

/** Adapt the pinned native host configuration without consulting Factory sources. */
export async function getRuntimePremCredentials(
  config: PremRuntimeConfig,
  options?: PremCredentialReadOptions
): Promise<PremAuthSnapshot | null> {
  let snapshot: PremAuthSnapshot | null;
  if (externalPremAuthProvider) {
    const response = options?.readOnly
      ? await externalPremAuthProvider(options)
      : await externalPremAuthProvider();
    snapshot =
      response === null ? null : PremAuthSnapshotSchema.parse(response);
  } else {
    const prem = getRuntimePremStore(config);
    const credentials = options?.readOnly
      ? (await prem.store.load()).credentials
      : await getPremCredentials(prem.store, prem.config);
    if (!credentials) return null;
    snapshot = PremAuthSnapshotSchema.parse(credentials);
  }
  if (!snapshot) return null;
  if (
    snapshot.origin !== getCustomerPremOrigin(config) ||
    snapshot.accessTokenExpiresAt <= Date.now() ||
    snapshot.sessionExpiresAt <= Date.now()
  ) {
    throw new MetaError(
      'Customer authentication is expired or belongs to another deployment.'
    );
  }
  getPremUser(snapshot);
  return snapshot;
}

/** Select from the current exchange/refresh grants; undefined preserves explicit clearing. */
export async function setPremActiveOrganization(
  store: PremCredentialStore,
  input: { config: PremAuthTargetConfig; organizationId?: string | null }
): Promise<void> {
  const config = captureConfig(store, input.config);
  assertPremNetworkEnabled(config);
  const organizationId = input.organizationId ?? undefined;
  await store.withSessionLock(async (transaction) => {
    const credentials = await getFreshCredentialsLocked(transaction, config);
    if (!credentials)
      throw new ResponseError401Unauthorized(
        'Sign in to Prem before choosing an organization.'
      );
    if (
      organizationId !== undefined &&
      !credentials.identity.organizationGrants.some(
        (grant) => grant.organizationId === organizationId
      )
    ) {
      throw new ResponseError403Forbidden(
        'The selected organization is not available to this Prem identity.'
      );
    }
    await transaction.save({
      ...credentials,
      activeOrganizationId: organizationId,
    });
  });
}

/**
 * Clear locally, revoking remotely only with a current access token.
 * Retain a tombstone, keys, and deployment selection.
 *
 * `onCleared` runs once the awaited write of the cleared record has
 * returned, while the session lock is still held.
 */
export async function logoutPremCredentials(
  store: PremCredentialStore,
  config: PremAuthTargetConfig,
  onCleared?: () => undefined
): Promise<void> {
  const captured = captureConfig(store, config);
  return await store.withSessionLock(async (transaction) => {
    const current = transaction.snapshot.credentials;
    if (
      current &&
      !captured.airgapEnabled &&
      current.accessTokenExpiresAt > Date.now()
    ) {
      try {
        await revokePremSession(captured, current.accessToken);
      } catch (error) {
        logWarn('Prem remote logout failed; clearing local credentials', {
          cause: error,
        });
      }
    }
    // Even an empty store must invalidate candidates captured before logout.
    await transaction.save(null);
    onCleared?.();
  });
}

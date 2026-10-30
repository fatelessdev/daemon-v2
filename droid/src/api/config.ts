import { createHash } from 'node:crypto';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  ClientType,
  DEV_FACTORY_API_BASE_URL,
  DEV_FACTORY_APP_BASE_URL,
} from '@factory/common/shared';
import { FactoryApiConfig } from '@factory/droid-core/api/types';
import {
  ACTIVE_ORGANIZATION_HEADER,
  FACTORY_CLIENT_HEADER,
  FACTORY_CLIENT_VERSION,
  FACTORY_SDK_HEADER,
} from '@factory/droid-sdk-core/protocol/droid';
import { formatSdkClientMetadata } from '@factory/droid-sdk-core/protocol/shared';
import { EnvironmentVariable } from '@factory/environment';
import { getRequestStore } from '@factory/logging';
import {
  getActiveOrganizationId,
  getAuthToken,
  getPremBaseHost,
  getAuthTokenOrThrow,
  getRegion,
  getCustomerPremOrigin,
  getCustomerPremAuthHeaders,
  getCredentialAvailability,
  getFreshCredentialSnapshot,
  resolveCliApiBaseUrl,
  TokenSourceType,
} from '@factory/runtime/auth';
import { getFlag } from '@factory/runtime/feature-flags';

import { getEnv, getRuntimeAuthConfig } from '@/environment';
import { getAgentEnvironmentVariable } from '@/runtime/agent/AgentRuntimeScope';

import type { RequestLocalContext } from '@factory/logging';
import type { CredentialSnapshot } from '@factory/runtime/auth';

// When the daemon spawns a worker process on behalf of a web-desktop or
// web-app connection, it sets FACTORY_UPSTREAM_CLIENT_TYPE so the worker
// sends the correct X-Factory-Client header to the backend.
/** The client this process sends to the backend as `X-Factory-Client`. */
export function getAttributedClientType(
  requestStore: RequestLocalContext | undefined = getRequestStore()
): string {
  return (
    requestStore?.clientType ??
    getAgentEnvironmentVariable(
      EnvironmentVariable.FACTORY_UPSTREAM_CLIENT_TYPE
    ) ??
    ClientType.CLI
  );
}

export function getClientAttributionHeaders(
  requestStore: RequestLocalContext | undefined = getRequestStore()
): Record<string, string> {
  const clientType = getAttributedClientType(requestStore);
  const sdkIdentity =
    requestStore?.sdkLanguage && requestStore.sdkVersion
      ? formatSdkClientMetadata({
          language: requestStore.sdkLanguage,
          version: requestStore.sdkVersion,
        })
      : getAgentEnvironmentVariable(EnvironmentVariable.FACTORY_UPSTREAM_SDK);
  const headers: Record<string, string> = {
    [FACTORY_CLIENT_HEADER]: clientType,
  };
  if (clientType === ClientType.SDK && sdkIdentity) {
    headers[FACTORY_SDK_HEADER] = sdkIdentity;
  }
  return headers;
}

// Send the installed CLI version so the backend can version-gate feature flags
// via Statsig. Omitted when unset so we never send a non-semver value.
const CLIENT_VERSION_HEADER: Record<string, string> = process.env.CLI_VERSION
  ? { [FACTORY_CLIENT_VERSION]: process.env.CLI_VERSION }
  : {};

/**
 * What every Factory API request says about this client, credential or not:
 * the client attribution and the installed version. Requests whose headers
 * another owner builds (the startup bootstrap's identity request) add these
 * so the backend evaluates client- and version-targeted flags the same way.
 */
export function getClientHeaders(): Record<string, string> {
  return { ...getClientAttributionHeaders(), ...CLIENT_VERSION_HEADER };
}

/**
 * The headers a credential already read is sent with: Authorization for its
 * token, if any, the organization it names, if any, and the client headers.
 */
export function formAuthHeaders({
  token,
  activeOrganizationId,
}: {
  token: string | null;
  activeOrganizationId: string | null;
}): Record<string, string> {
  return {
    ...(token && { Authorization: `Bearer ${token}` }),
    ...getClientHeaders(),
    ...(activeOrganizationId && {
      [ACTIVE_ORGANIZATION_HEADER]: activeOrganizationId,
    }),
  };
}

/**
 * Client headers with Factory auth when available. Customer auth requires a
 * session and explicit organization, and fails closed instead of falling back.
 * Always includes the client-type header. Includes Authorization when logged in.
 *
 * `omitActiveOrganization` defaults to false. Pass true to drop the
 * X-Factory-Org-Id header so the backend resolves the request against the
 * user's first accessible org instead of a specific (possibly now-inaccessible)
 * one. Customer deployments never use this Factory-only fallback.
 */
export async function getAuthHeaders(
  options: { omitActiveOrganization?: boolean } = {}
): Promise<Record<string, string>> {
  const runtimeAuthConfig = getRuntimeAuthConfig();
  const { omitActiveOrganization = false } = options;
  if (
    !runtimeAuthConfig.airgapEnabled &&
    getCustomerPremOrigin(runtimeAuthConfig)
  ) {
    return {
      ...(await getCustomerPremAuthHeaders(runtimeAuthConfig)),
      ...getClientHeaders(),
    };
  }
  const token = await getAuthToken(runtimeAuthConfig);
  const activeOrganizationId = omitActiveOrganization
    ? null
    : ((await getActiveOrganizationId?.(runtimeAuthConfig)) ?? null);
  return formAuthHeaders({ token, activeOrganizationId });
}

/**
 * Client headers with auth required, throws AuthenticationError if no token.
 * Use this when authentication is mandatory (LLM proxy, session API, bug reports).
 */
export async function getAuthHeadersOrThrow(): Promise<Record<string, string>> {
  const runtimeAuthConfig = getRuntimeAuthConfig();
  if (
    !runtimeAuthConfig.airgapEnabled &&
    getCustomerPremOrigin(runtimeAuthConfig)
  ) {
    return await getAuthHeaders();
  }
  const token = await getAuthTokenOrThrow(runtimeAuthConfig);
  const activeOrganizationId =
    (await getActiveOrganizationId?.(runtimeAuthConfig)) ?? null;
  return formAuthHeaders({ token, activeOrganizationId });
}

/** Binds startup configuration; credentials and organization placement remain dynamic. */
export function getFactoryApiConfig(
  options: {
    omitActiveOrganization?: boolean;
    /** Set by an operation's existing route owner, never inferred from a caller URL. */
    customerRequestPath?: string;
  } = {}
): FactoryApiConfig {
  const runtimeAuthConfig = getRuntimeAuthConfig();
  const { omitActiveOrganization } = options;
  const origin = getCustomerPremOrigin(runtimeAuthConfig);
  const customerRequestPath = options.customerRequestPath;
  const apiConfig: FactoryApiConfig = {
    baseUrl: origin ?? runtimeAuthConfig.apiBaseUrl,
    getBaseUrl: async () => {
      const region = await getRegion(runtimeAuthConfig);
      return resolveCliApiBaseUrl(runtimeAuthConfig, region);
    },
    getPremBaseUrl: () => getPremBaseHost(runtimeAuthConfig),
    getHeaders: () => getAuthHeaders({ omitActiveOrganization }),
    getCredentialAvailability: () =>
      getCredentialAvailability(runtimeAuthConfig),
    airgapEnabled: () => runtimeAuthConfig.airgapEnabled === true,
  };
  if (origin) {
    apiConfig.requestPolicy = Object.freeze({
      origin,
      allows: (url: URL) =>
        customerRequestPath !== undefined &&
        url.pathname === customerRequestPath,
    });
  }
  return apiConfig;
}

/**
 * Dev API key that reroutes connector traffic to the dev backend, whose Merge
 * connections are separate from every production-tier backend. The gate keeps
 * a stray key from rerouting anyone; the key supplies the dev credentials a
 * production session token cannot.
 */
export function getConnectorDevApiKey(): string | undefined {
  const apiKey = getAgentEnvironmentVariable(
    EnvironmentVariable.FACTORY_CONNECTORS_DEV_API_KEY
  );
  return apiKey && getFlag(FactoryFeatureFlags.ConnectorDevBackendOverride)
    ? apiKey
    : undefined;
}

/**
 * Credential connector requests are sent with, and the user it names: the
 * dev key when the gate routes them to the dev backend, else the signed-in
 * login, token and user from one credential record, so a sign-in landing
 * mid-read cannot pair one login's user with another's token. The dev key
 * names no user: the dev backend answers for the key, whoever is signed in.
 * Null when signed out; rejects when the login could not be read right now.
 * A request already dispatched passes the dev key it was formed with, since
 * the gate may have moved since. Not `async`: the catalog scope resolution
 * settles with the credential read itself, and an `async` wrapper would
 * delay it by extra microtasks.
 */
export function getConnectorCredential(
  { devApiKey }: { devApiKey: string | undefined } = {
    devApiKey: getConnectorDevApiKey(),
  }
): Promise<Pick<CredentialSnapshot, 'token' | 'user'> | null> {
  if (!devApiKey) {
    return getFreshCredentialSnapshot(getRuntimeAuthConfig());
  }
  return Promise.resolve({
    token: { type: TokenSourceType.ApiKey, token: devApiKey },
    user: null,
  });
}

/**
 * Backend for connector requests: {@link getFactoryApiConfig} unless the dev
 * override is active. A catalog owner passes the dev key its scope was keyed
 * by, since the gate may have moved for whichever caller dispatches on it.
 */
export function getConnectorApiConfig(
  { devApiKey }: { devApiKey: string | undefined } = {
    devApiKey: getConnectorDevApiKey(),
  }
): FactoryApiConfig {
  if (!devApiKey) {
    return getFactoryApiConfig();
  }
  const runtimeAuthConfig = getRuntimeAuthConfig();
  return {
    baseUrl: DEV_FACTORY_API_BASE_URL,
    // The dev key, not the signed-in user, owns the dev connections, so the
    // request names no organization.
    getHeaders: async () =>
      formAuthHeaders({ token: devApiKey, activeOrganizationId: null }),
    airgapEnabled: () => runtimeAuthConfig.airgapEnabled === true,
  };
}

/**
 * Owner of the connections {@link getConnectorApiConfig} serves, for keying
 * connector caches: the configured backend, or the dev backend plus a
 * fingerprint of the dev key, because that key, not the signed-in user, owns
 * the dev connections.
 */
export function getConnectorBackendScope(): string {
  const apiKey = getConnectorDevApiKey();
  if (!apiKey) {
    return getRuntimeAuthConfig().apiBaseUrl;
  }
  const fingerprint = createHash('sha256')
    .update(apiKey)
    .digest('hex')
    .slice(0, 16);
  return `${DEV_FACTORY_API_BASE_URL}:${fingerprint}`;
}

/** Web app that manages the connections {@link getConnectorApiConfig} serves. */
export function getConnectorAppBaseUrl(): string {
  return getConnectorDevApiKey()
    ? DEV_FACTORY_APP_BASE_URL
    : getEnv().appBaseUrl;
}

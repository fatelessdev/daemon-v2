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
  FACTORY_REQUEST_SURFACE_HEADER,
  FACTORY_EXEC_OUTPUT_FORMAT_HEADER,
  FACTORY_EXEC_INPUT_FORMAT_HEADER,
} from '@factory/droid-sdk-core/protocol/droid';
import { SessionOrigin } from '@factory/droid-sdk-core/protocol/session';
import {
  ClientRequestAttributionSchema,
  formatSdkClientMetadata,
  parseSdkClientMetadata,
  type ClientRequestAttribution,
  type ExecInputFormat,
  type ExecOutputFormat,
} from '@factory/droid-sdk-core/protocol/shared';
import { EnvironmentVariable } from '@factory/environment';
import { getRequestStore } from '@factory/logging';
import { AuthenticationError } from '@factory/logging/errors';
import {
  getActiveOrganizationId,
  getAuthToken,
  getPremBaseHost,
  getAuthTokenOrThrow,
  getRegion,
  getCustomerPremOrigin,
  getCustomerPremAuthHeaders,
  getCustomerPremAuthSnapshot,
  getCredentialAvailability,
  getFreshCredentialSnapshot,
  resolveCliApiBaseUrl,
  TokenSourceType,
} from '@factory/runtime/auth';
import { getFlag } from '@factory/runtime/feature-flags';

import type {
  FactoryApiConfigWithHeaders,
  FactoryApiDestination,
} from '@/api/types';
import { getEnv, getRuntimeAuthConfig } from '@/environment';
import { getAgentEnvironmentVariable } from '@/runtime/agent/AgentRuntimeScope';
import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';

import type { CredentialSnapshot } from '@factory/runtime/auth';

interface ClientHeaderOptions {
  /** Selected by the operation owner, never sent over the wire. */
  headerPurpose?: 'operational' | 'usage';
}

/**
 * The caller of the current unit of work. Inside a request scope the scope
 * decides: an object is a known caller and `undefined` is unknown; nothing
 * (launcher env, exec flags, connection) relabels it. Outside any scope the
 * process itself is the caller when it is an origin (a native or SDK-owned
 * exec, the TUI); a daemon-spawned worker has no origin.
 */
export function getClientRequestAttribution():
  | ClientRequestAttribution
  | undefined {
  const store = getRequestStore();
  return store === undefined
    ? getExecRuntimeConfig().getOriginAttribution()
    : store.requestAttribution;
}

/**
 * What a frame arriving on this process's own stdio means for the unit of
 * work it starts: the caller it names, else this process's origin. An SDK
 * owner sends its identity before this exec's flags were known, so a
 * formatless SDK tuple is completed from the origin's flags. A hosted worker
 * has no origin, so omission there is unknown.
 */
export function resolveIngressAttribution(
  frame: ClientRequestAttribution | undefined
): ClientRequestAttribution | undefined {
  const origin = getExecRuntimeConfig().getOriginAttribution();
  if (frame === undefined) return origin;
  if (
    frame.client === ClientType.SDK &&
    frame.execOutputFormat === undefined &&
    frame.execInputFormat === undefined &&
    origin?.execOutputFormat !== undefined
  ) {
    return {
      ...frame,
      execOutputFormat: origin.execOutputFormat,
      ...(origin.execInputFormat !== undefined && {
        execInputFormat: origin.execInputFormat,
      }),
    };
  }
  return frame;
}

/**
 * The origin tuple of an original exec invocation: the SDK that owns this
 * process when the launcher env says so, else the CLI itself, with the flags
 * the invocation accepted.
 */
export function mintExecOriginAttribution(formats: {
  execInputFormat: ExecInputFormat | undefined;
  execOutputFormat: ExecOutputFormat;
}): ClientRequestAttribution | undefined {
  const sdkIdentity = getAgentEnvironmentVariable(
    EnvironmentVariable.FACTORY_UPSTREAM_SDK
  );
  const parsed = ClientRequestAttributionSchema.safeParse(
    getAgentEnvironmentVariable(
      EnvironmentVariable.FACTORY_UPSTREAM_CLIENT_TYPE
    ) === ClientType.SDK
      ? {
          client: ClientType.SDK,
          sdk: sdkIdentity ? parseSdkClientMetadata(sdkIdentity) : undefined,
          requestSurface: SessionOrigin.Sdk,
          ...formats,
        }
      : {
          client: ClientType.CLI,
          requestSurface: SessionOrigin.CliExec,
          ...formats,
        }
  );
  return parsed.success ? parsed.data : undefined;
}

/**
 * Operational client identity (capability gates, non-usage requests): the
 * known caller's client, else the launcher that spawned this process (a
 * daemon always names one for its workers), else this binary, the CLI.
 * Never a usage signal: unknown work still has an operational identity.
 */
export function getAttributedClientType(): string {
  return (
    getClientRequestAttribution()?.client ??
    getAgentEnvironmentVariable(
      EnvironmentVariable.FACTORY_UPSTREAM_CLIENT_TYPE
    ) ??
    ClientType.CLI
  );
}

/** Usage projection of the current caller: nothing when it is unknown. */
export function getClientAttributionHeaders(): Record<string, string> {
  const attribution = getClientRequestAttribution();
  if (!attribution) return {};
  const headers: Record<string, string> = {
    [FACTORY_CLIENT_HEADER]: attribution.client,
  };
  if (attribution.client === ClientType.SDK) {
    headers[FACTORY_SDK_HEADER] = formatSdkClientMetadata(attribution.sdk);
  }
  if (attribution.requestSurface) {
    headers[FACTORY_REQUEST_SURFACE_HEADER] = attribution.requestSurface;
  }
  if (attribution.execOutputFormat) {
    headers[FACTORY_EXEC_OUTPUT_FORMAT_HEADER] = attribution.execOutputFormat;
  }
  if (attribution.execInputFormat) {
    headers[FACTORY_EXEC_INPUT_FORMAT_HEADER] = attribution.execInputFormat;
  }
  return headers;
}

const CLIENT_ATTRIBUTION_HEADERS = new Set(
  [
    FACTORY_CLIENT_HEADER,
    FACTORY_SDK_HEADER,
    FACTORY_REQUEST_SURFACE_HEADER,
    FACTORY_EXEC_OUTPUT_FORMAT_HEADER,
    FACTORY_EXEC_INPUT_FORMAT_HEADER,
  ].map((name) => name.toLowerCase())
);

const isClientAttributionHeader = (name: string) =>
  CLIENT_ATTRIBUTION_HEADERS.has(name.toLowerCase());

/**
 * Caller headers for a final transport whose request config projects this
 * request's attribution: whatever attribution the caller retained, including
 * fields the current caller no longer sends, is dropped. Every other header
 * keeps the caller's form and spelling, because hosted fetch merges caller
 * headers into the config's as a plain record, where `authorization` beside
 * `Authorization` would send both.
 */
export function omitClientAttributionHeaders(
  headers: HeadersInit
): HeadersInit {
  if (headers instanceof Headers) {
    return new Headers(
      [...headers].filter(([name]) => !isClientAttributionHeader(name))
    );
  }
  if (Array.isArray(headers)) {
    return headers.filter(([name]) => !isClientAttributionHeader(name));
  }
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !isClientAttributionHeader(name))
  );
}

/**
 * What every Factory API request says about this client, credential or not:
 * the client attribution and the installed version. Requests whose headers
 * another owner builds (the startup bootstrap's identity request) add these
 * so the backend evaluates client- and version-targeted flags the same way.
 */
export function getClientHeaders({
  headerPurpose = 'operational',
}: ClientHeaderOptions = {}): Record<string, string> {
  const headers = getClientAttributionHeaders();
  if (headerPurpose === 'operational') {
    headers[FACTORY_CLIENT_HEADER] ??= getAttributedClientType();
  }
  // Sends the installed CLI version so the backend can version-gate feature
  // flags via Statsig. Omitted when unset so we never send a non-semver value.
  const version = process.env.CLI_VERSION;
  if (version) headers[FACTORY_CLIENT_VERSION] = version;
  return headers;
}

/**
 * The headers a credential already read is sent with: Authorization for its
 * token, if any, the organization it names, if any, and the client headers.
 */
export function formAuthHeaders({
  token,
  activeOrganizationId,
  headerPurpose,
}: ClientHeaderOptions & {
  token: string | null;
  activeOrganizationId: string | null;
}): Record<string, string> {
  return {
    ...(token && { Authorization: `Bearer ${token}` }),
    ...getClientHeaders({ headerPurpose }),
    ...(activeOrganizationId && {
      [ACTIVE_ORGANIZATION_HEADER]: activeOrganizationId,
    }),
  };
}

/**
 * Client headers with Factory auth when available. Customer auth requires a
 * session and explicit organization, and fails closed instead of falling back.
 * Includes Authorization when logged in.
 *
 * `activeOrganizationId` is the organization the request names, by default
 * the stored selection. Null names none, so the backend resolves the request
 * against the user's first accessible org instead of a specific (possibly
 * now-inaccessible) one; customer deployments never use this Factory-only
 * fallback. An id names that one; a customer deployment refuses any id other
 * than its credential's, because its token is issued for that organization.
 */
export async function getAuthHeaders(
  options: ClientHeaderOptions & { activeOrganizationId?: string | null } = {}
): Promise<Record<string, string>> {
  const runtimeAuthConfig = getRuntimeAuthConfig();
  const { activeOrganizationId, headerPurpose } = options;
  if (
    !runtimeAuthConfig.airgapEnabled &&
    getCustomerPremOrigin(runtimeAuthConfig)
  ) {
    const headers = await getCustomerPremAuthHeaders(runtimeAuthConfig);
    if (
      activeOrganizationId &&
      headers[ACTIVE_ORGANIZATION_HEADER] !== activeOrganizationId
    ) {
      throw new AuthenticationError(
        'The customer deployment credential is for a different organization than this request names.'
      );
    }
    return { ...headers, ...getClientHeaders({ headerPurpose }) };
  }
  const token = await getAuthToken(runtimeAuthConfig);
  return formAuthHeaders({
    token,
    activeOrganizationId:
      activeOrganizationId === undefined
        ? ((await getActiveOrganizationId?.(runtimeAuthConfig)) ?? null)
        : activeOrganizationId,
    headerPurpose,
  });
}

/**
 * Client headers with auth required, throws AuthenticationError if no token.
 * Use this when authentication is mandatory (LLM proxy, session API, bug reports).
 */
export async function getAuthHeadersOrThrow({
  headerPurpose,
}: ClientHeaderOptions = {}): Promise<Record<string, string>> {
  const runtimeAuthConfig = getRuntimeAuthConfig();
  if (
    !runtimeAuthConfig.airgapEnabled &&
    getCustomerPremOrigin(runtimeAuthConfig)
  ) {
    return await getAuthHeaders({ headerPurpose });
  }
  const token = await getAuthTokenOrThrow(runtimeAuthConfig);
  const activeOrganizationId =
    (await getActiveOrganizationId?.(runtimeAuthConfig)) ?? null;
  return formAuthHeaders({ token, activeOrganizationId, headerPurpose });
}

async function resolveApiBaseUrl(
  runtimeAuthConfig: ReturnType<typeof getRuntimeAuthConfig>
): Promise<string> {
  return resolveCliApiBaseUrl(
    runtimeAuthConfig,
    await getRegion(runtimeAuthConfig)
  );
}

/**
 * The destination requests go to now, so an approval can name it and the
 * approved operation sends to exactly it through {@link getFactoryApiConfig}.
 * Off a customer deployment, resolving the region can refresh an expired token
 * and ask the API who the user is; a customer deployment's stored credentials
 * are read without renewing them. A customer API key's organization is known
 * only by asking the deployment, so none is named and the key's own applies.
 */
export async function getFactoryApiDestination(): Promise<FactoryApiDestination> {
  const runtimeAuthConfig = getRuntimeAuthConfig();
  const baseUrl = await resolveApiBaseUrl(runtimeAuthConfig);
  if (
    runtimeAuthConfig.airgapEnabled ||
    !getCustomerPremOrigin(runtimeAuthConfig)
  ) {
    return {
      baseUrl,
      activeOrganizationId:
        (await getActiveOrganizationId(runtimeAuthConfig)) ?? null,
    };
  }
  if (runtimeAuthConfig.apiKey?.trim()) {
    return { baseUrl, activeOrganizationId: null };
  }
  const credentials = await getCustomerPremAuthSnapshot(runtimeAuthConfig, {
    readOnly: true,
  });
  if (!credentials) {
    throw new AuthenticationError('Sign in to this customer deployment.');
  }
  return {
    baseUrl,
    activeOrganizationId: credentials.activeOrganizationId ?? null,
  };
}

/**
 * Binds startup configuration; credentials and organization placement remain
 * dynamic unless the options pin a destination.
 */
export function getFactoryApiConfig(
  options: ClientHeaderOptions &
    Partial<FactoryApiDestination> & {
      /** Set by an operation's existing route owner, never inferred from a caller URL. */
      customerRequestPath?: string;
    } = {}
): FactoryApiConfigWithHeaders {
  const runtimeAuthConfig = getRuntimeAuthConfig();
  const { baseUrl, activeOrganizationId, headerPurpose, customerRequestPath } =
    options;
  const origin = getCustomerPremOrigin(runtimeAuthConfig);
  const apiConfig: FactoryApiConfigWithHeaders = {
    baseUrl: baseUrl ?? origin ?? runtimeAuthConfig.apiBaseUrl,
    getBaseUrl: async () =>
      baseUrl ?? (await resolveApiBaseUrl(runtimeAuthConfig)),
    getPremBaseUrl: () => getPremBaseHost(runtimeAuthConfig),
    getHeaders: () => getAuthHeaders({ activeOrganizationId, headerPurpose }),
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

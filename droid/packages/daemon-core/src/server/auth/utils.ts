import { errors as joseErrors } from 'jose';

import {
  ActAsGrantScopeKind,
  ActAsGrantScopeSchema,
  SharedSessionGrantMode,
} from '@factory/common/api/act-as-grants';
import { FACTORY_API_KEY_PREFIX } from '@factory/common/factoryApiKeys';
import { DaemonAuthenticateFailureReason } from '@factory/droid-sdk-core/protocol/shared';
import { logInfo } from '@factory/logging';
import {
  HttpStatusCode,
  MetaError,
  ResponseError,
} from '@factory/logging/errors';
import {
  fetchWhoami,
  getActiveOrganizationId,
  getAuthedUser,
  getCustomerPremOrigin,
  assertFactoryAuth,
  IdentityAvailability,
  resolveAuthedUser,
  validateWorkOsJwt,
  verifyApiKeyIdentity,
  verifyToken,
} from '@factory/runtime/auth';
import { CredentialAvailability } from '@factory/utils/api';
import { assertNever } from '@factory/utils/errors';

import { getApiErrorStatusCode } from '../../services/ApiClient';
import { DaemonUserAuthEnv } from '../../types';
import { DaemonSharedSessionScope, DaemonUser } from '../types';
import {
  DaemonAuthVerificationUnavailableError,
  DaemonIdentityMismatchError,
} from './errors';
import { verifyActAsGrantViaBackend } from './verify-act-as-grant';

import type { VerifyActAsGrantResponse } from '@factory/common/api/act-as-grants';
import type { SessionAttribution } from '@factory/common/api/cli';
import type { GetUserInfoResult } from '@factory/droid-sdk-core/protocol/droid';
import type {
  AuthedUser,
  RuntimeAuthConfig,
  WhoamiResult,
} from '@factory/runtime/auth';

interface AuthenticateOptions {
  /** Runtime auth config threaded from host getEnv() output */
  runtimeAuthConfig: RuntimeAuthConfig;
  /** API key from client (fk-...) */
  apiKey?: string;
  /** WorkOS JWT token from client */
  token?: string;
  /** Active Firestore organization selected by a WorkOS client. */
  activeOrganizationId?: string;
  /**
   * Act-as delegation grant (`fdg-...`). When present the connection is
   * authenticated as the daemon's own service account, with the grant's
   * operator recorded for audit. Requires `token` (the operator's WorkOS JWT).
   */
  actAsGrant?: string;
  /**
   * Shared-session grant (`fdg-...`). Like `actAsGrant`, but the backend
   * returns a session scope and the connection is limited to it. The
   * operator may present a human API key in `apiKey` instead of `token`.
   */
  sharedSessionGrant?: string;
  /**
   * Backend-signed attribution claim a backend relay presents with `apiKey`.
   * It is verified on the same whoami call as the key. The connection keeps
   * the key's own access; the claim only labels what it delivers in the
   * claim's session.
   */
  attribution?: string;
}

/**
 * The organization a daemon actually operates in.
 *
 * An API-key daemon is scoped by the key itself. A WorkOS daemon may have a
 * Factory sub-organization selected on top of the parent organization its JWT
 * names, and that selection is what session ownership is checked against.
 */
async function resolveDaemonOrganizationId(
  daemonUser: GetUserInfoResult,
  runtimeAuthConfig: RuntimeAuthConfig
): Promise<string> {
  if (runtimeAuthConfig.apiKey !== undefined) {
    return daemonUser.orgId;
  }
  return (await getActiveOrganizationId(runtimeAuthConfig)) ?? daemonUser.orgId;
}

/**
 * Ask the backend which identity a WorkOS token resolves to within
 * `organizationId`. Only the backend knows sub-organization membership, so a
 * JWT alone cannot answer this.
 */
async function fetchWorkOsClientIdentity({
  token,
  organizationId,
  runtimeAuthConfig,
}: {
  token: string;
  organizationId: string;
  runtimeAuthConfig: RuntimeAuthConfig;
}): Promise<WhoamiResult> {
  try {
    return await fetchWhoami({
      baseUrl: runtimeAuthConfig.apiBaseUrl,
      credential: token,
      activeOrganizationId: organizationId,
    });
  } catch (error) {
    throw new DaemonAuthVerificationUnavailableError(error);
  }
}

/**
 * Whether a token verification failure leaves the token unjudged: the
 * signing keys or the backend could not be reached, or the verifier failed
 * before deciding. Claim, signature and identity rejections are verdicts on
 * the credential and are not covered.
 */
function isTokenVerificationUnavailable(error: unknown): boolean {
  if (error instanceof joseErrors.JOSEError) {
    // jose reports a key set response other than 200 OK as a bare JOSEError;
    // every subclass other than the JWKS fetch errors judges the token.
    return (
      error instanceof joseErrors.JWKSTimeout ||
      error instanceof joseErrors.JWKSInvalid ||
      error.code === joseErrors.JOSEError.code
    );
  }
  if (error instanceof ResponseError) {
    return (
      error.statusCode === HttpStatusCode.RequestTimeout ||
      error.statusCode === HttpStatusCode.RateLimitExceeded ||
      error.statusCode >= HttpStatusCode.InternalServerError
    );
  }
  if (error instanceof MetaError) {
    // The verifier wraps whatever it caught, so only the cause can tell an
    // outage from a verdict. A MetaError without a cause is a verdict.
    return (
      error.cause !== undefined && isTokenVerificationUnavailable(error.cause)
    );
  }
  return error instanceof Error;
}

/**
 * Verify a client or operator token, and an API key's attribution claim on
 * the same whoami call. A verifier that could not reach a verdict surfaces as
 * {@link DaemonAuthVerificationUnavailableError} (retryable) rather than as a
 * rejected credential.
 */
async function verifyClientToken(
  token: string,
  runtimeAuthConfig: RuntimeAuthConfig,
  {
    activeOrganizationId,
    attribution,
  }: { activeOrganizationId?: string; attribution?: string } = {}
): Promise<{ user: AuthedUser; attribution?: SessionAttribution }> {
  try {
    if (attribution && token.startsWith(FACTORY_API_KEY_PREFIX)) {
      const verified = await verifyApiKeyIdentity(token, runtimeAuthConfig, {
        activeOrganizationId,
        attribution,
      });
      return {
        user: verified.profile,
        ...(verified.attribution && { attribution: verified.attribution }),
      };
    }
    return {
      user: await verifyToken(token, runtimeAuthConfig, activeOrganizationId),
    };
  } catch (error) {
    if (isTokenVerificationUnavailable(error)) {
      throw new DaemonAuthVerificationUnavailableError(error);
    }
    throw error;
  }
}

/**
 * The daemon's own live-confirmed identity, the only one that may authorize
 * a presenter. A confirmation the backend could not answer, or a credential
 * that could not be read to ask for one, leaves the presenter unjudged, so
 * that refusal is retryable; no credential, or one the backend denied, is
 * not.
 */
async function confirmedDaemonUser(
  runtimeAuthConfig: RuntimeAuthConfig
): Promise<AuthedUser & { orgId: string }> {
  const identity = await resolveAuthedUser(runtimeAuthConfig);
  switch (identity.availability) {
    case CredentialAvailability.Unavailable:
    case IdentityAvailability.Unreadable:
      throw new DaemonAuthVerificationUnavailableError();
    case CredentialAvailability.Absent:
      break;
    case CredentialAvailability.Present: {
      const { orgId } = identity.user;
      if (orgId) return { ...identity.user, orgId };
      break;
    }
    default:
      return assertNever(identity);
  }
  throw new MetaError('Daemon not authenticated');
}

/**
 * Confirm an act-as grant with the backend. Only an HTTP rejection is a
 * verdict on the grant; a request that never got a response says nothing
 * about it, so it surfaces as {@link DaemonAuthVerificationUnavailableError}
 * (retryable) rather than as a credential failure.
 */
export async function verifyActAsGrantOrUnavailable({
  grant,
  runtimeAuthConfig,
  reverify,
  sharedSessionScope,
}: {
  grant: string;
  runtimeAuthConfig: RuntimeAuthConfig;
  reverify?: boolean;
  sharedSessionScope?: boolean;
}): Promise<VerifyActAsGrantResponse> {
  assertFactoryAuth(runtimeAuthConfig);
  try {
    return await verifyActAsGrantViaBackend({
      grant,
      runtimeAuthConfig,
      ...(reverify === undefined ? {} : { reverify }),
      ...(sharedSessionScope && { sharedSessionScope }),
    });
  } catch (error) {
    if (getApiErrorStatusCode(error) !== undefined) {
      throw error;
    }
    throw new DaemonAuthVerificationUnavailableError(error);
  }
}

/**
 * The session scope a verified grant confers. A shared-session grant must
 * come back with a shared-session scope and a full grant without one; any
 * other combination (a backend that ignored the declaration, or a grant of the
 * other kind) is rejected rather than widened to full act-as.
 */
export function resolveSharedSessionScope(
  result: VerifyActAsGrantResponse,
  sharedSessionScope: boolean
): DaemonSharedSessionScope | undefined {
  if (!sharedSessionScope) {
    if (result.scope !== undefined) {
      throw new MetaError('Act-as grant carries an unexpected scope');
    }
    return undefined;
  }
  const scope = ActAsGrantScopeSchema.safeParse(result.scope);
  if (!scope.success || scope.data.kind !== ActAsGrantScopeKind.SharedSession) {
    throw new MetaError('Shared session grant has no session scope');
  }
  const {
    sessionId,
    mode,
    sessionSettings,
    delegation,
    environmentId,
    isOwner,
    role,
  } = scope.data;
  return {
    sessionId,
    mode,
    ...(sessionSettings && { sessionSettings }),
    ...(delegation && { delegation }),
    ...(environmentId && { environmentId }),
    ...(isOwner !== undefined && { isOwner }),
    ...(role && { role }),
  };
}

/**
 * Authorize a WorkOS client against the daemon's organization and return the
 * organization the connection is scoped to.
 *
 * WorkOS JWTs identify the parent organization, while Desktop and CLI can
 * select a Factory sub-organization independently. When the client's JWT
 * already names the daemon's organization, the JWT alone settles the
 * question. Otherwise only the backend knows whether the client belongs to
 * that organization, so the client is resolved in that exact scope and the
 * daemon insists on that exact answer: a successful fallback to some other
 * organization the client can access is still a denial.
 *
 * The daemon's own JWT organization is deliberately not used for this
 * decision: an API-key daemon's organization may itself be a sub-organization.
 */
async function authorizeWorkOsClientOrganization({
  token,
  clientUser,
  daemonUser,
  requestedOrganizationId,
  runtimeAuthConfig,
}: {
  token: string;
  clientUser: GetUserInfoResult;
  daemonUser: GetUserInfoResult;
  /** Organization selected by the client; older clients send none. */
  requestedOrganizationId: string | undefined;
  runtimeAuthConfig: RuntimeAuthConfig;
}): Promise<string> {
  const daemonOrganizationId = await resolveDaemonOrganizationId(
    daemonUser,
    runtimeAuthConfig
  );
  const organizationId = requestedOrganizationId ?? daemonOrganizationId;

  if (organizationId !== daemonOrganizationId) {
    throw new DaemonIdentityMismatchError(
      DaemonAuthenticateFailureReason.OrganizationSelectionMismatch
    );
  }

  if (organizationId === clientUser.orgId) {
    return organizationId;
  }

  const accessDenied = new DaemonIdentityMismatchError(
    DaemonAuthenticateFailureReason.OrganizationAccessDenied
  );
  const whoami = await fetchWorkOsClientIdentity({
    token,
    organizationId,
    runtimeAuthConfig,
  });
  if (!whoami.ok) {
    switch (whoami.status) {
      case HttpStatusCode.Unauthorized:
        throw new MetaError('Client authentication was rejected.');
      case HttpStatusCode.Forbidden:
        throw accessDenied;
      default:
        throw new DaemonAuthVerificationUnavailableError();
    }
  }
  if (whoami.data.userId !== clientUser.userId) {
    throw new DaemonIdentityMismatchError(
      DaemonAuthenticateFailureReason.UserMismatch
    );
  }
  if (whoami.data.orgId !== organizationId) {
    throw accessDenied;
  }
  return organizationId;
}

/**
 * The organization a shared-session operator presenting an API key is
 * scoped to: the daemon's own, which must be the one the key names.
 */
async function authorizeApiKeyOperatorOrganization({
  operatorOrgId,
  daemonUser,
  requestedOrganizationId,
  runtimeAuthConfig,
}: {
  operatorOrgId: string;
  daemonUser: GetUserInfoResult;
  requestedOrganizationId: string | undefined;
  runtimeAuthConfig: RuntimeAuthConfig;
}): Promise<string> {
  const daemonOrganizationId = await resolveDaemonOrganizationId(
    daemonUser,
    runtimeAuthConfig
  );
  if (
    requestedOrganizationId !== undefined &&
    requestedOrganizationId !== daemonOrganizationId
  ) {
    throw new DaemonIdentityMismatchError(
      DaemonAuthenticateFailureReason.OrganizationSelectionMismatch
    );
  }
  if (operatorOrgId !== daemonOrganizationId) {
    throw new DaemonIdentityMismatchError(
      DaemonAuthenticateFailureReason.OrganizationAccessDenied
    );
  }
  return daemonOrganizationId;
}

function getCustomerHumanIssuer(
  user: AuthedUser,
  apiKey: boolean
): string | undefined {
  if (apiKey) {
    return 'apiKeyIssuer' in user ? user.apiKeyIssuer : undefined;
  }
  return 'organizationGrants' in user && Array.isArray(user.organizationGrants)
    ? user.idpIssuer
    : undefined;
}

/**
 * Authenticate a WebSocket client credential against the daemon's identity.
 *
 * The client may provide:
 * - FACTORY_API_KEY (fk-...): Verified via /whoami endpoint
 * - WorkOS JWT: Verified locally by decoding the JWT. When the daemon operates
 *   in a Factory sub-organization (which JWTs cannot name), the client is
 *   additionally resolved in that organization through /whoami
 *
 * When testingBypassTokenPassword is set (e2e tests), the daemon identity check
 * is skipped and the JWT is verified using the bypass secret.
 *
 * Otherwise, the client's identity must match the daemon's own live-confirmed
 * identity (from resolveAuthedUser).
 *
 * @returns The authenticated DaemonUser
 * @throws DaemonIdentityMismatchError when the client is a different user or
 * organization; DaemonAuthVerificationUnavailableError when the backend could
 * not be consulted; MetaError for every other rejection
 */
export async function authenticateUser(
  options: AuthenticateOptions
): Promise<DaemonUser> {
  const {
    runtimeAuthConfig,
    apiKey,
    token,
    activeOrganizationId,
    actAsGrant,
    sharedSessionGrant,
    attribution,
  } = options;
  const { testingBypassTokenPassword } = runtimeAuthConfig;

  const credential = apiKey?.startsWith(FACTORY_API_KEY_PREFIX)
    ? apiKey
    : token;
  if (!credential) {
    throw new MetaError('No authentication provided');
  }
  const origin = getCustomerPremOrigin(runtimeAuthConfig);
  if (
    origin &&
    !runtimeAuthConfig.airgapEnabled &&
    (actAsGrant || sharedSessionGrant)
  ) {
    assertFactoryAuth(runtimeAuthConfig);
  }
  const customerDaemonUser =
    origin && !runtimeAuthConfig.airgapEnabled
      ? await getAuthedUser(runtimeAuthConfig)
      : undefined;
  if (
    origin &&
    !runtimeAuthConfig.airgapEnabled &&
    (!runtimeAuthConfig.apiKey?.trim() ||
      customerDaemonUser?.principalKind === 'human')
  ) {
    const daemonUser = customerDaemonUser;
    if (
      daemonUser?.authority !== 'customer-prem' ||
      daemonUser.origin !== origin ||
      daemonUser.principalKind !== 'human' ||
      !daemonUser.orgId
    ) {
      throw new MetaError(
        'Choose an organization before connecting to the customer daemon.'
      );
    }
    const callerIsKey = credential.startsWith(FACTORY_API_KEY_PREFIX);
    const daemonIssuer = getCustomerHumanIssuer(
      daemonUser,
      !!runtimeAuthConfig.apiKey?.trim()
    );
    if (!daemonIssuer?.trim()) {
      throw new MetaError(
        'The customer daemon has no verified identity issuer.'
      );
    }
    if (
      (activeOrganizationId !== undefined || !callerIsKey) &&
      activeOrganizationId !== daemonUser.orgId
    ) {
      throw new DaemonIdentityMismatchError(
        DaemonAuthenticateFailureReason.OrganizationSelectionMismatch
      );
    }
    const clientUser = await verifyToken(
      credential,
      runtimeAuthConfig,
      activeOrganizationId
    ).catch((error: unknown) => {
      // Only the verifier's transport/status failures are retryable. Explicit
      // authentication and identity errors must still reject the connection.
      if (
        error instanceof MetaError ||
        (error instanceof ResponseError &&
          error.statusCode !== HttpStatusCode.RequestTimeout &&
          error.statusCode !== HttpStatusCode.RateLimitExceeded &&
          error.statusCode < HttpStatusCode.InternalServerError)
      ) {
        throw error;
      }
      throw new DaemonAuthVerificationUnavailableError(error);
    });
    if (
      clientUser.authority !== 'customer-prem' ||
      clientUser.origin !== origin ||
      clientUser.principalKind !== 'human' ||
      getCustomerHumanIssuer(clientUser, callerIsKey) !== daemonIssuer ||
      clientUser.userId !== daemonUser.userId
    ) {
      throw new DaemonIdentityMismatchError(
        DaemonAuthenticateFailureReason.UserMismatch
      );
    }
    if (clientUser.orgId !== daemonUser.orgId) {
      throw new DaemonIdentityMismatchError(
        DaemonAuthenticateFailureReason.OrganizationAccessDenied
      );
    }
    return {
      userId: clientUser.userId,
      orgId: clientUser.orgId,
      ...(callerIsKey ? { apiKey: credential } : { token: credential }),
    };
  }

  // Act-as delegation: a human operator drives a session against this
  // service-account-owned daemon. The operator presents their own WorkOS JWT
  // plus a backend-minted grant. We verify the operator locally, confirm the
  // grant (as the SA) against the backend, and authenticate the connection as
  // the SA with the operator recorded for audit. A shared-session grant
  // takes the same path, but the connection is scoped to the grant's session.
  const grant = actAsGrant ?? sharedSessionGrant;
  if (grant) {
    assertFactoryAuth(runtimeAuthConfig);
    if (actAsGrant && sharedSessionGrant) {
      throw new MetaError('Present either an act-as or a shared session grant');
    }
    // A daemon copying a session into a shared session dials in as its own
    // user, which on a Droid Computer is an API key with no WorkOS token. A
    // key is accepted only for the create grant of that copy. Attach grants
    // and act-as grants still need the operator's token, so a leaked key,
    // which never expires, cannot open a member's sessions.
    const operatorApiKey =
      !token &&
      sharedSessionGrant !== undefined &&
      apiKey?.startsWith(FACTORY_API_KEY_PREFIX)
        ? apiKey
        : undefined;
    const operatorCredential = token ?? operatorApiKey;
    if (!operatorCredential) {
      throw new MetaError('Act-as grant requires an operator token');
    }

    const saApiKey = runtimeAuthConfig.apiKey;
    if (!saApiKey) {
      throw new MetaError(
        'Act-as is only supported on service-account-owned daemons'
      );
    }

    const { user: operatorUser } = await verifyClientToken(
      operatorCredential,
      runtimeAuthConfig
    );
    if (!operatorUser.orgId) {
      throw new MetaError('Operator not affiliated with an organization');
    }
    // Memberships belong to humans, and a service account's key must not
    // stand in for the person a grant names.
    if (operatorApiKey && operatorUser.principalKind !== 'human') {
      throw new MetaError('Shared session grant requires a human operator');
    }

    const daemonUser = await confirmedDaemonUser(runtimeAuthConfig);

    const sharedSessionScope = sharedSessionGrant !== undefined;
    const result = await verifyActAsGrantOrUnavailable({
      grant,
      runtimeAuthConfig,
      sharedSessionScope,
    });

    // The grant must bind exactly this operator to exactly this SA, in the
    // same org. Any mismatch means the grant was minted for a different
    // operator/SA and must not authenticate this connection.
    if (result.operatorUserId !== operatorUser.userId) {
      throw new MetaError('Act-as grant operator mismatch');
    }
    if (result.serviceAccountId !== daemonUser.userId) {
      throw new MetaError('Act-as grant target mismatch');
    }
    // The operator's JWT names the parent organization, so a daemon in a
    // sub-organization resolves the operator there, as for its own user. An
    // API key names exactly one organization, so equality is the whole check.
    const orgId = operatorApiKey
      ? await authorizeApiKeyOperatorOrganization({
          operatorOrgId: operatorUser.orgId,
          daemonUser: { userId: daemonUser.userId, orgId: daemonUser.orgId },
          requestedOrganizationId: activeOrganizationId,
          runtimeAuthConfig,
        })
      : await authorizeWorkOsClientOrganization({
          token: operatorCredential,
          clientUser: {
            userId: operatorUser.userId,
            orgId: operatorUser.orgId,
          },
          daemonUser: { userId: daemonUser.userId, orgId: daemonUser.orgId },
          requestedOrganizationId: activeOrganizationId,
          runtimeAuthConfig,
        });

    const sharedSession = resolveSharedSessionScope(result, sharedSessionScope);
    if (
      operatorApiKey &&
      sharedSession?.mode !== SharedSessionGrantMode.Create
    ) {
      throw new MetaError('An operator API key only creates a shared session');
    }

    logInfo('[Daemon] Act-as grant verified', {
      operatorUserId: operatorUser.userId,
      serviceAccountId: daemonUser.userId,
      sessionId: sharedSession?.sessionId,
    });

    return {
      userId: daemonUser.userId,
      orgId,
      apiKey: saApiKey,
      operator: {
        userId: operatorUser.userId,
        ...(result.operatorName && { name: result.operatorName }),
        ...(result.receipt && { receipt: result.receipt }),
        ...(sharedSession && { sharedSession }),
      },
    };
  }

  // E2E testing bypass: verify token with shared secret, skip daemon identity check
  if (
    testingBypassTokenPassword &&
    !credential.startsWith(FACTORY_API_KEY_PREFIX)
  ) {
    const payload = await validateWorkOsJwt({
      token: credential,
      bypassTokenPassword: testingBypassTokenPassword,
    });

    if (!payload.external_org_id) {
      throw new MetaError('Client not affiliated with an organization');
    }

    logInfo('[Daemon] Client credential verified via testing bypass');

    return {
      userId: payload.sub,
      orgId: payload.external_org_id,
      token: credential,
      testingBypassTokenPassword,
    };
  }

  // Verify the client's token
  const { user: clientUser, attribution: attributedTo } =
    await verifyClientToken(credential, runtimeAuthConfig, {
      activeOrganizationId,
      ...(credential === apiKey && { attribution }),
    });
  if (!clientUser.orgId) {
    throw new MetaError('Client not affiliated with an organization');
  }

  logInfo('[Daemon] Client credential verified');

  // Read after the client's verification, which joins the daemon's own
  // identity request when it is still in flight for the same key.
  const daemonUser = await confirmedDaemonUser(runtimeAuthConfig);

  const configuredCustomerKey =
    !!origin &&
    !runtimeAuthConfig.airgapEnabled &&
    !!runtimeAuthConfig.apiKey?.trim().startsWith(FACTORY_API_KEY_PREFIX);
  const daemonIssuer =
    'apiKeyIssuer' in daemonUser ? daemonUser.apiKeyIssuer : undefined;
  const callerIssuer =
    'apiKeyIssuer' in clientUser ? clientUser.apiKeyIssuer : undefined;
  const authority =
    origin && !runtimeAuthConfig.airgapEnabled ? 'customer-prem' : 'factory';
  if (
    (configuredCustomerKey &&
      (!credential.startsWith(FACTORY_API_KEY_PREFIX) ||
        daemonIssuer !== callerIssuer)) ||
    (daemonUser.authority ?? 'factory') !== authority ||
    (clientUser.authority ?? 'factory') !== authority ||
    (!runtimeAuthConfig.airgapEnabled &&
      origin &&
      (daemonUser.origin !== origin || clientUser.origin !== origin)) ||
    (daemonUser.principalKind !== undefined &&
      clientUser.principalKind !== undefined &&
      daemonUser.principalKind !== clientUser.principalKind) ||
    clientUser.userId !== daemonUser.userId
  ) {
    throw new DaemonIdentityMismatchError(
      DaemonAuthenticateFailureReason.UserMismatch
    );
  }

  if (credential.startsWith(FACTORY_API_KEY_PREFIX)) {
    // An API key resolves to exactly one organization, so equality is the
    // whole check.
    if (clientUser.orgId !== daemonUser.orgId) {
      throw new DaemonIdentityMismatchError(
        DaemonAuthenticateFailureReason.OrganizationAccessDenied
      );
    }
    return {
      userId: clientUser.userId,
      orgId: clientUser.orgId,
      apiKey: credential,
      ...(clientUser.principalKind && {
        principalKind: clientUser.principalKind,
      }),
      ...(attributedTo && { attributedTo }),
    };
  }

  if (runtimeAuthConfig.airgapEnabled) {
    // Both sides carry the synthetic air-gap identity; there is no backend
    // to consult.
    if (clientUser.orgId !== daemonUser.orgId) {
      throw new DaemonIdentityMismatchError(
        DaemonAuthenticateFailureReason.OrganizationAccessDenied
      );
    }
    return {
      userId: clientUser.userId,
      orgId: clientUser.orgId,
      token: credential,
    };
  }

  const orgId = await authorizeWorkOsClientOrganization({
    token: credential,
    clientUser: { userId: clientUser.userId, orgId: clientUser.orgId },
    daemonUser: { userId: daemonUser.userId, orgId: daemonUser.orgId },
    requestedOrganizationId: activeOrganizationId,
    runtimeAuthConfig,
  });
  return { userId: clientUser.userId, orgId, token: credential };
}

/**
 * Get the environment variables for injecting auth credentials to CLI processes.
 *
 * For local scenarios: Don't pass any auth env - CLI reads from shared stored credentials
 * so it can refresh expired tokens.
 * For testing bypass: Pass FACTORY_API_KEY since no shared stored credentials exist in CI.
 * For API key auth: Pass FACTORY_API_KEY.
 */
export function getDaemonUserAuthEnv(
  user: DaemonUser
): DaemonUserAuthEnv | Record<string, never> {
  // Testing bypass: no shared stored credentials in CI, pass token + bypass password
  if (user.testingBypassTokenPassword && user.token) {
    return {
      FACTORY_API_KEY: user.token,
      TESTING_BYPASS_TOKEN_PASSWORD: user.testingBypassTokenPassword,
    };
  }
  // Local JWT users: CLI reads from shared stored credentials (supports refresh)
  if ('token' in user && user.token) {
    return {};
  }
  // API key auth
  if (user.apiKey) {
    return { FACTORY_API_KEY: user.apiKey };
  }
  return {};
}

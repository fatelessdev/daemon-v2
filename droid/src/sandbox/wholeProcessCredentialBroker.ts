import { logWarn } from '@factory/logging';
import { AuthenticationError } from '@factory/logging/errors';
import {
  getActiveOrganizationId,
  isTokenExpired,
  nullOnTransientRefreshFailure,
  resolveCredential,
  setExternalActiveOrganizationIdProvider,
  setExternalWorkOSTokenProvider,
  getCustomerPremOrigin,
  PREM_ACCESS_TOKEN_EXPIRY_BUFFER_MS,
  setExternalPremAuthProvider,
  TokenRefreshError,
  TokenSourceType,
} from '@factory/runtime/auth';
import { CredentialAvailability } from '@factory/utils/api';
import { assertNever } from '@factory/utils/errors';

import { getRuntimeAuthConfig } from '@/environment';
import { DROID_WHOLE_PROCESS_SANDBOX_CONTROL_FD_ENV } from '@/sandbox/constants';
import { WholeProcessCredentialResponseSchema } from '@/sandbox/schemas';
import type { ProcessEnv } from '@/sandbox/types';
import { getChildControlChannel } from '@/sandbox/wholeProcessControlChannel';

import type { z } from 'zod';

type CredentialTokenResponse = z.infer<
  typeof WholeProcessCredentialResponseSchema
>;

/**
 * Supervisor-side credential handler. Registered on the control channel, it
 * serves fresh auth metadata from the unsandboxed supervisor while auth.v2.*
 * stays deny-read/deny-write inside the sandbox. The request arrives over the
 * inherited control fd, which authenticates the child; no MAC is needed.
 *
 * The token, its organization, and a customer record all come from the one
 * credential resolution, so a sign-in landing mid-read cannot pair one
 * login's token with another's organization.
 */
export async function handleWholeProcessCredentialRequest(): Promise<CredentialTokenResponse> {
  const signedOut: CredentialTokenResponse = {
    ok: false,
    accessToken: null,
    activeOrganizationId: null,
  };
  try {
    const runtimeAuthConfig = getRuntimeAuthConfig();
    const resolution = await resolveCredential(runtimeAuthConfig);
    switch (resolution.availability) {
      case CredentialAvailability.Present: {
        const { token, prem } = resolution;
        return {
          ok: true,
          accessToken: token.token,
          // A key names no organization of its own; the child's selection
          // is the supervisor's stored one, as it is outside the sandbox.
          activeOrganizationId:
            token.type === TokenSourceType.ApiKey
              ? await getActiveOrganizationId(runtimeAuthConfig)
              : resolution.activeOrganizationId,
          ...(prem ? { prem } : {}),
        };
      }
      case CredentialAvailability.Unavailable:
        return { ...signedOut, transientFailure: true };
      case CredentialAvailability.Absent:
        return signedOut;
      default:
        return assertNever(resolution);
    }
  } catch (error) {
    logWarn(
      '[Sandbox] Whole-process credential broker failed to resolve a fresh token',
      { errorName: error instanceof Error ? error.name : undefined }
    );
    return { ...signedOut, transientFailure: true };
  }
}

type BrokeredCredentials = Omit<
  CredentialTokenResponse,
  'ok' | 'accessToken'
> & {
  accessToken: string;
};

/**
 * Resolves null only for a supervisor that answered "signed out"; a supervisor
 * that could not be reached or could not resolve a token rejects with a
 * transient TokenRefreshError, the same signal an unreachable WorkOS gives.
 */
export async function requestBrokeredCredentials(
  env: ProcessEnv = process.env
): Promise<BrokeredCredentials | null> {
  const channel = getChildControlChannel(env);
  if (!channel) {
    return null;
  }
  let response: CredentialTokenResponse;
  try {
    response = WholeProcessCredentialResponseSchema.parse(
      await channel.request<unknown>('credential', {}, 30_000)
    );
  } catch (error) {
    throw new TokenRefreshError(
      'The credential supervisor could not be reached',
      false,
      { cause: error }
    );
  }
  if (response.transientFailure) {
    throw new TokenRefreshError(
      'The credential supervisor could not resolve a token',
      false
    );
  }
  const { accessToken, activeOrganizationId, prem } = response;
  return response.ok && accessToken
    ? { accessToken, activeOrganizationId, ...(prem ? { prem } : {}) }
    : null;
}

/**
 * Routes sealed-child auth reads through the supervisor broker (over the
 * inherited control fd) and caches the response until its refresh window.
 */
export function installWholeProcessCredentialBroker(env: ProcessEnv): void {
  const channel = getChildControlChannel(env);
  if (!channel) {
    if (env[DROID_WHOLE_PROCESS_SANDBOX_CONTROL_FD_ENV]) {
      throw new AuthenticationError(
        'The credential supervisor is unavailable.'
      );
    }
    return;
  }

  const runtimeAuthConfig = getRuntimeAuthConfig();
  const customerOrigin = getCustomerPremOrigin(runtimeAuthConfig);
  let cachedCredentials: BrokeredCredentials | null = null;
  let inFlight: Promise<BrokeredCredentials | null> | null = null;

  const resolveCredentials = (): Promise<BrokeredCredentials | null> => {
    if (cachedCredentials) {
      const expired = cachedCredentials.prem
        ? Math.min(
            cachedCredentials.prem.accessTokenExpiresAt -
              PREM_ACCESS_TOKEN_EXPIRY_BUFFER_MS,
            cachedCredentials.prem.sessionExpiresAt
          ) <= Date.now()
        : isTokenExpired(cachedCredentials.accessToken);
      if (!expired) return Promise.resolve(cachedCredentials);
    }
    if (!inFlight) {
      inFlight = requestBrokeredCredentials(env)
        .then((result) => {
          if (result?.prem && result.prem.origin !== customerOrigin) {
            throw new AuthenticationError(
              'The credential supervisor belongs to a different deployment. Restart Droid.'
            );
          }
          cachedCredentials = result;
          return result;
        })
        .finally(() => {
          inFlight = null;
        });
    }
    return inFlight;
  };

  // A status read must not ask the supervisor to refresh or save credentials.
  const readCachedCredentials = (): BrokeredCredentials => {
    if (!cachedCredentials) {
      throw new AuthenticationError('The credential snapshot is unavailable.');
    }
    return cachedCredentials;
  };

  if (
    customerOrigin &&
    !runtimeAuthConfig.airgapEnabled &&
    !runtimeAuthConfig.apiKey?.trim()
  ) {
    setExternalPremAuthProvider(
      async (options) =>
        (options?.readOnly
          ? readCachedCredentials()
          : await resolveCredentials()
        )?.prem ?? null
    );
  } else {
    setExternalWorkOSTokenProvider(async () => {
      const credentials = await resolveCredentials();
      return credentials
        ? {
            token: credentials.accessToken,
            activeOrganizationId: credentials.activeOrganizationId,
          }
        : null;
    });
  }

  setExternalActiveOrganizationIdProvider(
    async () =>
      (await resolveCredentials().catch(nullOnTransientRefreshFailure))
        ?.activeOrganizationId ?? null
  );
}

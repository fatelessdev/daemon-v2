/**
 * Auth bootstrap layer — authentication, identity, and feature flags.
 *
 * Handles: telemetry auth getter, auth token validation, host identity,
 * feature flags warm. The org identity providers are registered by the
 * caller before any of these run.
 */
import { logInfo, logWarn } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';
import {
  getActiveOrganizationId,
  getAuthToken,
  getAuthedUser,
  getTokenWithSource,
  setAdditionalOrganizationIdsProvider,
  TokenSourceType,
} from '@factory/runtime/auth';
import {
  fetchFeatureFlags,
  resetFeatureFlagCache,
  setPrincipalProvider,
} from '@factory/runtime/feature-flags';
import {
  setConnectedModelProvidersSource,
  setOrgSettingsIdentityProvider,
} from '@factory/runtime/settings';
import { getErrorKind } from '@factory/utils/errors/errorCode';

import type { BootstrapLightweightOptions } from '@/entrypoints/bootstrap/types';

/**
 * Register the principal for both credential-scoped disk caches (feature
 * flags and the managed-settings SWR snapshot) so neither can serve one
 * principal's data to another. Exec and daemon entrypoints call this
 * directly, so this module must stay import-light: everything heavier is
 * loaded lazily inside bootstrapAuth.
 */
export function registerOrgIdentityProviders(): void {
  // The token's orgId is the org the user signed in to. After switching to a
  // sub-org the backend evaluates flags and managed settings for the active
  // org, so both caches must be keyed by it or the sign-in org's cached
  // values keep being served for the selected one. The user is resolved
  // first because a cold whoami can correct the stored selection.
  const resolveUser = async () => {
    const { getRuntimeAuthConfig } = await import('@/environment');
    const config = getRuntimeAuthConfig();
    const user = await getAuthedUser(config);
    if (!user) return null;
    // The backend ignores the active-org header for API keys and answers for
    // the key's own org, so a stored WorkOS selection must not rekey them.
    const tokenWithSource = await getTokenWithSource(config);
    if (tokenWithSource?.type === TokenSourceType.ApiKey) return user;
    const activeOrganizationId = await getActiveOrganizationId(config).catch(
      (error: unknown) => {
        logWarn('[bootstrap] Failed to resolve active organization', {
          reason: getErrorKind(error),
        });
        return null;
      }
    );
    return activeOrganizationId
      ? { ...user, orgId: activeOrganizationId }
      : user;
  };
  // Flags are evaluated per user inside an org; a user without an org still
  // has flags.
  setPrincipalProvider(async () => (await resolveUser()) ?? undefined);
  // The managed-settings snapshot exists only under an org: the endpoint
  // resolves the payload per user, so the cache key needs both.
  setOrgSettingsIdentityProvider(async () => {
    const user = await resolveUser();
    return user?.orgId !== undefined
      ? {
          orgId: user.orgId,
          userId: user.userId,
          ...(user.authority === 'customer-prem'
            ? { origin: user.origin }
            : {}),
        }
      : undefined;
  });
  // Connected model provider accounts are synced into user settings.
  // That sync is an automatic write, so while those are disabled the source
  // reports an unknown status, which leaves settings.json untouched.
  setConnectedModelProvidersSource(async () => {
    const { areAutomaticSettingsWritesDisabled } =
      await import('@/environment');
    if (areAutomaticSettingsWritesDisabled()) return undefined;
    const { requestConnectedModelProviders } =
      await import('@/llm-proxy/utils');
    return await requestConnectedModelProviders();
  });
  // Local session visibility widens to the user's opted-in organizations.
  // The settings service is uninitialized in processes that never list
  // sessions, and then contributes nothing.
  setAdditionalOrganizationIdsProvider(async () => {
    const { getSettingsService } = await import('@/services/SettingsService');
    return getSettingsService().getSessionVisibleOrganizationIds();
  });
}

export async function bootstrapAuth({
  blockOnFeatureFlags = false,
}: Pick<BootstrapLightweightOptions, 'blockOnFeatureFlags'> = {}): Promise<{
  token: string | null;
}> {
  const [{ CliTelemetryClient }, { withStartupLatency }] = await Promise.all([
    import('@/utils/cliTelemetryClient'),
    import('@/utils/startupLatency'),
  ]);

  try {
    CliTelemetryClient.getInstance().setAuthTokenGetter(async () => {
      const { getRuntimeAuthConfig } = await import('@/environment');
      return getAuthToken(getRuntimeAuthConfig());
    });
  } catch {
    // Best-effort: telemetry client not initialized.
  }

  const token = await withStartupLatency(
    Metric.CLI_STARTUP_AUTH_TOKEN_LATENCY,
    () =>
      import('@/environment').then(({ getRuntimeAuthConfig }) =>
        getAuthToken(getRuntimeAuthConfig())
      ),
    (result) => ({ status: result ? 'present' : 'missing' })
  );
  if (!token) {
    logWarn('[bootstrap] Invalid auth');
  } else {
    logInfo('[bootstrap] Valid auth');
  }

  // Host identity, local-only by design: lightweight bootstrap serves
  // short-lived commands (update/mcp/plugin), so the local helper installs a
  // hostId-only telemetry provider and structurally never starts the
  // detached registration this path would otherwise have to drain.
  const { initializeLocalCliHostIdentityTelemetry } =
    await import('@/utils/initializeCliHostIdentity');
  await initializeLocalCliHostIdentityTelemetry({
    entrypoint: 'bootstrap',
  });
  logInfo('[bootstrap] Host identity initialized');

  // Feature flags warm in the background for short-lived commands. A command
  // whose policy decisions read them waits for one authoritative remote fetch
  // instead of the stale-while-revalidate snapshot a one-shot process could
  // never correct.
  if (blockOnFeatureFlags) resetFeatureFlagCache();
  const featureFlagsWarm = withStartupLatency(
    Metric.CLI_STARTUP_FEATURE_FLAGS_WARM_LATENCY,
    () => fetchFeatureFlags()
  ).catch((error) => {
    logWarn('[bootstrap] Failed to eagerly fetch feature flags', {
      reason: getErrorKind(error),
    });
  });
  if (blockOnFeatureFlags) await featureFlagsWarm;

  return { token };
}

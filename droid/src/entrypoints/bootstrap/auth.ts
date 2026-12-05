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
  getAuthToken,
  getCustomerPremOrigin,
  setAdditionalOrganizationIdsProvider,
  subscribePrincipalChanges,
} from '@factory/runtime/auth';
import {
  fetchFeatureFlags,
  resetFeatureFlagCache,
  setPrincipalProvider,
} from '@factory/runtime/feature-flags';
import {
  getAuthedUserForActiveOrganization,
  SettingsManager,
  setConnectedModelProvidersSource,
  setCustomerHostedDeploymentProvider,
  setOrgSettingsIdentityProvider,
  setUserCloudMcpServersSource,
  toOrgSettingsIdentity,
} from '@factory/runtime/settings';
import { CredentialAvailability } from '@factory/utils/api';
import { getErrorKind } from '@factory/utils/errors/errorCode';

import type { BootstrapLightweightOptions } from '@/entrypoints/bootstrap/types';
import { announceAuthChange } from '@/telemetry/consent';

import type { RuntimeAuthConfig } from '@factory/runtime/auth';

/**
 * Auth answered a confirmation these caches already resolved without, or
 * withdrew the identity they resolved, so what each holds no longer belongs
 * to the principal the process has. They reload the way login reloads them:
 * the flags owner drops its values and fetches for the principal it now
 * resolves, and the org-policy owner ends every scope so each manager
 * reloads under it. The announcement stays on the caller's stack: the
 * managers that follow auth changes are reset before it returns. What a
 * settings service has installed stays until its next publication.
 */
function reloadPrincipalScopedCaches(): void {
  resetFeatureFlagCache();
  void fetchFeatureFlags().catch((error) => {
    logWarn(
      '[bootstrap] Failed to fetch feature flags for the replaced principal',
      {
        reason: getErrorKind(error),
      }
    );
  });
  announceAuthChange(SettingsManager.getInstance());
}

/**
 * Tell settings resolution whether this deployment is customer-hosted, which
 * keeps the organization's reasoning level rules on without the rollout flag.
 * Resolution reads it synchronously, so it must be installed before the first
 * settings read.
 */
export function registerCustomerHostedDeploymentProvider(
  getRuntimeAuthConfig: () => Readonly<RuntimeAuthConfig>
): void {
  setCustomerHostedDeploymentProvider(
    () => getCustomerPremOrigin(getRuntimeAuthConfig()) !== undefined
  );
}

/**
 * Register the principal for both credential-scoped disk caches (feature
 * flags and the managed-settings SWR snapshot) so neither can serve one
 * principal's data to another. Exec and daemon entrypoints call this
 * directly, so this module must stay import-light: everything heavier is
 * loaded lazily inside bootstrapAuth, and callers pass the auth config.
 * `@/telemetry/consent` is imported statically because the principal-change
 * listener announces the change on the change's own stack.
 */
export function registerOrgIdentityProviders(
  getRuntimeAuthConfig: () => Readonly<RuntimeAuthConfig>
): void {
  registerCustomerHostedDeploymentProvider(getRuntimeAuthConfig);
  // The token's orgId is the org the user signed in to. After switching to a
  // sub-org the backend evaluates flags and managed settings for the active
  // org, so both caches must be keyed by it or the sign-in org's cached
  // values keep being served for the selected one.
  const resolveUser = async () => {
    // `@/environment` is already loaded by the static import above, so this
    // await only yields before the stored-login read.
    // `e2e-stream-jsonrpc/org-policy-refresh.test.ts` names this reader by
    // that yield, and two of its cases fail on a direct call.
    const { getRuntimeAuthConfig: current } = await import('@/environment');
    return await getAuthedUserForActiveOrganization(current());
  };
  // Flags are evaluated per user inside an org; a user without an org still
  // has flags.
  setPrincipalProvider(async () => {
    const resolved = await resolveUser();
    return resolved.availability === CredentialAvailability.Present
      ? resolved.user
      : undefined;
  });
  subscribePrincipalChanges(reloadPrincipalScopedCaches);
  setOrgSettingsIdentityProvider(async () =>
    toOrgSettingsIdentity(await resolveUser())
  );
  // Connected model provider accounts are synced into user settings.
  // That sync is an automatic write, so while those are disabled the source
  // reports an unknown status, which leaves settings.json untouched.
  setConnectedModelProvidersSource(async () => {
    const { areAutomaticSettingsWritesDisabled } =
      await import('@/environment');
    if (areAutomaticSettingsWritesDisabled()) return undefined;
    const { requestConnectedModelProviders } =
      await import('@/llm-proxy/utils');
    return await requestConnectedModelProviders({
      includeAvailableModels: true,
    });
  });
  setUserCloudMcpServersSource(async (signal) => {
    const { requestUserCloudMcpServers } =
      await import('@/services/mcp/userCloudMcpServersSource');
    return await requestUserCloudMcpServers(signal);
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

  CliTelemetryClient.getInstance().setAuthTokenGetter(async () => {
    const { getRuntimeAuthConfig } = await import('@/environment');
    return getAuthToken(getRuntimeAuthConfig());
  });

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

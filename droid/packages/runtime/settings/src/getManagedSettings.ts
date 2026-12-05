import { PremManagedSettingsPath } from '@factory/common/api/prem';
import {
  ManagedSettingsResponseSchema,
  QuarantinedMarketplaceEntriesSchema,
  type ManagedSettingsResponse,
} from '@factory/common/settings';
import { getFactoryApiConfig, type FactoryApiConfig } from '@factory/utils/api';
import { fetch } from '@factory/utils/api/fetch';
import { isTimeoutError, withTimeout } from '@factory/utils/function';
import { countQuarantinedStrictMarketplaces } from '@factory/utils/managedSettings';

import { MANAGED_SETTINGS_REMOTE_TIMEOUT_MS } from './constants';

type ManagedSettingsTarget = 'hosted' | 'prem';

/**
 * The member read for the deployment `requestConfig` is bound to. A customer
 * deployment serves it on its own Prem route, so its deny-by-default request
 * policy is narrowed to exactly that read.
 */
function memberManagedSettingsRequest(
  requestConfig: FactoryApiConfig | null,
  target: ManagedSettingsTarget
): {
  path: string;
  requestConfig: FactoryApiConfig | undefined;
} {
  const origin = requestConfig?.requestPolicy?.origin;
  const path =
    target === 'prem' || origin !== undefined
      ? PremManagedSettingsPath.Member
      : '/api/organization/managed-settings';
  if (!requestConfig || origin === undefined) {
    return {
      path,
      requestConfig: requestConfig ?? undefined,
    };
  }
  return {
    path,
    requestConfig: {
      ...requestConfig,
      requestPolicy: Object.freeze({
        origin,
        allows: (url: URL, method: string) =>
          url.pathname === path && method === 'GET',
      }),
    },
  };
}

interface ManagedSettingsRead {
  target?: ManagedSettingsTarget;
  timeoutMs?: number;
}

async function getManagedSettingsUnbounded(
  deadline: AbortSignal,
  options?: Parameters<typeof fetch>[1],
  config = getFactoryApiConfig(),
  target: ManagedSettingsTarget = 'hosted'
): Promise<ManagedSettingsResponse> {
  const { path, requestConfig } = memberManagedSettingsRequest(config, target);
  const response = await fetch(
    path,
    // Caller cancellation passes through with its own reason.
    {
      ...options,
      signal: AbortSignal.any([
        deadline,
        ...(options?.signal ? [options.signal] : []),
      ]),
    },
    requestConfig
  );
  const json: unknown = await response.json();
  const parseResult = ManagedSettingsResponseSchema.safeParse(json);

  if (!parseResult.success) {
    return {
      success: false,
      errors: parseResult.error.errors.map((e) => ({
        path: e.path.length > 0 ? e.path.join('.') : '(root)',
        message: e.message,
      })),
    };
  }

  if (!parseResult.data.success) return parseResult.data;
  // A server can send a malformed strict entry the tolerant parse just
  // dropped; it narrows the allowlist the same as one the server dropped.
  const rawSettings =
    typeof json === 'object' && json !== null && 'settings' in json
      ? json.settings
      : undefined;
  const quarantinedStrictMarketplaceCount =
    (parseResult.data.quarantinedStrictMarketplaceCount ?? 0) +
    countQuarantinedStrictMarketplaces(
      QuarantinedMarketplaceEntriesSchema.safeParse(rawSettings ?? {}).data ??
        []
    );
  return quarantinedStrictMarketplaceCount > 0
    ? { ...parseResult.data, quarantinedStrictMarketplaceCount }
    : parseResult.data;
}

/**
 * Fetches and schema-validates the current org's managed settings within an
 * end-to-end deadline: 15 s, or the shorter budget a caller has left. The
 * hosted route is Prem-authoritative for managed on-prem organizations, so it
 * is the one source for every Factory identity; a request configuration bound
 * to a customer deployment reads the same member projection from that
 * deployment instead. Org-policy loaders use this for authoritative refreshes,
 * and the CLI startup bootstrap sends it as its managed-settings part.
 * Config-sync admission explicitly selects the Prem member endpoint with a
 * bound Prem request configuration.
 */
export async function getManagedSettings(
  options?: Parameters<typeof fetch>[1],
  requestConfig?: FactoryApiConfig,
  {
    target = 'hosted',
    timeoutMs = MANAGED_SETTINGS_REMOTE_TIMEOUT_MS,
  }: ManagedSettingsRead = {}
): Promise<ManagedSettingsResponse> {
  // withTimeout is the one deadline: pre-fetch work (base-URL and auth-header
  // resolution) and the body read are not abortable through the signal. Its
  // expiry also aborts the native fetch, so the request does not stay open.
  const deadline = new AbortController();
  try {
    return await withTimeout(
      getManagedSettingsUnbounded(
        deadline.signal,
        options,
        requestConfig,
        target
      ),
      timeoutMs
    );
  } catch (error) {
    if (isTimeoutError(error)) deadline.abort(error);
    throw error;
  }
}

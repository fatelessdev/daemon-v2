import { fetch } from '@factory/droid-core/api/fetch';
import {
  ModelTransitionSlot,
  ModelTransitionSource,
} from '@factory/droid-core/llms/client/enums';
import { logModelTransition } from '@factory/droid-core/llms/client/factory-router-routing';
import { logException, logWarn } from '@factory/logging';
import { getCustomerPremOrigin } from '@factory/runtime/auth';
import { CredentialAvailability } from '@factory/utils/api';
import { computeIsStandardExhausted } from '@factory/utils/billing';
import { isDroidCoreModel } from '@factory/utils/llm';
import {
  deriveOveragePreferenceStatusFromLimits,
  type OveragePreferenceStatus,
} from '@factory/utils/mission';

import { getFactoryApiConfig } from '@/api/config';
import { isCliHostedActionAvailable } from '@/commands/deploymentAvailability';
import type { TokenLimitChoice as FullTokenLimitChoice } from '@/core/types';
import { getEnv, getRuntimeAuthConfig } from '@/environment';
import { getI18n } from '@/i18n';
import { resolveDroidCoreModel } from '@/models/availability';
import { TokenLimitAction } from '@/services/enums';
import { getSessionService } from '@/services/SessionService';

import type { OveragePreferenceValue } from '@factory/common/organization';

/* eslint-disable factory/types-file-organization */

export type TokenLimitChoice = FullTokenLimitChoice;

export type TokenLimitResult =
  | { type: 'choice'; choice: TokenLimitChoice }
  | { type: 'message'; message: string };

interface ApiBucketData {
  usedPercent: number;
  windowStart: string | null;
  windowEnd: string | null;
  /** True when the plan has no cap for this window; absent from older servers. */
  unlimited?: boolean;
}

interface ApiPoolData {
  fiveHour: ApiBucketData;
  weekly: ApiBucketData;
  monthly: ApiBucketData;
}

interface ApiLimitsResponse {
  limits?: {
    standard: ApiPoolData;
    core: ApiPoolData;
  };
  extraUsageBalanceCents?: number;
  overagePreference?: OveragePreferenceValue | null;
  extraUsageAllowed?: boolean;
  canManageOverage?: boolean;
  /** Absent from older servers; treat that as unknown, not as "no plan". */
  hasActiveSubscription?: boolean;
}

export type BillingLimitsFetchResult =
  | { type: 'ok'; data: ApiLimitsResponse }
  | { type: 'skipped'; reason: 'airgap' | 'customer-prem' }
  | { type: 'http-error'; status: number }
  | { type: 'network-error' };

/* eslint-enable factory/types-file-organization */

function getUsageSettingsUrl(): string {
  return `${getEnv().appBaseUrl}/settings/usage`;
}

/**
 * Whether the org has a plan that covers Factory-managed models, or
 * `undefined` when that is unknown (fetch failed or skipped, older server).
 */
export function deriveHasActiveSubscription(
  result: BillingLimitsFetchResult
): boolean | undefined {
  // The response body is cast, not parsed, so a malformed value is unknown.
  const value: unknown =
    result.type === 'ok' ? result.data.hasActiveSubscription : undefined;
  return typeof value === 'boolean' ? value : undefined;
}

/**
 * The pre-send "no plan" notice is only for orgs the server confirms have no
 * plan and whose session has no enabled custom model to fall back on. A
 * session on another machine can use only the models that machine reports,
 * so this machine's settings decide only for local sessions.
 */
export function shouldShowNoPlanNotice({
  hasActiveSubscription,
  remoteSessionModels,
  hasLocalCustomModel,
}: {
  hasActiveSubscription: boolean | undefined;
  /** The remote session's catalog; undefined for a local session. */
  remoteSessionModels:
    | ReadonlyArray<{ isCustom: boolean; disabled?: boolean }>
    | undefined;
  hasLocalCustomModel: () => boolean;
}): boolean {
  if (hasActiveSubscription !== false) return false;
  return remoteSessionModels
    ? !remoteSessionModels.some(
        (model) => model.isCustom && model.disabled !== true
      )
    : !hasLocalCustomModel();
}

/** Whether a token-limit choice reports an exhausted standard billing pool. */
export function areStandardLimitsExhausted(
  action: TokenLimitChoice['userActionRequired']
): boolean {
  return action === 'standard-exhausted' || action === 'out-of-credits';
}

/**
 * Centralized raw fetcher for `/api/billing/limits`. All CLI callers should
 * go through this so the endpoint URL, request shape, and error handling
 * live in exactly one place. Higher-level helpers (`fetchTokenLimits`,
 * `fetchOveragePreferenceStatus`) and pure derivers (`deriveTokenLimitChoice`,
 * `deriveOveragePreferenceStatus`) are built on top.
 *
 * Hot-path callers (e.g. AgentLoop) should call this ONCE per turn and pass
 * the result to the appropriate deriver(s) instead of refetching.
 */
export async function fetchBillingLimitsRaw(): Promise<BillingLimitsFetchResult> {
  const config = getRuntimeAuthConfig();
  if (config.airgapEnabled) {
    return { type: 'skipped', reason: 'airgap' };
  }
  if (getCustomerPremOrigin(config)) {
    return { type: 'skipped', reason: 'customer-prem' };
  }

  const apiConfig = getFactoryApiConfig();
  // With no Factory credential the request can only be refused, which
  // callers already see as a failed fetch.
  if (
    (await apiConfig.getCredentialAvailability?.()) ===
    CredentialAvailability.Absent
  ) {
    return { type: 'network-error' };
  }

  try {
    const response = await fetch(
      '/api/billing/limits',
      { method: 'GET' },
      apiConfig
    );

    if (!response.ok) {
      return { type: 'http-error', status: response.status };
    }

    const data = (await response.json()) as ApiLimitsResponse;
    return { type: 'ok', data };
  } catch (err) {
    logException(err, 'Failed to fetch billing limits');
    return { type: 'network-error' };
  }
}

/**
 * Pure(-ish) deriver: maps a pre-fetched billing-limits result into the
 * `TokenLimitResult` shape consumed by the `/limits` UI and the 402-fallback
 * snapshot logic. Retains its async API for existing callers.
 *
 * Callers that already hold a `BillingLimitsFetchResult` (e.g. AgentLoop's
 * mission gate) should use this instead of `fetchTokenLimits` to avoid
 * a duplicate HTTP call.
 */
export async function deriveTokenLimitChoice(
  result: BillingLimitsFetchResult
): Promise<TokenLimitResult> {
  const unableToFetch: TokenLimitResult = {
    type: 'message',
    message: getI18n().t('common:appMessages.unableToFetchLimits', {
      url: getUsageSettingsUrl(),
    }),
  };
  if (result.type !== 'ok') {
    return unableToFetch;
  }

  const data = result.data;

  const standardLimits = data.limits?.standard;
  if (!standardLimits) {
    if (data.hasActiveSubscription === false) {
      return {
        type: 'message',
        message: getI18n().t('common:appMessages.limitsNoActiveSubscription'),
      };
    }
    logWarn('TokenLimitService: limits.standard missing from API response');
    return unableToFetch;
  }

  const extraUsageBalanceCents = data.extraUsageBalanceCents ?? 0;

  // Bucket windows are only reset server-side on the next successful
  // increment, so a bucket can report 100% with a `windowEnd` already in the
  // past. The proxy treats such buckets as empty; mirror that here so the
  // proactive Core swap does not fire on the first turn after a reset.
  const isStandardExhausted = computeIsStandardExhausted(standardLimits);

  const userActionRequired: TokenLimitChoice['userActionRequired'] =
    isStandardExhausted
      ? extraUsageBalanceCents > 0
        ? 'standard-exhausted'
        : 'out-of-credits'
      : 'info-only';

  const recommendedCoreModel = resolveDroidCoreModel();

  const isCurrentModelCore = isDroidCoreModel(getSessionService().getModel());

  return {
    type: 'choice',
    choice: {
      userActionRequired,
      originalMessage: isStandardExhausted
        ? getI18n().t('common:appMessages.standardLimitsExhausted')
        : '',
      overageCreditBalance: 0,
      recommendedCoreModel,
      limitsData: data.limits,
      extraUsageBalanceCents,
      overagePreference: data.overagePreference ?? null,
      extraUsageAllowed: data.extraUsageAllowed === true,
      canManageOverage: data.canManageOverage === true,
      isCurrentModelCore,
    },
  };
}

export async function fetchTokenLimits(): Promise<TokenLimitResult> {
  const result = await fetchBillingLimitsRaw();
  return deriveTokenLimitChoice(result);
}

/**
 * Pure deriver: maps a pre-fetched billing-limits result into the
 * mission-gate status. Use this when a caller already holds a
 * `BillingLimitsFetchResult` to avoid a duplicate HTTP call.
 */
export function deriveOveragePreferenceStatus(
  result: BillingLimitsFetchResult
): OveragePreferenceStatus {
  if (result.type === 'skipped') {
    return { type: 'not-applicable' };
  }
  if (result.type === 'http-error') {
    logWarn(
      'TokenLimitService: overage preference probe returned non-ok status',
      { statusCode: result.status }
    );
    return { type: 'error' };
  }
  if (result.type === 'network-error') {
    logWarn('TokenLimitService: overage preference probe failed to connect');
    return { type: 'network-error' };
  }

  return deriveOveragePreferenceStatusFromLimits({
    limits: result.data.limits,
    overagePreference: result.data.overagePreference ?? null,
  });
}

/**
 * Lightweight billing-limits probe used by the mission-access gate.
 * Returns a discriminated status describing whether the org has chosen
 * an overagePreference, doesn't need one, or whether
 * the probe itself failed.
 */
export async function fetchOveragePreferenceStatus(): Promise<OveragePreferenceStatus> {
  const result = await fetchBillingLimitsRaw();
  return deriveOveragePreferenceStatus(result);
}

export async function handleTokenLimitAction(
  action: TokenLimitAction,
  options?: {
    recommendedCoreModel?: string;
    canManageOverage?: boolean;
    onMessage?: (message: string) => void;
  }
): Promise<string> {
  const t = getI18n().t;

  if (action === TokenLimitAction.Cancel) {
    return t('common:appMessages.tokenLimitCancelled');
  }

  if (action === TokenLimitAction.OpenBilling) {
    if (!isCliHostedActionAvailable(getRuntimeAuthConfig)) {
      return t('commands:slashMessages.unavailableForDeployment');
    }
    const usageUrl = getUsageSettingsUrl();
    void import('open')
      .then((open) => open.default(usageUrl))
      .catch(() => {
        options?.onMessage?.(
          t('common:appMessages.couldNotOpenBrowser', { url: usageUrl })
        );
      });
    return t('common:appMessages.openingBillingPage', { url: usageUrl });
  }

  if (options?.canManageOverage !== false) {
    const apiConfig = getFactoryApiConfig();
    try {
      const response = await fetch(
        '/api/organization/subscription/set-overage-preference',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ overagePreference: action }),
        },
        apiConfig
      );
      if (!response.ok) {
        const errorBody = await response.json().catch(() => ({}));
        const errorMessage =
          (errorBody as { message?: string }).message ||
          `HTTP ${response.status}`;
        logWarn(
          'TokenLimitService: Failed to update overage preference (HTTP error)',
          {
            statusCode: response.status,
            error: errorMessage,
          }
        );
        return t('common:appMessages.failedToUpdatePreference', {
          message: errorMessage,
        });
      }
    } catch (err) {
      logWarn(
        'TokenLimitService: Failed to update overage preference (network error)',
        {
          cause: err,
        }
      );
      return t('common:appMessages.failedToUpdatePreferenceRetry');
    }
  }

  if (action === TokenLimitAction.DroidCore) {
    if (options?.recommendedCoreModel) {
      const sessionService = getSessionService();
      const previousModelId = sessionService.getDisplayModel();
      sessionService.setModel(options.recommendedCoreModel);
      logModelTransition({
        sessionId: sessionService.getCurrentSessionId() ?? undefined,
        source: ModelTransitionSource.DetectorRecovery,
        previousModelId,
        targetModelId: options.recommendedCoreModel,
        slot: ModelTransitionSlot.Main,
      });
      return t('common:appMessages.switchedToDroidCore', {
        model: options.recommendedCoreModel,
      });
    }
    return t('common:appMessages.switchToDroidCoreGeneric');
  }

  return t('common:appMessages.usingExtraUsage');
}

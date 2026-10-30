import {
  MODEL_POLICY_VIOLATION_ERROR,
  type ModelPolicy,
} from '@factory/common/policy';
import { isCustomModelID } from '@factory/utils/llm';
import { validateModelAccess as validateModelAccessShared } from '@factory/utils/models/policy';

import { getRuntimeAuthConfig } from '@/environment';

import type { CustomModel } from '@factory/common/settings';
import type { ModelAccessDecision } from '@factory/utils/models';

/**
 * Validate if a model can be used based on organization model policy.
 * This is the single source of truth for CLI model validation.
 *
 * @param modelId - The model ID to validate (may include 'custom:' prefix)
 * @param modelPolicy - The model policy to validate against
 * @returns Validation result with allowed status and reason if blocked
 */
export function validateModelAccess(
  modelId: string,
  modelPolicy: ModelPolicy,
  customModel?: Pick<CustomModel, 'baseUrl' | 'bedrock'> | null,
  environment: Record<string, string | undefined> = {}
): ModelAccessDecision {
  return validateModelAccessShared({
    model: isCustomModelID(modelId)
      ? { id: modelId, customModel: customModel ?? null }
      : { id: modelId },
    policy: modelPolicy,
    environment,
    airgapEnabled: getRuntimeAuthConfig().airgapEnabled,
    managedModelBlockedReason: MODEL_POLICY_VIOLATION_ERROR,
  });
}

/** Provider payment failures must not be presented as Factory credit failures. */
export function isFactoryUsageLimitFailure({
  modelId,
  isPaymentRequired,
  isFactoryQuota,
}: {
  modelId: string;
  isPaymentRequired: boolean;
  isFactoryQuota: boolean;
}): boolean {
  return isPaymentRequired && (!isCustomModelID(modelId) || isFactoryQuota);
}

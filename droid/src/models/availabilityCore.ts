import { InferenceRegion } from '@factory/common/shared';
import { ModelID } from '@factory/droid-sdk-core/protocol/llm';
import { getCachedInferenceRegion } from '@factory/runtime/auth';
import { getFlag, getFlagValues } from '@factory/runtime/feature-flags';
import { getModelFeatureFlags } from '@factory/utils/llm';
import {
  filterModelsByFlags,
  filterModelsByRegion,
} from '@factory/utils/models';
import { isModelAllowedInDeployment } from '@factory/utils/models/policy';

import { getRuntimeAuthConfig } from '@/environment';

/*
 * All model-availability queries in this module read synchronously through
 * `@factory/runtime/feature-flags` (remote -> disk -> defaultValue). The
 * package owns the remote-fetch lifecycle: a small set of designated entry
 * points (`apps/cli/src/index.ts` startup, `renderlessExecRunner`,
 * `sharedAgentRunner`) call `fetchFeatureFlags()` once during their init.
 * Code outside those entry points must NEVER trigger a remote refresh.
 *
 * These primitives deliberately stay free of any `@/services` import:
 * `@/models/availability` layers org-policy/custom-model awareness on top
 * via the settings service, while SettingsService itself needs the plain
 * flag/region-filtered list for default-model resolution. Sharing this leaf
 * keeps that dependency one-directional (no import cycle).
 */

export function getModelFlagValues(): Record<string, boolean> {
  return getFlagValues(getModelFeatureFlags());
}

export function getAvailableModels(
  inferenceRegion: InferenceRegion = getCachedInferenceRegion()
): ModelID[] {
  const flagEnabled = filterModelsByFlags(getModelFlagValues());
  const available = filterModelsByRegion(flagEnabled, inferenceRegion, getFlag);
  // Local router IDs defer concrete destination admission to the router.
  return getRuntimeAuthConfig().airgapEnabled
    ? available.filter((id) => isModelAllowedInDeployment({ id }, true))
    : available;
}

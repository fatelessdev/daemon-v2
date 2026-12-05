import { useSyncExternalStore } from 'react';

import { FactoryFeatureFlag } from '@factory/common/feature-flags';
import {
  fetchFeatureFlags,
  getFeatureFlagsGeneration,
  getFlag,
  subscribeFeatureFlagChanges,
} from '@factory/runtime/feature-flags';

import { useMountEffect } from '@/hooks/useMountEffect';

/** Read the live flag store, including commits after initial hydration. */
export function useFeatureFlagValue(flag: FactoryFeatureFlag): boolean {
  useSyncExternalStore(subscribeFeatureFlagChanges, getFeatureFlagsGeneration);
  useMountEffect(() => {
    void fetchFeatureFlags();
  });
  return getFlag(flag);
}

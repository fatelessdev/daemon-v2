import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { getFlag } from '@factory/runtime/feature-flags';

export function isLinkWorkFeatureEnabled(options?: {
  isLinkWorkEnabled?: boolean;
}): boolean {
  return options?.isLinkWorkEnabled ?? getFlag(FactoryFeatureFlags.LinkWork);
}

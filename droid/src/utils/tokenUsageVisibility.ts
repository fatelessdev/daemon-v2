import { isEnterpriseTier } from '@factory/utils/organization/subscription/utils';

import { getSettingsService } from '@/services/SettingsService';

/**
 * Returns true if Factory Standard Credits / token usage should be shown for
 * the current user. Only shown for enterprise-tier organizations (see
 * `isEnterpriseTier`); self-serve users (team, pro, max, etc.) should not
 * see it.
 */
export function canViewTokenUsage(): boolean {
  return isEnterpriseTier(getSettingsService().getOrgTier());
}

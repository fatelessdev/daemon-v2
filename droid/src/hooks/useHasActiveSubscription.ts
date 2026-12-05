import { useEffect, useState } from 'react';

import {
  deriveHasActiveSubscription,
  fetchBillingLimitsRaw,
} from '@/services/TokenLimitService';

/**
 * Whether the org has a plan for Factory-managed models, or `undefined` while
 * loading or when the server does not say. Re-read per session so a plan
 * bought mid-run is picked up on `/new`. Only fetched while `enabled`, so
 * sessions that cannot show the no-plan notice cost no billing request.
 */
export function useHasActiveSubscription(
  sessionId: string | null | undefined,
  enabled: boolean
): boolean | undefined {
  const [hasActiveSubscription, setHasActiveSubscription] = useState<
    boolean | undefined
  >(undefined);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void (async () => {
      const result = await fetchBillingLimitsRaw();
      if (!cancelled) {
        setHasActiveSubscription(deriveHasActiveSubscription(result));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionId, enabled]);

  return hasActiveSubscription;
}

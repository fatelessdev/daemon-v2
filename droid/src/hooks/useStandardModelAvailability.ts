import { useState } from 'react';

import { getStandardModelAvailability } from '@factory/utils/billing';

import { useMountEffect } from '@/hooks/useMountEffect';
import { getSessionService } from '@/services/SessionService';
import { fetchBillingLimitsRaw } from '@/services/TokenLimitService';
import { hasPendingStandardRestore } from '@/utils/droidCoreOverageRouting';
import { canViewTokenUsage } from '@/utils/tokenUsageVisibility';

import type { StandardModelAvailability } from '@factory/common/billing';

const AVAILABLE: StandardModelAvailability = { status: 'available' };

/**
 * Standard model availability, read once when a model picker opens. Only
 * self-serve sessions that the Droid Core swap moved off Standard (or whose
 * mission worker and validator it moved) check billing; every other picker
 * keeps all rows enabled without a network call. Rows also stay enabled until
 * the limits arrive and whenever they cannot be read.
 */
export function useStandardModelAvailability(): StandardModelAvailability {
  const [availability, setAvailability] =
    useState<StandardModelAvailability>(AVAILABLE);

  useMountEffect(() => {
    let cancelled = false;
    void (async () => {
      if (canViewTokenUsage()) return;
      const sessionService = getSessionService();
      const sessionId = sessionService.getCurrentSessionId();
      if (!sessionId) return;
      // In a daemon-backed TUI the worker process holds the restore record,
      // so its reported flag wins; the local check covers in-process sessions.
      const isPending =
        sessionService.getDaemonReportedStandardRestorePending() ??
        (await hasPendingStandardRestore({ sessionId, sessionService }));
      if (!isPending) return;
      const result = await fetchBillingLimitsRaw();
      if (cancelled || result.type !== 'ok') return;
      setAvailability(getStandardModelAvailability(result.data));
    })();
    return () => {
      cancelled = true;
    };
  });

  return availability;
}

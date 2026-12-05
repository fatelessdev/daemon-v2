import { useRef } from 'react';

import {
  applySettingsSnapshotToStore,
  getCurrentSessionSettingsSnapshot,
} from '@/services/daemon/session-settings/store';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { getSessionService } from '@/services/SessionService';

/**
 * Populate the MSSM pending store with current session defaults from SessionService.
 * Must run before useSessionSettings so the status bar shows correct values
 * on the very first render (before a daemon session is created).
 *
 * This is a render-phase side-effect (not a useEffect) because the pending
 * store must be populated synchronously before useSyncExternalStore reads it.
 */
export function usePendingStoreDefaults(activeSessionId: string | null): void {
  const initializedRef = useRef(false);
  const prevSessionIdRef = useRef<string | null>(activeSessionId);

  const previousSessionId = prevSessionIdRef.current;
  prevSessionIdRef.current = activeSessionId;
  // A session receiving its first id is not a switch: the first-render seed
  // already covers it, and the pending store may since hold a change the user
  // made before the id existed, which SessionService never sees.
  const needsPopulation =
    !initializedRef.current ||
    (previousSessionId !== null && previousSessionId !== activeSessionId);

  if (!needsPopulation) return;

  initializedRef.current = true;

  try {
    const adapter = getTuiDaemonAdapter();
    const ssm = adapter.getSessionStateManager();
    const svc = getSessionService();
    const settings = getCurrentSessionSettingsSnapshot();

    const hasSettings = (store: {
      getModelId: () => string | null;
      getReasoningEffort: () => string | null;
      getInteractionMode: () =>
        | import('@factory/droid-sdk-core/protocol/shared').DroidInteractionMode
        | null;
      getAutonomyLevel: () =>
        | import('@factory/droid-sdk-core/protocol/shared').AutonomyLevel
        | null;
    }) =>
      store.getModelId() !== null ||
      store.getReasoningEffort() !== null ||
      store.getInteractionMode() !== null ||
      store.getAutonomyLevel() !== null;

    applySettingsSnapshotToStore(ssm.getPendingStore(), settings, {
      notify: false,
    });

    // Also populate pre-created session store if it exists
    const preSessionId = svc.getCurrentSessionId();
    if (preSessionId) {
      const mgr = ssm.getSessionManager(preSessionId);
      if (mgr) {
        const store = mgr.getStore();
        if (!hasSettings(store)) {
          const { missionSettings: _missionSettings, ...sessionSettings } =
            settings;
          applySettingsSnapshotToStore(store, sessionSettings, {
            notify: false,
          });
        }
      }
    }
  } catch {
    // Adapter may not be ready yet on initial mount
  }
}

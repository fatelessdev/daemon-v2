import { useMemo, useSyncExternalStore } from 'react';

import {
  DEFAULT_SETTINGS_STORE_SESSION_ID,
  PENDING_SETTINGS_STORE_SESSION_ID,
  SessionStateEvent,
} from '@factory/daemon-sdk/session';
import { getBaseVariant } from '@factory/utils/llm';

import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';

function getCurrentModel(): string {
  try {
    const adapter = getTuiDaemonAdapter();
    const ssm = adapter.getSessionStateManager();
    const sessionId = getSessionService().getCurrentSessionId();
    const defaultStore = ssm.getDefaultSettingsStore();
    const store = sessionId
      ? (ssm.getSessionManager(sessionId)?.getStore() ?? defaultStore)
      : ssm.getPendingStore();
    const model = store.getModelId();
    if (model) return model;
    const defaultModel = defaultStore.getModelId();
    if (defaultModel) return defaultModel;
  } catch {
    // Daemon adapter not available (e.g. in tests)
  }
  return getSettingsService().getModel();
}

function subscribeToModelChanges(onStoreChange: () => void): () => void {
  try {
    const adapter = getTuiDaemonAdapter();
    const ssm = adapter.getSessionStateManager();
    return ssm.subscribeToSessionEvents(
      [
        SessionStateEvent.SessionRegistered,
        SessionStateEvent.LoadStateChanged,
        SessionStateEvent.SettingsUpdated,
      ],
      (_event, payload) => {
        const sessionId = getSessionService().getCurrentSessionId();
        if (
          payload.sessionId === DEFAULT_SETTINGS_STORE_SESSION_ID ||
          payload.sessionId === sessionId
        ) {
          onStoreChange();
          return;
        }
        if (
          !sessionId &&
          payload.sessionId === PENDING_SETTINGS_STORE_SESSION_ID
        ) {
          onStoreChange();
        }
      }
    );
  } catch {
    return () => {};
  }
}

const getSnapshot = () => !!getBaseVariant(getCurrentModel());

export function useIsFastMode(): boolean {
  const subscribe = useMemo(() => subscribeToModelChanges, []);
  return useSyncExternalStore(subscribe, getSnapshot);
}

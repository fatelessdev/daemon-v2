import { useMemo, useSyncExternalStore } from 'react';

import {
  DEFAULT_SETTINGS_STORE_SESSION_ID,
  PENDING_SETTINGS_STORE_SESSION_ID,
  SessionStateEvent,
} from '@factory/daemon-sdk/session';
import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import {
  AutonomyLevel,
  DroidInteractionMode,
} from '@factory/droid-sdk-core/protocol/shared';
import { parseReasoningEffort } from '@factory/utils/llm';

import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import {
  getSettingsService,
  subscribeToSettingsAndFlags,
} from '@/services/SettingsService';

import type { MissionModelSettings } from '@factory/common/settings';
import type { AvailableModelConfig } from '@factory/droid-sdk-core/protocol/droid';
import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

type SettingsStore = {
  getInteractionMode: () => DroidInteractionMode | null;
  getAutonomyLevel: () => AutonomyLevel | null;
  getModelId: () => string | null;
  getReasoningEffort: () => string | null;
  getRoutedModelId: () => string | null;
  getRoutedReasoningEffort: () => ReasoningEffort | null;
  getSpecModeModelId: () => string | null;
  getSpecModeReasoningEffort: () => string | null;
  getMissionSettings: () => MissionModelSettings | null;
  getCompactionThresholdCheckEnabled: () => boolean | null;
  getTags: () => SessionTag[] | null;
  getFusion: () => boolean | undefined;
};

/**
 * Read the current session's visible settings from the daemon-client SSM.
 * Session stores carry daemon snapshots/results for loaded sessions; the
 * default store is refreshed from daemon default settings before a session is
 * connected.
 */
function getStores(sessionId: string | null): {
  sessionStore: SettingsStore | null;
  pendingStore: SettingsStore;
  defaultStore: SettingsStore;
} {
  const adapter = getTuiDaemonAdapter();
  const ssm = adapter.getSessionStateManager();
  const sessionStore = sessionId
    ? (ssm.getSessionManager(sessionId)?.getStore() ?? null)
    : null;
  return {
    sessionStore,
    pendingStore: ssm.getPendingStore(),
    defaultStore: ssm.getDefaultSettingsStore(),
  };
}

function hasSessionSettings(store: SettingsStore | null): boolean {
  return (
    store !== null &&
    (store.getModelId() !== null ||
      store.getReasoningEffort() !== null ||
      store.getInteractionMode() !== null ||
      store.getAutonomyLevel() !== null)
  );
}

function createSubscribe(sessionId: string | null) {
  return (onStoreChange: () => void): (() => void) => {
    const adapter = getTuiDaemonAdapter();
    const ssm = adapter.getSessionStateManager();

    return ssm.subscribeToSessionEvents(
      [
        SessionStateEvent.SessionRegistered,
        SessionStateEvent.LoadStateChanged,
        SessionStateEvent.SettingsUpdated,
      ],
      (_event, payload) => {
        if (
          payload.sessionId === DEFAULT_SETTINGS_STORE_SESSION_ID ||
          payload.sessionId === PENDING_SETTINGS_STORE_SESSION_ID ||
          payload.sessionId === sessionId
        ) {
          onStoreChange();
        }
      }
    );
  };
}

function createDefaultSubscribe() {
  return (onStoreChange: () => void): (() => void) => {
    const adapter = getTuiDaemonAdapter();
    return adapter
      .getSessionStateManager()
      .subscribeToSessionEvent(
        SessionStateEvent.SettingsUpdated,
        ({ sessionId }) => {
          if (sessionId === DEFAULT_SETTINGS_STORE_SESSION_ID) {
            onStoreChange();
          }
        }
      );
  };
}

function readDefaultStore<T>(read: (store: SettingsStore) => T): T {
  const adapter = getTuiDaemonAdapter();
  const store = adapter.getSessionStateManager().getDefaultSettingsStore();
  return read(store);
}

const readRoutedModelVisibility = (): boolean =>
  getSettingsService().isRoutedModelVisibilityEnabled();

export function useSessionSettings(sessionId?: string | null) {
  const id = sessionId ?? null;
  const subscribe = useMemo(() => createSubscribe(id), [id]);
  // The routed pick is session state and always lands in the store; whether
  // this surface names it is a display preference applied here, so a
  // preference change re-renders without a round trip through the session.
  const showRoutedModel = useSyncExternalStore(
    subscribeToSettingsAndFlags,
    readRoutedModelVisibility
  );

  const getInteractionMode = useMemo(
    () => (): DroidInteractionMode | null => {
      const { sessionStore, pendingStore, defaultStore } = getStores(id);
      return (
        sessionStore?.getInteractionMode() ??
        pendingStore.getInteractionMode() ??
        defaultStore.getInteractionMode()
      );
    },
    [id]
  );
  const getAutonomyLevel = useMemo(
    () => (): AutonomyLevel | null => {
      const { sessionStore, pendingStore, defaultStore } = getStores(id);
      return (
        sessionStore?.getAutonomyLevel() ??
        pendingStore.getAutonomyLevel() ??
        defaultStore.getAutonomyLevel()
      );
    },
    [id]
  );
  const getModel = useMemo(
    () => (): string | null => {
      const { sessionStore, pendingStore, defaultStore } = getStores(id);
      return (
        sessionStore?.getModelId() ??
        pendingStore.getModelId() ??
        defaultStore.getModelId()
      );
    },
    [id]
  );
  const getReasoningEffort = useMemo(
    () => (): ReasoningEffort | null => {
      const { sessionStore, pendingStore, defaultStore } = getStores(id);
      return (
        (sessionStore?.getReasoningEffort() as ReasoningEffort | null) ??
        (pendingStore.getReasoningEffort() as ReasoningEffort | null) ??
        (defaultStore.getReasoningEffort() as ReasoningEffort | null)
      );
    },
    [id]
  );
  const getRoutedModel = useMemo(
    () => (): string | null => {
      if (!showRoutedModel) return null;
      const { sessionStore } = getStores(id);
      // Session-only: routing state exists per live session, never as a
      // pending/default setting.
      return sessionStore?.getRoutedModelId() ?? null;
    },
    [id, showRoutedModel]
  );
  const getRoutedReasoningEffort = useMemo(
    () => (): ReasoningEffort | null => {
      if (!showRoutedModel) return null;
      const { sessionStore } = getStores(id);
      return sessionStore?.getRoutedReasoningEffort() ?? null;
    },
    [id, showRoutedModel]
  );
  const getSpecModeModel = useMemo(
    () => (): string | undefined => {
      const { sessionStore, pendingStore, defaultStore } = getStores(id);
      const store = hasSessionSettings(sessionStore)
        ? sessionStore
        : hasSessionSettings(pendingStore)
          ? pendingStore
          : defaultStore;
      return store?.getSpecModeModelId() ?? undefined;
    },
    [id]
  );
  const getSpecReasoningEffort = useMemo(
    () => (): ReasoningEffort | null => {
      const { sessionStore, pendingStore, defaultStore } = getStores(id);
      const store = hasSessionSettings(sessionStore)
        ? sessionStore
        : hasSessionSettings(pendingStore)
          ? pendingStore
          : defaultStore;
      return (
        (store?.getSpecModeReasoningEffort() as ReasoningEffort | null) ?? null
      );
    },
    [id]
  );
  const getMissionSettings = useMemo(
    () => (): MissionModelSettings | null => {
      const { sessionStore, pendingStore, defaultStore } = getStores(id);
      return (
        sessionStore?.getMissionSettings() ??
        pendingStore.getMissionSettings() ??
        defaultStore.getMissionSettings()
      );
    },
    [id]
  );
  const getCompactionThresholdCheckEnabled = useMemo(
    () => (): boolean => {
      const { sessionStore, pendingStore, defaultStore } = getStores(id);
      return (
        sessionStore?.getCompactionThresholdCheckEnabled() ??
        pendingStore.getCompactionThresholdCheckEnabled() ??
        defaultStore.getCompactionThresholdCheckEnabled() ??
        true
      );
    },
    [id]
  );
  // The daemon reports Fusion per live session. Before one exists, a choice
  // waits in the pending store and goes out with session creation; Fusion is
  // never a default setting.
  const getFusion = useMemo(
    () => (): boolean | undefined => {
      const { sessionStore, pendingStore } = getStores(id);
      return sessionStore?.getFusion() ?? pendingStore.getFusion();
    },
    [id]
  );
  const getTags = useMemo(
    () => (): SessionTag[] | null => {
      const { sessionStore, pendingStore, defaultStore } = getStores(id);
      return (
        sessionStore?.getTags() ??
        pendingStore.getTags() ??
        defaultStore.getTags()
      );
    },
    [id]
  );

  return {
    interactionMode: useSyncExternalStore(subscribe, getInteractionMode),
    autonomyLevel: useSyncExternalStore(subscribe, getAutonomyLevel),
    model: useSyncExternalStore(subscribe, getModel),
    reasoningEffort: useSyncExternalStore(subscribe, getReasoningEffort),
    specModeModel: useSyncExternalStore(subscribe, getSpecModeModel),
    specReasoningEffort: useSyncExternalStore(
      subscribe,
      getSpecReasoningEffort
    ),
    routedModel: useSyncExternalStore(subscribe, getRoutedModel),
    routedReasoningEffort: useSyncExternalStore(
      subscribe,
      getRoutedReasoningEffort
    ),
    missionSettings: useSyncExternalStore(subscribe, getMissionSettings),
    compactionThresholdCheckEnabled: useSyncExternalStore(
      subscribe,
      getCompactionThresholdCheckEnabled
    ),
    tags: useSyncExternalStore(subscribe, getTags),
    fusion: useSyncExternalStore(subscribe, getFusion),
  };
}

const NO_AVAILABLE_MODELS: readonly AvailableModelConfig[] = [];

/**
 * The models a session's daemon reported: empty until it reports them, and
 * undefined without a session. A daemon on another machine reports that
 * machine's catalog, custom models included.
 */
export function useSessionAvailableModels(
  sessionId: string | null
): readonly AvailableModelConfig[] | undefined {
  const subscribe = useMemo(() => createSubscribe(sessionId), [sessionId]);
  const getAvailableModels = useMemo(
    () => (): readonly AvailableModelConfig[] | undefined =>
      sessionId
        ? (getTuiDaemonAdapter()
            .getSessionStateManager()
            .getSessionManager(sessionId)
            ?.getStore()
            .getAvailableModels() ?? NO_AVAILABLE_MODELS)
        : undefined,
    [sessionId]
  );
  return useSyncExternalStore(subscribe, getAvailableModels);
}

/**
 * A session's own model, reasoning effort, autonomy and tags, without the
 * pending and default stores standing in; unset until this client holds the
 * session.
 */
export function useLoadedSessionSettings(sessionId: string): {
  modelId: string | undefined;
  autonomyLevel: AutonomyLevel | undefined;
  reasoningEffort: ReasoningEffort | undefined;
  tags: SessionTag[] | undefined;
} {
  const subscribe = useMemo(() => createSubscribe(sessionId), [sessionId]);
  const getters = useMemo(() => {
    const getStore = () => getStores(sessionId).sessionStore;
    return {
      modelId: () => getStore()?.getModelId() ?? undefined,
      autonomyLevel: () => getStore()?.getAutonomyLevel() ?? undefined,
      reasoningEffort: () =>
        parseReasoningEffort(getStore()?.getReasoningEffort() ?? undefined),
      tags: () => getStore()?.getTags() ?? undefined,
    };
  }, [sessionId]);
  return {
    modelId: useSyncExternalStore(subscribe, getters.modelId),
    autonomyLevel: useSyncExternalStore(subscribe, getters.autonomyLevel),
    reasoningEffort: useSyncExternalStore(subscribe, getters.reasoningEffort),
    tags: useSyncExternalStore(subscribe, getters.tags),
  };
}

export function useDefaultSessionSettings() {
  const subscribe = useMemo(() => createDefaultSubscribe(), []);

  const getInteractionMode = useMemo(
    () => (): DroidInteractionMode | null =>
      readDefaultStore((store) => store.getInteractionMode()),
    []
  );
  const getAutonomyLevel = useMemo(
    () => (): AutonomyLevel | null =>
      readDefaultStore((store) => store.getAutonomyLevel()),
    []
  );
  const getModel = useMemo(
    () => (): string | null => readDefaultStore((store) => store.getModelId()),
    []
  );
  const getReasoningEffort = useMemo(
    () => (): ReasoningEffort | null =>
      readDefaultStore(
        (store) => store.getReasoningEffort() as ReasoningEffort | null
      ),
    []
  );
  const getSpecModeModel = useMemo(
    () => (): string | undefined =>
      readDefaultStore((store) => store.getSpecModeModelId() ?? undefined),
    []
  );
  const getSpecReasoningEffort = useMemo(
    () => (): ReasoningEffort | null =>
      readDefaultStore(
        (store) =>
          (store.getSpecModeReasoningEffort() as ReasoningEffort | null) ?? null
      ),
    []
  );
  const getMissionSettings = useMemo(
    () => (): MissionModelSettings | null =>
      readDefaultStore((store) => store.getMissionSettings()),
    []
  );
  const getCompactionThresholdCheckEnabled = useMemo(
    () => (): boolean =>
      readDefaultStore(
        (store) => store.getCompactionThresholdCheckEnabled() ?? true
      ),
    []
  );

  return {
    interactionMode: useSyncExternalStore(subscribe, getInteractionMode),
    autonomyLevel: useSyncExternalStore(subscribe, getAutonomyLevel),
    model: useSyncExternalStore(subscribe, getModel),
    reasoningEffort: useSyncExternalStore(subscribe, getReasoningEffort),
    specModeModel: useSyncExternalStore(subscribe, getSpecModeModel),
    specReasoningEffort: useSyncExternalStore(
      subscribe,
      getSpecReasoningEffort
    ),
    missionSettings: useSyncExternalStore(subscribe, getMissionSettings),
    compactionThresholdCheckEnabled: useSyncExternalStore(
      subscribe,
      getCompactionThresholdCheckEnabled
    ),
  };
}

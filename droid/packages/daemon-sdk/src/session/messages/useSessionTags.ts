import equal from 'fast-deep-equal';
import { useMemo, useRef, useSyncExternalStore } from 'react';

import { SessionStateEvent } from '../state/enums';

import type { MultiSessionStateManager } from '../state/MultiSessionStateManager';
import type { SessionTagsCache, SessionTagsSnapshot } from '../types';
import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';
import type { MutableRefObject } from 'react';

const EMPTY_SESSION_TAG_SNAPSHOTS: SessionTagsSnapshot[] = [];

type SubscribeToSessionTagSnapshotUpdates = (
  onStoreChange: () => void
) => () => void;

function createSubscribe(
  ssm: MultiSessionStateManager | null,
  subscribeToSessionTagSnapshotUpdates?: SubscribeToSessionTagSnapshotUpdates
) {
  return (onStoreChange: () => void): (() => void) => {
    if (!ssm) return () => {};

    const syncStoreSubscriptions = (): void => {
      onStoreChange();
    };

    const unsubscribeSessionTagSnapshotUpdates =
      subscribeToSessionTagSnapshotUpdates?.(() => {
        syncStoreSubscriptions();
      }) ?? (() => {});
    const unsubscribeSessionEvents = ssm.subscribeToSessionEvents(
      [
        SessionStateEvent.SessionRegistered,
        SessionStateEvent.LoadStateChanged,
        SessionStateEvent.SettingsUpdated,
        SessionStateEvent.SessionMetadataUpdated,
      ],
      () => syncStoreSubscriptions()
    );

    return () => {
      unsubscribeSessionTagSnapshotUpdates();
      unsubscribeSessionEvents();
    };
  };
}

export function createSessionTagSnapshotsGetter(
  ssm: MultiSessionStateManager | null,
  cacheRef: MutableRefObject<SessionTagsCache>
) {
  return (): SessionTagsSnapshot[] => {
    if (!ssm) return EMPTY_SESSION_TAG_SNAPSHOTS;

    const sessionIds = ssm.getAllSessionIds();
    const key = sessionIds
      .map((sessionId) => {
        const manager = ssm.getSessionManager(sessionId);
        return manager
          ? `${sessionId}:${manager.getStore().getVersion()}:${manager.getLoadState()}`
          : `${sessionId}:missing`;
      })
      .join('|');
    const cache = cacheRef.current;
    if (cache.ssm === ssm && cache.key === key) {
      return cache.snapshots;
    }

    const snapshots = sessionIds.flatMap((sessionId) => {
      const manager = ssm.getSessionManager(sessionId);
      if (!manager) return [];

      const store = manager.getStore();
      const tags = store.getTags();
      if (tags === null) return [];

      return [
        {
          cwd: store.getCwd(),
          loadState: manager.getLoadState(),
          machineId: store.getMachineId(),
          sessionId,
          tags: [...tags],
          title: store.getTitle(),
        },
      ];
    });

    // Store versions advance with every streamed message, so keep the previous
    // array while tags, titles, paths, and load states hold still to spare
    // subscribers.
    const next =
      cache.ssm === ssm && equal(cache.snapshots, snapshots)
        ? cache.snapshots
        : snapshots;
    cacheRef.current = { key, snapshots: next, ssm };
    return next;
  };
}

export function useSessionTagSnapshots(
  ssm: MultiSessionStateManager | null,
  subscribeToSessionTagSnapshotUpdates?: SubscribeToSessionTagSnapshotUpdates
): SessionTagsSnapshot[] {
  const cacheRef = useRef<SessionTagsCache>({
    key: '',
    snapshots: EMPTY_SESSION_TAG_SNAPSHOTS,
    ssm: null,
  });

  const subscribe = useMemo(
    () => createSubscribe(ssm, subscribeToSessionTagSnapshotUpdates),
    [ssm, subscribeToSessionTagSnapshotUpdates]
  );
  const getSnapshot = useMemo(
    () => createSessionTagSnapshotsGetter(ssm, cacheRef),
    [ssm]
  );

  return useSyncExternalStore(subscribe, getSnapshot);
}

export function useSessionTags(
  ssm: MultiSessionStateManager | null,
  sessionId: string | null,
  subscribeToSessionTagSnapshotUpdates?: SubscribeToSessionTagSnapshotUpdates
): SessionTag[] | null {
  const snapshots = useSessionTagSnapshots(
    ssm,
    subscribeToSessionTagSnapshotUpdates
  );
  return (
    snapshots.find((snapshot) => snapshot.sessionId === sessionId)?.tags ?? null
  );
}

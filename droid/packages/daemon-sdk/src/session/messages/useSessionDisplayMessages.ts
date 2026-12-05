import { useMemo, useRef, useSyncExternalStore } from 'react';

import { SessionDisplayUpdateMode } from '../enums';
import {
  MessageThreadUpdateGranularity,
  SessionStateEvent,
} from '../state/enums';

import type { MultiSessionStateManager } from '../state/MultiSessionStateManager';
import type { SessionStore } from '../state/SessionStore';
import type { SessionDisplayMessagesUpdateMode } from '../types';
import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';
import type { MutableRefObject } from 'react';

const EMPTY_MESSAGES: FactoryDroidMessage[] = [];

function wakesOnStreamingDeltas(
  updateMode: SessionDisplayMessagesUpdateMode
): boolean {
  return updateMode === SessionDisplayUpdateMode.StoreStreaming;
}

/**
 * Whether a MessageThreadUpdated emission of the given granularity should
 * wake a subscriber in `updateMode`. Only Ink's transcript re-derives on text
 * chunks; the web transcript and store consumers wake on coarse notifications,
 * and a web row streams its own text (`StreamingMessageSourceContext`).
 */
export function shouldWakeForMessageThreadUpdate(
  updateMode: SessionDisplayMessagesUpdateMode,
  granularity: MessageThreadUpdateGranularity
): boolean {
  return (
    wakesOnStreamingDeltas(updateMode) ||
    granularity === MessageThreadUpdateGranularity.Coarse
  );
}

interface DisplayMessagesSnapshotKey {
  snapshotVersion: number;
  streamingVersion: number;
}

/**
 * Store versions that invalidate the cached snapshot for `updateMode`.
 * `message-content` keys on the messages version, so unrelated store mutations
 * keep the snapshot identity stable. `store` and `store-streaming` are Ink's
 * modes: Ink merges hook executions, tool progress, and the progressive render
 * limit into its transcript snapshot, so they key on the store version, which
 * every mutation bumps. `store-streaming` also keys on the streaming version.
 */
export function getDisplayMessagesSnapshotKey(
  store: Pick<
    SessionStore,
    'getVersion' | 'getMessagesVersion' | 'getStreamingVersion'
  >,
  updateMode: SessionDisplayMessagesUpdateMode
): DisplayMessagesSnapshotKey {
  return {
    snapshotVersion:
      updateMode === SessionDisplayUpdateMode.Store ||
      updateMode === SessionDisplayUpdateMode.StoreStreaming
        ? store.getVersion()
        : store.getMessagesVersion(),
    streamingVersion: wakesOnStreamingDeltas(updateMode)
      ? store.getStreamingVersion()
      : -1,
  };
}

interface DisplayMessagesCache {
  ssm: MultiSessionStateManager | null;
  sessionId: string | null;
  updateMode: SessionDisplayMessagesUpdateMode;
  snapshotVersion: number;
  streamingVersion: number;
  messages: FactoryDroidMessage[];
}

interface UseSessionDisplayMessagesParams {
  ssm: MultiSessionStateManager | null;
  sessionId: string | null;
  updateMode: SessionDisplayMessagesUpdateMode;
  /**
   * Minimum interval between chunk-level (Streaming granularity) wakes.
   * Coarse wakes always pass through immediately. Undefined or 0 disables
   * the throttle.
   */
  streamingThrottleMs?: number;
}

interface ThrottledStreamingNotifier {
  /** Wake now or at the end of the current interval (trailing edge). */
  notifyStreaming: () => void;
  /** Wake now and drop any pending trailing wake it would supersede. */
  notifyImmediate: () => void;
  dispose: () => void;
}

/**
 * Bounds chunk-level wakes to one per `throttleMs`. The first wake in a quiet
 * period fires immediately; later wakes inside the window collapse into a
 * single trailing wake at the window's end so the last chunk is never lost.
 */
export function createThrottledStreamingNotifier(
  throttleMs: number,
  onStoreChange: () => void
): ThrottledStreamingNotifier {
  let lastFlushAt = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const flush = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    lastFlushAt = Date.now();
    onStoreChange();
  };

  return {
    notifyStreaming: () => {
      if (throttleMs <= 0) {
        flush();
        return;
      }
      if (timer !== null) return;
      const elapsed = Date.now() - lastFlushAt;
      if (elapsed >= throttleMs) {
        flush();
        return;
      }
      timer = setTimeout(flush, throttleMs - elapsed);
    },
    notifyImmediate: flush,
    dispose: () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

function createSubscribe(
  ssm: MultiSessionStateManager | null,
  sessionId: string | null,
  updateMode: SessionDisplayMessagesUpdateMode,
  streamingThrottleMs: number
) {
  return (onStoreChange: () => void): (() => void) => {
    if (!ssm || !sessionId) return () => {};

    const notifier = createThrottledStreamingNotifier(
      streamingThrottleMs,
      onStoreChange
    );
    const unsubscribe = ssm.subscribeToSessionEvents(
      [
        SessionStateEvent.SessionRegistered,
        SessionStateEvent.MessageThreadUpdated,
      ],
      (_event, payload) => {
        if (payload.sessionId !== sessionId) return;
        if (!('granularity' in payload)) {
          notifier.notifyImmediate();
          return;
        }
        if (
          !shouldWakeForMessageThreadUpdate(updateMode, payload.granularity)
        ) {
          return;
        }
        if (payload.granularity === MessageThreadUpdateGranularity.Streaming) {
          notifier.notifyStreaming();
        } else {
          notifier.notifyImmediate();
        }
      }
    );
    return () => {
      notifier.dispose();
      unsubscribe();
    };
  };
}

function createGetSnapshot(
  ssm: MultiSessionStateManager | null,
  sessionId: string | null,
  cacheRef: MutableRefObject<DisplayMessagesCache>,
  updateMode: SessionDisplayMessagesUpdateMode
) {
  return (): FactoryDroidMessage[] => {
    if (!ssm || !sessionId) return EMPTY_MESSAGES;

    const manager = ssm.getSessionManager(sessionId);
    if (!manager) return EMPTY_MESSAGES;

    const { snapshotVersion, streamingVersion } = getDisplayMessagesSnapshotKey(
      manager.getStore(),
      updateMode
    );
    const cache = cacheRef.current;
    if (
      cache.ssm === ssm &&
      cache.sessionId === sessionId &&
      cache.updateMode === updateMode &&
      cache.snapshotVersion === snapshotVersion &&
      cache.streamingVersion === streamingVersion
    ) {
      return cache.messages;
    }

    const messages = ssm.getDisplayMessages(sessionId);
    cacheRef.current = {
      ssm,
      sessionId,
      updateMode,
      snapshotVersion,
      streamingVersion,
      messages,
    };
    return messages;
  };
}

/**
 * Hook that exposes the active session's `FactoryDroidMessage[]` (the raw
 * protocol messages from `getDisplayMessages()`). Suitable for consumers
 * (e.g. the web/desktop chat surface) that perform their own
 * message-derivation pipeline.
 *
 * For the already-derived `HistoryMessage[]` shape used by the CLI, see
 * `useSessionMessages`.
 */
export function useSessionDisplayMessages({
  ssm,
  sessionId,
  updateMode,
  streamingThrottleMs = 0,
}: UseSessionDisplayMessagesParams): FactoryDroidMessage[] {
  const cacheRef = useRef<DisplayMessagesCache>({
    ssm: null,
    sessionId: null,
    updateMode: SessionDisplayUpdateMode.Store,
    snapshotVersion: -1,
    streamingVersion: -1,
    messages: EMPTY_MESSAGES,
  });

  const subscribe = useMemo(
    () => createSubscribe(ssm, sessionId, updateMode, streamingThrottleMs),
    [ssm, sessionId, streamingThrottleMs, updateMode]
  );
  const getSnapshot = useMemo(
    () => createGetSnapshot(ssm, sessionId, cacheRef, updateMode),
    [ssm, sessionId, updateMode]
  );

  return useSyncExternalStore(subscribe, getSnapshot);
}

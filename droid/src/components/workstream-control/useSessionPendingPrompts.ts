import { useRef, useSyncExternalStore } from 'react';

import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import {
  getPendingDroidPrompts,
  isDroidPromptPending,
  sameItems,
} from '@/services/droids-view/droidState';
import type { PendingDroidPrompt } from '@/services/droids-view/types';

const NO_PROMPTS: readonly PendingDroidPrompt[] = [];

/**
 * The prompts the sessions wait on, queued question sets included, session
 * by session, each once: a subagent's permission also lists its parent's
 * session.
 */
function readPendingPrompts(
  sessionIds: readonly string[]
): PendingDroidPrompt[] {
  const ssm = getTuiDaemonAdapter().getSessionStateManager();
  const seen = new Set<string>();
  return sessionIds.flatMap((sessionId) =>
    getPendingDroidPrompts(ssm, sessionId).filter(({ request }) => {
      if (seen.has(request.requestId)) return false;
      seen.add(request.requestId);
      return true;
    })
  );
}

/**
 * Keeps the previous list, and each prompt that stays, while the daemon
 * holds the same requests, so a store change elsewhere doesn't redraw the
 * card.
 */
function reconcilePrompts(
  previous: readonly PendingDroidPrompt[],
  next: readonly PendingDroidPrompt[]
): readonly PendingDroidPrompt[] {
  if (next.length === 0) return NO_PROMPTS;
  if (sameItems(previous, next, (a, b) => a.request === b.request)) {
    return previous;
  }
  return next.map(
    (prompt) =>
      previous.find(({ request }) => request === prompt.request) ?? prompt
  );
}

function createPendingPromptStore(
  sessionIds: readonly string[],
  onGone: (isGone: (requestId: string) => boolean) => void
) {
  let prompts = NO_PROMPTS;
  // React reads the snapshot on every render; the stores are read only
  // after one changed.
  let stale = true;
  return {
    getSnapshot: () => {
      if (stale) {
        stale = false;
        prompts = reconcilePrompts(prompts, readPendingPrompts(sessionIds));
      }
      return prompts;
    },
    // A relayed permission changes its subagent's store, not the agent's,
    // so any change is read again; the list stays the same when it didn't
    // touch these sessions.
    // The daemon can also drop a prompt without resolving it, as a
    // reconnect's reconcile does, so each change is checked against it.
    subscribe: (onChange: () => void) => {
      // A change between the first read and subscribing sends no event.
      stale = true;
      const ssm = getTuiDaemonAdapter().getSessionStateManager();
      const changed = () => {
        stale = true;
        onChange();
        onGone((requestId) => !isDroidPromptPending(ssm, requestId));
      };
      const resolved = (resolvedId: string) => {
        onGone((requestId) => requestId === resolvedId);
      };
      return ssm.subscribeToPromptEvents({
        onPermissionStoreChanged: changed,
        onAskUserStoreChanged: changed,
        onPickOptionsStoreChanged: changed,
        onPermissionResolved: resolved,
        onAskUserResolved: resolved,
        onPickOptionsResolved: resolved,
      });
    },
  };
}

/**
 * The prompts the sessions wait on, in the order the user answers them, as
 * the session state manager holds them. `onGone` hears, with each change,
 * which prompts the daemon no longer holds, these sessions' and any other's.
 */
export function useSessionPendingPrompts(
  sessionIds: readonly string[],
  onGone: (isGone: (requestId: string) => boolean) => void
): readonly PendingDroidPrompt[] {
  const onGoneRef = useRef(onGone);
  onGoneRef.current = onGone;
  const key = sessionIds.join('\n');
  const storeRef = useRef<{
    key: string;
    store: ReturnType<typeof createPendingPromptStore>;
  }>(undefined);
  if (storeRef.current?.key !== key) {
    storeRef.current = {
      key,
      store: createPendingPromptStore(sessionIds, (isGone) =>
        onGoneRef.current(isGone)
      ),
    };
  }
  const { store } = storeRef.current;
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

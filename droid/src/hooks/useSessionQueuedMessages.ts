import { useMemo, useRef, useSyncExternalStore } from 'react';

import { SessionStateEvent } from '@factory/daemon-sdk/session';
import { MessageContentBlockType } from '@factory/droid-sdk-core/protocol/sessionV2';

import type { QueuedUserMessage } from '@/hooks/types';
import { createSessionStoreSubscribe } from '@/hooks/utils/sessionStoreSubscribe';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';

import type { MutableRefObject } from 'react';

const EMPTY_QUEUED: QueuedUserMessage[] = [];

function createGetSnapshot(
  sessionId: string | null,
  cacheRef: MutableRefObject<{
    lastVersion: number;
    lastOutput: QueuedUserMessage[];
  }>
) {
  return (): QueuedUserMessage[] => {
    if (!sessionId) return EMPTY_QUEUED;
    const adapter = getTuiDaemonAdapter();
    const ssm = adapter.getSessionStateManager();
    const mgr = ssm.getSessionManager(sessionId);
    if (!mgr) return EMPTY_QUEUED;

    const version = mgr.getStore().getVersion();
    const cache = cacheRef.current;
    if (cache.lastVersion === version) {
      return cache.lastOutput;
    }

    const ssmQueued = mgr.getQueuedMessages();
    if (ssmQueued.length === 0) {
      cache.lastVersion = version;
      cache.lastOutput = EMPTY_QUEUED;
      return EMPTY_QUEUED;
    }

    const result: QueuedUserMessage[] = ssmQueued.map((q) => {
      const textParts: string[] = [];
      let imageCount = 0;
      let fileCount = 0;

      for (const block of q.content) {
        if (block.type === MessageContentBlockType.Text && 'text' in block) {
          textParts.push(block.text);
          continue;
        }

        if (block.type === MessageContentBlockType.Image) {
          imageCount += 1;
          continue;
        }

        if (block.type === MessageContentBlockType.Document) {
          fileCount += 1;
        }
      }

      return {
        id: q.requestId,
        text: textParts.join('\n'),
        ...(imageCount > 0 ? { imageCount } : {}),
        ...(fileCount > 0 ? { fileCount } : {}),
        createdAt: q.createdAt,
        kind: q.kind,
      };
    });

    cache.lastVersion = version;
    cache.lastOutput = result;
    return result;
  };
}

/**
 * Read queued messages from the SSM for a given session.
 * Returns QueuedUserMessage[] compatible with PendingMessagesList.
 */
export function useSessionQueuedMessages(
  sessionId: string | null
): QueuedUserMessage[] {
  const cacheRef = useRef<{
    lastVersion: number;
    lastOutput: QueuedUserMessage[];
  }>({ lastVersion: -1, lastOutput: EMPTY_QUEUED });

  const prevSessionIdRef = useRef<string | null>(null);
  if (prevSessionIdRef.current !== sessionId) {
    prevSessionIdRef.current = sessionId;
    cacheRef.current = { lastVersion: -1, lastOutput: EMPTY_QUEUED };
  }

  const subscribe = useMemo(
    () =>
      createSessionStoreSubscribe(sessionId, [
        SessionStateEvent.SessionRegistered,
        SessionStateEvent.LoadStateChanged,
        SessionStateEvent.QueuedMessagesUpdated,
      ]),
    [sessionId]
  );
  const getSnapshot = useMemo(
    () => createGetSnapshot(sessionId, cacheRef),
    [sessionId]
  );

  return useSyncExternalStore(subscribe, getSnapshot);
}

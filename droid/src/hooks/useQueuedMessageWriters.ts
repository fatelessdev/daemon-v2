import {
  useCallback,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';

import {
  QueuedUserMessageKind,
  type QueuedUserMessageState,
} from '@factory/daemon-sdk';

import type { RestorablePrompt } from '@/hooks/types';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import type { ChatSubmitOptions, ImageAttachment } from '@/types/types';
import {
  buildQueuedPromptContent,
  extractQueuedPromptContent,
  isQueuedPromptContentEmpty,
} from '@/utils/queuedPromptContent';
import { generateUUID } from '@/utils/uuid';

interface UseQueuedMessageWritersParams {
  effectiveSessionId: string | null;
  manualCompactionQueueSessionIdRef: MutableRefObject<string | null>;
  restorePromptIntoChatDraft: (prompt: RestorablePrompt) => void;
  setQueuedReviewActive: Dispatch<SetStateAction<boolean>>;
}

export function useQueuedMessageWriters({
  effectiveSessionId,
  manualCompactionQueueSessionIdRef,
  restorePromptIntoChatDraft,
  setQueuedReviewActive,
}: UseQueuedMessageWritersParams) {
  const getOrCreateSessionQueueManager = useCallback((sessionId: string) => {
    const adapter = getTuiDaemonAdapter();
    const ssm = adapter.getSessionStateManager();
    if (!ssm.getSessionManager(sessionId)) {
      ssm.markSessionLoading(sessionId, 'local');
      ssm.initializeSession(sessionId, []);
    }

    return ssm.getSessionManager(sessionId);
  }, []);

  const queueLocalPrompt = useCallback(
    (
      kind: QueuedUserMessageKind,
      text: string,
      images?: ImageAttachment[],
      files?: ChatSubmitOptions['files'],
      sessionIdOverride?: string | null
    ) => {
      const sessionId = sessionIdOverride ?? effectiveSessionId;
      if (!sessionId) {
        return;
      }

      getOrCreateSessionQueueManager(sessionId)?.queueUserMessage(
        generateUUID(),
        buildQueuedPromptContent({ text, images, files }),
        kind
      );
    },
    [effectiveSessionId, getOrCreateSessionQueueManager]
  );

  const queueLocalDeferredMessage = useCallback(
    (
      text: string,
      images?: ImageAttachment[],
      files?: ChatSubmitOptions['files']
    ) => {
      queueLocalPrompt(
        QueuedUserMessageKind.LocalDeferredAfterEsc,
        text,
        images,
        files
      );
    },
    [queueLocalPrompt]
  );

  const queueLocalPausedMessage = useCallback(
    (
      text: string,
      images?: ImageAttachment[],
      files?: ChatSubmitOptions['files']
    ) => {
      queueLocalPrompt(
        QueuedUserMessageKind.LocalPausedAfterEsc,
        text,
        images,
        files
      );
    },
    [queueLocalPrompt]
  );

  const restoreLocalPausedQueuedHead = useCallback(
    (sessionId: string): boolean => {
      const manager = getOrCreateSessionQueueManager(sessionId);
      const queuedMessage = manager
        ?.getQueuedMessages()
        .find(
          (message) =>
            message.kind === QueuedUserMessageKind.LocalPausedAfterEsc
        );
      if (!manager || !queuedMessage) {
        return false;
      }

      const { text, images, files } = extractQueuedPromptContent(
        queuedMessage.content
      );
      if ((files?.length ?? 0) > 0) {
        setQueuedReviewActive(true);
        return false;
      }

      manager.clearQueuedMessage(queuedMessage.requestId);
      if (isQueuedPromptContentEmpty({ text, images, files })) {
        return false;
      }

      restorePromptIntoChatDraft({ text, images });
      setQueuedReviewActive(false);
      return true;
    },
    [getOrCreateSessionQueueManager, restorePromptIntoChatDraft]
  );

  const queueManualCompactionMessage = useCallback(
    (
      text: string,
      images?: ImageAttachment[],
      files?: ChatSubmitOptions['files']
    ) => {
      queueLocalPrompt(
        QueuedUserMessageKind.LocalDeferredDuringManualCompaction,
        text,
        images,
        files,
        manualCompactionQueueSessionIdRef.current
      );
    },
    [queueLocalPrompt]
  );

  const takeManualCompactionQueuedMessages = useCallback(
    (sessionId: string): QueuedUserMessageState[] => {
      const manager = getOrCreateSessionQueueManager(sessionId);
      return (
        manager?.dequeueQueuedMessages(
          QueuedUserMessageKind.LocalDeferredDuringManualCompaction
        ) ?? []
      );
    },
    [getOrCreateSessionQueueManager]
  );

  return {
    getOrCreateSessionQueueManager,
    queueLocalPrompt,
    queueLocalDeferredMessage,
    queueLocalPausedMessage,
    restoreLocalPausedQueuedHead,
    queueManualCompactionMessage,
    takeManualCompactionQueuedMessages,
  };
}

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';

import {
  QueuedUserMessageDisplayGroup,
  getQueuedUserMessageDisplayGroup,
  getQueuedUserMessageReviewPriority,
  isDaemonQueuedMessageKind,
  isReviewableQueuedMessageKind,
  type QueuedUserMessageKind,
} from '@factory/daemon-sdk';
import {
  QueuePlacement,
  ResolveQueuedUserMessageAction,
} from '@factory/droid-sdk-core/protocol/droid';
import { logWarn } from '@factory/logging';

import type { KeypressContextValue } from '@/contexts/types';
import { MessageSubmissionOutcome } from '@/hooks/enums';
import type {
  ComposerPort,
  NoticePort,
  QueuePort,
  QueuedUserMessage,
} from '@/hooks/types';
import { NamedKey } from '@/keyboard/enums';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';
import { isKey } from '@/keyboard/keyEventMatcher';
import type { KeyEvent } from '@/keyboard/types';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { extractQueuedPromptContent } from '@/utils/queuedPromptContent';

/** The review's open state and what blocks it, which the caller owns. */
interface QueuedReviewUiState {
  /** Owned by the caller, whose draft and drain open and close it too. */
  active: boolean;
  setActive: Dispatch<SetStateAction<boolean>>;
  /** Another surface or prompt has the keys: the review closes and stays shut. */
  inputBlocked: boolean;
  /** Ctrl+X leaves the queue alone, as while a menu over the composer shows. */
  clearBlocked: boolean;
}

interface UseQueuedMessageReviewParams {
  queue: QueuePort;
  /** Where a pulled message goes. */
  restoreDraft: ComposerPort['restoreDraft'];
  notices: NoticePort;
  ui: QueuedReviewUiState;
  keypressProvider: KeypressContextValue | null;
}

/**
 * A session's queued messages as the composer above them reviews them:
 * Ctrl+R opens the review, ↑↓ pick a message, Enter sends it now, Ctrl+D
 * deletes it and Esc or Ctrl+R closes it; Ctrl+G pulls the top one into the
 * draft and Ctrl+X clears the queue.
 */
export function useQueuedMessageReview({
  queue,
  restoreDraft,
  notices: { notify },
  ui: { active, setActive, inputBlocked, clearBlocked },
  keypressProvider,
}: UseQueuedMessageReviewParams) {
  const { sessionId, messages, getManager, runNow } = queue;
  const [selectedQueuedMessageIndex, setSelectedQueuedMessageIndex] =
    useState(0);
  const queuedReviewResolvingRef = useRef(false);

  const { reviewableQueuedMessages, pullableQueuedMessages } = useMemo(() => {
    const reviewPriorityBuckets: [QueuedUserMessage[], QueuedUserMessage[]] = [
      [],
      [],
    ];
    const nextPullableQueuedMessages: QueuedUserMessage[] = [];

    for (const item of messages) {
      if (!isReviewableQueuedMessageKind(item.kind)) {
        continue;
      }

      const priority = getQueuedUserMessageReviewPriority(item.kind) ?? 0;
      reviewPriorityBuckets[priority <= 0 ? 0 : 1].push(item);

      if (
        getQueuedUserMessageDisplayGroup(item.kind) ===
        QueuedUserMessageDisplayGroup.Queued
      ) {
        nextPullableQueuedMessages.push(item);
      }
    }

    return {
      reviewableQueuedMessages: reviewPriorityBuckets.flat(),
      pullableQueuedMessages: nextPullableQueuedMessages,
    };
  }, [messages]);
  useEffect(() => {
    if (reviewableQueuedMessages.length === 0) {
      setActive(false);
      setSelectedQueuedMessageIndex(0);
      return;
    }
    setSelectedQueuedMessageIndex((current) =>
      Math.min(current, reviewableQueuedMessages.length - 1)
    );
  }, [reviewableQueuedMessages.length]);

  const queuedReviewModeActive = active && reviewableQueuedMessages.length > 0;
  const queuedReviewInputActive = queuedReviewModeActive && !inputBlocked;
  useEffect(() => {
    if (active && !queuedReviewInputActive) {
      setActive(false);
    }
  }, [active, queuedReviewInputActive]);
  const selectedQueuedReviewIndex =
    reviewableQueuedMessages.length === 0
      ? 0
      : Math.min(
          selectedQueuedMessageIndex,
          reviewableQueuedMessages.length - 1
        );
  const selectedQueuedReviewMessage =
    reviewableQueuedMessages[selectedQueuedReviewIndex] ?? null;

  const handleOpenQueuedMessageReview = useCallback(() => {
    if (reviewableQueuedMessages.length === 0) {
      return;
    }
    setSelectedQueuedMessageIndex(0);
    setActive(true);
  }, [reviewableQueuedMessages.length]);

  const handlePullTopQueuedMessageIntoInput = useCallback(async () => {
    if (
      !sessionId ||
      pullableQueuedMessages.length === 0 ||
      queuedReviewResolvingRef.current
    ) {
      return;
    }

    const item = pullableQueuedMessages[0];
    if (!item) {
      return;
    }

    const manager = getManager(sessionId);
    const queuedMessage = manager?.getQueuedMessage(item.id);
    if (!manager || !queuedMessage) {
      return;
    }

    const { text, images, files } = extractQueuedPromptContent(
      queuedMessage.content
    );
    if ((files?.length ?? 0) > 0) {
      const reviewIndex = reviewableQueuedMessages.findIndex(
        (queuedItem) => queuedItem.id === item.id
      );
      setSelectedQueuedMessageIndex(Math.max(0, reviewIndex));
      setActive(true);
      return;
    }

    queuedReviewResolvingRef.current = true;
    // In the draft before the queue lets go of it, so a composer gone by the
    // time the daemon answers can't lose it; a failed delete takes it back.
    const withdraw = restoreDraft({ text, images });
    try {
      if (!isDaemonQueuedMessageKind(item.kind)) {
        manager.clearQueuedMessage(item.id);
      } else {
        await getTuiDaemonAdapter().resolveQueuedUserMessage({
          sessionId,
          requestId: item.id,
          action: ResolveQueuedUserMessageAction.Delete,
        });
      }
    } catch (error) {
      withdraw();
      logWarn(
        '[QueuedMessageReview] Failed to pull queued message into input',
        {
          cause: error,
        }
      );
      notify('Failed to pull queued message.');
      return;
    } finally {
      queuedReviewResolvingRef.current = false;
    }

    setActive(false);
  }, [
    sessionId,
    pullableQueuedMessages,
    getManager,
    reviewableQueuedMessages,
    restoreDraft,
    notify,
  ]);

  const handleResolveQueuedMessage = useCallback(
    async (
      item: (typeof reviewableQueuedMessages)[number],
      action: ResolveQueuedUserMessageAction,
      queuePlacement: QueuePlacement = QueuePlacement.EndOfTurn
    ): Promise<boolean> => {
      if (!sessionId) {
        return false;
      }

      try {
        if (!isDaemonQueuedMessageKind(item.kind)) {
          const manager = getManager(sessionId);
          const queuedMessage = manager?.getQueuedMessage(item.id);
          if (!manager || !queuedMessage) {
            return true;
          }

          const { text, images, files } = extractQueuedPromptContent(
            queuedMessage.content
          );

          manager.clearQueuedMessage(item.id);
          if (action === ResolveQueuedUserMessageAction.Delete) {
            return true;
          }

          const outcome = await runNow(text, images, {
            files,
            queuePlacement,
          });
          if (outcome !== MessageSubmissionOutcome.Accepted) {
            manager.restoreQueuedMessageToFront(queuedMessage);
            return false;
          }

          setActive(false);
          return true;
        }

        if (action === ResolveQueuedUserMessageAction.UpdateQueue) {
          await getTuiDaemonAdapter().resolveQueuedUserMessage({
            sessionId,
            requestId: item.id,
            action,
            queuePlacement,
          });
        } else {
          await getTuiDaemonAdapter().resolveQueuedUserMessage({
            sessionId,
            requestId: item.id,
            action,
          });
        }
        if (
          action === ResolveQueuedUserMessageAction.UpdateQueue &&
          queuePlacement === QueuePlacement.EndOfTurn
        ) {
          setActive(false);
        }
        return true;
      } catch (error) {
        logWarn('[QueuedMessageReview] Failed to resolve queued message', {
          cause: error,
        });
        notify('Failed to update queued message.');
        return false;
      }
    },
    [sessionId, notify, getManager, runNow]
  );

  const handleSendNowSelectedQueuedMessage = useCallback(() => {
    if (!selectedQueuedReviewMessage || queuedReviewResolvingRef.current) {
      return;
    }

    queuedReviewResolvingRef.current = true;
    void handleResolveQueuedMessage(
      selectedQueuedReviewMessage,
      ResolveQueuedUserMessageAction.UpdateQueue,
      QueuePlacement.EndOfTurn
    ).finally(() => {
      queuedReviewResolvingRef.current = false;
    });
  }, [handleResolveQueuedMessage, selectedQueuedReviewMessage]);

  const handleDeleteSelectedQueuedMessage = useCallback(() => {
    if (!selectedQueuedReviewMessage || queuedReviewResolvingRef.current) {
      return;
    }

    queuedReviewResolvingRef.current = true;
    void handleResolveQueuedMessage(
      selectedQueuedReviewMessage,
      ResolveQueuedUserMessageAction.Delete
    )
      .then((success) => {
        if (!success) {
          return;
        }
        if (reviewableQueuedMessages.length <= 1) {
          setActive(false);
          setSelectedQueuedMessageIndex(0);
          return;
        }
        setSelectedQueuedMessageIndex((current) =>
          Math.min(current, reviewableQueuedMessages.length - 2)
        );
      })
      .finally(() => {
        queuedReviewResolvingRef.current = false;
      });
  }, [
    handleResolveQueuedMessage,
    reviewableQueuedMessages.length,
    selectedQueuedReviewMessage,
  ]);

  const handleClearQueuedMessages = useCallback(async () => {
    if (
      !sessionId ||
      reviewableQueuedMessages.length === 0 ||
      queuedReviewResolvingRef.current
    ) {
      return;
    }

    queuedReviewResolvingRef.current = true;
    const manager = getManager(sessionId);
    try {
      const localKindsToClear = new Set<QueuedUserMessageKind>();
      const daemonDeletePromises: Promise<void>[] = [];
      for (const item of reviewableQueuedMessages) {
        if (!isDaemonQueuedMessageKind(item.kind)) {
          localKindsToClear.add(item.kind);
          continue;
        }

        daemonDeletePromises.push(
          getTuiDaemonAdapter().resolveQueuedUserMessage({
            sessionId,
            requestId: item.id,
            action: ResolveQueuedUserMessageAction.Delete,
          })
        );
      }

      if (localKindsToClear.size > 0) {
        manager?.clearQueuedMessages(Array.from(localKindsToClear));
      }

      const results = await Promise.allSettled(daemonDeletePromises);
      const rejection = results.find(
        (result): result is PromiseRejectedResult =>
          result.status === 'rejected'
      );
      if (rejection) {
        throw rejection.reason instanceof Error
          ? rejection.reason
          : new Error(String(rejection.reason));
      }

      setActive(false);
      setSelectedQueuedMessageIndex(0);
    } catch (error) {
      logWarn('[QueuedMessageReview] Failed to clear queued messages', {
        cause: error,
      });
      notify('Failed to clear queued messages.');
    } finally {
      queuedReviewResolvingRef.current = false;
    }
  }, [sessionId, reviewableQueuedMessages, getManager, notify]);

  useEffect(() => {
    if (!keypressProvider) return;

    const handler = (event: KeyEvent) => {
      if (!queuedReviewInputActive) {
        return;
      }

      if (
        matchKeyboardChord(event, 'ctrl-r') ||
        matchKeyboardChord(event, 'escape')
      ) {
        setActive(false);
        return;
      }

      if (isKey(event, NamedKey.UpArrow)) {
        setSelectedQueuedMessageIndex((current) => Math.max(0, current - 1));
        return;
      }

      if (isKey(event, NamedKey.DownArrow)) {
        setSelectedQueuedMessageIndex((current) =>
          Math.min(reviewableQueuedMessages.length - 1, current + 1)
        );
        return;
      }

      if (matchKeyboardChord(event, 'ctrl-d')) {
        handleDeleteSelectedQueuedMessage();
        return;
      }

      if (isKey(event, NamedKey.Return)) {
        handleSendNowSelectedQueuedMessage();
      }
    };

    keypressProvider.subscribe(handler);
    return () => {
      keypressProvider?.unsubscribe(handler);
    };
  }, [
    handleDeleteSelectedQueuedMessage,
    handleSendNowSelectedQueuedMessage,
    keypressProvider,
    queuedReviewInputActive,
    reviewableQueuedMessages.length,
  ]);

  useEffect(() => {
    if (!keypressProvider) return;

    const handler = (event: KeyEvent) => {
      if (
        !matchKeyboardChord(event, 'ctrl-x') ||
        reviewableQueuedMessages.length === 0 ||
        clearBlocked
      ) {
        return;
      }

      void handleClearQueuedMessages();
    };

    keypressProvider.subscribe(handler);
    return () => {
      keypressProvider?.unsubscribe(handler);
    };
  }, [
    clearBlocked,
    handleClearQueuedMessages,
    keypressProvider,
    reviewableQueuedMessages.length,
  ]);

  return {
    reviewableQueuedMessages,
    queuedReviewModeActive,
    selectedQueuedReviewMessage,
    handleOpenQueuedMessageReview,
    handlePullTopQueuedMessageIntoInput,
  };
}

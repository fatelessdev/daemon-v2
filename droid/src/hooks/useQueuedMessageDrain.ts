import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';

import {
  QueuedUserMessageKind,
  type MultiSessionStateManager,
  type QueuedUserMessageState,
} from '@factory/daemon-sdk';
import { QueuePlacement } from '@factory/droid-sdk-core/protocol/droid';
import { logWarn } from '@factory/logging';

import { AgentStatusState, MessageSubmissionOutcome } from '@/hooks/enums';
import type {
  ComposerStore,
  HistoryMessage,
  QueuedUserMessage,
} from '@/hooks/types';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import type { ChatSubmitOptions, ImageAttachment } from '@/types/types';
import { hasChatDraftAttachments } from '@/utils/chatDraftAttachments';
import {
  shouldAutoDrainLocalPausedMessage,
  shouldReleaseAutoDrainHold,
} from '@/utils/localPausedQueueRestore';
import {
  extractQueuedPromptContent,
  isQueuedPromptContentEmpty,
} from '@/utils/queuedPromptContent';

import type { SessionStateManager } from '@factory/daemon-sdk/session';

const LOCAL_DEFERRED_QUEUE_DRAIN_DELAY_MS = 100;

/**
 * Park a failed deferred prompt, and the deferred prompts behind it, as paused
 * entries so the user decides when to resend them. The drain effect re-runs on
 * most renders, so a rejected prompt (a remote machine that is offline) would
 * otherwise post the same notice again and again, and a cancelled send would
 * come back on its own.
 */
function pauseLocalDeferredMessages(
  manager: SessionStateManager,
  failedHead: QueuedUserMessageState
): void {
  const deferred = manager
    .getQueuedMessages()
    .filter(
      (message) => message.kind === QueuedUserMessageKind.LocalDeferredAfterEsc
    );
  manager.restoreQueuedMessagesToFront(
    [failedHead, ...deferred].map((message) => ({
      ...message,
      kind: QueuedUserMessageKind.LocalPausedAfterEsc,
    }))
  );
}

interface UseQueuedMessageDrainParams {
  sessionMessageCountRef: MutableRefObject<number>;
  composerStore: ComposerStore;
  getOrCreateSessionQueueManager: (
    sessionId: string
  ) => ReturnType<MultiSessionStateManager['getSessionManager']>;
  processAndRun: (
    text: string,
    images?: ImageAttachment[],
    options?: ChatSubmitOptions
  ) => Promise<MessageSubmissionOutcome>;
  setQueuedReviewActive: Dispatch<SetStateAction<boolean>>;
  effectiveSessionId: string | null;
  sessionStatus: AgentStatusState;
  isCancelling: boolean;
  ssmQueuedMessages: QueuedUserMessage[];
  sessionMessages: HistoryMessage[];
  queuedReviewActive: boolean;
}

export function useQueuedMessageDrain({
  sessionMessageCountRef,
  composerStore,
  getOrCreateSessionQueueManager,
  processAndRun,
  setQueuedReviewActive,
  effectiveSessionId,
  sessionStatus,
  isCancelling,
  ssmQueuedMessages,
  sessionMessages,
  queuedReviewActive,
}: UseQueuedMessageDrainParams) {
  const localPausedAutoDrainArmedRef = useRef(false);
  const localPausedAutoDrainInFlightRef = useRef(false);
  const localPausedAutoDrainAwaitingTurnRef = useRef(false);
  // Message count captured when a drain dispatches a message turn. The awaiting
  // hold releases once the session is idle AND this count has advanced (the turn
  // produced its message(s)) — robust to a batched Idle->Working->Idle turn that
  // never commits a distinct Working render. null when no drain turn is pending.
  const drainedTurnBaselineMessageCountRef = useRef<number | null>(null);

  const {
    hasLocalDeferred: hasLocalDeferredQueuedMessages,
    hasLocalPausedAfterEsc: hasLocalPausedAfterEscQueuedMessages,
  } = useMemo(() => {
    let hasLocalDeferred = false;
    let hasLocalPausedAfterEsc = false;
    for (const item of ssmQueuedMessages) {
      if (item.kind === QueuedUserMessageKind.LocalDeferredAfterEsc) {
        hasLocalDeferred = true;
      }
      if (item.kind === QueuedUserMessageKind.LocalPausedAfterEsc) {
        hasLocalPausedAfterEsc = true;
      }
    }
    return { hasLocalDeferred, hasLocalPausedAfterEsc };
  }, [ssmQueuedMessages]);
  const shouldBlockForLocalPausedAfterEscQueuedMessages =
    hasLocalPausedAfterEscQueuedMessages;

  useEffect(() => {
    if (localPausedAutoDrainAwaitingTurnRef.current) {
      const baselineMessageCount = drainedTurnBaselineMessageCountRef.current;
      if (
        shouldReleaseAutoDrainHold({
          isSessionIdle: sessionStatus === AgentStatusState.Idle,
          drainedTurnCompleted:
            baselineMessageCount !== null &&
            sessionMessages.length > baselineMessageCount,
          isCancelling,
        })
      ) {
        localPausedAutoDrainAwaitingTurnRef.current = false;
        drainedTurnBaselineMessageCountRef.current = null;
      }
    }

    if (
      !hasLocalPausedAfterEscQueuedMessages &&
      !localPausedAutoDrainAwaitingTurnRef.current
    ) {
      localPausedAutoDrainArmedRef.current = false;
    }
  }, [
    hasLocalDeferredQueuedMessages,
    hasLocalPausedAfterEscQueuedMessages,
    isCancelling,
    sessionStatus,
    // Re-evaluate on message arrival so a batched Idle->Working->Idle turn (no
    // distinct Working render) still releases the hold when its message lands.
    // Keyed off `.length`, not the array, so streaming content frames (same
    // length, new ref) don't needlessly re-run this hold-release check.
    sessionMessages.length,
  ]);

  const isDrainingLocalDeferredQueueRef = useRef(false);

  const drainNextLocalPausedMessage = useCallback(() => {
    if (
      !effectiveSessionId ||
      localPausedAutoDrainInFlightRef.current ||
      localPausedAutoDrainAwaitingTurnRef.current
    ) {
      return;
    }

    const manager = getOrCreateSessionQueueManager(effectiveSessionId);
    const queuedMessage =
      manager?.dequeueQueuedMessage(
        QueuedUserMessageKind.LocalPausedAfterEsc
      ) ?? null;
    if (!manager || !queuedMessage) {
      localPausedAutoDrainArmedRef.current = false;
      return;
    }

    const { text, images, files } = extractQueuedPromptContent(
      queuedMessage.content
    );
    if ((files?.length ?? 0) > 0) {
      manager.restoreQueuedMessageToFront(queuedMessage);
      localPausedAutoDrainArmedRef.current = false;
      setQueuedReviewActive(true);
      return;
    }

    if (isQueuedPromptContentEmpty({ text, images, files })) {
      localPausedAutoDrainArmedRef.current = manager
        .getQueuedMessages()
        .some(
          (message) =>
            message.kind === QueuedUserMessageKind.LocalPausedAfterEsc
        );
      return;
    }

    localPausedAutoDrainInFlightRef.current = true;
    // Arm the completion-based hold synchronously (baseline + awaiting) BEFORE
    // dispatch: a fast/batched turn can finish before this promise resolves, so
    // setting awaiting only in .then() could miss the release trigger entirely.
    drainedTurnBaselineMessageCountRef.current = sessionMessageCountRef.current;
    localPausedAutoDrainAwaitingTurnRef.current = true;
    void processAndRun(text, images, {
      queuePlacement: QueuePlacement.EndOfLoop,
    })
      .then((outcome) => {
        if (outcome !== MessageSubmissionOutcome.Accepted) {
          manager.restoreQueuedMessageToFront(queuedMessage);
          localPausedAutoDrainAwaitingTurnRef.current = false;
          drainedTurnBaselineMessageCountRef.current = null;
          localPausedAutoDrainArmedRef.current = false;
          return;
        }

        localPausedAutoDrainArmedRef.current = manager
          .getQueuedMessages()
          .some(
            (message) =>
              message.kind === QueuedUserMessageKind.LocalPausedAfterEsc
          );
      })
      .catch((error) => {
        logWarn('[App] Failed to auto-drain paused queued message', {
          cause: error,
        });
        manager.restoreQueuedMessageToFront(queuedMessage);
        localPausedAutoDrainAwaitingTurnRef.current = false;
        drainedTurnBaselineMessageCountRef.current = null;
        localPausedAutoDrainArmedRef.current = false;
      })
      .finally(() => {
        localPausedAutoDrainInFlightRef.current = false;
      });
  }, [effectiveSessionId, getOrCreateSessionQueueManager, processAndRun]);

  // Submit one local-deferred queued prompt once the agent has actually settled.
  //
  // When the user presses Esc, the daemon discards its queue and emits
  // QUEUED_MESSAGES_DISCARDED, which the CLI uses to restore the discarded
  // text into the chat input. Anything the user types *during* that window
  // must NOT be sent through the normal daemon path: it would either (a)
  // land in the daemon queue and be wiped by the in-flight discard, or (b)
  // race the stopAgentWithTimeout(1000) guard in handleSubmit if interrupt
  // takes longer than a second. So handleSubmit parks it in SSM under
  // kind: LocalDeferredAfterEsc, and this effect submits the FIFO head once
  // sessionStatus transitions to Idle AND the daemon interrupt has settled
  // (!isCancelling). A failed send parks the deferred prompts as paused
  // instead (pauseLocalDeferredMessages).
  useEffect(() => {
    const hasChatDraft = () => {
      const { text, attachments } = composerStore.getState().active;
      return text.trim().length > 0 || hasChatDraftAttachments(attachments);
    };
    if (
      shouldAutoDrainLocalPausedMessage({
        isAutoDrainArmed: localPausedAutoDrainArmedRef.current,
        isSessionIdle: sessionStatus === AgentStatusState.Idle,
        isCancelling,
        hasLocalDeferredMessages: hasLocalDeferredQueuedMessages,
        hasLocalPausedMessages: hasLocalPausedAfterEscQueuedMessages,
        hasDraftText: hasChatDraft(),
        isQueuedReviewActive: queuedReviewActive,
        isDrainInFlight: localPausedAutoDrainInFlightRef.current,
        isAwaitingQueuedTurn: localPausedAutoDrainAwaitingTurnRef.current,
      })
    ) {
      const timer = setTimeout(
        drainNextLocalPausedMessage,
        LOCAL_DEFERRED_QUEUE_DRAIN_DELAY_MS
      );
      return () => clearTimeout(timer);
    }

    if (
      sessionStatus !== AgentStatusState.Idle ||
      isCancelling ||
      !effectiveSessionId ||
      !hasLocalDeferredQueuedMessages ||
      hasChatDraft() ||
      isDrainingLocalDeferredQueueRef.current
    ) {
      return;
    }

    const timer = setTimeout(() => {
      const adapter = getTuiDaemonAdapter();
      const mgr = adapter
        .getSessionStateManager()
        .getSessionManager(effectiveSessionId);
      const queuedMessage =
        mgr?.dequeueQueuedMessage(
          QueuedUserMessageKind.LocalDeferredAfterEsc
        ) ?? null;
      if (!mgr || !queuedMessage) {
        return;
      }

      const { text, images, files } = extractQueuedPromptContent(
        queuedMessage.content
      );
      if (isQueuedPromptContentEmpty({ text, images, files })) {
        return;
      }

      isDrainingLocalDeferredQueueRef.current = true;
      void processAndRun(text, images, {
        files,
      })
        .then((outcome) => {
          if (outcome !== MessageSubmissionOutcome.Accepted) {
            // Disarm before parking: parking notifies queue subscribers, and
            // an armed paused drain would resend the prompt just parked.
            localPausedAutoDrainArmedRef.current = false;
            pauseLocalDeferredMessages(mgr, queuedMessage);
          }
        })
        .catch((error) => {
          logWarn('[App] Failed to drain local deferred queued message', {
            cause: error,
          });
          localPausedAutoDrainArmedRef.current = false;
          pauseLocalDeferredMessages(mgr, queuedMessage);
        })
        .finally(() => {
          isDrainingLocalDeferredQueueRef.current = false;
        });
    }, LOCAL_DEFERRED_QUEUE_DRAIN_DELAY_MS);

    return () => clearTimeout(timer);
  }, [
    drainNextLocalPausedMessage,
    effectiveSessionId,
    hasLocalDeferredQueuedMessages,
    hasLocalPausedAfterEscQueuedMessages,
    isCancelling,
    processAndRun,
    queuedReviewActive,
    sessionStatus,
    ssmQueuedMessages,
  ]);

  return {
    localPausedAutoDrainArmedRef,
    hasLocalDeferredQueuedMessages,
    hasLocalPausedAfterEscQueuedMessages,
    shouldBlockForLocalPausedAfterEscQueuedMessages,
    drainNextLocalPausedMessage,
  };
}

import {
  AgentTurnCompletionReason,
  DroidWorkingState,
  SessionNotificationType,
  type ErrorNotification,
} from '@factory/droid-sdk-core/protocol/droid';
import { logException, logWarn } from '@factory/logging';
import { MetaError, ToolAbortError } from '@factory/logging/errors';
import { sleep } from '@factory/utils/time';

import {
  ChildRunnerState,
  ChildSessionNotificationKind,
} from '@/services/daemon/enums';
import { ChildSessionInactivityError } from '@/services/daemon/errors';
import {
  classifyChildSessionNotification,
  isChildProgressNotification,
} from '@/services/daemon/processExitNotifications';
import type {
  ChildTurnParams,
  ChildTurnResult,
  SessionBackedChildRunnerParams,
  TerminalChildSessionNotification,
} from '@/services/daemon/types';
import {
  TASK_OUTCOME_RECOVERY_INITIAL_DELAY_MS,
  TASK_OUTCOME_RECOVERY_MAX_DELAY_MS,
} from '@/services/task-invocations/constants';
import {
  hasSessionMessageInState,
  readSessionFinalTextFromState,
} from '@/utils/sessionStateProgress';
import { generateUUID } from '@/utils/uuid';

const FINAL_TEXT_MAX_ATTEMPTS = 10;
const FINAL_TEXT_RETRY_DELAY_MS = 200;
const LATE_SEND_CLOSE_MAX_ATTEMPTS = 3;
const LATE_SEND_CLOSE_RETRY_DELAY_MS = 200;

/** Runs exactly one foreground turn for a daemon-backed child session. */
export class SessionBackedChildRunner {
  private readonly params: SessionBackedChildRunnerParams;

  private state = ChildRunnerState.Idle;

  private turnActive = false;

  private interruptPromise: Promise<void> | undefined;

  private closePromise: Promise<void> | undefined;

  private lateSendCleanupPromise: Promise<void> | undefined;

  private closeRequested = false;

  constructor(params: SessionBackedChildRunnerParams) {
    this.params = params;
  }

  async runTurn(params: ChildTurnParams): Promise<ChildTurnResult> {
    if (this.state !== ChildRunnerState.Idle) {
      throw new MetaError('Child session runner is not available', {
        sessionId: this.params.sessionId,
        state: this.state,
      });
    }
    this.state = ChildRunnerState.Running;
    this.turnActive = true;
    try {
      const result = await this.executeTurn(params);
      if (this.state === ChildRunnerState.Running) {
        this.state = ChildRunnerState.Finished;
      }
      return result;
    } catch (error) {
      if (this.state === ChildRunnerState.Running) {
        this.beginStopping({ interrupt: true });
      }
      throw error;
    } finally {
      this.turnActive = false;
    }
  }

  private async executeTurn(params: ChildTurnParams): Promise<ChildTurnResult> {
    const { adapter, sessionId, inactivityTimeoutMs, heartbeat, onDaemonReap } =
      this.params;
    const { signal } = params;
    const reconcileOwedTurn = params.reconcileOwedTurn;
    const sessionStateManager = adapter.getSessionStateManager();
    const currentUserMessageId =
      params.kind === 'send' ? (params.messageId ?? generateUUID()) : undefined;
    const finalTextAnchorId = this.params.hasPriorTurns
      ? currentUserMessageId
      : undefined;

    let settled = false;
    let sessionReaped = false;
    let reapedAwaitingApproval = false;
    let childWaitingOnUser =
      sessionStateManager
        .getSessionManager(sessionId)
        ?.getDroidWorkingState() ===
      DroidWorkingState.WaitingForToolConfirmation;
    let inactivityTimer: ReturnType<typeof setTimeout> | undefined;
    let owedTurnProbeTimer: ReturnType<typeof setTimeout> | undefined;
    let owedTurnProbeInFlight = false;
    let owedTurnProbeDelayMs = TASK_OUTCOME_RECOVERY_INITIAL_DELAY_MS;
    let heartbeatInterval: ReturnType<typeof setInterval> | undefined;
    let abortListener: (() => void) | undefined;
    let unsubscribe = () => {};
    let rejectCompletion: ((error: Error) => void) | undefined;
    let resolveCompletion: (() => void) | undefined;
    let terminalNotification: TerminalChildSessionNotification | undefined;
    let terminalReason: AgentTurnCompletionReason | undefined;
    let observedReason: AgentTurnCompletionReason | undefined;
    let precedingError: ErrorNotification | undefined;
    let structuredOutput: Record<string, unknown> | null | undefined;

    const clearInactivityTimer = (): void => {
      if (inactivityTimer) {
        clearTimeout(inactivityTimer);
        inactivityTimer = undefined;
      }
    };
    const onInactivityTimeout = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      this.beginStopping({ interrupt: !sessionReaped });
      rejectCompletion?.(
        new ChildSessionInactivityError({
          sessionId,
          timeoutMs: inactivityTimeoutMs,
          sessionReaped,
          awaitingApproval: reapedAwaitingApproval,
          precedingError,
        })
      );
    };
    // Waiting on a human approval is not subagent inactivity: the timer stays
    // disarmed while the child sits in WaitingForToolConfirmation, so an
    // unanswered permission can never expire a live child and orphan the
    // prompt; a daemon reap re-arms it (see DaemonReap below).
    const resetInactivityTimer = (): void => {
      if (settled || childWaitingOnUser) {
        return;
      }
      clearInactivityTimer();
      inactivityTimer = setTimeout(onInactivityTimeout, inactivityTimeoutMs);
      inactivityTimer.unref?.();
    };
    const clearOwedTurnProbeTimer = (): void => {
      if (!owedTurnProbeTimer) {
        return;
      }
      clearTimeout(owedTurnProbeTimer);
      owedTurnProbeTimer = undefined;
    };
    const clearHeartbeatInterval = (): void => {
      if (!heartbeatInterval) {
        return;
      }
      clearInterval(heartbeatInterval);
      heartbeatInterval = undefined;
    };
    const startHeartbeatInterval = (): void => {
      if (
        !heartbeat ||
        heartbeatInterval ||
        settled ||
        sessionReaped ||
        childWaitingOnUser
      ) {
        return;
      }
      heartbeatInterval = setInterval(() => {
        try {
          heartbeat.emit();
        } catch (error) {
          logWarn('[Daemon] Child heartbeat callback failed', {
            sessionId,
            cause: error,
          });
        }
      }, heartbeat.intervalMs);
      heartbeatInterval.unref?.();
    };
    const scheduleOwedTurnProbe = (): void => {
      if (
        !reconcileOwedTurn ||
        settled ||
        sessionReaped ||
        childWaitingOnUser ||
        owedTurnProbeTimer ||
        owedTurnProbeInFlight
      ) {
        return;
      }
      owedTurnProbeTimer = setTimeout(() => {
        owedTurnProbeTimer = undefined;
        owedTurnProbeInFlight = true;
        void (async () => {
          try {
            const reason = await reconcileOwedTurn();
            if (reason && !settled) {
              settled = true;
              observedReason = reason;
              resolveCompletion?.();
            }
          } catch (error) {
            logWarn('[Daemon] Owed-turn reconciliation failed', {
              sessionId,
              cause: error,
            });
          } finally {
            owedTurnProbeInFlight = false;
            owedTurnProbeDelayMs = Math.min(
              owedTurnProbeDelayMs * 2,
              TASK_OUTCOME_RECOVERY_MAX_DELAY_MS
            );
            scheduleOwedTurnProbe();
          }
        })();
      }, owedTurnProbeDelayMs);
      owedTurnProbeTimer.unref?.();
    };

    const completion = new Promise<void>((resolve, reject) => {
      rejectCompletion = reject;
      resolveCompletion = resolve;
      resetInactivityTimer();
      unsubscribe = adapter.subscribeToSessionNotifications(
        sessionId,
        (notification) => {
          if (
            notification.type ===
            SessionNotificationType.DROID_WORKING_STATE_CHANGED
          ) {
            childWaitingOnUser =
              notification.newState ===
              DroidWorkingState.WaitingForToolConfirmation;
            if (childWaitingOnUser) {
              clearInactivityTimer();
              clearOwedTurnProbeTimer();
              clearHeartbeatInterval();
            } else {
              resetInactivityTimer();
              scheduleOwedTurnProbe();
              startHeartbeatInterval();
            }
            return;
          }
          if (!isChildProgressNotification(notification)) {
            return;
          }
          resetInactivityTimer();
          if (settled) {
            return;
          }
          if (notification.type === SessionNotificationType.STRUCTURED_OUTPUT) {
            if (
              currentUserMessageId &&
              this.params.hasPriorTurns &&
              !hasSessionMessageInState({
                sessionId,
                sessionStateManager,
                messageId: currentUserMessageId,
              })
            ) {
              return;
            }
            structuredOutput = notification.structuredOutput;
            return;
          }
          const classification = classifyChildSessionNotification(notification);
          if (classification.kind === ChildSessionNotificationKind.DaemonReap) {
            sessionReaped = true;
            // A reaped child can no longer answer a pending approval, so bound
            // the wait again.
            reapedAwaitingApproval ||= childWaitingOnUser;
            childWaitingOnUser = false;
            resetInactivityTimer();
            clearOwedTurnProbeTimer();
            clearHeartbeatInterval();
            try {
              onDaemonReap?.();
            } catch (error) {
              logWarn('[Daemon] Child reap callback failed', {
                sessionId,
                cause: error,
              });
            }
            logWarn(
              '[Daemon] Child session reaped by daemon inactivity cleanup',
              { sessionId, timeout: inactivityTimeoutMs }
            );
            return;
          }
          if (
            classification.kind === ChildSessionNotificationKind.DiagnosticError
          ) {
            if (notification.type === SessionNotificationType.ERROR) {
              precedingError = notification;
            }
            return;
          }
          if (classification.kind !== ChildSessionNotificationKind.Terminal) {
            return;
          }
          if (
            notification.type ===
              SessionNotificationType.AGENT_TURN_COMPLETED &&
            currentUserMessageId &&
            notification.turnId &&
            notification.turnId !== currentUserMessageId
          ) {
            return;
          }
          if (
            currentUserMessageId &&
            this.params.hasPriorTurns &&
            !hasSessionMessageInState({
              sessionId,
              sessionStateManager,
              messageId: currentUserMessageId,
            })
          ) {
            // A resumed prompt can be queued behind an active prior turn. Its
            // completion is not ours until the stable user-message anchor has
            // entered this session's state.
            return;
          }
          if (sessionReaped && classification.processExit) {
            return;
          }
          if (
            notification.type !==
              SessionNotificationType.AGENT_TURN_COMPLETED &&
            notification.type !== SessionNotificationType.ERROR
          ) {
            return;
          }
          clearOwedTurnProbeTimer();
          clearHeartbeatInterval();
          settled = true;
          terminalNotification = notification;
          terminalReason = classification.processExit
            ? AgentTurnCompletionReason.ProcessExit
            : (classification.reason ?? AgentTurnCompletionReason.Error);
          if (classification.processExit) {
            this.beginStopping({ interrupt: false });
          }
          resolve();
        }
      );

      abortListener = () => {
        if (settled) {
          return;
        }
        settled = true;
        this.beginStopping({ interrupt: !sessionReaped });
        reject(new ToolAbortError());
      };
      signal?.addEventListener('abort', abortListener, { once: true });
      if (signal?.aborted) {
        abortListener();
      }

      if (params.kind === 'observe' && !settled) {
        const observedCompletionReason = params.readObservedCompletionReason();
        if (observedCompletionReason) {
          settled = true;
          observedReason = observedCompletionReason;
          resolve();
        }
      }
    });

    // A lost terminal notification leaves the subscription above waiting
    // forever, so schedule one targeted durable check at a time with bounded
    // exponential backoff.
    scheduleOwedTurnProbe();
    startHeartbeatInterval();

    try {
      if (params.kind === 'send' && !settled) {
        try {
          const sendPromise = adapter.addUserMessage({
            sessionId,
            messageId: params.messageId ?? currentUserMessageId,
            ...(params.requestId && { requestId: params.requestId }),
            text: params.text,
            imagePaths: params.imagePaths,
            ...(params.author && { author: params.author }),
          });
          // Abort/timeout can settle the turn while ensureSessionLoaded is
          // still pending inside addUserMessage. If that late send reloads the
          // child after close(), close it again once the send has settled.
          const lateSendCleanupPromise = sendPromise.then(
            () => this.closeAfterLateSend(),
            () => this.closeAfterLateSend()
          );
          this.lateSendCleanupPromise = lateSendCleanupPromise;
          void lateSendCleanupPromise.finally(() => {
            if (this.lateSendCleanupPromise === lateSendCleanupPromise) {
              this.lateSendCleanupPromise = undefined;
            }
          });
          let sendAccepted = false;
          const promptAcceptedPromise = sendPromise.then(async () => {
            sendAccepted = true;
            if (!settled) {
              await params.onPromptAccepted?.();
            }
          });
          await Promise.race([promptAcceptedPromise, completion]);
          if (sendAccepted) {
            await promptAcceptedPromise;
          }
        } catch (error) {
          if (!settled) {
            settled = true;
            this.beginStopping({ interrupt: !sessionReaped });
          }
          throw error;
        }
      }
      await completion;

      const finalText = await this.readFinalText({
        afterMessageId: finalTextAnchorId,
        allowNonIdle:
          terminalReason === AgentTurnCompletionReason.ProcessExit ||
          observedReason === AgentTurnCompletionReason.ProcessExit,
      });
      if (observedReason) {
        return {
          kind: 'observed',
          reason: observedReason,
          finalText,
          ...(structuredOutput !== undefined ? { structuredOutput } : {}),
        };
      }
      const notification = terminalNotification;
      const reason = terminalReason;
      if (!notification || !reason) {
        throw new MetaError('Child session ended without a terminal signal', {
          sessionId,
        });
      }
      return {
        kind: 'terminal',
        reason,
        notification,
        precedingError,
        finalText,
        ...(structuredOutput !== undefined ? { structuredOutput } : {}),
      };
    } finally {
      clearHeartbeatInterval();
      clearOwedTurnProbeTimer();
      clearInactivityTimer();
      unsubscribe();
      if (abortListener) {
        signal?.removeEventListener('abort', abortListener);
      }
      if (!settled && !sessionReaped) {
        settled = true;
        this.beginStopping({ interrupt: true });
      }
    }
  }

  private beginStopping({ interrupt }: { interrupt: boolean }): void {
    if (
      this.state === ChildRunnerState.Closed ||
      this.state === ChildRunnerState.Poisoned ||
      this.state === ChildRunnerState.Stopping
    ) {
      return;
    }
    this.state = ChildRunnerState.Stopping;
    if (!interrupt) {
      this.state = ChildRunnerState.Poisoned;
      return;
    }
    void this.requestInterrupt().finally(() => {
      if (this.state === ChildRunnerState.Stopping) {
        this.state = ChildRunnerState.Poisoned;
      }
    });
  }

  private requestInterrupt(): Promise<void> {
    if (!this.interruptPromise) {
      this.interruptPromise = this.params.adapter
        .interruptSession(this.params.sessionId)
        .catch((error) => {
          logWarn('[Daemon] Failed to interrupt child', {
            sessionId: this.params.sessionId,
            cause: error,
          });
        });
    }
    return this.interruptPromise;
  }

  close(): Promise<void> {
    if (this.turnActive) {
      return Promise.reject(
        new MetaError('Cannot close child session during an active turn', {
          sessionId: this.params.sessionId,
          state: 'active',
        })
      );
    }
    // closeSession explicitly supersedes an in-flight best-effort interrupt.
    // This lets abort return promptly even if interruptSession never settles,
    // while the poisoned runner still cannot start another turn.
    this.closeRequested = true;
    this.state = ChildRunnerState.Closed;
    if (!this.closePromise) {
      const closePromise = this.closeAndDrainLateSend().catch((error) => {
        if (this.closePromise === closePromise) {
          this.closePromise = undefined;
        }
        throw error;
      });
      this.closePromise = closePromise;
    }
    return this.closePromise;
  }

  private async closeAndDrainLateSend(): Promise<void> {
    const immediateClose = this.params.adapter.closeSession(
      this.params.sessionId
    );
    const lateSendCleanup = this.lateSendCleanupPromise;
    const [immediateResult] = await Promise.allSettled([
      immediateClose,
      lateSendCleanup,
    ]);
    if (immediateResult.status === 'rejected') {
      throw immediateResult.reason;
    }
  }

  private async closeAfterLateSend(): Promise<void> {
    if (!this.closeRequested) {
      return;
    }
    for (let attempt = 1; attempt <= LATE_SEND_CLOSE_MAX_ATTEMPTS; attempt++) {
      try {
        await this.params.adapter.closeSession(this.params.sessionId);
        return;
      } catch (error) {
        if (attempt < LATE_SEND_CLOSE_MAX_ATTEMPTS) {
          await sleep(LATE_SEND_CLOSE_RETRY_DELAY_MS);
          continue;
        }
        logException(
          error,
          '[Daemon] Failed to close child after a late send retry batch',
          { sessionId: this.params.sessionId, attempt }
        );
      }
    }
  }

  private async readFinalText({
    afterMessageId,
    allowNonIdle,
  }: {
    afterMessageId: string | undefined;
    allowNonIdle: boolean;
  }): Promise<string> {
    const { adapter, sessionId } = this.params;
    for (let attempt = 0; attempt < FINAL_TEXT_MAX_ATTEMPTS; attempt++) {
      const sessionManager = adapter
        .getSessionStateManager()
        .getSessionManager(sessionId);
      const finalText = readSessionFinalTextFromState({
        sessionId,
        sessionStateManager: adapter.getSessionStateManager(),
        afterMessageId,
      });
      if (
        finalText.trim() &&
        (allowNonIdle ||
          sessionManager?.getDroidWorkingState() === DroidWorkingState.Idle)
      ) {
        return finalText;
      }
      if (attempt < FINAL_TEXT_MAX_ATTEMPTS - 1) {
        await sleep(FINAL_TEXT_RETRY_DELAY_MS);
      }
    }
    return '';
  }
}

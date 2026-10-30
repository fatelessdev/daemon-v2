import { randomUUID } from 'crypto';

import {
  type DroidClient,
  DroidClientEvent,
  isDroidClientSendFailure,
  type SessionNotificationEvent,
} from '@factory/droid-sdk';
import { SessionNotificationType } from '@factory/droid-sdk-core/protocol/droid';
import { SessionOrigin } from '@factory/droid-sdk-core/protocol/session';
import { logInfo, logWarn } from '@factory/logging';

import type { CronRecord } from '@factory/droid-sdk-core/protocol/daemon';

interface SessionCronPromptRunnerOptions {
  getDroidClient: (sessionId: string) => DroidClient | undefined;
}

interface PendingPrompt {
  sessionId: string;
  requestId: string;
  client: DroidClient;
  unsubscribe: () => void;
}

/**
 * Hands a session cron's prompt to its live DroidClient. The prompt takes
 * the same path as a message the user types: an idle session runs it as a
 * turn, a busy one folds it into the running turn at the next response
 * boundary. Resolves once the session has accepted the message; the
 * resulting turn is not awaited.
 *
 * A session parked on a permission prompt cannot drain steering, so a
 * second copy would only queue behind the first and both would land together
 * when the turn resumes. While a cron's previous prompt is still queued, its
 * next tick is reported undelivered instead; the queue holds at most one
 * copy per cron.
 */
export class SessionCronPromptRunner {
  private readonly options: SessionCronPromptRunnerOptions;

  private readonly pending = new Map<string, PendingPrompt>();

  constructor(options: SessionCronPromptRunnerOptions) {
    this.options = options;
  }

  async runSessionPrompt(cron: CronRecord): Promise<boolean> {
    if (cron.kind !== 'session_prompt' || cron.scope.type !== 'session') {
      return false;
    }
    const sessionId = cron.scope.sessionId;
    const client = this.options.getDroidClient(sessionId);
    if (!client) {
      logWarn('[Automation] Skipping tick: no live client', {
        externalId: cron.id,
        sessionId,
      });
      return false;
    }

    const previous = this.pending.get(cron.id);
    if (previous) {
      // A prompt accepted by a worker that has since been replaced can never
      // be consumed; only a copy still queued in this client blocks the tick.
      if (previous.client === client) {
        logInfo('[Automation] Skipping tick: prompt still queued', {
          externalId: cron.id,
          sessionId,
        });
        return false;
      }
      this.settle(cron.id);
    }

    const requestId = randomUUID();
    const handleNotification = (event: SessionNotificationEvent): void => {
      const { notification } = event.params;
      if (notification.type === SessionNotificationType.CREATE_MESSAGE) {
        if (notification.requestId === requestId) this.settle(cron.id);
        return;
      }
      if (
        notification.type === SessionNotificationType.QUEUED_MESSAGES_DISCARDED
      ) {
        // An interrupt that drained several steering messages reports them
        // as one notice without a request id: every copy this client held
        // is gone.
        if (notification.requestId === undefined) {
          this.forgetClient(client);
        } else if (notification.requestId === requestId) {
          this.settle(cron.id);
        }
        return;
      }
      // A turn ends only after the queue it was holding has been drained, so
      // every copy accepted before this point was consumed, including a
      // state-only command the worker applied without creating a message.
      if (notification.type === SessionNotificationType.AGENT_TURN_COMPLETED) {
        this.forgetClient(client);
      }
    };
    // Subscribed before the hand-off: an idle session creates the message
    // before the acceptance response arrives.
    client.on(DroidClientEvent.SESSION_NOTIFICATION, handleNotification);
    this.pending.set(cron.id, {
      sessionId,
      requestId,
      client,
      unsubscribe: () =>
        client.off(DroidClientEvent.SESSION_NOTIFICATION, handleNotification),
    });

    try {
      await client.addUserMessage(
        {
          text: cron.payload.prompt,
          userMessageSource: SessionOrigin.Automation,
        },
        requestId
      );
    } catch (error) {
      this.settle(cron.id);
      // The worker exited, or the daemon unloaded it and closed its client
      // while the hand-off was pending: the session is gone, not broken.
      if (isDroidClientSendFailure(error)) {
        logWarn('[Automation] Skipping tick: worker gone', {
          externalId: cron.id,
          sessionId,
          cause: error,
        });
        return false;
      }
      throw error;
    }
    return true;
  }

  /**
   * A queued message deleted through the queue surface leaves the worker
   * without a notification, so the daemon reports the deletion here.
   */
  forgetRequest(requestId: string): void {
    for (const [cronId, entry] of this.pending) {
      if (entry.requestId === requestId) this.settle(cronId);
    }
  }

  /** Request ids of the session's prompts its worker still holds queued. */
  queuedRequestIds(sessionId: string): string[] {
    return Array.from(this.pending.values())
      .filter((entry) => entry.sessionId === sessionId)
      .map((entry) => entry.requestId);
  }

  /** The session's worker is gone; nothing it queued can be consumed. */
  forgetSession(sessionId: string): void {
    for (const [cronId, entry] of this.pending) {
      if (entry.sessionId === sessionId) this.settle(cronId);
    }
  }

  private forgetClient(client: DroidClient): void {
    for (const [cronId, entry] of this.pending) {
      if (entry.client === client) this.settle(cronId);
    }
  }

  private settle(cronId: string): void {
    const entry = this.pending.get(cronId);
    if (!entry) return;
    entry.unsubscribe();
    this.pending.delete(cronId);
  }
}

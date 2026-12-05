import { randomUUID } from 'crypto';

import {
  type DroidClient,
  DroidClientEvent,
  isDroidConnectionEnded,
  isDroidRefusingMessages,
  type SessionNotificationEvent,
} from '@factory/droid-sdk';
import {
  getHandedBackRequestIds,
  SessionNotificationType,
} from '@factory/droid-sdk-core/protocol/droid';
import { SessionOrigin } from '@factory/droid-sdk-core/protocol/session';
import { logInfo, logWarn } from '@factory/logging';

import type { CronRecord } from '@factory/droid-sdk-core/protocol/daemon';

interface SessionCronPromptRunnerOptions {
  getDroidClient: (sessionId: string) => DroidClient | undefined;
  openSession?: (sessionId: string) => Promise<boolean>;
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

  async runSessionPrompt(
    cron: CronRecord,
    { canOpen = true }: { canOpen?: boolean } = {}
  ): Promise<boolean> {
    return await this.runPrompt({
      key: cron.id,
      sessionId: cron.scope.sessionId,
      prompt: cron.payload.prompt,
      canOpen,
    });
  }

  /**
   * Hands `prompt` to the session, opening it first when it is not loaded,
   * `canOpen` allows it and the runner can open sessions. `key` names the
   * schedule the prompt came from; while its previous prompt is still queued,
   * the next is refused. `admit`, asked right before the hand-off, can still
   * refuse it once the session is open.
   */
  async runPrompt({
    key,
    sessionId,
    prompt,
    canOpen = true,
    admit,
  }: {
    key: string;
    sessionId: string;
    prompt: string;
    canOpen?: boolean;
    admit?: () => boolean;
  }): Promise<boolean> {
    let client = this.options.getDroidClient(sessionId);
    if (!client && canOpen && this.options.openSession) {
      if (!(await this.options.openSession(sessionId))) return false;
      client = this.options.getDroidClient(sessionId);
    }
    if (!client) {
      logWarn('[Automation] Skipping tick: no live client', {
        externalId: key,
        sessionId,
      });
      return false;
    }

    const previous = this.pending.get(key);
    if (previous) {
      // A prompt accepted by a worker that has since been replaced can never
      // be consumed; only a copy still queued in this client blocks the tick.
      if (previous.client === client) {
        logInfo('[Automation] Skipping tick: prompt still queued', {
          externalId: key,
          sessionId,
        });
        return false;
      }
      this.settle(key);
    }
    if (admit && !admit()) return false;

    const requestId = randomUUID();
    // The worker names the request in whatever settles it: the message it
    // became, the notice a state-only command left, or its hand-back.
    const handleNotification = (event: SessionNotificationEvent): void => {
      const { notification } = event.params;
      const consumed =
        notification.type === SessionNotificationType.CREATE_MESSAGE
          ? notification.requestId === requestId
          : (notification.type ===
              SessionNotificationType.QUEUED_MESSAGE_HANDED_BACK ||
              notification.type ===
                SessionNotificationType.QUEUED_MESSAGES_DISCARDED) &&
            getHandedBackRequestIds(notification).includes(requestId);
      if (consumed) this.settle(key);
    };
    // Subscribed before the hand-off: an idle session creates the message
    // before the acceptance response arrives.
    client.on(DroidClientEvent.SESSION_NOTIFICATION, handleNotification);
    this.pending.set(key, {
      sessionId,
      requestId,
      client,
      unsubscribe: () =>
        client.off(DroidClientEvent.SESSION_NOTIFICATION, handleNotification),
    });

    try {
      await client.addUserMessage(
        {
          text: prompt,
          userMessageSource: SessionOrigin.Automation,
        },
        requestId
      );
    } catch (error) {
      this.settle(key);
      // The worker exited, the daemon unloaded it and closed its client
      // while the hand-off was pending, or it refused the prompt because it
      // is closing or unloading: the session is gone, not broken.
      if (isDroidConnectionEnded(error) || isDroidRefusingMessages(error)) {
        logWarn('[Automation] Skipping tick: worker gone', {
          externalId: key,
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

  private settle(cronId: string): void {
    const entry = this.pending.get(cronId);
    if (!entry) return;
    entry.unsubscribe();
    this.pending.delete(cronId);
  }
}

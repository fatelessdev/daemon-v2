import {
  ATTENTION_EVENT_BATCH_MAX,
  AttentionEventRejectionReason,
} from '@factory/common/api/inbox';
import { logInfo, logWarn } from '@factory/logging';
import { buildAttentionEventsPath } from '@factory/utils/inbox';

import {
  ATTENTION_INGEST_ARRAY_BUDGET_BYTES,
  ATTENTION_PUBLISH_AUTH_PAUSE_MS,
  ATTENTION_PUBLISH_BACKOFF_MAX_MS,
  ATTENTION_PUBLISH_BACKOFF_MIN_MS,
  ATTENTION_PUBLISH_MAX_CONSECUTIVE_FAILURES,
} from './constants';
import { AttentionPublishPauseReason } from './enums';
import { AttentionEventBatchResponseClientSchema } from './schemas';
import {
  getHttpStatus,
  isRetryableStatus,
  takeWithinByteBudget,
} from './utils';
import { isApiRequestPreconditionFailure } from '../services/ApiClient';

import type { AttentionOutbox } from './AttentionOutbox';
import type {
  AttentionApiClient,
  AttentionBackendTargetResolver,
  AttentionPublisherOptions,
} from './types';
import type {
  AttentionEvent,
  AttentionEventBatchRequest,
  AttentionEventBatchResponse,
} from '@factory/common/api/inbox';

/**
 * Drains an {@link AttentionOutbox} to the backend in per-session batches.
 *
 * Runs at most one cycle at a time. Transient failures back off exponentially
 * with jitter. A batch that keeps failing is deferred (the other sessions'
 * queues drain ahead of it) and dropped only once another batch has got
 * through while it stayed stuck, which tells a poison batch apart from an
 * outage; permanent 4xx responses drop the batch at once. A rejected
 * credential, a request the daemon cannot send at all, or a disabled recipient
 * pauses publishing so a logged-out or flagged-off daemon does not hammer the
 * API. Events keep accumulating in the outbox while paused.
 */
export class AttentionPublisher {
  private readonly apiClient: AttentionApiClient;

  private readonly resolveTarget: AttentionBackendTargetResolver;

  private readonly onRecovered: (() => void) | undefined;

  private readonly onRecipientDisabled:
    | ((sessionId: string) => void)
    | undefined;

  private readonly now: () => number;

  private readonly random: () => number;

  private outbox: AttentionOutbox | undefined;

  private timer: ReturnType<typeof setTimeout> | undefined;

  private cycling = false;

  private stopped = false;

  private consecutiveFailures = 0;

  /** Transient failures per session since that session's last success or drop. */
  private readonly failuresBySession = new Map<string, number>();

  /** Sessions skipped when picking the next batch; see {@link handleTransientFailure}. */
  private readonly deferredSessions = new Set<string>();

  /** Deferred sessions another batch succeeded past, so their failures are their own. */
  private readonly suspectSessions = new Set<string>();

  private pausedUntil = 0;

  private cycleWaiters: Array<() => void> = [];

  constructor(options: AttentionPublisherOptions) {
    this.apiClient = options.apiClient;
    this.resolveTarget = options.resolveTarget;
    this.onRecovered = options.onRecovered;
    this.onRecipientDisabled = options.onRecipientDisabled;
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? Math.random;
  }

  /**
   * Binds the outbox to drain. Swapping to a different outbox (principal
   * change) simply stops publishing the previous one; its file is left intact.
   */
  attach(outbox: AttentionOutbox): void {
    if (this.outbox === outbox) {
      return;
    }
    this.outbox = outbox;
    this.consecutiveFailures = 0;
    this.failuresBySession.clear();
    this.deferredSessions.clear();
    this.suspectSessions.clear();
    this.wake();
  }

  /**
   * Holds every publish for `durationMs`; the outbox keeps accepting events
   * meanwhile. A longer pause already in force is left alone.
   */
  pause(
    reason: AttentionPublishPauseReason,
    durationMs: number,
    context: { sessionId?: string; cause?: unknown } = {}
  ): void {
    const until = this.now() + durationMs;
    if (until <= this.pausedUntil) {
      return;
    }
    this.pausedUntil = until;
    logInfo('[Daemon] Attention publishing paused', {
      reason,
      durationMs,
      ...context,
    });
    if (this.timer && !this.stopped) {
      // A cycle timer armed before the pause would fire into it.
      this.scheduleCycle(durationMs);
    }
  }

  wake(): void {
    if (this.stopped || this.cycling || this.timer) {
      return;
    }
    this.scheduleCycle(Math.max(0, this.pausedUntil - this.now()));
  }

  /**
   * Runs one immediate drain attempt and waits for it (or the timeout). Used at
   * shutdown so the events produced by session teardown reach the backend.
   */
  async flush(timeoutMs: number): Promise<void> {
    if (this.stopped || !this.outbox) {
      return;
    }
    if (
      !this.cycling &&
      (this.outbox.size() === 0 || this.pausedUntil > this.now())
    ) {
      return;
    }
    const settled = new Promise<void>((resolve) => {
      this.cycleWaiters.push(resolve);
    });
    if (!this.cycling) {
      this.clearTimer();
      void this.runCycle();
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      settled,
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, timeoutMs);
      }),
    ]);
    if (timeout) {
      clearTimeout(timeout);
    }
  }

  stop(): void {
    this.stopped = true;
    this.clearTimer();
    this.settleCycleWaiters();
  }

  private scheduleCycle(delayMs: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.runCycle();
    }, delayMs);
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private settleCycleWaiters(): void {
    const waiters = this.cycleWaiters;
    this.cycleWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  }

  private async runCycle(): Promise<void> {
    if (this.cycling || this.stopped) {
      return;
    }
    this.cycling = true;
    try {
      while (!this.stopped && this.outbox) {
        if (this.pausedUntil > this.now()) {
          this.scheduleCycle(this.pausedUntil - this.now());
          return;
        }
        const batch = this.nextBatch(this.outbox);
        if (batch.length === 0) {
          return;
        }
        const outcome = await this.publishBatch(this.outbox, batch);
        if (outcome === 'retry') {
          return;
        }
      }
    } finally {
      this.cycling = false;
      this.settleCycleWaiters();
    }
  }

  private nextBatch(outbox: AttentionOutbox): AttentionEvent[] {
    let batch = outbox.peekBatchBySession(
      ATTENTION_EVENT_BATCH_MAX,
      this.deferredSessions
    );
    if (batch.length === 0 && outbox.size() > 0) {
      // Every queued session is deferred, so there is no other batch left to
      // prove the backend reachable: give them all another round, and forget
      // that they were ever suspect, so a drop can only happen while other
      // batches keep succeeding in between.
      this.deferredSessions.clear();
      this.suspectSessions.clear();
      batch = outbox.peekBatchBySession(ATTENTION_EVENT_BATCH_MAX);
    }
    if (batch.length === 0) {
      this.failuresBySession.clear();
      this.suspectSessions.clear();
    }
    return takeWithinByteBudget(batch, ATTENTION_INGEST_ARRAY_BUDGET_BYTES);
  }

  /** Forgets a session's failure history once its head batch is acked or dropped. */
  private settleSession(sessionId: string): void {
    this.failuresBySession.delete(sessionId);
    this.deferredSessions.delete(sessionId);
    this.suspectSessions.delete(sessionId);
  }

  private async publishBatch(
    outbox: AttentionOutbox,
    batch: AttentionEvent[]
  ): Promise<'continue' | 'retry'> {
    const sessionId = batch[0]!.sessionId;
    const batchIds = batch.map((event) => event.eventId);

    let response: AttentionEventBatchResponse;
    try {
      const raw = await this.apiClient.request<
        AttentionEventBatchResponse,
        AttentionEventBatchRequest
      >(buildAttentionEventsPath(sessionId), {
        method: 'POST',
        body: { events: batch },
        target: await this.resolveTarget(),
      });
      const parsed = AttentionEventBatchResponseClientSchema.safeParse(
        raw.data
      );
      if (!parsed.success) {
        return await this.handleTransientFailure({
          outbox,
          batch,
          status: undefined,
          cause: parsed.error,
        });
      }
      response = parsed.data;
    } catch (error) {
      if (isApiRequestPreconditionFailure(error)) {
        // Nothing reached the backend, so this is neither its answer nor a
        // transient fault: without credentials (or a known host) every retry
        // fails the same way. The batch stays queued for when they change.
        this.pause(
          AttentionPublishPauseReason.Precondition,
          ATTENTION_PUBLISH_AUTH_PAUSE_MS,
          { sessionId, cause: error }
        );
        return 'continue';
      }
      const status = getHttpStatus(error);
      if (isRetryableStatus(status)) {
        return await this.handleTransientFailure({
          outbox,
          batch,
          status,
          cause: error,
        });
      }
      await outbox.drop(batchIds);
      this.settleSession(sessionId);
      logWarn('[Daemon] Attention dropped batch after non-retryable response', {
        sessionId,
        statusCode: status,
        count: batch.length,
      });
      // 403 is per-session (the caller does not own that session), so it must
      // not stall other sessions' queues; only a rejected credential pauses.
      if (status === 401) {
        this.pause(
          AttentionPublishPauseReason.Unauthorized,
          ATTENTION_PUBLISH_AUTH_PAUSE_MS,
          { sessionId }
        );
      }
      return 'continue';
    }

    const acked = [...response.accepted, ...response.duplicates];
    const rejectedIds = response.rejected.map((rejection) => rejection.eventId);
    const mentioned = new Set([...acked, ...rejectedIds]);
    const unmentioned = batchIds.filter((eventId) => !mentioned.has(eventId));

    await outbox.ack(acked);
    await outbox.drop([...rejectedIds, ...unmentioned]);
    this.settleSession(sessionId);
    // This batch got through, so whatever is still deferred is failing on its
    // own account, not because of an outage.
    for (const deferred of this.deferredSessions) {
      this.suspectSessions.add(deferred);
    }
    this.deferredSessions.clear();

    if (response.rejected.length > 0 || unmentioned.length > 0) {
      // `reason` is a backend-defined code (AttentionEventRejectionReason),
      // never user content, so it is safe to log; one sample is enough since
      // a batch is rejected for the same reason in practice.
      logInfo('[Daemon] Backend rejected attention events', {
        sessionId,
        count: response.rejected.length,
        skippedCount: unmentioned.length,
        reason: response.rejected[0]?.reason,
      });
    }
    if (
      response.rejected.some(
        (rejection) =>
          rejection.reason === AttentionEventRejectionReason.RecipientDisabled
      )
    ) {
      this.onRecipientDisabled?.(sessionId);
    }
    if (this.consecutiveFailures > 0) {
      this.consecutiveFailures = 0;
      this.onRecovered?.();
    }
    return 'continue';
  }

  /**
   * Backs off. A session whose batch has used up its attempts is deferred so
   * the queue behind it moves; during an outage every session ends up deferred
   * and they all get another round, so nothing is lost. Only a session that
   * keeps failing while other batches keep succeeding (a suspect) is retried
   * on the side, one attempt per such success, and dropped once it uses up
   * its attempts again; `onRecovered` still fires on the first success so
   * the snapshot lane re-asserts what a dropped batch carried.
   */
  private async handleTransientFailure({
    outbox,
    batch,
    status,
    cause,
  }: {
    outbox: AttentionOutbox;
    batch: readonly AttentionEvent[];
    status: number | undefined;
    cause: unknown;
  }): Promise<'retry'> {
    const sessionId = batch[0]!.sessionId;
    this.consecutiveFailures += 1;
    const failures = (this.failuresBySession.get(sessionId) ?? 0) + 1;
    this.failuresBySession.set(sessionId, failures);
    const base = Math.min(
      ATTENTION_PUBLISH_BACKOFF_MIN_MS * 2 ** (this.consecutiveFailures - 1),
      ATTENTION_PUBLISH_BACKOFF_MAX_MS
    );
    const delayMs = Math.round(base * (0.8 + this.random() * 0.4));
    const context = {
      sessionId,
      statusCode: status,
      count: batch.length,
      attempt: failures,
      cause,
    };
    if (failures < ATTENTION_PUBLISH_MAX_CONSECUTIVE_FAILURES) {
      if (this.suspectSessions.has(sessionId)) {
        this.deferredSessions.add(sessionId);
      }
      logWarn('[Daemon] Attention publish failed; backing off', {
        ...context,
        durationMs: delayMs,
      });
    } else if (this.suspectSessions.has(sessionId)) {
      await outbox.drop(batch.map((event) => event.eventId));
      this.settleSession(sessionId);
      // Ids and kinds are daemon-generated codes, never user content; they
      // ride on existing generic metadata fields (see LogMetadata).
      logWarn(
        '[Daemon] Attention dropped batch that kept failing while others succeeded',
        {
          ...context,
          keys: batch.map((event) => event.eventId),
          contentTypes: batch.map(
            (event) => `${event.requestKind}:${event.kind}`
          ),
        }
      );
    } else {
      this.deferredSessions.add(sessionId);
      this.failuresBySession.set(sessionId, 0);
      logWarn(
        '[Daemon] Attention deferred batch after repeated transient failures',
        context
      );
    }
    this.scheduleCycle(delayMs);
    return 'retry';
  }
}

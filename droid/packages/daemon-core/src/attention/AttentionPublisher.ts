import {
  ATTENTION_EVENT_BATCH_MAX,
  AttentionEventRejectionReason,
} from '@factory/common/api/inbox';
import { ACTIVE_ORGANIZATION_HEADER } from '@factory/droid-sdk-core/protocol/droid';
import { logInfo, logWarn, Metric, Metrics } from '@factory/logging';
import { buildAttentionEventsPath } from '@factory/utils/inbox';

import { isApiRequestPreconditionFailure } from '../services/ApiClient';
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

import type { CloudSessionSyncIneligibility } from '../server/handlers/enums';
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

/** A batch to publish and the outbox and organization it came from. */
type PendingBatch = {
  outbox: AttentionOutbox;
  organizationId: string;
  batch: AttentionEvent[];
};

function withoutActor(event: AttentionEvent): AttentionEvent {
  const { actor: _actor, ...rest } = event;
  return rest;
}

/** Counts what the backend said about each event of a batch it answered. */
function countPublished(
  batch: readonly AttentionEvent[],
  outcomes: Record<'accepted' | 'duplicate' | 'rejected', readonly string[]>
): void {
  const byId = new Map(batch.map((event) => [event.eventId, event]));
  for (const [outcome, eventIds] of Object.entries(outcomes)) {
    for (const eventId of eventIds) {
      const event = byId.get(eventId);
      if (!event) {
        continue;
      }
      Metrics.addToCounter(Metric.DAEMON_ATTENTION_PUBLISHED_COUNT, 1, {
        outcome,
        kind: event.kind,
        type: event.requestKind,
      });
    }
  }
}

/**
 * Drains {@link AttentionOutbox}es to the backend in per-session batches,
 * each outbox under the organization its sessions belong to.
 *
 * Runs at most one cycle at a time. Transient failures back off exponentially
 * with jitter. A batch that keeps failing is deferred (the other sessions'
 * queues drain ahead of it) and dropped only once another batch has got
 * through while it stayed stuck, which tells a poison batch apart from an
 * outage; permanent 4xx responses drop the batch at once, except a host
 * refusing the organization (451), which keeps it for a fresh route. A
 * rejected credential or a request the daemon cannot send at all pauses
 * publishing so a logged-out daemon does not hammer the API; a disabled
 * recipient or a missing host pauses just that organization's outboxes.
 * Events keep accumulating in the outbox while paused. A batch whose
 * session may no longer sync by the time it is sent is dropped instead, as the
 * transcript sync drops a queued write once consent is revoked; this is how
 * the persisted outbox is screened on restart too, since replay drains through
 * the same path.
 */
export class AttentionPublisher {
  private readonly apiClient: AttentionApiClient;

  private readonly resolveTarget: AttentionBackendTargetResolver;

  private readonly forgetTarget: ((organizationId: string) => void) | undefined;

  private readonly onRecovered: (() => void) | undefined;

  private readonly onRecipientDisabled: AttentionPublisherOptions['onRecipientDisabled'];

  private readonly resolveSessionCloudSyncIneligibility: (
    sessionId: string
  ) => Promise<CloudSessionSyncIneligibility | undefined>;

  private readonly onDroppedForSync:
    | ((sessionId: string, reason: CloudSessionSyncIneligibility) => void)
    | undefined;

  private readonly now: () => number;

  private readonly random: () => number;

  /** The outboxes being drained, each with the organization its events publish under. */
  private readonly outboxes = new Map<AttentionOutbox, string>();

  /** Where the next peek starts, so a busy outbox cannot starve the others. */
  private nextOutboxIndex = 0;

  /**
   * Organizations held back (recipient disabled, no host for them), and
   * until when; their outboxes keep accepting events and wait. Other
   * organizations' outboxes drain on: the gate is per organization.
   */
  private readonly pausedOrganizationsUntil = new Map<string, number>();

  /** The next cycle: an immediate one after a wake, or a backoff retry. */
  private timer: ReturnType<typeof setTimeout> | undefined;

  /**
   * Fires when the earliest organization pause holding queued events ends.
   * Kept apart from `timer` so a pause of hours never stands in for the
   * cycle a wake asks for.
   */
  private organizationResumeTimer: ReturnType<typeof setTimeout> | undefined;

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

  /**
   * Servers (by host, or by target when the client picks the host) that
   * refused a batch for its `actor` key; events bound for them are sent
   * without it. See `AttentionEventSchema.actor`.
   */
  private readonly targetsRejectingActor = new Set<string>();

  private cycleWaiters: Array<() => void> = [];

  constructor(options: AttentionPublisherOptions) {
    this.apiClient = options.apiClient;
    this.resolveTarget = options.resolveTarget;
    this.forgetTarget = options.forgetTarget;
    this.onRecovered = options.onRecovered;
    this.onRecipientDisabled = options.onRecipientDisabled;
    this.resolveSessionCloudSyncIneligibility =
      options.resolveSessionCloudSyncIneligibility;
    this.onDroppedForSync = options.onDroppedForSync;
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? Math.random;
  }

  /**
   * Adds an outbox to drain, publishing its events under `organizationId`.
   * A daemon runs sessions from several organizations at once (a switch in
   * the app does not stop the sessions of the organization left), so it
   * drains one outbox per organization, each under its own. Attaching an
   * outbox already draining is a no-op.
   */
  attach(outbox: AttentionOutbox, organizationId: string): void {
    if (this.outboxes.get(outbox) === organizationId) {
      return;
    }
    this.outboxes.set(outbox, organizationId);
    this.wake();
  }

  /**
   * Stops draining every outbox (the daemon runs as another user now); the
   * files are left intact for the user they belong to.
   */
  detachAll(): void {
    this.outboxes.clear();
    this.pausedOrganizationsUntil.clear();
    this.consecutiveFailures = 0;
    this.failuresBySession.clear();
    this.deferredSessions.clear();
    this.suspectSessions.clear();
  }

  private isOrganizationPaused(organizationId: string): boolean {
    return (
      (this.pausedOrganizationsUntil.get(organizationId) ?? 0) > this.now()
    );
  }

  /** The outboxes whose organization is not paused, in attach order. */
  private drainableOutboxes(): Array<[AttentionOutbox, string]> {
    return [...this.outboxes].filter(
      ([, organizationId]) => !this.isOrganizationPaused(organizationId)
    );
  }

  /** Events queued in outboxes that may publish now. */
  private queuedCount(): number {
    let count = 0;
    for (const [outbox] of this.drainableOutboxes()) {
      count += outbox.size();
    }
    return count;
  }

  /**
   * Holds one organization's outboxes for `durationMs` (its recipient is
   * disabled, or no host takes it); the others keep publishing. A longer
   * pause already in force is left alone.
   */
  pauseOrganization(
    organizationId: string,
    durationMs: number,
    reason: AttentionPublishPauseReason = AttentionPublishPauseReason.RecipientDisabled
  ): void {
    const until = this.now() + durationMs;
    if (until <= (this.pausedOrganizationsUntil.get(organizationId) ?? 0)) {
      return;
    }
    this.pausedOrganizationsUntil.set(organizationId, until);
    logInfo('[Daemon] Attention publishing paused for an organization', {
      reason,
      durationMs,
      orgId: organizationId,
    });
    if (!this.cycling && !this.stopped) {
      // Nothing else will wake an idle publisher when the pause ends.
      this.scheduleOrganizationResume();
    }
  }

  /** Arms a wake for when the earliest organization pause holding queued events ends. */
  private scheduleOrganizationResume(): void {
    this.clearOrganizationResumeTimer();
    let earliest: number | undefined;
    for (const [outbox, organizationId] of this.outboxes) {
      const until = this.pausedOrganizationsUntil.get(organizationId) ?? 0;
      if (
        until > this.now() &&
        outbox.size() > 0 &&
        (earliest === undefined || until < earliest)
      ) {
        earliest = until;
      }
    }
    if (earliest === undefined) {
      return;
    }
    this.organizationResumeTimer = setTimeout(() => {
      this.organizationResumeTimer = undefined;
      this.wake();
    }, earliest - this.now());
    this.organizationResumeTimer.unref?.();
  }

  private clearOrganizationResumeTimer(): void {
    if (this.organizationResumeTimer) {
      clearTimeout(this.organizationResumeTimer);
      this.organizationResumeTimer = undefined;
    }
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
    // The cycle re-arms the resume for whatever is still held when it ends.
    this.clearOrganizationResumeTimer();
    this.scheduleCycle(Math.max(0, this.pausedUntil - this.now()));
  }

  /**
   * Runs one immediate drain attempt and waits for it (or the timeout). Used at
   * shutdown so the events produced by session teardown reach the backend.
   */
  async flush(timeoutMs: number): Promise<void> {
    if (this.stopped) {
      return;
    }
    if (
      !this.cycling &&
      (this.queuedCount() === 0 || this.pausedUntil > this.now())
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
    this.clearOrganizationResumeTimer();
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
      while (!this.stopped) {
        if (this.pausedUntil > this.now()) {
          this.scheduleCycle(this.pausedUntil - this.now());
          return;
        }
        const next = this.nextBatch();
        if (!next) {
          this.scheduleOrganizationResume();
          return;
        }
        const outcome = await this.publishBatch(
          next.outbox,
          next.organizationId,
          next.batch
        );
        if (outcome === 'retry') {
          return;
        }
      }
    } finally {
      this.cycling = false;
      this.settleCycleWaiters();
    }
  }

  /** The next batch from any outbox, with the organization it publishes under. */
  private nextBatch(): PendingBatch | undefined {
    let next = this.peekBatch(this.deferredSessions);
    if (!next && this.queuedCount() > 0) {
      // Every queued session is deferred, so there is no other batch left to
      // prove the backend reachable: give them all another round, and forget
      // that they were ever suspect, so a drop can only happen while other
      // batches keep succeeding in between.
      this.deferredSessions.clear();
      this.suspectSessions.clear();
      next = this.peekBatch();
    }
    if (!next) {
      this.failuresBySession.clear();
      this.suspectSessions.clear();
      return undefined;
    }
    return {
      ...next,
      batch: takeWithinByteBudget(
        next.batch,
        ATTENTION_INGEST_ARRAY_BUDGET_BYTES
      ),
    };
  }

  /**
   * Round-robin over the outboxes that may publish, starting after the one
   * the previous batch came from, so two busy organizations drain in turns.
   */
  private peekBatch(
    excludeSessions?: ReadonlySet<string>
  ): PendingBatch | undefined {
    const outboxes = this.drainableOutboxes();
    for (let step = 0; step < outboxes.length; step += 1) {
      const index = (this.nextOutboxIndex + step) % outboxes.length;
      const [outbox, organizationId] = outboxes[index]!;
      const batch = outbox.peekBatchBySession(
        ATTENTION_EVENT_BATCH_MAX,
        excludeSessions
      );
      if (batch.length > 0) {
        this.nextOutboxIndex = (index + 1) % outboxes.length;
        return { outbox, organizationId, batch };
      }
    }
    return undefined;
  }

  /** Forgets a session's failure history once its head batch is acked or dropped. */
  private settleSession(sessionId: string): void {
    this.failuresBySession.delete(sessionId);
    this.deferredSessions.delete(sessionId);
    this.suspectSessions.delete(sessionId);
  }

  /**
   * Why the session's events must stay on this machine right now, or
   * `undefined` when they may go. The cycle runs unawaited, so a resolver
   * that throws must not take the daemon down; the batch was admitted when
   * it was queued, so it is sent.
   */
  private async syncIneligibility(
    sessionId: string
  ): Promise<CloudSessionSyncIneligibility | undefined> {
    try {
      return await this.resolveSessionCloudSyncIneligibility(sessionId);
    } catch (error) {
      logWarn('[Daemon] Attention sync check failed; sending the batch', {
        sessionId,
        cause: error,
      });
      return undefined;
    }
  }

  /**
   * Drops a batch whose session no longer syncs. Only this session's events
   * go; nothing reached the backend, so there is no failure to count and no
   * reason to pause the other sessions.
   */
  private async dropForSync(
    outbox: AttentionOutbox,
    batch: AttentionEvent[],
    ineligibility: CloudSessionSyncIneligibility
  ): Promise<'continue'> {
    const sessionId = batch[0]!.sessionId;
    await outbox.drop(batch.map((event) => event.eventId));
    this.settleSession(sessionId);
    logInfo(
      '[Daemon] Dropping queued attention events for a session that no longer syncs',
      {
        sessionId,
        reason: ineligibility,
        count: batch.length,
      }
    );
    this.onDroppedForSync?.(sessionId, ineligibility);
    return 'continue';
  }

  /**
   * `retryingWithoutActor` marks the resend that follows a 400 on a batch
   * carrying `actor`: the key is stripped for this one attempt, and the
   * server is remembered as refusing it only once that resend gets through.
   */
  private async publishBatch(
    outbox: AttentionOutbox,
    organizationId: string,
    batch: AttentionEvent[],
    retryingWithoutActor = false
  ): Promise<'continue' | 'retry'> {
    const sessionId = batch[0]!.sessionId;
    const batchIds = batch.map((event) => event.eventId);

    // Asked before routing, so a session that no longer syncs costs no
    // lookup, and again once the route is known: resolving it can wait on a
    // whoami call, and the answer must be the one in force as the batch
    // leaves.
    const queuedIneligibility = await this.syncIneligibility(sessionId);
    if (queuedIneligibility !== undefined) {
      return await this.dropForSync(outbox, batch, queuedIneligibility);
    }

    let response: AttentionEventBatchResponse;
    let server: string | undefined;
    let events = batch;
    try {
      const route = await this.resolveTarget(organizationId);
      if (!route) {
        // No host takes this organization right now (no credential, or one
        // it does not admit). Its events wait; the other organizations go on.
        this.pauseOrganization(
          organizationId,
          ATTENTION_PUBLISH_AUTH_PAUSE_MS,
          AttentionPublishPauseReason.Unrouted
        );
        return 'continue';
      }
      const ineligibility = await this.syncIneligibility(sessionId);
      if (ineligibility !== undefined) {
        return await this.dropForSync(outbox, batch, ineligibility);
      }
      server = route.baseUrl ?? route.target;
      if (retryingWithoutActor || this.targetsRejectingActor.has(server)) {
        events = batch.map(withoutActor);
      }
      const raw = await this.apiClient.request<
        AttentionEventBatchResponse,
        AttentionEventBatchRequest
      >(buildAttentionEventsPath(sessionId), {
        method: 'POST',
        headers: { [ACTIVE_ORGANIZATION_HEADER]: organizationId },
        body: { events },
        target: route.target,
        ...(route.baseUrl !== undefined && { baseUrl: route.baseUrl }),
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
      // The event contract is strict, so a server older than `actor` refuses
      // the whole batch for it. The batch is resent without the key; only if
      // that gets through is the server remembered as not taking it (so a 400
      // for some other reason does not strip attribution from later batches).
      // A daemon restart probes again.
      if (
        status === 400 &&
        server !== undefined &&
        events.some((event) => event.actor !== undefined)
      ) {
        logInfo('[Daemon] Attention server rejected resolver attribution', {
          sessionId,
          host: server,
          count: batch.length,
        });
        return await this.publishBatch(outbox, organizationId, batch, true);
      }
      // The host serves another region than the organization's: the route
      // was wrong (stale, or the organization moved). The batch is kept, the
      // route forgotten, and the organization tried again on a fresh lookup
      // after a pause; dropping would lose what no snapshot re-asserts.
      if (status === 451) {
        this.forgetTarget?.(organizationId);
        logWarn('[Daemon] Attention host refused the organization', {
          sessionId,
          statusCode: status,
          host: server,
          orgId: organizationId,
        });
        this.pauseOrganization(
          organizationId,
          ATTENTION_PUBLISH_AUTH_PAUSE_MS,
          AttentionPublishPauseReason.Unrouted
        );
        return 'continue';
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

    if (retryingWithoutActor && server !== undefined) {
      this.targetsRejectingActor.add(server);
    }
    const acked = [...response.accepted, ...response.duplicates];
    const rejectedIds = response.rejected.map((rejection) => rejection.eventId);
    const mentioned = new Set([...acked, ...rejectedIds]);
    const unmentioned = batchIds.filter((eventId) => !mentioned.has(eventId));
    countPublished(batch, {
      accepted: response.accepted,
      duplicate: response.duplicates,
      rejected: rejectedIds,
    });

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
      this.onRecipientDisabled?.(
        sessionId,
        organizationId,
        response.retryAfterMs
      );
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

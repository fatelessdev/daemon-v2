import { randomUUID } from 'crypto';
import { isDeepStrictEqual } from 'util';

import { withoutMinimumProtocolVersion } from '@factory/droid-sdk-core/protocol/shared';
import {
  getRequestStore,
  logException,
  logInfo,
  logWarn,
  Metrics,
  runWithAttribution,
} from '@factory/logging';

import { CronRegistry, cronExpiryMs } from './CronRegistry';

import type { CronHandOff } from './handOff/types';
import type { CronRecordPatch } from './types';
import type { CronRecord } from '@factory/droid-sdk-core/protocol/daemon';

interface CronRuntimeOptions {
  registry: CronRegistry;
  /**
   * One attempt to hand a fire's prompt to its session. Every attempt of one
   * fire carries the same `fireId`; `canSend` says whether the fire may
   * still send, for an attempt that awaits before it does. Never rejects.
   */
  onSessionPrompt: (
    cron: CronRecord,
    fireId: string,
    canSend: () => boolean
  ) => Promise<CronHandOff>;
  /** The fire ended, delivered or not; no attempt of it follows. */
  onFireEnded?: (cronId: string, fireId: string) => void;
  canRegister?: (cron: CronRecord) => boolean;
  /** Retry host ownership before reading it; pending acquisitions do not grant ownership. */
  beforeSync?: () => void;
  /**
   * Whether this runtime owns the session, or may reopen it on a Computer.
   * Session-scope crons are only registered and fired by the runtime that
   * owns their session. The crons store on disk is shared by every CLI
   * process (each TUI session spawns `droid exec` worker processes that boot
   * their own runtime), so acting on unowned crons kills other processes'
   * schedules (CLI-1197).
   */
  ownsSession: (sessionId: string) => boolean;
  /**
   * Whether a close of the session is in flight. Its crons stop firing from
   * the moment a close begins: the worker stays registered while its
   * shutdown hooks run, so ownership alone would still admit the prompt.
   */
  isSessionClosing: (sessionId: string) => boolean;
  /**
   * How late a boundary that passed without a tick may still be delivered,
   * once. Defaults to the late-callback grace, so a laptop that slept
   * through boundaries does not catch up on them.
   */
  lateDeliveryWindowMs?: number;
}

type BunCronJob = {
  stop(): BunCronJob;
  unref(): BunCronJob;
};

interface RegisteredCronJob {
  job: BunCronJob;
  expression: string;
}

interface FireOptions {
  bypassFirstFireGuard?: boolean;
  scheduledBoundary?: boolean;
  /**
   * The record a registration found owing its boundary. The catch-up is
   * delivered only while the record is still exactly this one.
   */
  catchUpBasis?: CronRecord;
}

const CRON_RUNTIME_METRIC = 'daemon_cron_runtime_count';

const FIRST_FIRE_GRACE_MS = 30_000;
const FIRST_FIRE_GUARD_BUFFER_MS = 5_000;
const MISSED_TICK_GRACE_MS = 30_000;
const WATCHDOG_INTERVAL_MS = 30_000;
/**
 * Bun.cron and setInterval deadlines run on a clock that stops while the
 * process is frozen (a paused Computer, a sleeping laptop), so after a resume
 * every job fires late by the length of the freeze. A watchdog tick that lands
 * further than this off its interval measures such a freeze, or a wall-clock
 * step; either way the jobs are re-armed from the wall clock.
 */
const CLOCK_JUMP_TOLERANCE_MS = 5_000;
/** Waits before each retry of a retryable hand-off; the length caps the retries. */
const HAND_OFF_RETRY_DELAYS_MS = [2_000, 10_000] as const;

function logRuntimeEvent(cron: CronRecord, status: string): void {
  Metrics.addToCounter(CRON_RUNTIME_METRIC, 1, {
    source: cron.source,
    status,
    type: cron.kind,
  });
}

function lifetimePassed(cron: CronRecord): boolean {
  return Date.now() >= cronExpiryMs(cron);
}

// The user edits a cron's schedule and payload; the runtime's own writes move
// only its anchors, status and stats.
function scheduleEdited(before: CronRecord, after: CronRecord): boolean {
  return (
    before.schedule.expression !== after.schedule.expression ||
    before.schedule.recurring !== after.schedule.recurring
  );
}

function payloadEdited(before: CronRecord, after: CronRecord): boolean {
  return !isDeepStrictEqual(before.payload, after.payload);
}

/** The schedule with no boundary anchored, for the next sync to register. */
function unanchored(cron: CronRecord): CronRecord['schedule'] {
  return {
    ...cron.schedule,
    nextRunAt: undefined,
    firstFireGuardUntil: undefined,
  };
}

function nextBoundary(cron: CronRecord): CronRecord['schedule'] {
  return {
    ...cron.schedule,
    nextRunAt: Bun.cron.parse(cron.schedule.expression)?.toISOString(),
    firstFireGuardUntil: undefined,
  };
}

/**
 * Fires session crons at their cron boundaries. One boundary is one delivery:
 * the prompt is handed to the session as a steering message at tick time
 * (the session runs it as a turn when idle and folds it into the running turn
 * otherwise), the fire counts once the hand-off is acknowledged, and the next
 * boundary is always the next future one. A hand-off that fails retryably is
 * attempted again, at most twice, before the fire settles with its error; one
 * whose session is gone errors the cron. A boundary that passed without a
 * tick (a cold start, a thaw, a dead timer) is delivered once while it is at
 * most `lateDeliveryWindowMs` late, and dropped after that. Local ticks without
 * a live client are skipped; the primary Computer daemon may reopen its
 * session at fire time.
 */
export class CronRuntime {
  private readonly registry: CronRegistry;

  private readonly onSessionPrompt: CronRuntimeOptions['onSessionPrompt'];

  private readonly onFireEnded: CronRuntimeOptions['onFireEnded'];

  private readonly canRegister?: (cron: CronRecord) => boolean;

  private readonly beforeSync?: () => void;

  private readonly ownsSession: (sessionId: string) => boolean;

  private readonly isSessionClosing: (sessionId: string) => boolean;

  private readonly lateDeliveryWindowMs: number;

  private readonly jobs = new Map<string, RegisteredCronJob>();

  private readonly pendingImmediateFires = new Set<string>();

  /**
   * The fire this runtime is handing off right now, per cron id, as the
   * token of that attempt. `closed` records a close of its session seen
   * since the claim: a close can begin and end while an attempt awaits, and
   * the fire must not outlive it.
   */
  private readonly inFlightFires = new Map<
    string,
    { sessionId: string; closed: boolean }
  >();

  private watchdog: ReturnType<typeof setInterval> | undefined;

  private stopped = false;

  private reconciling = false;

  private resyncRequested = false;

  constructor(options: CronRuntimeOptions) {
    this.registry = options.registry;
    this.onSessionPrompt = options.onSessionPrompt;
    this.onFireEnded = options.onFireEnded;
    this.canRegister = options.canRegister;
    this.beforeSync = options.beforeSync;
    this.ownsSession = options.ownsSession;
    this.isSessionClosing = options.isSessionClosing;
    this.lateDeliveryWindowMs = Math.max(
      0,
      options.lateDeliveryWindowMs ?? MISSED_TICK_GRACE_MS
    );
  }

  start(): void {
    this.stopped = false;
    this.startWatchdog();
    this.sync();
  }

  stop(): void {
    this.stopped = true;
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = undefined;
    }
    for (const registered of this.jobs.values()) {
      registered.job.stop();
    }
    this.jobs.clear();
    this.pendingImmediateFires.clear();
    // A hand-off still awaited is no longer this runtime's to settle; after a
    // restart its record is recovered like any interrupted one.
    this.inFlightFires.clear();
  }

  sync(): void {
    this.reconcileOrLog(undefined);
  }

  /**
   * A reconcile can ask for another (a catch-up it starts finds the record
   * moved); that request runs as a further pass once this one ends, never as
   * a pass nested inside it.
   */
  private reconcileOrLog(clockJumpMs: number | undefined): void {
    if (this.stopped) return;
    for (const fire of this.inFlightFires.values()) {
      if (this.isSessionClosing(fire.sessionId)) fire.closed = true;
    }
    if (this.reconciling) {
      this.resyncRequested = true;
      return;
    }
    this.reconciling = true;
    try {
      let jumpMs = clockJumpMs;
      do {
        this.resyncRequested = false;
        this.reconcile(jumpMs);
        jumpMs = undefined;
      } while (this.resyncRequested && !this.stopped);
    } catch (error) {
      // A registry write can fail, for one when its lock times out behind a
      // wedged writer. Callers are the watchdog timer and session open and
      // close paths, none of which can act on it; the next watchdog tick
      // reconciles from the records as they then are.
      logException(error, '[Automation] Cron sync failed');
    } finally {
      this.reconciling = false;
    }
  }

  private reconcile(clockJumpMs: number | undefined): void {
    this.beforeSync?.();
    // A held cron's job says whether its boundary is still owed, so the jobs
    // a clock jump invalidated drop only once held crons have retired.
    this.retireHeldCrons();
    if (clockJumpMs !== undefined) this.dropJobs(clockJumpMs);
    this.recoverStaleRunningCrons();
    this.expireLapsedCrons();

    const runtimeCrons = this.registry.listRuntimeCrons();

    const runtimeCronById = new Map(
      runtimeCrons.map((cron) => [cron.id, cron])
    );

    for (const [cronId, registered] of this.jobs) {
      const cron = runtimeCronById.get(cronId);
      // A job without a valid anchor (a schedule update dropped it, or a
      // writer left it malformed) is re-registered so lateness stays
      // detectable.
      if (
        !cron ||
        (cron.status !== 'active' && cron.status !== 'running') ||
        !this.shouldRegister(cron) ||
        registered.expression !== cron.schedule.expression ||
        this.lateness(cron) === undefined ||
        this.missedTick(cron)
      ) {
        registered.job.stop();
        this.jobs.delete(cronId);
      }
    }

    for (const cron of runtimeCrons) {
      if (cron.status !== 'active') {
        continue;
      }

      if (this.pendingImmediateFires.has(cron.id)) {
        continue;
      }

      if (!this.shouldRegister(cron)) {
        continue;
      }

      if (this.jobs.has(cron.id)) {
        continue;
      }
      this.register(cron);
    }

    for (const cronId of this.pendingImmediateFires) {
      const cron = runtimeCronById.get(cronId);
      if (!cron || cron.status !== 'active') {
        this.pendingImmediateFires.delete(cronId);
        continue;
      }
      if (!this.shouldRegister(cron)) {
        continue;
      }

      const registered = this.jobs.get(cronId);
      if (registered) {
        registered.job.stop();
        this.jobs.delete(cronId);
      }
      this.pendingImmediateFires.delete(cronId);
      this.fireAndLog(cronId, { bypassFirstFireGuard: true });
    }
  }

  async fireNow(cronId: string): Promise<void> {
    const cron = this.registry.getCron(cronId);
    if (!cron || cron.status !== 'active') {
      return;
    }
    // Queue while stopped (startup before `start()`) or unowned so `start()` /
    // `sync()` delivers the requested first run; `stop()` clears on shutdown.
    if (this.stopped || !this.shouldRegister(cron)) {
      this.pendingImmediateFires.add(cronId);
      return;
    }

    this.pendingImmediateFires.delete(cronId);
    await this.fire(cronId, { bypassFirstFireGuard: true });
  }

  private fireAndLog(cronId: string, options: FireOptions = {}): void {
    void this.fire(cronId, options).catch((error) => {
      logException(error, '[Automation] Detached cron fire failed', {
        externalId: cronId,
      });
    });
  }

  private startWatchdog(): void {
    if (this.watchdog) {
      return;
    }

    let lastTickAt = Date.now();
    this.watchdog = setInterval(() => {
      const now = Date.now();
      const driftMs = now - lastTickAt - WATCHDOG_INTERVAL_MS;
      lastTickAt = now;
      this.reconcileOrLog(
        Math.abs(driftMs) > CLOCK_JUMP_TOLERANCE_MS ? driftMs : undefined
      );
    }, WATCHDOG_INTERVAL_MS);
    this.watchdog.unref?.();
  }

  /**
   * Drops every job, whose timer the clock jump left pointing at the wrong
   * wall time. The rest of the reconcile registers each again, which delivers
   * a boundary the freeze left owed.
   */
  private dropJobs(driftMs: number): void {
    logInfo('[Automation] Clock jumped; re-arming cron jobs', {
      durationMs: driftMs,
      count: this.jobs.size,
    });
    for (const registered of this.jobs.values()) {
      registered.job.stop();
    }
    this.jobs.clear();
  }

  /**
   * A registered job whose boundary passed without a tick has stopped
   * ticking (a freeze spanned the boundary, or Bun.cron lost the job). The
   * watchdog replaces it, and registering it again delivers the boundary if
   * it is still owed.
   */
  private missedTick(cron: CronRecord): boolean {
    const lateness = this.lateness(cron);
    return (
      cron.status === 'active' &&
      lateness !== undefined &&
      lateness > MISSED_TICK_GRACE_MS
    );
  }

  /** Whether the cron's anchored boundary has arrived. */
  private boundaryDue(cron: CronRecord): boolean {
    const lateness = this.lateness(cron);
    return lateness !== undefined && lateness >= 0;
  }

  /** Whether the cron's anchored boundary has arrived and may still be delivered. */
  private owed(cron: CronRecord): boolean {
    const lateness = this.lateness(cron);
    return (
      lateness !== undefined &&
      lateness >= 0 &&
      lateness <= this.lateDeliveryWindowMs
    );
  }

  /** Milliseconds since the cron's anchored boundary; undefined when none. */
  private lateness(cron: CronRecord): number | undefined {
    if (!cron.schedule.nextRunAt) {
      return undefined;
    }
    const nextRunTime = new Date(cron.schedule.nextRunAt).getTime();
    if (Number.isNaN(nextRunTime)) {
      return undefined;
    }
    return Date.now() - nextRunTime;
  }

  /**
   * Writes `patch` only if the record is still the version `basis` was read
   * as. Otherwise another writer moved it, nothing is written, and the next
   * sync decides again from the record as it now is.
   */
  private commit(basis: CronRecord, patch: CronRecordPatch): CronRecord | null {
    return this.registry.updateCron(basis.id, (current) =>
      isDeepStrictEqual(current, basis) ? patch : undefined
    );
  }

  /**
   * `held` is retired: nothing in this runtime writes it, but an older
   * daemon sharing the store may still hold this runtime's session crons.
   * The owner is authoritative for its sessions' crons, so such records
   * resume: a cron this runtime has a job for keeps that job's boundary,
   * any other resumes against its next future boundary.
   */
  private retireHeldCrons(): void {
    for (const cron of this.registry.listHeldSessionCrons()) {
      if (!this.ownsSession(cron.scope.sessionId)) {
        continue;
      }
      const registered = this.jobs.has(cron.id);
      // A one-shot whose only boundary passed while held is gone, not due
      // at the next matching time. One this runtime has a job for is still
      // owed its boundary inside the late-delivery window.
      const elapsed =
        this.boundaryDue(cron) && (!registered || !this.owed(cron));
      if (!cron.schedule.recurring && elapsed) {
        if (this.commit(cron, { status: 'expired' })) {
          logRuntimeEvent(cron, 'fire_expired');
        }
        continue;
      }
      const retired = this.commit(cron, {
        status: 'active',
        schedule: registered ? cron.schedule : unanchored(cron),
      });
      if (retired) {
        logInfo('[Automation] Retired held cron', { externalId: cron.id });
      }
    }
  }

  /**
   * A cron past its lifetime, or a one-shot whose only boundary passed beyond
   * the late-delivery window, has nothing left to wait for; re-registering it
   * would deliver it at the next matching time instead. A one-shot still owed
   * its boundary is left for its job or its registration to deliver.
   */
  private expireLapsedCrons(): void {
    for (const cron of this.registry.listRuntimeCrons()) {
      if (cron.status !== 'active' || !this.ownsSession(cron.scope.sessionId)) {
        continue;
      }
      const missedOnlyBoundary =
        !cron.schedule.recurring && this.boundaryDue(cron) && !this.owed(cron);
      if (!lifetimePassed(cron) && !missedOnlyBoundary) {
        continue;
      }
      if (!this.commit(cron, { status: 'expired' })) {
        continue;
      }
      const registered = this.jobs.get(cron.id);
      if (registered) {
        registered.job.stop();
        this.jobs.delete(cron.id);
      }
      logRuntimeEvent(cron, 'fire_expired');
    }
  }

  /**
   * `running` only means "a hand-off is in flight in the owning runtime".
   * A process that died in that window leaves the record `running` with
   * nobody to finish it; the owner that loads the session next re-arms it
   * against a future boundary. Nothing here touches a fire this runtime is
   * still awaiting, nor another runtime's sessions.
   */
  private recoverStaleRunningCrons(): void {
    for (const cron of this.registry.listRuntimeCrons()) {
      if (
        cron.status !== 'running' ||
        this.inFlightFires.has(cron.id) ||
        !this.ownsSession(cron.scope.sessionId)
      ) {
        continue;
      }
      // A one-shot's only occurrence was the interrupted attempt.
      if (!cron.schedule.recurring) {
        if (this.commit(cron, { status: 'expired' })) {
          logRuntimeEvent(cron, 'fire_expired');
        }
        continue;
      }
      const recovered = this.commit(cron, {
        status: 'active',
        schedule: unanchored(cron),
      });
      if (recovered) {
        logInfo('[Automation] Recovered stale running cron', {
          externalId: cron.id,
        });
      }
    }
  }

  private shouldRegister(cron: CronRecord): boolean {
    if (
      this.isSessionClosing(cron.scope.sessionId) ||
      !this.ownsSession(cron.scope.sessionId)
    ) {
      return false;
    }

    return this.canRegister?.(cron) ?? true;
  }

  private register(scheduledCron: CronRecord): void {
    // Delivering the boundary re-anchors the cron; a later sync registers it.
    if (this.owed(scheduledCron)) {
      this.fireAndLog(scheduledCron.id, {
        scheduledBoundary: true,
        catchUpBasis: scheduledCron,
      });
      return;
    }
    let next: Date | null;
    try {
      next = Bun.cron.parse(scheduledCron.schedule.expression);
    } catch (error) {
      logWarn('[Automation] Failed to register cron', {
        externalId: scheduledCron.id,
        cause: error,
      });
      this.commit(scheduledCron, {
        status: 'error',
        stats: {
          ...scheduledCron.stats,
          lastError: error instanceof Error ? error.message : String(error),
        },
      });
      return;
    }
    // Grace protects creation, not process-local registration after a restart
    // or ownership transfer. An explicit first run has already opted in.
    const msAfterCreation = next
      ? next.getTime() - new Date(scheduledCron.createdAt).getTime()
      : undefined;
    const guardUntil =
      scheduledCron.stats.lastRunAt === undefined &&
      next &&
      msAfterCreation !== undefined &&
      msAfterCreation > 0 &&
      msAfterCreation < FIRST_FIRE_GRACE_MS
        ? new Date(next.getTime() + FIRST_FIRE_GUARD_BUFFER_MS).toISOString()
        : undefined;
    const anchored = this.commit(scheduledCron, {
      schedule: {
        ...scheduledCron.schedule,
        nextRunAt: next?.toISOString(),
        firstFireGuardUntil: guardUntil,
      },
    });
    // Another writer moved the record; the next sync registers it from
    // the record as it now is.
    if (!anchored) return;
    const job = Bun.cron(scheduledCron.schedule.expression, () => {
      this.fireAndLog(scheduledCron.id, { scheduledBoundary: true });
    }).unref();
    this.jobs.set(scheduledCron.id, {
      job,
      expression: scheduledCron.schedule.expression,
    });
    logInfo('[Automation] Registered cron', {
      externalId: scheduledCron.id,
      type: scheduledCron.kind,
    });
  }

  private skipBoundary(
    cron: CronRecord,
    nextScheduledBoundary: CronRecord['schedule'] | undefined,
    skippedEvent: string,
    resync: boolean
  ): void {
    if (cron.schedule.recurring) {
      const skipped = this.commit(cron, {
        schedule: nextScheduledBoundary ?? nextBoundary(cron),
      });
      if (skipped) {
        logRuntimeEvent(cron, skippedEvent);
      }
      if (resync) this.sync();
    } else if (this.commit(cron, { status: 'expired' })) {
      logRuntimeEvent(cron, 'fire_expired');
    } else if (resync) {
      this.sync();
    }
  }

  private async fire(cronId: string, options: FireOptions = {}): Promise<void> {
    if (this.stopped) return;
    const cron = this.registry.getCron(cronId);
    if (!cron) {
      return;
    }
    // A write since the registration read (an edit, another runtime's claim)
    // decides the catch-up again from the record as it now is. A catch-up
    // that moved the record without claiming it has no job yet either, so it
    // syncs too. `commit` returns null only when the record moved; a lock
    // timeout throws out of here instead, so none of these syncs can spin.
    if (
      options.catchUpBasis &&
      !isDeepStrictEqual(cron, options.catchUpBasis)
    ) {
      this.sync();
      return;
    }
    // Ownership may have moved to another process after this job registered.
    if (this.canRegister?.(cron) === false) return;
    const nextScheduledBoundary =
      options.scheduledBoundary && cron.schedule.recurring
        ? nextBoundary(cron)
        : undefined;
    if (cron.status === 'running') {
      if (nextScheduledBoundary) {
        this.commit(cron, { schedule: nextScheduledBoundary });
      }
      return;
    }
    // An older process's startup sweep may hold a live session's cron just
    // before its boundary; the owner still delivers that boundary.
    const reclaimHeld =
      cron.status === 'held' &&
      options.scheduledBoundary === true &&
      this.shouldRegister(cron);
    if (cron.status !== 'active' && !reclaimHeld) {
      return;
    }

    if (lifetimePassed(cron)) {
      if (this.commit(cron, { status: 'expired' })) {
        logRuntimeEvent(cron, 'fire_expired');
      }
      return;
    }

    const guardUntil = cron.schedule.firstFireGuardUntil;
    if (
      !options.bypassFirstFireGuard &&
      guardUntil &&
      Date.now() < new Date(guardUntil).getTime()
    ) {
      this.skipBoundary(
        cron,
        nextScheduledBoundary,
        'fire_skipped_grace',
        Boolean(options.catchUpBasis)
      );
      return;
    }

    // A callback that wakes beyond the late-delivery window (the process was
    // suspended) is the missed tick the watchdog would have dropped; the
    // callback running first must not turn it into a catch-up delivery.
    const lateness = this.lateness(cron);
    if (
      options.scheduledBoundary &&
      (cron.status === 'active' || reclaimHeld) &&
      lateness !== undefined &&
      lateness > this.lateDeliveryWindowMs
    ) {
      this.skipBoundary(
        cron,
        nextScheduledBoundary,
        'fire_skipped_late',
        Boolean(options.catchUpBasis)
      );
      return;
    }

    // A tick that falls while the session has no live client is this
    // runtime's to skip, not to defer: a recurring cron anchors to a future
    // boundary and a one-shot has had its only occurrence.
    if (!this.shouldRegister(cron)) {
      this.skipBoundary(
        cron,
        nextScheduledBoundary,
        'fire_skipped_unowned',
        false
      );
      return;
    }

    const startedAt = new Date().toISOString();
    const claimed = this.commit(cron, {
      status: 'running',
      ...(nextScheduledBoundary
        ? { schedule: nextScheduledBoundary }
        : undefined),
      stats: {
        ...cron.stats,
        lastRunAt: startedAt,
      },
    });
    if (!claimed) {
      if (options.catchUpBasis) this.sync();
      return;
    }
    logRuntimeEvent(cron, 'fire_started');
    // The message id of every hand-off attempt, so the worker admits a
    // retried copy once.
    const fireId = randomUUID();
    const fire = { sessionId: cron.scope.sessionId, closed: false };
    this.inFlightFires.set(cron.id, fire);
    // A pause and resume, or another runtime, may claim a newer attempt while
    // this one is in flight; only the newest attempt settles the record.
    // `stop()` clears the token, so a stopped runtime retries and writes
    // nothing but a delivery's count.
    const ownsAttempt = (latest: CronRecord): boolean =>
      this.inFlightFires.get(cron.id) === fire &&
      latest.stats.lastRunAt === startedAt;
    // Whatever moved the record or the runtime since the claim decides the
    // fire; the settlement reads it again under the lock.
    const canSend = (): boolean => {
      const latest = this.registry.getCron(cron.id);
      return Boolean(
        latest &&
        ownsAttempt(latest) &&
        !fire.closed &&
        latest.status === 'running' &&
        !lifetimePassed(latest) &&
        !scheduleEdited(latest, claimed) &&
        !payloadEdited(latest, claimed) &&
        this.canRegister?.(latest) !== false &&
        this.shouldRegister(latest)
      );
    };

    try {
      // A fire is the daemon's automation, in whichever request's scope it
      // starts: that request's caller takes no part in the turn, so its
      // minimum protocol version is asked of no worker.
      const outcome = await runWithAttribution(
        withoutMinimumProtocolVersion(getRequestStore()?.requestAttribution),
        async () => {
          let current = await this.onSessionPrompt(cron, fireId, canSend);
          for (const delayMs of HAND_OFF_RETRY_DELAYS_MS) {
            if (current.status !== 'retryable') break;
            await new Promise<void>((resolve) => {
              setTimeout(resolve, delayMs).unref?.();
            });
            if (!canSend()) break;
            logRuntimeEvent(cron, 'fire_retried');
            const retried = await this.onSessionPrompt(cron, fireId, canSend);
            // A retry that could not go out leaves the fire failed as it was.
            if (retried.status === 'skipped') break;
            current = retried;
          }
          return current;
        }
      );

      const delivered = outcome.status === 'delivered';
      const completedAt = new Date().toISOString();
      let event: string | undefined;
      const settled = this.registry.updateCron(cron.id, (latest) => {
        // Another host owns the session now, and with it the record.
        if (!delivered && this.canRegister?.(latest) === false) {
          return undefined;
        }
        // The prompt still reached the session, and the counter says how
        // many did; the newer attempt owns everything else.
        if (!ownsAttempt(latest)) {
          return delivered
            ? {
                stats: {
                  ...latest.stats,
                  fireCount: latest.stats.fireCount + 1,
                },
              }
            : undefined;
        }
        // Only a delivery proves recovery: a skipped tick leaves an earlier
        // failure visible.
        const stats = {
          ...latest.stats,
          lastCompletedAt: completedAt,
          ...(delivered
            ? { fireCount: latest.stats.fireCount + 1, lastError: undefined }
            : undefined),
          ...('error' in outcome ? { lastError: outcome.error } : undefined),
        };
        // A pause, cancel, or foreign status write that landed during the
        // hand-off stands; a failure is recorded beside it.
        if (latest.status !== 'running') {
          return { stats };
        }
        // The session is gone, whatever schedule the user asked for. Errored
        // rather than expired, so the loop stays listed with its reason.
        if (outcome.status === 'permanent') {
          event = 'fire_failed';
          return { status: 'error', schedule: unanchored(latest), stats };
        }
        event = delivered
          ? 'fire_completed'
          : outcome.status === 'skipped'
            ? 'fire_skipped'
            : 'fire_failed';
        // The user rescheduled the cron during the hand-off; the schedule they
        // asked for arms, a one-shot's new time included.
        if (scheduleEdited(latest, claimed)) {
          return { status: 'active', schedule: unanchored(latest), stats };
        }
        // A one-shot whose every attempt failed stays listed with its error.
        if (!latest.schedule.recurring && outcome.status === 'retryable') {
          return { status: 'error', schedule: unanchored(latest), stats };
        }
        if (!latest.schedule.recurring) {
          event = 'fire_expired';
          return { status: 'expired', stats };
        }
        return { status: 'active', schedule: nextBoundary(latest), stats };
      });
      if (settled && event) {
        logRuntimeEvent(settled, event);
      }
    } finally {
      this.onFireEnded?.(cron.id, fireId);
      if (this.inFlightFires.get(cron.id) === fire) {
        this.inFlightFires.delete(cron.id);
        const existing = this.jobs.get(cron.id);
        if (existing) {
          existing.job.stop();
          this.jobs.delete(cron.id);
        }
        this.sync();
      }
    }
  }
}

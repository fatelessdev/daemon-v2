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

import type { CronRecordPatch } from './types';
import type { CronRecord } from '@factory/droid-sdk-core/protocol/daemon';

interface CronRuntimeOptions {
  registry: CronRegistry;
  /** Delivers one tick; resolves true when the prompt reached the session. */
  onSessionPrompt: (cron: CronRecord) => Promise<boolean>;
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
 * boundary is always the next future one. Local ticks without a live client
 * are skipped; the primary Computer daemon may reopen its session at fire time.
 */
export class CronRuntime {
  private readonly registry: CronRegistry;

  private readonly onSessionPrompt: (cron: CronRecord) => Promise<boolean>;

  private readonly canRegister?: (cron: CronRecord) => boolean;

  private readonly beforeSync?: () => void;

  private readonly ownsSession: (sessionId: string) => boolean;

  private readonly isSessionClosing: (sessionId: string) => boolean;

  private readonly jobs = new Map<string, RegisteredCronJob>();

  private readonly pendingImmediateFires = new Set<string>();

  /** Cron ids whose hand-off this runtime is awaiting right now. */
  private readonly inFlightFires = new Set<string>();

  private watchdog: ReturnType<typeof setInterval> | undefined;

  private stopped = false;

  constructor(options: CronRuntimeOptions) {
    this.registry = options.registry;
    this.onSessionPrompt = options.onSessionPrompt;
    this.canRegister = options.canRegister;
    this.beforeSync = options.beforeSync;
    this.ownsSession = options.ownsSession;
    this.isSessionClosing = options.isSessionClosing;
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
  }

  sync(): void {
    if (this.stopped) return;
    try {
      this.reconcile();
    } catch (error) {
      // A registry write can fail, for one when its lock times out behind a
      // wedged writer. Callers are the watchdog timer and session open and
      // close paths, none of which can act on it; the next watchdog tick
      // reconciles from the records as they then are.
      logException(error, '[Automation] Cron sync failed');
    }
  }

  private reconcile(): void {
    this.beforeSync?.();
    this.retireHeldCrons();
    this.recoverStaleRunningCrons();
    this.expireLapsedCrons();

    const runtimeCrons = this.registry.listRuntimeCrons();

    const runtimeCronById = new Map(
      runtimeCrons.map((cron) => [cron.id, cron])
    );

    for (const [cronId, registered] of this.jobs) {
      const cron = runtimeCronById.get(cronId);
      // A job without an anchor (a schedule update dropped it) is
      // re-registered so lateness stays detectable.
      if (
        !cron ||
        (cron.status !== 'active' && cron.status !== 'running') ||
        !this.shouldRegister(cron) ||
        registered.expression !== cron.schedule.expression ||
        cron.schedule.nextRunAt === undefined ||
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
    if (this.stopped) return;
    const cron = this.registry.getCron(cronId);
    if (!cron || cron.status !== 'active') {
      return;
    }
    if (!this.shouldRegister(cron)) {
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
      if (Math.abs(driftMs) > CLOCK_JUMP_TOLERANCE_MS) {
        this.rearmJobs(driftMs);
      }
      this.sync();
    }, WATCHDOG_INTERVAL_MS);
    this.watchdog.unref?.();
  }

  /**
   * Replaces every job's timer, which the clock jump left pointing at the
   * wrong wall time. A boundary that passed during the freeze but inside the
   * late-callback grace is the tick the stopped job owed, so it fires now;
   * the following sync registers the rest against their next boundary.
   */
  private rearmJobs(driftMs: number): void {
    logInfo('[Automation] Clock jumped; re-arming cron jobs', {
      durationMs: driftMs,
      count: this.jobs.size,
    });
    for (const [cronId, registered] of this.jobs) {
      registered.job.stop();
      this.jobs.delete(cronId);
      const cron = this.registry.getCron(cronId);
      if (cron && this.boundaryPassed(cron) && !this.missedTick(cron)) {
        this.fireAndLog(cronId, { scheduledBoundary: true });
      }
    }
  }

  /**
   * A registered job whose boundary passed without a tick has stopped
   * ticking (a freeze spanned the boundary, or Bun.cron lost the job). The
   * watchdog re-registers it against the next future boundary; the missed
   * boundary is not fired.
   */
  private missedTick(cron: CronRecord): boolean {
    return (
      cron.status === 'active' && this.lateness(cron) > MISSED_TICK_GRACE_MS
    );
  }

  private boundaryPassed(cron: CronRecord): boolean {
    return this.lateness(cron) > 0;
  }

  /** Milliseconds since the cron's anchored boundary; 0 when none. */
  private lateness(cron: CronRecord): number {
    if (!cron.schedule.nextRunAt) {
      return 0;
    }
    const nextRunTime = new Date(cron.schedule.nextRunAt).getTime();
    if (Number.isNaN(nextRunTime)) {
      return 0;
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
      // at the next matching time. A registered job gets the late-callback
      // grace.
      const elapsed = registered
        ? this.lateness(cron) > MISSED_TICK_GRACE_MS
        : this.boundaryPassed(cron);
      if (!cron.schedule.recurring && elapsed) {
        if (this.commit(cron, { status: 'expired' })) {
          logRuntimeEvent(cron, 'fire_expired');
        }
        continue;
      }
      const retired = this.commit(cron, {
        status: 'active',
        schedule: registered
          ? cron.schedule
          : {
              ...cron.schedule,
              nextRunAt: undefined,
              firstFireGuardUntil: undefined,
            },
      });
      if (retired) {
        logInfo('[Automation] Retired held cron', { externalId: cron.id });
      }
    }
  }

  /**
   * A cron past its lifetime, or a one-shot whose only boundary passed
   * without a tick, has nothing left to wait for; re-registering it would
   * deliver it at the next matching time instead. A registered one-shot gets
   * the late-callback grace; one with no job (its session was just loaded)
   * has already missed it.
   */
  private expireLapsedCrons(): void {
    for (const cron of this.registry.listRuntimeCrons()) {
      if (cron.status !== 'active' || !this.ownsSession(cron.scope.sessionId)) {
        continue;
      }
      const missedOnlyBoundary =
        !cron.schedule.recurring &&
        (this.jobs.has(cron.id)
          ? this.missedTick(cron)
          : this.boundaryPassed(cron));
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
        schedule: {
          ...cron.schedule,
          nextRunAt: undefined,
          firstFireGuardUntil: undefined,
        },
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

  private async fire(cronId: string, options: FireOptions = {}): Promise<void> {
    if (this.stopped) return;
    const cron = this.registry.getCron(cronId);
    if (!cron) {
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
      const skipped = this.commit(cron, {
        schedule: nextScheduledBoundary ?? nextBoundary(cron),
      });
      if (skipped) {
        logRuntimeEvent(cron, 'fire_skipped_grace');
      }
      return;
    }

    // A callback that wakes long after its boundary (the process was
    // suspended) is the missed tick the watchdog would have dropped; the
    // callback running first must not turn it into a catch-up delivery.
    if (options.scheduledBoundary && this.missedTick(cron)) {
      if (cron.schedule.recurring) {
        const skipped = this.commit(cron, {
          schedule: nextScheduledBoundary ?? nextBoundary(cron),
        });
        if (skipped) {
          logRuntimeEvent(cron, 'fire_skipped_late');
        }
      } else if (this.commit(cron, { status: 'expired' })) {
        logRuntimeEvent(cron, 'fire_expired');
      }
      return;
    }

    // A tick that falls while the session has no live client is this
    // runtime's to skip, not to defer: a recurring cron anchors to a future
    // boundary and a one-shot has had its only occurrence.
    if (!this.shouldRegister(cron)) {
      if (cron.schedule.recurring) {
        const skipped = this.commit(cron, {
          schedule: nextScheduledBoundary ?? nextBoundary(cron),
        });
        if (skipped) {
          logRuntimeEvent(cron, 'fire_skipped_unowned');
        }
      } else if (this.commit(cron, { status: 'expired' })) {
        logRuntimeEvent(cron, 'fire_expired');
      }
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
    if (!claimed) return;
    logRuntimeEvent(cron, 'fire_started');
    this.inFlightFires.add(cron.id);

    try {
      // A fire is the daemon's automation, in whichever request's scope it
      // starts: that request's caller takes no part in the turn, so its
      // minimum protocol version is asked of no worker.
      const delivered = await runWithAttribution(
        withoutMinimumProtocolVersion(getRequestStore()?.requestAttribution),
        () => this.onSessionPrompt(cron)
      );

      const completedAt = new Date().toISOString();
      let event: string | undefined;
      const completed = this.registry.updateCron(cron.id, (latest) => {
        if (!delivered && this.canRegister?.(latest) === false) {
          return undefined;
        }
        const stats = {
          ...latest.stats,
          fireCount: latest.stats.fireCount + (delivered ? 1 : 0),
          lastCompletedAt: completedAt,
          lastError: undefined,
        };
        // A pause, cancel, or foreign status write that landed during the
        // hand-off stands, but the prompt still reached the session and the
        // counter says how many did.
        if (latest.status !== 'running') {
          return { stats };
        }
        if (!latest.schedule.recurring) {
          event = 'fire_expired';
          return { status: 'expired', stats };
        }
        event = delivered ? 'fire_completed' : 'fire_skipped';
        return { status: 'active', schedule: nextBoundary(latest), stats };
      });
      if (completed && event) {
        logRuntimeEvent(completed, event);
      }
    } catch (error) {
      if (this.stopped) {
        logWarn('[Automation] Cron hand-off interrupted by shutdown', {
          externalId: cronId,
          cause: error,
        });
        return;
      }
      logException(error, '[Automation] Cron fire failed', {
        externalId: cronId,
      });
      const failed = this.registry.updateCron(cron.id, (latest) => ({
        status: 'error',
        stats: {
          ...latest.stats,
          lastCompletedAt: new Date().toISOString(),
          lastError: error instanceof Error ? error.message : String(error),
        },
      }));
      logRuntimeEvent(failed ?? cron, 'fire_failed');
    } finally {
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

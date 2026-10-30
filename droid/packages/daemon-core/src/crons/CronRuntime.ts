import { logException, logInfo, logWarn, Metrics } from '@factory/logging';

import { CronRegistry } from './CronRegistry';

import type { CronRecord } from '@factory/droid-sdk-core/protocol/daemon';

interface CronRuntimeOptions {
  registry: CronRegistry;
  /** Delivers one tick; resolves true when the prompt reached the session. */
  onSessionPrompt: (cron: CronRecord) => Promise<boolean>;
  canRegister?: (cron: CronRecord) => boolean;
  /**
   * Whether this runtime owns the given session (has a live client for it).
   * Session-scope crons are only registered and fired by the runtime that
   * owns their session. The crons store on disk is shared by every CLI
   * process (each TUI session spawns `droid exec` worker processes that boot
   * their own runtime), so acting on unowned crons kills other processes'
   * schedules (CLI-1197).
   */
  ownsSession: (sessionId: string) => boolean;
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

function logRuntimeEvent(cron: CronRecord, status: string): void {
  Metrics.addToCounter(CRON_RUNTIME_METRIC, 1, {
    source: cron.source,
    status,
    type: cron.kind,
  });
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
 * boundary is always the next future one. Ticks that fall while the session
 * has no live client are skipped, never queued or caught up later.
 */
export class CronRuntime {
  private readonly registry: CronRegistry;

  private readonly onSessionPrompt: (cron: CronRecord) => Promise<boolean>;

  private readonly canRegister?: (cron: CronRecord) => boolean;

  private readonly ownsSession: (sessionId: string) => boolean;

  private readonly jobs = new Map<string, RegisteredCronJob>();

  private readonly pendingImmediateFires = new Set<string>();

  /** Cron ids whose hand-off this runtime is awaiting right now. */
  private readonly inFlightFires = new Set<string>();

  /** Sessions whose close has started; their crons stop firing at once. */
  private readonly closingSessions = new Set<string>();

  private watchdog: ReturnType<typeof setInterval> | undefined;

  constructor(options: CronRuntimeOptions) {
    this.registry = options.registry;
    this.onSessionPrompt = options.onSessionPrompt;
    this.canRegister = options.canRegister;
    this.ownsSession = options.ownsSession;
  }

  start(): void {
    this.startWatchdog();
    this.sync();
  }

  stop(): void {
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

  /**
   * A session being closed must not receive another tick while its worker
   * runs shutdown hooks; the client stays registered until then, so
   * ownership alone would still admit the prompt.
   */
  markSessionClosing(sessionId: string): void {
    this.closingSessions.add(sessionId);
    this.sync();
  }

  sessionClosed(sessionId: string): void {
    this.closingSessions.delete(sessionId);
    this.sync();
  }

  sync(): void {
    this.retireHeldCrons();
    this.recoverStaleRunningCrons();
    this.expireMissedOneShots();

    const runtimeCrons = this.registry.listRuntimeCrons();

    const runtimeCronById = new Map(
      runtimeCrons.map((cron) => [cron.id, cron])
    );

    // A re-registration after a missed tick resumes an established schedule,
    // so the next boundary is on time even when it is seconds away.
    const resumedAfterMissedTick = new Set<string>();
    for (const [cronId, registered] of this.jobs) {
      const cron = runtimeCronById.get(cronId);
      if (cron && this.missedTick(cron)) resumedAfterMissedTick.add(cronId);
      // A job without an anchor (a schedule update dropped it) is
      // re-registered so lateness stays detectable.
      if (
        !cron ||
        (cron.status !== 'active' && cron.status !== 'running') ||
        !this.shouldRegister(cron) ||
        registered.expression !== cron.schedule.expression ||
        cron.schedule.nextRunAt === undefined ||
        resumedAfterMissedTick.has(cronId)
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
      this.register(cron, {
        firstFireGuard: !resumedAfterMissedTick.has(cron.id),
      });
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

    this.watchdog = setInterval(() => {
      this.sync();
    }, WATCHDOG_INTERVAL_MS);
    this.watchdog.unref?.();
  }

  /**
   * A registered job whose boundary passed without a tick has stopped
   * ticking (the process was suspended, or Bun.cron lost the job). The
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
   * `held` is retired: nothing in this runtime writes it, but an older
   * daemon sharing the store may still hold this runtime's session crons.
   * The owner is authoritative for its sessions' crons, so such records
   * resume: a cron this runtime has a job for keeps that job's boundary,
   * any other resumes against its next future boundary.
   */
  private retireHeldCrons(): void {
    for (const cron of this.registry.listHeldSessionCrons()) {
      if (
        cron.scope.type !== 'session' ||
        !this.ownsSession(cron.scope.sessionId)
      ) {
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
        this.registry.updateCron(cron.id, { status: 'expired' });
        logRuntimeEvent(cron, 'fire_expired');
        continue;
      }
      this.registry.updateCron(cron.id, {
        status: 'active',
        schedule: registered
          ? cron.schedule
          : {
              ...cron.schedule,
              nextRunAt: undefined,
              firstFireGuardUntil: undefined,
            },
      });
      logInfo('[Automation] Retired held cron', { externalId: cron.id });
    }
  }

  /**
   * A one-shot whose only boundary passed without a tick has nothing left
   * to wait for; re-registering it would deliver it at the next matching
   * time instead. A registered job gets the late-callback grace; a cron
   * with no job (its session was just loaded) has already missed it.
   */
  private expireMissedOneShots(): void {
    for (const cron of this.registry.listRuntimeCrons()) {
      if (
        cron.schedule.recurring ||
        cron.status !== 'active' ||
        (cron.scope.type === 'session' &&
          !this.ownsSession(cron.scope.sessionId))
      ) {
        continue;
      }
      const elapsed = this.jobs.has(cron.id)
        ? this.missedTick(cron)
        : this.boundaryPassed(cron);
      if (!elapsed) {
        continue;
      }
      const registered = this.jobs.get(cron.id);
      if (registered) {
        registered.job.stop();
        this.jobs.delete(cron.id);
      }
      this.registry.updateCron(cron.id, { status: 'expired' });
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
        cron.scope.type !== 'session' ||
        !this.ownsSession(cron.scope.sessionId)
      ) {
        continue;
      }
      // A one-shot's only occurrence was the interrupted attempt.
      if (!cron.schedule.recurring) {
        this.registry.updateCron(cron.id, { status: 'expired' });
        logRuntimeEvent(cron, 'fire_expired');
        continue;
      }
      this.registry.updateCron(cron.id, {
        status: 'active',
        schedule: {
          ...cron.schedule,
          nextRunAt: undefined,
          firstFireGuardUntil: undefined,
        },
      });
      logInfo('[Automation] Recovered stale running cron', {
        externalId: cron.id,
      });
    }
  }

  private shouldRegister(cron: CronRecord): boolean {
    if (cron.payload.target.type === 'new_session') {
      return false;
    }

    if (
      cron.scope.type === 'session' &&
      (this.closingSessions.has(cron.scope.sessionId) ||
        !this.ownsSession(cron.scope.sessionId))
    ) {
      return false;
    }

    return this.canRegister?.(cron) ?? true;
  }

  private register(
    scheduledCron: CronRecord,
    { firstFireGuard }: { firstFireGuard: boolean }
  ): void {
    try {
      const next = Bun.cron.parse(scheduledCron.schedule.expression);
      const msUntilNext = next ? next.getTime() - Date.now() : undefined;
      const guardUntil =
        firstFireGuard &&
        next &&
        msUntilNext !== undefined &&
        msUntilNext > 0 &&
        msUntilNext < FIRST_FIRE_GRACE_MS
          ? new Date(next.getTime() + FIRST_FIRE_GUARD_BUFFER_MS).toISOString()
          : undefined;
      this.registry.updateCron(scheduledCron.id, {
        schedule: {
          ...scheduledCron.schedule,
          nextRunAt: next?.toISOString(),
          firstFireGuardUntil: guardUntil,
        },
      });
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
    } catch (error) {
      logWarn('[Automation] Failed to register cron', {
        externalId: scheduledCron.id,
        cause: error,
      });
      this.registry.updateCron(scheduledCron.id, {
        status: 'error',
        stats: {
          ...scheduledCron.stats,
          lastError: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private async fire(cronId: string, options: FireOptions = {}): Promise<void> {
    const cron = this.registry.getCron(cronId);
    if (!cron) {
      return;
    }
    const nextScheduledBoundary =
      options.scheduledBoundary && cron.schedule.recurring
        ? nextBoundary(cron)
        : undefined;
    if (cron.status === 'running') {
      if (nextScheduledBoundary) {
        this.registry.updateCron(cron.id, {
          schedule: nextScheduledBoundary,
        });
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

    const guardUntil = cron.schedule.firstFireGuardUntil;
    if (
      !options.bypassFirstFireGuard &&
      guardUntil &&
      Date.now() < new Date(guardUntil).getTime()
    ) {
      this.registry.updateCron(cron.id, {
        schedule: nextScheduledBoundary ?? nextBoundary(cron),
      });
      logRuntimeEvent(cron, 'fire_skipped_grace');
      return;
    }

    // A callback that wakes long after its boundary (the process was
    // suspended) is the missed tick the watchdog would have dropped; the
    // callback running first must not turn it into a catch-up delivery.
    if (options.scheduledBoundary && this.missedTick(cron)) {
      if (cron.schedule.recurring) {
        this.registry.updateCron(cron.id, {
          schedule: nextScheduledBoundary ?? nextBoundary(cron),
        });
        logRuntimeEvent(cron, 'fire_skipped_late');
      } else {
        this.registry.updateCron(cron.id, { status: 'expired' });
        logRuntimeEvent(cron, 'fire_expired');
      }
      return;
    }

    // A tick that falls while the session has no live client is this
    // runtime's to skip, not to defer: a recurring cron anchors to a future
    // boundary and a one-shot has had its only occurrence.
    if (!this.shouldRegister(cron)) {
      if (cron.schedule.recurring) {
        this.registry.updateCron(cron.id, {
          schedule: nextScheduledBoundary ?? nextBoundary(cron),
        });
        logRuntimeEvent(cron, 'fire_skipped_unowned');
      } else {
        this.registry.updateCron(cron.id, { status: 'expired' });
        logRuntimeEvent(cron, 'fire_expired');
      }
      return;
    }

    const startedAt = new Date().toISOString();
    logRuntimeEvent(cron, 'fire_started');
    this.inFlightFires.add(cron.id);
    this.registry.updateCron(cron.id, {
      status: 'running',
      ...(nextScheduledBoundary
        ? { schedule: nextScheduledBoundary }
        : undefined),
      stats: {
        ...cron.stats,
        lastRunAt: startedAt,
      },
    });

    try {
      const delivered = await this.onSessionPrompt(cron);

      const completedAt = new Date().toISOString();
      const latest = this.registry.getCron(cron.id);
      if (!latest) return;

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
        this.registry.updateCron(cron.id, { stats });
        return;
      }
      if (!latest.schedule.recurring) {
        this.registry.updateCron(cron.id, { status: 'expired', stats });
        logRuntimeEvent(latest, 'fire_expired');
      } else {
        this.registry.updateCron(cron.id, {
          status: 'active',
          schedule: nextBoundary(latest),
          stats,
        });
        logRuntimeEvent(latest, delivered ? 'fire_completed' : 'fire_skipped');
      }
    } catch (error) {
      logException(error, '[Automation] Cron fire failed', {
        externalId: cronId,
      });
      const latest = this.registry.getCron(cron.id) ?? cron;
      this.registry.updateCron(cron.id, {
        status: 'error',
        stats: {
          ...latest.stats,
          lastCompletedAt: new Date().toISOString(),
          lastError: error instanceof Error ? error.message : String(error),
        },
      });
      logRuntimeEvent(latest, 'fire_failed');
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

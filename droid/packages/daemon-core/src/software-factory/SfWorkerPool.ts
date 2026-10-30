/**
 * Software Factory worker pool (dark-factory port).
 *
 * Per active workstream, a poller claims up to `worker_concurrency` pending
 * activities (atomic FIFO claim server-side) and dispatches each as a
 * headless droid session running the workstream's investigate or implement
 * skill, depending on the activity kind. The backend workstream store is the
 * source of truth for slot accounting: available slots = worker_concurrency
 * minus live in_progress activities.
 *
 * Recovery: on startup (and on every cycle) in_progress activities that this
 * daemon dispatched (tracked in the persisted pool state) whose worker
 * sessions are dead are reset to pending with retry_count++; after
 * MAX_ACTIVITY_RETRIES they are marked failed (which also fails the parent
 * change and records an error event). Activities dispatched by another
 * daemon are left alone until their claim goes unambiguously stale: the
 * local droid registry cannot observe foreign sessions, so treating "not in
 * my registry" as dead made concurrent daemons reset each other's live
 * workers and respawn duplicate sessions every poll cycle.
 *
 * A dead-session verdict is deliberately slow to reach on steady-state
 * cycles: it is suppressed for ORPHAN_RECOVERY_GRACE_MS after the claim and
 * then needs ORPHAN_STRIKES_REQUIRED consecutive cycles, because registry
 * membership drops for reasons unrelated to worker health (idle teardown,
 * inactivity timeout, connection flap). The startup cycle needs neither: its
 * dispatch records come from a process that is already gone. Spawn failures
 * take a separate path: nothing ran, so the claim is released without
 * touching retry_count and only a persistent inability to spawn
 * (MAX_DISPATCH_FAILURES) fails the activity. A failure to store the session
 * id of a worker that did start is not a spawn failure: the claim stays and
 * the local dispatch record stands in for the missing session id.
 *
 * Claims are additionally gated on a usable dispatch identity (one probe per
 * cycle, `hasUsableDispatchIdentity`): a claim made without one can only be
 * released again on the same cycle. The identity loss the gate can miss
 * mid-cycle reaches the same counted release path as a spawn failure, so a
 * repeated inability to start a worker fails the activity visibly.
 */

import * as fs from 'fs';
import * as path from 'path';

import {
  SoftwareFactoryActivityKind,
  SoftwareFactoryActivityStatus,
  SoftwareFactoryEventSeverity,
  SoftwareFactoryWorkstreamStage,
  SoftwareFactoryWorkstreamState,
} from '@factory/common/api/software-factory';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { SOFTWARE_FACTORY_SKILLS_TEMPLATE_VERSION } from '@factory/common/software-factory';
import {
  logException,
  logInfo,
  logWarn,
  Metric,
  Metrics,
} from '@factory/logging';
import { getFlag } from '@factory/runtime/feature-flags';
import {
  SkillsHistoryReason,
  SoftwareFactoryStoreError,
  SoftwareFactoryStoreErrorCode,
  WORKSTREAMS_CHANGED_FILE,
  buildSkillsRegenerationPrompt,
  buildWorkerRunPrompt,
  ensureWorkstreamDirOwnership,
  claimableActivityKinds,
  eventTitle,
  getRemainingClaimsByKind,
  readWorkstreamDirMarker,
  consumeClaim,
  type RemainingClaimsByKind,
  retainWorkstreamSkills,
  ActivityRow,
  WorkstreamRow,
} from '@factory/software-factory-db';
import { getAutomationWorkstreamId } from '@factory/utils/automations';
import { assertNever } from '@factory/utils/errors';

import {
  defaultDiscoverAutomations,
  listLocalWorkstreamSlugs,
  removeWorkstreamLocalArtifacts,
} from './cleanup';
import {
  getWorkstreamDir,
  getSoftwareFactoryDir,
  isSoftwareFactoryConfigured,
  workstreamHasClonedRepos,
} from './paths';
import { SfPoolStateFileSchema } from './schema';
import {
  readAutomationState,
  writeAutomationState,
} from '../automations/automation-state';
import { setDiscoveredAutomationPaused } from '../automations/control-plane';

import type {
  SfPoolCheckResult,
  SfPoolDispatchRecord,
  SfPoolState,
  SfStoreHandle,
  SfWorkerPoolOptions,
} from './types';

const DEFAULT_POLL_INTERVAL_MS = 30_000;

/** Backend lifecycle gauges are refreshed at dashboard cadence, not every poll. */
const TELEMETRY_SNAPSHOT_INTERVAL_MS = 5 * 60_000;

interface WorkerSlotSnapshot {
  buildConfigured: number;
  buildLive: number;
  stewardConfigured: number;
  stewardLive: number;
}

/** After this many failed attempts an activity is marked failed instead of requeued. */
const MAX_ACTIVITY_RETRIES = 3;

/**
 * Grace period after a claim before a dispatched activity can be judged
 * orphaned. Session registration, the first LLM turn, and the sessionId
 * write all happen inside this window, so a verdict taken earlier says more
 * about dispatch latency than about worker health.
 */
const ORPHAN_RECOVERY_GRACE_MS = 3 * 60_000;

/**
 * Consecutive cycles an activity must look dead before it is recovered. A
 * single miss is not evidence: the local registry drops a session on idle
 * teardown, on its inactivity timeout, and whenever the client connection
 * flaps, all while the worker keeps running.
 */
const ORPHAN_STRIKES_REQUIRED = 2;

/**
 * Consecutive spawn attempts for one activity before it is marked failed.
 * Spawn failures never consume the orphan retry budget: nothing ran, so the
 * claim is simply released for the next cycle.
 */
const MAX_DISPATCH_FAILURES = 3;

/**
 * An in_progress activity with no session id and a claim older than this is
 * treated as an interrupted dispatch and recovered.
 */
const CLAIM_WITHOUT_SESSION_STALE_MS = 5 * 60_000;

/**
 * An in_progress activity dispatched by another daemon (no matching local
 * dispatch record) is only recovered once its claim is older than this. The
 * window is long because a foreign worker session is invisible to the local
 * registry even while it is healthy; it exists at all so activities whose
 * daemon died for good (with its pool state lost) still get unstuck.
 */
const FOREIGN_DISPATCH_STALE_MS = 4 * 60 * 60_000;

/**
 * Age fallback for dispatch records that per-workstream reconciliation can
 * no longer reach (workstream deleted or no longer listed): dropped once
 * old enough that their worker session is certainly gone.
 */
const DISPATCH_RECORD_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

/**
 * How long before a workstream whose skills regeneration did not take is
 * attempted again.
 *
 * A *successful* regeneration needs no cooldown at all: it stamps the template
 * version on the row, so the condition that triggered it is gone durably. This
 * window only bounds the failure case, where nothing durable changed and the
 * 30s tick would otherwise respin a full agent session forever.
 */
const SKILLS_REGENERATION_RETRY_INTERVAL_MS = 6 * 60 * 60_000;

/** Throttle for repeated store and coordinator kick failure warnings. */
const STORE_WARN_INTERVAL_MS = 15 * 60_000;

/**
 * How often the pool reconciles local workstream directories against the
 * store to clean up artifacts of rows deleted while this host was offline.
 */
const DELETED_WORKSTREAM_GC_INTERVAL_MS = 15 * 60_000;

const POOL_STATE_FILE = 'pool-state.json';

/**
 * Plain-language phrase for an activity kind, for inbox events a human reads.
 * Keeps the internal `kind` enum out of user-facing copy (SOF-123).
 */
function describeActivityKind(kind: SoftwareFactoryActivityKind): string {
  switch (kind) {
    case SoftwareFactoryActivityKind.ChangeReview:
      return 'change proposal';
    case SoftwareFactoryActivityKind.Investigation:
      return 'investigation';
    case SoftwareFactoryActivityKind.Implementation:
      return 'implementation';
    case SoftwareFactoryActivityKind.Steward:
      return 'PR cleanup';
    default:
      return assertNever(kind);
  }
}

function readPoolState(statePath: string): SfPoolState {
  try {
    const raw = fs.readFileSync(statePath, 'utf-8');
    const parsed = SfPoolStateFileSchema.safeParse(JSON.parse(raw));
    if (parsed.success) {
      return { ...parsed.data, updatedAt: new Date().toISOString() };
    }
  } catch (error) {
    const code =
      error !== null && typeof error === 'object' && 'code' in error
        ? error.code
        : undefined;
    if (code !== 'ENOENT') {
      logWarn('[sf-pool] Failed to read pool state file', {
        path: statePath,
        cause: error,
      });
    }
  }
  return {
    dispatches: [],
    identityWarned: [],
    updatedAt: new Date(0).toISOString(),
  };
}

function writePoolState(statePath: string, state: SfPoolState): void {
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const tmpPath = `${statePath}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf-8');
    fs.renameSync(tmpPath, statePath);
  } catch (error) {
    logWarn('[sf-pool] Failed to persist pool state file', {
      path: statePath,
      cause: error,
    });
  }
}

export class SfWorkerPool {
  private readonly options: SfWorkerPoolOptions;

  private readonly pollIntervalMs: number;

  private readonly workerId: string;

  private readonly poolStatePath: string;

  private intervalId: ReturnType<typeof setInterval> | null = null;

  private running = false;

  private isChecking = false;

  private workstreamWatcher: fs.FSWatcher | undefined;

  private localAutomationReconciliationRequested = false;

  private hasRecoveredOnStartup = false;

  private storeHandle: SfStoreHandle | null = null;

  private lastStoreWarnAt = 0;

  private lastDeletedGcAt = 0;

  private lastTelemetrySnapshotAt = 0;

  private dispatches: SfPoolDispatchRecord[] = [];

  /** Consecutive cycles an in_progress activity has looked dead, by activity id. */
  private orphanStrikes = new Map<
    string,
    { workstreamId: string; count: number }
  >();

  /** Consecutive spawn failures per activity id, reset on a successful dispatch. */
  private dispatchFailures = new Map<string, number>();

  /** Workstream ids whose directory-ownership conflict was already reported. */
  private dirConflictWarned = new Set<string>();

  /**
   * Workstream ids whose no-identity warning was stored. Persisted in the
   * pool state file so a restart does not repeat the warning while the same
   * outage is still ongoing; cleared when a cycle observes a usable identity
   * again.
   */
  private dispatchIdentityWarned = new Set<string>();

  /** Dispatch-identity probe, cached for the current cycle. */
  private identityProbe: Promise<boolean> | undefined;

  /** Whether the current identity outage was already logged by this process. */
  private identityOutageLogged = false;

  /** Whether the current missing-credential outage was already logged. */
  private authOutageLogged = false;

  /**
   * Skills regenerations attempted by this process, by workstream id. In-memory
   * on purpose: a successful regeneration records the new version on the row, so
   * this only has to stop one daemon lifetime from re-dispatching a regeneration
   * that is still running or that just failed.
   */
  private skillsRegenerations = new Map<
    string,
    { sessionId?: string; attemptedAt: number }
  >();

  /** Workstream ids whose regeneration pin was already reported. */
  private skillsPinReported = new Set<string>();

  constructor(options: SfWorkerPoolOptions) {
    this.options = options;
    this.pollIntervalMs = Math.max(
      options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      1_000
    );
    this.workerId = `daemon-pool-${process.pid}`;
    this.poolStatePath =
      options.poolStatePath ??
      path.join(getSoftwareFactoryDir(options.homeDir), POOL_STATE_FILE);
    // Loaded here (not in start) so the persisted dispatch records survive a
    // daemon restart and mark those activities as this daemon's own even
    // when cycles are triggered manually before start().
    const poolState = readPoolState(this.poolStatePath);
    this.dispatches = poolState.dispatches;
    // Same lifetime argument as the dispatch records: the identity outage a
    // warned marker tracks can outlast the process that first reported it.
    this.dispatchIdentityWarned = new Set(poolState.identityWarned);
  }

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;

    logInfo('[sf-pool] Starting Software Factory worker pool', {
      pollIntervalMs: this.pollIntervalMs,
    });

    this.watchWorkstreamChanges();
    // First cycle (with startup orphan recovery) runs immediately.
    void this.checkOnce({ requireRunning: true });
    this.intervalId = setInterval(() => {
      void this.checkOnce({ requireRunning: true });
    }, this.pollIntervalMs);
  }

  async stop(): Promise<void> {
    if (!this.running) {
      return;
    }
    this.running = false;
    this.workstreamWatcher?.close();
    this.workstreamWatcher = undefined;
    this.localAutomationReconciliationRequested = false;
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    await this.closeStore();
    logInfo('[sf-pool] Stopped Software Factory worker pool');
  }

  isRunning(): boolean {
    return this.running;
  }

  private watchWorkstreamChanges(): void {
    if (this.options.reconcileLocalAutomationSchedules === false) {
      return;
    }
    try {
      const directory = getSoftwareFactoryDir(this.options.homeDir);
      fs.mkdirSync(directory, { recursive: true });
      // Watch the directory so the CLI can create or replace the signal file.
      this.workstreamWatcher = fs.watch(
        directory,
        { persistent: false },
        (_event, filename) => {
          if (filename === null || filename === WORKSTREAMS_CHANGED_FILE) {
            this.requestLocalAutomationReconciliation();
          }
        }
      );
      this.workstreamWatcher.on('error', (cause) => {
        logWarn(
          '[sf-pool] Workstream watcher failed; falling back to polling',
          {
            cause,
          }
        );
        this.workstreamWatcher?.close();
        this.workstreamWatcher = undefined;
      });
    } catch (cause) {
      logWarn('[sf-pool] Cannot watch workstreams; falling back to polling', {
        cause,
      });
    }
  }

  private requestLocalAutomationReconciliation(): void {
    if (!this.running) return;
    if (this.isChecking) {
      // Do not lose a wake-up behind a poll with an older workstream snapshot.
      this.localAutomationReconciliationRequested = true;
      return;
    }
    void this.checkOnce({
      requireRunning: true,
      reconcileLocalAutomationsOnly: true,
    });
  }

  /**
   * Whether the host must not start work right now: it is inside its settle
   * window (a resume from suspend, or a dark wake the kernel reported within
   * the last couple of minutes), or the kernel says this is a dark wake.
   * Asked at the top of a cycle and again immediately before each work
   * start, because a cycle awaits many store round-trips and the Mac can
   * sleep during any of them and resume into a dark wake; the cycle-level
   * answer is stale by the time a claim is made.
   */
  private async deferWhileHostUnsettled(
    stage: 'cycle' | 'dispatch',
    workstreamId?: string
  ): Promise<boolean> {
    const settleRemainingMs = this.options.getResumeSettleRemainingMs?.() ?? 0;
    if (settleRemainingMs > 0) {
      logInfo('[sf-pool] Deferring: host just resumed from suspend', {
        stage,
        durationMs: settleRemainingMs,
        ...(workstreamId ? { workstreamId } : {}),
      });
      return true;
    }
    if (await this.options.probeForDarkWake?.()) {
      logInfo('[sf-pool] Deferring: host is in a dark wake', {
        stage,
        ...(workstreamId ? { workstreamId } : {}),
      });
      return true;
    }
    return false;
  }

  /**
   * Whether a worker dispatch could start right now. Cached for the cycle so
   * one identity resolution covers every workstream: without the cache, a
   * host whose stored credentials no longer refresh would attempt a refresh
   * per workstream per cycle, which is the noise this gate exists to remove.
   *
   * When `hasUsableDispatchIdentity` is not wired, the pool claims
   * unconditionally and the counted release path bounds the fallout of a
   * dispatch with no identity.
   *
   * A usable observation ends the outage for every workstream at once,
   * including ones skipped before the claim gate this cycle, so the next
   * outage warns anew everywhere.
   */
  private async probeDispatchIdentity(): Promise<boolean> {
    if (!this.options.hasUsableDispatchIdentity) {
      return true;
    }
    this.identityProbe ??= this.options
      .hasUsableDispatchIdentity()
      .then((usable) => {
        if (!usable) {
          Metrics.addToCounter(
            Metric.SOFTWARE_FACTORY_WORKER_POOL_EVENT_COUNT,
            1,
            { outcome: 'identity_unavailable' }
          );
          // Logged on the transition only: the condition can last for days,
          // and a per-cycle log would just rebuild the flood the gate
          // removed.
          if (!this.identityOutageLogged) {
            this.identityOutageLogged = true;
            logWarn(
              '[sf-pool] No usable authenticated identity, claiming paused',
              {}
            );
          }
        } else {
          // Saved right away, like setting a marker: if a later step aborts
          // the cycle, a restart would otherwise reload the old markers and
          // silence the next outage's warning.
          if (this.dispatchIdentityWarned.size > 0) {
            this.dispatchIdentityWarned.clear();
            this.persistPoolState();
          }
          if (this.identityOutageLogged) {
            this.identityOutageLogged = false;
            logInfo(
              '[sf-pool] Usable authenticated identity restored, claiming resumed',
              {}
            );
          }
        }
        return usable;
      });
    return await this.identityProbe;
  }

  /**
   * One poll cycle. Public for tests and manual triggering.
   */
  async checkOnce({
    requireRunning = false,
    reconcileLocalAutomationsOnly = false,
  }: {
    requireRunning?: boolean;
    reconcileLocalAutomationsOnly?: boolean;
  } = {}): Promise<SfPoolCheckResult> {
    const result: SfPoolCheckResult = {
      workstreamsChecked: 0,
      claimed: 0,
      dispatched: 0,
      released: 0,
      orphansRecovered: 0,
      failed: 0,
      skillsRegenerationsFailed: 0,
    };

    if (requireRunning && !this.running) {
      return result;
    }
    if (!this.isEnabled()) {
      return result;
    }
    if (this.isChecking) {
      return result;
    }
    this.isChecking = true;
    const slots: WorkerSlotSnapshot = {
      buildConfigured: 0,
      buildLive: 0,
      stewardConfigured: 0,
      stewardLive: 0,
    };

    try {
      const handle = this.ensureStore();
      if (!handle) {
        return result;
      }

      const userId = await this.options.getUserId();
      if (userId === undefined) {
        return result;
      }
      // One identity probe per cycle: filling it resolves the daemon
      // identity once, not once per workstream.
      this.identityProbe = undefined;

      const includePausedForRecovery = !this.hasRecoveredOnStartup;
      const ownedWorkstreams = (
        await handle.store.listWorkstreams({ userId })
      ).filter((workstream) => this.ownsWorkstream(workstream, userId));
      if (this.authOutageLogged) {
        this.authOutageLogged = false;
        logInfo(
          '[sf-pool] Factory backend authentication restored, cycles resumed',
          {}
        );
      }
      await this.reconcileLocalAutomationSchedules(ownedWorkstreams);
      if (reconcileLocalAutomationsOnly) {
        return result;
      }
      // Nothing is claimed, so every pending activity stays pending for a
      // later cycle; startup orphan recovery is deferred with it.
      if (await this.deferWhileHostUnsettled('cycle')) {
        return result;
      }
      const workstreams = ownedWorkstreams.filter(
        (workstream) =>
          workstream.state === SoftwareFactoryWorkstreamState.Active ||
          (includePausedForRecovery &&
            workstream.state === SoftwareFactoryWorkstreamState.Paused)
      );
      this.hasRecoveredOnStartup = true;

      for (const workstream of workstreams) {
        if (requireRunning && !this.running) {
          return result;
        }
        if (!this.ownsWorkstream(workstream, userId)) {
          continue;
        }
        result.workstreamsChecked++;
        await this.processWorkstream(
          handle,
          workstream,
          result,
          includePausedForRecovery,
          slots
        );
      }

      // A warned workstream skipped before the claim gate (paused, missing
      // directory, ownership conflict) never reaches the probe, so its marker
      // would outlive the outage and silence the next one's warning.
      if (this.dispatchIdentityWarned.size > 0) {
        await this.probeDispatchIdentity();
      }

      // Markers for rows the store no longer lists would otherwise live in
      // the state file forever.
      const ownedIds = new Set(ownedWorkstreams.map((ws) => ws.id));
      for (const id of this.dispatchIdentityWarned) {
        if (!ownedIds.has(id)) {
          this.dispatchIdentityWarned.delete(id);
        }
      }

      await this.maybeRecordTelemetrySnapshot(handle);
      await this.maybeCleanupDeletedWorkstreams(handle, userId);

      this.pruneDispatchRecords();
      this.persistPoolState();
      this.recordPoolMetrics(result, slots);
    } catch (error) {
      Metrics.addToCounter(Metric.SOFTWARE_FACTORY_WORKER_POOL_EVENT_COUNT, 1, {
        outcome: 'cycle_failed',
        reason: 'cycle_error',
      });
      if (
        error instanceof SoftwareFactoryStoreError &&
        error.code === SoftwareFactoryStoreErrorCode.NotAuthenticated
      ) {
        // A missing credential lasts until the user signs in again, so only
        // the transition is logged, like the dispatch-identity outage, rather
        // than once per store warning window.
        if (!this.authOutageLogged) {
          this.authOutageLogged = true;
          logWarn(
            '[sf-pool] Not authenticated with the Factory backend, cycles paused',
            {}
          );
        }
      } else if (this.noteStoreFailure()) {
        logWarn(
          '[sf-pool] Software Factory store unavailable, skipping cycles',
          { cause: error }
        );
      }
    } finally {
      this.isChecking = false;
      if (this.localAutomationReconciliationRequested) {
        this.localAutomationReconciliationRequested = false;
        this.requestLocalAutomationReconciliation();
      }
    }

    return result;
  }

  private persistPoolState(): void {
    writePoolState(this.poolStatePath, {
      dispatches: this.dispatches,
      identityWarned: [...this.dispatchIdentityWarned],
      updatedAt: new Date().toISOString(),
    });
  }

  private async maybeRecordTelemetrySnapshot(
    handle: SfStoreHandle
  ): Promise<void> {
    const now = Date.now();
    if (now - this.lastTelemetrySnapshotAt < TELEMETRY_SNAPSHOT_INTERVAL_MS) {
      return;
    }
    this.lastTelemetrySnapshotAt = now;
    try {
      await handle.store.recordTelemetrySnapshot();
    } catch (error) {
      logWarn('[sf-pool] Failed to record lifecycle telemetry snapshot', {
        cause: error,
      });
    }
  }

  private recordPoolMetrics(
    result: SfPoolCheckResult,
    slots: WorkerSlotSnapshot
  ): void {
    const slotValues = [
      { type: 'build', status: 'configured', value: slots.buildConfigured },
      { type: 'build', status: 'live', value: slots.buildLive },
      {
        type: 'build',
        status: 'available',
        value: Math.max(slots.buildConfigured - slots.buildLive, 0),
      },
      {
        type: 'steward',
        status: 'configured',
        value: slots.stewardConfigured,
      },
      { type: 'steward', status: 'live', value: slots.stewardLive },
      {
        type: 'steward',
        status: 'available',
        value: Math.max(slots.stewardConfigured - slots.stewardLive, 0),
      },
    ];
    for (const slot of slotValues) {
      Metrics.setGauge(Metric.SOFTWARE_FACTORY_WORKER_SLOT_COUNT, slot.value, {
        type: slot.type,
        status: slot.status,
      });
    }

    const events = [
      { outcome: 'cycle_succeeded', value: 1 },
      { outcome: 'claimed', value: result.claimed },
      { outcome: 'dispatched', value: result.dispatched },
      { outcome: 'released', value: result.released },
      { outcome: 'orphan_recovered', value: result.orphansRecovered },
      { outcome: 'dispatch_failed', value: result.failed },
      {
        outcome: 'skills_regeneration_failed',
        value: result.skillsRegenerationsFailed,
      },
    ];
    for (const event of events) {
      if (event.value > 0) {
        Metrics.addToCounter(
          Metric.SOFTWARE_FACTORY_WORKER_POOL_EVENT_COUNT,
          event.value,
          { outcome: event.outcome }
        );
      }
    }
  }

  /**
   * Keeps file-backed schedules aligned with their workstream lifecycle.
   * Draft, paused, and archived workstreams stay paused; activation removes
   * the pause. Remote computer schedules are owned by the backend and skip
   * this path. Automations resolve their workstream the way every other
   * reader does (`getAutomationWorkstreamId`): the stamped `workstreamId`,
   * else the legacy `sf-workstream:` tag.
   */
  private async reconcileLocalAutomationSchedules(
    workstreams: WorkstreamRow[]
  ): Promise<void> {
    if (
      this.options.reconcileLocalAutomationSchedules === false ||
      workstreams.length === 0
    ) {
      return;
    }

    const discover =
      this.options.discoverAutomations ?? defaultDiscoverAutomations;
    let automations: Awaited<ReturnType<typeof defaultDiscoverAutomations>>;
    try {
      automations = await discover(this.options.homeDir);
    } catch (error) {
      logWarn('[sf-pool] Automation discovery failed during lifecycle sync', {
        cause: error,
      });
      return;
    }

    const workstreamsById = new Map(
      workstreams.map((workstream) => [workstream.id, workstream])
    );
    // Automations created before the workstreamId stamp carry only the legacy
    // `sf-workstream:` tag. Stamping the id the tag already resolves to (and
    // only for a workstream this daemon's user owns) makes the link durable
    // against later tag edits, and the next automation sync reports it.
    const backfillWorkstreamId = (
      automationPath: string,
      automationId: string,
      workstreamId: string
    ): void => {
      try {
        writeAutomationState(automationPath, { workstreamId });
      } catch (error) {
        logWarn('[sf-pool] Failed to stamp workstreamId on legacy automation', {
          automationId,
          workstreamId,
          cause: error,
        });
      }
    };
    const persistLifecyclePause = (
      automationPath: string,
      automationId: string,
      workstreamId: string,
      paused: boolean
    ): boolean => {
      try {
        writeAutomationState(automationPath, {
          workstreamLifecyclePaused: paused,
        });
        return true;
      } catch (error) {
        logWarn(
          '[sf-pool] Failed to persist workstream automation pause ownership',
          {
            automationId,
            workstreamId,
            state: paused ? 'paused' : 'active',
            cause: error,
          }
        );
        return false;
      }
    };

    for (const automation of automations) {
      if (!automation.isValid) {
        continue;
      }
      const workstreamId = getAutomationWorkstreamId(automation.config);
      if (!workstreamId) {
        continue;
      }
      const workstream = workstreamsById.get(workstreamId);
      if (!workstream) {
        continue;
      }
      if (!automation.config.workstreamId?.trim()) {
        backfillWorkstreamId(automation.path, automation.id, workstreamId);
      }
      if (
        automation.config.paused &&
        readAutomationState(automation.path)?.workstreamLifecyclePaused !== true
      ) {
        continue;
      }
      const shouldPause =
        workstream.state !== SoftwareFactoryWorkstreamState.Active;
      const state = readAutomationState(automation.path);
      const lifecyclePaused = state?.workstreamLifecyclePaused === true;

      if (!shouldPause && !lifecyclePaused) {
        // A pause that was not imposed by the workstream is user-owned.
        continue;
      }
      if (shouldPause && !lifecyclePaused) {
        // Persist ownership before pausing so a restart can always identify
        // which schedule should resume after activation.
        if (
          !persistLifecyclePause(
            automation.path,
            automation.id,
            workstreamId,
            true
          )
        ) {
          continue;
        }
      }

      // A file that already says paused needs no write. A file that already
      // says Active with the lifecycle flag still set does: the pause the
      // flag records may have failed its frontmatter write and still be held
      // in memory (persistAutomationPauseState), which only a resume clears,
      // and the flag stays until that resume lands so a later pass retries.
      if (shouldPause && automation.config.paused) {
        continue;
      }
      const updated = this.options.updateAutomationPauseState
        ? await this.options.updateAutomationPauseState({
            automationId: automation.id,
            paused: shouldPause,
          })
        : await setDiscoveredAutomationPaused(automation, shouldPause);
      if (!updated) {
        logWarn(
          '[sf-pool] Failed to reconcile workstream automation lifecycle',
          {
            automationId: automation.id,
            workstreamId,
            state: workstream.state,
          }
        );
        continue;
      }
      if (!shouldPause) {
        persistLifecyclePause(
          automation.path,
          automation.id,
          workstreamId,
          false
        );
      }
    }
  }

  /**
   * Whether this daemon may run the workstream's workers: the workstream is
   * owned by the daemon's user and matches any explicit restriction.
   * By default, every machine the owner is authenticated on
   * (local, BYOM, their droid computers) participates in the claim race;
   * rows without a userId are claimable by nobody. Machine identity is
   * deliberately not consulted: all local daemons share the `local` machine
   * id, so it cannot distinguish two users' machines (AUT-1301).
   */
  private ownsWorkstream(workstream: WorkstreamRow, userId: string): boolean {
    return (
      workstream.userId !== undefined &&
      workstream.userId === userId &&
      this.includesWorkstream(workstream.id)
    );
  }

  private includesWorkstream(workstreamId: string): boolean {
    return (
      this.options.workstreamId === undefined ||
      this.options.workstreamId === workstreamId
    );
  }

  /**
   * Removes local artifacts (workstream dir + linked automations) of
   * workstreams whose store rows were soft-deleted, covering deletions
   * issued from another machine while this host's daemon was offline.
   * Candidates come from local workstream directories and from deleted rows
   * owned by this daemon's user, so linked automations are swept even when
   * the workstream directory was never scaffolded (or is already gone). Only
   * slugs that provably map to deleted rows are touched; unknown directories
   * (other org, never synced) and slugs with a live row are left alone.
   */
  private async maybeCleanupDeletedWorkstreams(
    handle: SfStoreHandle,
    userId: string
  ): Promise<void> {
    const now = Date.now();
    if (now - this.lastDeletedGcAt < DELETED_WORKSTREAM_GC_INTERVAL_MS) {
      return;
    }
    const slugs = listLocalWorkstreamSlugs(this.options.homeDir);
    const discover =
      this.options.discoverAutomations ?? defaultDiscoverAutomations;
    let automations: Awaited<ReturnType<typeof defaultDiscoverAutomations>>;
    try {
      automations = await discover(this.options.homeDir);
    } catch (error) {
      logWarn('[sf-pool] Automation discovery failed during deleted-GC', {
        cause: error,
      });
      automations = [];
    }
    if (slugs.length === 0 && automations.length === 0) {
      this.lastDeletedGcAt = now;
      return;
    }
    const rows = await handle.store.listWorkstreams({
      userId,
      includeDeleted: true,
    });
    this.lastDeletedGcAt = now;

    const isFullyDeletedSlug = (slug: string): boolean => {
      const matching = rows.filter((row) => row.slug === slug);
      return (
        matching.length > 0 &&
        matching.every((row) => row.deletedAt !== undefined)
      );
    };

    const candidates = new Map<string, WorkstreamRow>();
    for (const slug of slugs) {
      // A stamped directory names its owning workstream: clean it up only
      // when that exact row is deleted. Unknown owners (another org or user,
      // never synced) are left alone regardless of slug matches.
      const marker = readWorkstreamDirMarker(
        getWorkstreamDir(this.options.homeDir, slug)
      );
      if (marker !== undefined) {
        const row = rows.find((r) => r.id === marker.workstreamId);
        if (row && row.deletedAt !== undefined) {
          candidates.set(slug, row);
        }
        continue;
      }
      if (!isFullyDeletedSlug(slug)) {
        continue;
      }
      const row = rows.find((r) => r.slug === slug);
      if (row) {
        candidates.set(slug, row);
      }
    }
    // Deleted rows bound to this machine can leave linked automations behind
    // with no workstream directory to key off; sweep those slugs too.
    if (automations.length > 0) {
      for (const row of rows) {
        if (
          row.deletedAt === undefined ||
          candidates.has(row.slug) ||
          !this.ownsWorkstream(row, userId) ||
          !isFullyDeletedSlug(row.slug)
        ) {
          continue;
        }
        candidates.set(row.slug, row);
      }
    }

    for (const [slug, row] of candidates) {
      if (!this.ownsWorkstream(row, userId)) {
        continue;
      }
      try {
        const { automationsDeleted, workstreamDirDeleted } =
          await removeWorkstreamLocalArtifacts({
            homeDir: this.options.homeDir,
            slug,
            workstreamId: row.id,
            discoverAutomations: async () => automations,
          });
        if (automationsDeleted > 0 || workstreamDirDeleted) {
          logInfo('[sf-pool] Cleaned up deleted workstream artifacts', {
            workstreamId: row.id,
            count: automationsDeleted,
          });
        }
      } catch (error) {
        logWarn('[sf-pool] Failed to clean up deleted workstream artifacts', {
          workstreamId: row.id,
          cause: error,
        });
      }
    }
  }

  private async processWorkstream(
    handle: SfStoreHandle,
    workstream: WorkstreamRow,
    result: SfPoolCheckResult,
    isStartupCycle: boolean,
    slots: WorkerSlotSnapshot
  ): Promise<void> {
    if (workstream.executionTemplateId) {
      if (
        workstream.state === SoftwareFactoryWorkstreamState.Active &&
        this.options.kickTemplateWorkstream &&
        !(await this.deferWhileHostUnsettled('dispatch', workstream.id))
      ) {
        try {
          await this.options.kickTemplateWorkstream(workstream.id);
        } catch (error) {
          // A backend outage fails the kick for every template workstream on
          // every cycle, so these share the store warning window.
          if (this.allowStoreWarning()) {
            logWarn(
              '[sf-pool] Failed to kick template workstream coordinator',
              {
                workstreamId: workstream.id,
                cause: error,
              }
            );
          }
        }
      }
      return;
    }

    const inProgress = await handle.store.listActivities({
      workstreamIdOrSlug: workstream.id,
      status: SoftwareFactoryActivityStatus.InProgress,
    });

    // Build workers (investigation/implementation) draw from
    // worker_concurrency; steward workers draw from a separate
    // steward_concurrency budget. Both share one worktree-slot free-list.
    let buildLive = 0;
    let stewardLive = 0;
    for (const activity of inProgress) {
      let live = true;
      if (this.noteOrphanObservation(activity, isStartupCycle)) {
        const recovered = await this.recoverOrphanedActivity(
          handle,
          workstream,
          activity
        );
        if (recovered) {
          result.orphansRecovered++;
          live = false;
        }
      }
      if (live) {
        if (activity.kind === SoftwareFactoryActivityKind.Steward) {
          stewardLive++;
        } else {
          buildLive++;
        }
      }
    }

    this.reconcileDispatchRecords(workstream.id, inProgress);
    this.pruneOrphanStrikes(workstream.id, inProgress);

    // Non-active workstreams only get orphan recovery, never new claims.
    if (workstream.state !== SoftwareFactoryWorkstreamState.Active) {
      return;
    }
    slots.buildConfigured += workstream.workerConcurrency;
    slots.buildLive += buildLive;
    slots.stewardConfigured += workstream.stewardConcurrency ?? 0;
    slots.stewardLive += stewardLive;

    // Never claim before the creation session has scaffolded the workstream
    // directory: workers depend on its skills and memory files, and a bare
    // mkdir at dispatch time would produce junk runs.
    const workstreamDir = getWorkstreamDir(
      this.options.homeDir,
      workstream.slug
    );
    if (!fs.existsSync(workstreamDir)) {
      return;
    }

    // Directories are keyed by slug, and slugs are reusable after soft
    // delete: never dispatch workers into a directory stamped for a
    // different workstream id.
    const ownership = ensureWorkstreamDirOwnership(workstreamDir, {
      workstreamId: workstream.id,
      slug: workstream.slug,
    });
    if (ownership === 'mismatch') {
      await this.noteWorkstreamDirConflict(handle, workstream);
      return;
    }
    if (ownership === 'adopted' && !this.dirConflictWarned.has(workstream.id)) {
      this.dirConflictWarned.add(workstream.id);
      logWarn(
        '[sf-worker-pool] Adopted unmarked workstream directory (possible slug reuse)',
        { workstreamId: workstream.id }
      );
    }

    // The orphan sweep above awaited the store; the host may have slept and
    // resumed into a dark wake since the cycle-level check.
    if (await this.deferWhileHostUnsettled('dispatch', workstream.id)) {
      return;
    }

    // Claiming without a usable identity can only produce a claim that is
    // released again on the same cycle, because dispatch cannot start a
    // worker. The probe is cached per cycle; an identity loss that starts
    // mid-cycle still reaches the counted release path in
    // dispatchClaimedActivity.
    if (!(await this.probeDispatchIdentity())) {
      await this.noteIdentityBlockedClaims(handle, workstream);
      return;
    }

    // A regeneration rewrites `skills/` in place, and every worker reads its
    // skill file at the start of its run, so the two must not overlap: claim
    // nothing for this workstream while one is live.
    if (
      await this.maybeRegenerateSkills(
        handle,
        workstream,
        workstreamDir,
        result
      )
    ) {
      return;
    }

    slots.buildLive += await this.claimAndDispatchKinds(
      handle,
      workstream,
      result,
      [
        SoftwareFactoryActivityKind.ChangeReview,
        SoftwareFactoryActivityKind.Investigation,
        SoftwareFactoryActivityKind.Implementation,
      ],
      Math.max(workstream.workerConcurrency - buildLive, 0),
      await this.readRemainingClaimsByKind(handle, workstream)
    );
    slots.stewardLive += await this.claimAndDispatchKinds(
      handle,
      workstream,
      result,
      [SoftwareFactoryActivityKind.Steward],
      Math.max((workstream.stewardConcurrency ?? 0) - stewardLive, 0),
      {}
    );
  }

  /**
   * Brings a workstream's generated skills up to the creation template this
   * binary ships, by dispatching a session that rewrites them on disk.
   *
   * Generated skills are authored once, at creation, and nothing updates them
   * afterwards, so a workstream created before a template fix keeps running the
   * old instructions for as long as it lives. The stamped version on the row is
   * what makes that visible: it survives a machine change, which a local marker
   * would not.
   *
   * Reached only for workstreams this daemon runs directly. An
   * execution-template workstream returns from the caller before this point:
   * its skills live in published portable content that is hydrated onto a
   * fresh Computer per run, so rewriting a local directory would update
   * nothing. The backend activity coordinator runs the equivalent check for
   * those and dispatches a regeneration session that publishes its rewrite
   * with `state-publish --template-regeneration`.
   *
   * Returns true when a regeneration is live for this workstream, which the
   * caller treats as a reason to claim no activities this cycle.
   */
  private async maybeRegenerateSkills(
    handle: SfStoreHandle,
    workstream: WorkstreamRow,
    workstreamDir: string,
    result: SfPoolCheckResult
  ): Promise<boolean> {
    const attempt = this.skillsRegenerations.get(workstream.id);
    if (attempt?.sessionId && this.options.isSessionAlive(attempt.sessionId)) {
      return true;
    }
    // An absent stamp means the workstream was generated before stamping
    // existed, which puts it behind every contract the template states today.
    // It is deliberately not read as "current": that is the whole reason the
    // column is nullable rather than defaulted to zero.
    const stampedVersion = workstream.skillsTemplateVersion;
    if (
      stampedVersion !== undefined &&
      stampedVersion >= SOFTWARE_FACTORY_SKILLS_TEMPLATE_VERSION
    ) {
      return false;
    }
    if (workstream.skillsRegenerationPinned) {
      await this.noteSkillsRegenerationPinned(handle, workstream);
      return false;
    }
    if (
      attempt &&
      Date.now() - attempt.attemptedAt < SKILLS_REGENERATION_RETRY_INTERVAL_MS
    ) {
      return false;
    }

    // Recorded before either branch below, so the retry window also governs the
    // case where there is nothing to dispatch to. Setting it only on the
    // dispatch path would leave that branch ungoverned and rewrite its event on
    // every poll, which at the default interval buries the inbox it reports to.
    this.skillsRegenerations.set(workstream.id, { attemptedAt: Date.now() });

    const dispatch = this.options.dispatchSkillsRegenerationFn;
    if (!dispatch) {
      // Defined degradation rather than silence: a daemon that cannot spawn a
      // regeneration still reports that the workstream is behind, so the
      // staleness is actionable by hand.
      await this.noteSkillsDivergence(handle, workstream, stampedVersion);
      return false;
    }

    try {
      // Retained before the session exists rather than by the session itself:
      // the rewrite is in place on the only copy of these skills, so the copy
      // must be taken by something that cannot be talked out of it or crash
      // halfway through the rewrite. Content-idempotent, so a regeneration that
      // is retried against unchanged skills reuses the version already held.
      const retention = await retainWorkstreamSkills({
        workstreamDir,
        reason: SkillsHistoryReason.TemplateRegeneration,
        ...(stampedVersion !== undefined
          ? { skillsTemplateVersion: stampedVersion }
          : {}),
      });
      if (retention.entry !== undefined && retention.skipped === undefined) {
        logInfo('[sf-pool] Retained skills before regeneration', {
          workstreamId: workstream.id,
          count: retention.evicted.length,
        });
      }
      const dispatched = await dispatch({
        workstream,
        workstreamDir,
        prompt: buildSkillsRegenerationPrompt({
          workstream,
          targetTemplateVersion: SOFTWARE_FACTORY_SKILLS_TEMPLATE_VERSION,
          ...(retention.entry !== undefined
            ? { retainedSkillsVersion: retention.entry.version }
            : {}),
        }),
      });
      if (!dispatched) {
        // Nothing was attempted. Holding the retry window against unavailable
        // authentication would idle the workstream on its old skills for hours
        // after credentials are restored.
        // Safe to clear because this branch reports through the log alone and
        // cannot flood the event inbox.
        this.skillsRegenerations.delete(workstream.id);
        logWarn(
          '[sf-pool] No usable authenticated identity, skills regeneration skipped',
          { workstreamId: workstream.id }
        );
        return false;
      }
      this.skillsRegenerations.set(workstream.id, {
        sessionId: dispatched.sessionId,
        attemptedAt: Date.now(),
      });
      logInfo('[sf-pool] Skills regeneration dispatched', {
        workstreamId: workstream.id,
        sessionId: dispatched.sessionId,
      });
      await this.noteSkillsDivergence(handle, workstream, stampedVersion);
      return true;
    } catch (error) {
      result.skillsRegenerationsFailed++;
      logException(error, '[sf-pool] Failed to dispatch skills regeneration', {
        workstreamId: workstream.id,
      });
      return false;
    }
  }

  /**
   * Records that a workstream's skills were behind the current template. Written
   * on dispatch rather than on completion so the regeneration is auditable even
   * when the session it spawned never reports back.
   */
  private async noteSkillsDivergence(
    handle: SfStoreHandle,
    workstream: WorkstreamRow,
    stampedVersion: number | undefined
  ): Promise<void> {
    try {
      await handle.store.addEvent(workstream.id, {
        severity: SoftwareFactoryEventSeverity.Info,
        stage: SoftwareFactoryWorkstreamStage.Health,
        title: `Workstream skills are behind template v${SOFTWARE_FACTORY_SKILLS_TEMPLATE_VERSION}`,
        detail:
          `This workstream's generated skills were authored from ` +
          `${stampedVersion === undefined ? 'a creation template that predates version stamping' : `creation-template version ${stampedVersion}`}, ` +
          `and the current version is ${SOFTWARE_FACTORY_SKILLS_TEMPLATE_VERSION}. ` +
          'A regeneration session rewrites them in place from the current template. It carries every workstream-specific rule forward and checks its own work before recording the new version, but the rewrite is not published or validated anywhere else, so read the resulting skills if this workstream has hand-tuned instructions worth keeping. ' +
          'To keep them, pin the workstream with `droid sf db-update-workstream <id> --pin-skills-regeneration`. ' +
          'The skills as they were before the rewrite are kept under `skills-history/` in the workstream directory: `droid sf skills-history --workstream <id>` lists the retained versions and `droid sf skills-restore --workstream <id> --version <version>` puts one back.',
      });
    } catch (error) {
      logWarn('[sf-pool] Failed to record skills-divergence event', {
        workstreamId: workstream.id,
        cause: error,
      });
    }
  }

  /**
   * Reports a pinned workstream left behind the current template. Emitted once
   * per workstream per daemon lifetime: the pin is a standing choice, so
   * repeating it every poll cycle would bury the events that need action.
   */
  private async noteSkillsRegenerationPinned(
    handle: SfStoreHandle,
    workstream: WorkstreamRow
  ): Promise<void> {
    if (this.skillsPinReported.has(workstream.id)) {
      return;
    }
    this.skillsPinReported.add(workstream.id);
    try {
      await handle.store.addEvent(workstream.id, {
        severity: SoftwareFactoryEventSeverity.Warning,
        stage: SoftwareFactoryWorkstreamStage.Health,
        title: 'Skills regeneration is pinned while the template moved on',
        detail:
          `This workstream's skills are behind creation-template version ${SOFTWARE_FACTORY_SKILLS_TEMPLATE_VERSION} ` +
          'and will not be regenerated, because regeneration is pinned for it. Any behaviour the template has since fixed stays unfixed here. ' +
          'Unpin with `droid sf db-update-workstream <id> --no-pin-skills-regeneration` to take the current template.',
      });
    } catch (error) {
      logWarn('[sf-pool] Failed to record skills-pin event', {
        workstreamId: workstream.id,
        cause: error,
      });
    }
  }

  /**
   * Reports a workstream directory owned by a different workstream id (slug
   * reuse after delete + recreate). Emitted once per workstream per daemon
   * lifetime so the poll loop does not spam events.
   */
  private async noteWorkstreamDirConflict(
    handle: SfStoreHandle,
    workstream: WorkstreamRow
  ): Promise<void> {
    if (this.dirConflictWarned.has(workstream.id)) {
      return;
    }
    this.dirConflictWarned.add(workstream.id);
    logWarn('[sf-pool] Workstream directory owned by another workstream', {
      workstreamId: workstream.id,
    });
    try {
      await handle.store.addEvent(workstream.id, {
        severity: SoftwareFactoryEventSeverity.Error,
        stage: SoftwareFactoryWorkstreamStage.Health,
        title: 'Workstream directory conflict',
        detail:
          `The local workstream directory for slug "${workstream.slug}" is stamped for a different workstream id, ` +
          'so no workers will be dispatched. This usually means a deleted workstream with the same slug left its ' +
          'directory behind; remove or rename that directory and re-scaffold the workstream.',
      });
    } catch (error) {
      logWarn('[sf-pool] Failed to record directory-conflict event', {
        workstreamId: workstream.id,
        cause: error,
      });
    }
  }

  /**
   * The number of claims left per activity kind this cycle (a missing kind
   * means no limit), from the workstream's open-work caps. Costs one store
   * round trip, so it is skipped when no cap is set.
   */
  private async readRemainingClaimsByKind(
    handle: SfStoreHandle,
    workstream: WorkstreamRow
  ): Promise<RemainingClaimsByKind> {
    if (
      workstream.specLimit === undefined &&
      workstream.prLimit === undefined
    ) {
      return {};
    }
    const openWork = await handle.store.getOpenWork(workstream.id);
    const remainingClaims = getRemainingClaimsByKind(workstream, openWork);
    const cappedKinds = [
      SoftwareFactoryActivityKind.Investigation,
      SoftwareFactoryActivityKind.Implementation,
    ].filter((kind) => remainingClaims[kind] === 0);
    for (const kind of cappedKinds) {
      const isInvestigation =
        kind === SoftwareFactoryActivityKind.Investigation;
      logInfo('[sf-worker-pool] Open-work cap reached; holding back kind', {
        workstreamId: workstream.id,
        type: kind,
        count: isInvestigation ? openWork.specs : openWork.pullRequests,
        limit: isInvestigation ? workstream.specLimit : workstream.prLimit,
      });
    }
    return remainingClaims;
  }

  /**
   * Claims and dispatches up to `slots` pending activities of the given
   * kinds, each kind only while it has claims left under its open-work cap.
   * A `released` outcome (no usable authenticated identity) stops claiming
   * for the rest of this cycle.
   */
  private async claimAndDispatchKinds(
    handle: SfStoreHandle,
    workstream: WorkstreamRow,
    result: SfPoolCheckResult,
    kinds: SoftwareFactoryActivityKind[],
    initialSlots: number,
    remainingClaims: RemainingClaimsByKind
  ): Promise<number> {
    let slots = initialSlots;
    let dispatchedCount = 0;
    while (slots > 0) {
      const claimableKinds = claimableActivityKinds(kinds, remainingClaims);
      if (claimableKinds.length === 0) {
        return dispatchedCount;
      }
      // Checked before the claim, not after: a claim made during a dark wake
      // would have to be released again, and the previous dispatch in this
      // loop awaited the store.
      if (await this.deferWhileHostUnsettled('dispatch', workstream.id)) {
        return dispatchedCount;
      }
      const claimed = await handle.store.claimActivity(
        workstream.id,
        this.workerId,
        { kinds: claimableKinds }
      );
      if (!claimed) {
        return dispatchedCount;
      }
      result.claimed++;
      consumeClaim(remainingClaims, claimed.kind);

      const outcome = await this.dispatchClaimedActivity(
        handle,
        workstream,
        claimed
      );
      switch (outcome) {
        case 'dispatched':
          result.dispatched++;
          dispatchedCount++;
          slots--;
          break;
        case 'released':
          result.released++;
          return dispatchedCount;
        case 'failed_without_identity':
          // No worker started for this activity, and the identity outage
          // would block the next claim just the same.
          result.failed++;
          return dispatchedCount;
        case 'failed':
          result.failed++;
          slots--;
          break;
        default:
          return assertNever(outcome);
      }
    }
    return dispatchedCount;
  }

  /**
   * Records this cycle's liveness observation for an in_progress activity and
   * reports whether it should now be recovered: only after
   * ORPHAN_STRIKES_REQUIRED consecutive dead observations. Seeing the
   * activity alive clears its strikes.
   *
   * The startup cycle is conclusive on its own: the dispatch records it reads
   * were persisted by a process that no longer exists, so a missing session
   * cannot mean "alive but briefly unregistered". It is also the only cycle
   * that visits paused workstreams, so waiting for a second observation there
   * would strand their orphans until the workstream is resumed.
   */
  private noteOrphanObservation(
    activity: ActivityRow,
    isStartupCycle: boolean
  ): boolean {
    if (!this.isActivityOrphaned(activity, isStartupCycle)) {
      this.orphanStrikes.delete(activity.id);
      return false;
    }
    if (isStartupCycle) {
      return true;
    }
    const count = (this.orphanStrikes.get(activity.id)?.count ?? 0) + 1;
    this.orphanStrikes.set(activity.id, {
      workstreamId: activity.workstreamId,
      count,
    });
    if (count < ORPHAN_STRIKES_REQUIRED) {
      logInfo('[sf-pool] Activity looks dead, waiting for confirmation', {
        workstreamId: activity.workstreamId,
        activityId: activity.id,
        count,
      });
      return false;
    }
    return true;
  }

  /** Drops strikes for this workstream's activities that left in_progress. */
  private pruneOrphanStrikes(
    workstreamId: string,
    inProgress: ActivityRow[]
  ): void {
    const inProgressIds = new Set(inProgress.map((activity) => activity.id));
    for (const [activityId, strike] of this.orphanStrikes) {
      if (
        strike.workstreamId === workstreamId &&
        !inProgressIds.has(activityId)
      ) {
        this.orphanStrikes.delete(activityId);
      }
    }
  }

  private isActivityOrphaned(
    activity: ActivityRow,
    isStartupCycle: boolean
  ): boolean {
    // A local record for an activity with no stored session id means this
    // daemon started the worker but the sessionId write failed; the newest
    // record still names the live session.
    const ownDispatch = this.dispatches.findLast(
      (record) =>
        record.activityId === activity.id &&
        (!activity.sessionId || record.sessionId === activity.sessionId)
    );
    if (ownDispatch) {
      // Registration, the first turn, and the sessionId write all land
      // inside the grace window; judging liveness there measures dispatch
      // latency, not worker health.
      if (
        !isStartupCycle &&
        this.activityAgeMs(activity) < ORPHAN_RECOVERY_GRACE_MS
      ) {
        return false;
      }
      return !this.options.isSessionAlive(ownDispatch.sessionId);
    }
    if (activity.sessionId) {
      // Dispatched by another daemon (or this one before losing its pool
      // state): its session cannot appear in the local registry, so treat
      // it as live until the claim is unambiguously stale.
      return this.activityAgeMs(activity) > FOREIGN_DISPATCH_STALE_MS;
    }
    const claimedAtMs = activity.claimedAt
      ? new Date(activity.claimedAt).getTime()
      : 0;
    return Date.now() - claimedAtMs > CLAIM_WITHOUT_SESSION_STALE_MS;
  }

  /** Milliseconds since the activity last made observable progress. */
  private activityAgeMs(activity: ActivityRow): number {
    const claimedAtMs = activity.claimedAt
      ? new Date(activity.claimedAt).getTime()
      : Number.NaN;
    const updatedAtMs = new Date(activity.updatedAt).getTime();
    const lastProgressMs = Math.max(
      Number.isFinite(claimedAtMs) ? claimedAtMs : 0,
      Number.isFinite(updatedAtMs) ? updatedAtMs : 0
    );
    return Date.now() - lastProgressMs;
  }

  /**
   * Reset an orphaned in_progress activity to pending (retry_count++), or
   * mark it failed once retries are exhausted (the store rolls the parent
   * change to failed and records an error event). Returns false when another
   * actor transitioned the activity concurrently (compare-and-set lost).
   */
  private async recoverOrphanedActivity(
    handle: SfStoreHandle,
    workstream: WorkstreamRow,
    activity: ActivityRow
  ): Promise<boolean> {
    const nextRetryCount = activity.retryCount + 1;
    try {
      if (nextRetryCount > MAX_ACTIVITY_RETRIES) {
        await handle.store.updateActivity(activity.id, {
          status: SoftwareFactoryActivityStatus.Failed,
          expectedStatus: SoftwareFactoryActivityStatus.InProgress,
          error: `Worker session died and retries are exhausted (${activity.retryCount}/${MAX_ACTIVITY_RETRIES})`,
        });
        logWarn('[sf-pool] Orphaned activity marked failed', {
          workstreamId: workstream.id,
          activityId: activity.id,
          count: activity.retryCount,
        });
      } else {
        await handle.store.updateActivity(activity.id, {
          status: SoftwareFactoryActivityStatus.Pending,
          expectedStatus: SoftwareFactoryActivityStatus.InProgress,
          retryCount: nextRetryCount,
        });
        await handle.store.addEvent(workstream.id, {
          severity: SoftwareFactoryEventSeverity.Warning,
          stage: SoftwareFactoryWorkstreamStage.Worker,
          title: `Work restarted: ${activity.changeTitle}`,
          detail:
            `The ${describeActivityKind(activity.kind)} for "${activity.changeTitle}" ` +
            `stopped before finishing and was automatically restarted ` +
            `(attempt ${nextRetryCount} of ${MAX_ACTIVITY_RETRIES}). No action is needed unless this keeps repeating.\n\n` +
            `Reference: ${activity.kind} activity ${activity.id}.`,
        });
        logInfo('[sf-pool] Orphaned activity requeued', {
          workstreamId: workstream.id,
          activityId: activity.id,
          count: nextRetryCount,
        });
      }
      this.dispatches = this.dispatches.filter(
        (record) => record.activityId !== activity.id
      );
      this.orphanStrikes.delete(activity.id);
      return true;
    } catch (error) {
      if (error instanceof SoftwareFactoryStoreError) {
        // Lost the compare-and-set: the worker finished (or another daemon
        // recovered it) between our read and the update. Nothing to do.
        logInfo('[sf-pool] Orphan recovery skipped, activity moved on', {
          activityId: activity.id,
        });
        this.orphanStrikes.delete(activity.id);
        return false;
      }
      throw error;
    }
  }

  private async dispatchClaimedActivity(
    handle: SfStoreHandle,
    workstream: WorkstreamRow,
    activity: ActivityRow
  ): Promise<'dispatched' | 'released' | 'failed' | 'failed_without_identity'> {
    const workstreamDir = getWorkstreamDir(
      this.options.homeDir,
      workstream.slug
    );
    let sessionId: string;
    let slotIndex: number | undefined;
    try {
      // Follow-up runs carry the reviewed activity as context (prior spec +
      // reviewer feedback for investigations, approved spec for
      // implementations).
      const parentActivity = activity.parentActivityId
        ? await handle.store.getActivity(activity.parentActivityId)
        : undefined;

      // Workstreams with cloned repos give each worker an exclusive slot whose
      // per-repo worktrees it owns; workstreams without clones dispatch as
      // before (no slot, cwd = workstream dir).
      slotIndex = workstreamHasClonedRepos(
        this.options.homeDir,
        workstream.slug
      )
        ? this.allocateSlotIndex(workstream.id)
        : undefined;

      const dispatched = await this.options.dispatchFn({
        workstream,
        activity,
        workstreamDir,
        prompt: buildWorkerRunPrompt({
          workstream,
          activity,
          appBaseUrl: this.options.appBaseUrl,
          parentActivity,
          worktreeSlotIndex: slotIndex,
        }),
      });

      if (!dispatched) {
        // The pre-claim probe said otherwise, so the identity was lost
        // mid-cycle: the claim goes back through the same attempt-counting
        // path as a spawn failure, so a repeated inability to start a worker
        // fails the activity visibly.
        const outcome = await this.releaseClaimAfterDispatchFailure(
          handle,
          workstream,
          activity,
          'no usable authenticated identity was available'
        ).catch((releaseError) => {
          // Usually a transient store failure. Orphan recovery puts the
          // stale claim back later, so this is not a terminal error.
          logWarn('[sf-pool] Failed to release claim without identity', {
            workstreamId: workstream.id,
            activityId: activity.id,
            cause: releaseError,
          });
          return 'release_failed' as const;
        });
        switch (outcome) {
          case 'skipped':
            // Another worker moved the activity on. This is not a spawn
            // failure.
            return 'released';
          case 'failed':
          case 'release_failed':
            // Either the release path already logged the terminal failure, or
            // the claim is still in_progress. The queued-work warning would
            // not be true for this activity in either case.
            return 'failed_without_identity';
          case 'requeued':
            break;
          default:
            return assertNever(outcome);
        }
        logWarn('[sf-pool] No usable authenticated identity, claim released', {
          workstreamId: workstream.id,
          activityId: activity.id,
        });
        await this.noteDispatchIdentityUnavailable(
          handle,
          workstream,
          activity
        );
        return 'released';
      }
      sessionId = dispatched.sessionId;
    } catch (error) {
      logException(error, '[sf-pool] Failed to dispatch claimed activity', {
        workstreamId: workstream.id,
        activityId: activity.id,
      });
      await this.releaseClaimAfterDispatchFailure(
        handle,
        workstream,
        activity,
        error
      ).catch((releaseError) => {
        logException(
          releaseError,
          '[sf-pool] Failed to release claim after dispatch error',
          { activityId: activity.id }
        );
      });
      return 'failed';
    }

    // The worker is running from here on. Releasing the claim now would let
    // the next cycle start a duplicate worker for the same activity, so the
    // session is recorded locally before the store write that can fail.
    this.dispatches.push({
      activityId: activity.id,
      workstreamId: workstream.id,
      workstreamSlug: workstream.slug,
      sessionId,
      workerId: this.workerId,
      slotIndex,
      dispatchedAt: new Date().toISOString(),
    });
    this.dispatchFailures.delete(activity.id);
    if (this.dispatchIdentityWarned.delete(workstream.id)) {
      this.persistPoolState();
    }
    try {
      await handle.store.updateActivity(activity.id, { sessionId });
    } catch (error) {
      // Orphan recovery judges the activity by the local dispatch record
      // until the worker itself moves it on. That record is now the only
      // link to the running session, so it is saved right away: if a later
      // step aborts the cycle, a restart would otherwise lose it and requeue
      // a live worker.
      this.persistPoolState();
      logWarn('[sf-pool] Worker started but its session id was not recorded', {
        workstreamId: workstream.id,
        activityId: activity.id,
        sessionId,
        cause: error,
      });
    }
    const claimedAtMs = activity.claimedAt
      ? new Date(activity.claimedAt).getTime()
      : Number.NaN;
    if (Number.isFinite(claimedAtMs)) {
      Metrics.recordHistogram(
        Metric.SOFTWARE_FACTORY_WORKER_DISPATCH_LATENCY_MS,
        Math.max(Date.now() - claimedAtMs, 0),
        { type: activity.kind, status: 'success' }
      );
    }
    logInfo('[sf-pool] Activity dispatched to worker session', {
      workstreamId: workstream.id,
      activityId: activity.id,
      sessionId,
    });
    return 'dispatched';
  }

  /**
   * One warning per workstream while the identity outage blocks claiming
   * (`noteDispatchIdentityUnavailable` holds the dedupe). The pending lookup
   * keeps the warning honest: a workstream with nothing queued is not blocked,
   * and its inbox should not claim it is. Failing to record the warning must
   * not fail the cycle: claiming is already skipped, which is the part that
   * matters.
   */
  private async noteIdentityBlockedClaims(
    handle: SfStoreHandle,
    workstream: WorkstreamRow
  ): Promise<void> {
    try {
      const pending = await handle.store.listActivities({
        workstreamIdOrSlug: workstream.id,
        status: SoftwareFactoryActivityStatus.Pending,
        limit: 1,
      });
      const activity = pending[0];
      if (!activity) {
        return;
      }
      await this.noteDispatchIdentityUnavailable(handle, workstream, activity);
    } catch (error) {
      logWarn('[sf-pool] Failed to record identity-blocked warning', {
        workstreamId: workstream.id,
        cause: error,
      });
    }
  }

  /**
   * Records why nothing runs on this workstream, once per outage. Reached
   * from the pre-claim gate (no identity, work is queued) and from a release
   * the gate could not prevent. Deduped through the pool state file, so the
   * warning survives daemon restarts for exactly as long as the outage does;
   * a later outage warns again. The marker is set only once the event is
   * stored, so a failed write is retried next cycle instead of deduped.
   */
  private async noteDispatchIdentityUnavailable(
    handle: SfStoreHandle,
    workstream: WorkstreamRow,
    activity: ActivityRow
  ): Promise<void> {
    if (this.dispatchIdentityWarned.has(workstream.id)) {
      return;
    }
    try {
      await handle.store.addEvent(workstream.id, {
        severity: SoftwareFactoryEventSeverity.Warning,
        stage: SoftwareFactoryWorkstreamStage.Worker,
        title: eventTitle('Could not start work: ', activity.changeTitle),
        detail:
          'No worker started because no usable authenticated identity was available. ' +
          "The work remains queued. Restore the computer's Factory authentication if this persists.\n\n" +
          `${this.options.appBaseUrl}/software-factory/changes/${encodeURIComponent(activity.changeId)}\n\n` +
          `Reference: ${activity.kind} activity ${activity.id}.`,
      });
      this.dispatchIdentityWarned.add(workstream.id);
      // Saved now rather than at the end of the cycle: a later failure in
      // the same cycle skips that write, and a restart would then repeat the
      // warning.
      this.persistPoolState();
    } catch (error) {
      logWarn('[sf-pool] Failed to record dispatch-identity warning', {
        workstreamId: workstream.id,
        activityId: activity.id,
        cause: error,
      });
    }
  }

  /**
   * A failure to start a worker — a spawn error, or an identity the pre-claim
   * probe could not see — means no work ran, so the claim goes back to pending
   * without consuming the orphan retry budget (which exists to bound repeated
   * *worker* deaths). Only a persistent inability to start a worker fails the
   * activity. Returns 'skipped' when the activity moved on concurrently, so
   * callers can tell a lost race from a counted release.
   */
  private async releaseClaimAfterDispatchFailure(
    handle: SfStoreHandle,
    workstream: WorkstreamRow,
    activity: ActivityRow,
    error: unknown
  ): Promise<'requeued' | 'failed' | 'skipped'> {
    const failures = (this.dispatchFailures.get(activity.id) ?? 0) + 1;
    const cause = error instanceof Error ? error.message : String(error);

    try {
      if (failures >= MAX_DISPATCH_FAILURES) {
        await handle.store.updateActivity(activity.id, {
          status: SoftwareFactoryActivityStatus.Failed,
          expectedStatus: SoftwareFactoryActivityStatus.InProgress,
          error: `Worker could not be started after ${MAX_DISPATCH_FAILURES} attempts: ${cause}`,
        });
        this.dispatchFailures.delete(activity.id);
        logWarn('[sf-pool] Activity failed, worker could not be started', {
          workstreamId: workstream.id,
          activityId: activity.id,
          count: failures,
        });
        return 'failed';
      }
      await handle.store.updateActivity(activity.id, {
        status: SoftwareFactoryActivityStatus.Pending,
        expectedStatus: SoftwareFactoryActivityStatus.InProgress,
      });
    } catch (releaseError) {
      if (
        releaseError instanceof SoftwareFactoryStoreError &&
        releaseError.code === SoftwareFactoryStoreErrorCode.StaleStatus
      ) {
        // Lost the compare-and-set: the activity moved on despite the dispatch
        // error (a partially started worker reported in). Nothing to do.
        logInfo('[sf-pool] Claim release skipped, activity moved on', {
          activityId: activity.id,
        });
        return 'skipped';
      }
      // Any other store failure left the claim in place: a real release
      // failure for the caller to report, not a lost race.
      throw releaseError;
    }

    // Counted once the compare-and-set wins: a release the activity already
    // moved on from consumed nothing, and a store error leaves the verdict to
    // the next cycle's release.
    this.dispatchFailures.set(activity.id, failures);
    logInfo('[sf-pool] Claim released after dispatch failure', {
      workstreamId: workstream.id,
      activityId: activity.id,
      count: failures,
    });
    // The release already happened, so a failed warning write must not turn
    // it into a release failure.
    try {
      await handle.store.addEvent(workstream.id, {
        severity: SoftwareFactoryEventSeverity.Warning,
        stage: SoftwareFactoryWorkstreamStage.Worker,
        title: eventTitle('Could not start work: ', activity.changeTitle),
        detail:
          `The ${describeActivityKind(activity.kind)} for "${activity.changeTitle}" ` +
          `could not be started (attempt ${failures} of ${MAX_DISPATCH_FAILURES}) and was queued to try again. ` +
          `If it keeps failing, this change will stop making progress until the cause is resolved.\n\n` +
          `Reference: ${activity.kind} activity ${activity.id}.\n\n` +
          `Cause: ${cause}`,
      });
    } catch (eventError) {
      logWarn('[sf-pool] Failed to record dispatch-failure warning', {
        workstreamId: workstream.id,
        activityId: activity.id,
        cause: eventError,
      });
    }
    return 'requeued';
  }

  /**
   * Drops this workstream's dispatch records whose session is dead and
   * whose activity is no longer in_progress (the worker reached a terminal
   * status). Records for dead sessions with a still-in_progress activity
   * are kept so orphan recovery keeps recognizing the dispatch as this
   * daemon's own; recovery removes them itself once it wins the
   * compare-and-set.
   */
  private reconcileDispatchRecords(
    workstreamId: string,
    inProgress: ActivityRow[]
  ): void {
    const inProgressIds = new Set(inProgress.map((activity) => activity.id));
    this.dispatches = this.dispatches.filter(
      (record) =>
        record.workstreamId !== workstreamId ||
        this.options.isSessionAlive(record.sessionId) ||
        inProgressIds.has(record.activityId)
    );
  }

  private pruneDispatchRecords(): void {
    const cutoffMs = Date.now() - DISPATCH_RECORD_MAX_AGE_MS;
    this.dispatches = this.dispatches.filter(
      (record) =>
        !this.includesWorkstream(record.workstreamId) ||
        new Date(record.dispatchedAt).getTime() > cutoffMs
    );
  }

  /**
   * Lowest free slot index for a workstream: the lowest non-negative integer
   * not held by a dispatch record. Every surviving record implies a worker
   * that may still be running its worktree, because `reconcileDispatchRecords`
   * has already dropped the records whose session died *and* whose activity
   * left in_progress, and orphan recovery drops its own record when it wins
   * the compare-and-set. Session liveness must not be consulted here: a
   * worker missing from the registry mid-run (idle teardown, connection flap)
   * still owns its checkout, and handing that slot to another worker would
   * reset the worktree under it. The single-threaded poll cycle makes this
   * race-free; each successful dispatch records its slot before the next claim
   * allocates, so concurrent activities get distinct slots.
   */
  private allocateSlotIndex(workstreamId: string): number {
    const occupied = new Set<number>();
    for (const record of this.dispatches) {
      if (
        record.workstreamId === workstreamId &&
        record.slotIndex !== undefined
      ) {
        occupied.add(record.slotIndex);
      }
    }
    let index = 0;
    while (occupied.has(index)) {
      index++;
    }
    return index;
  }

  private isConfigured(): boolean {
    if (this.options.isConfigured) {
      return this.options.isConfigured();
    }
    return isSoftwareFactoryConfigured(this.options.homeDir);
  }

  private isEnabled(): boolean {
    if (this.options.isEnabled) {
      return this.options.isEnabled();
    }
    return getFlag(FactoryFeatureFlags.SoftwareFactoryV2);
  }

  private ensureStore(): SfStoreHandle | null {
    if (this.storeHandle) {
      return this.storeHandle;
    }
    if (!this.isConfigured()) {
      return null;
    }
    try {
      this.storeHandle = this.options.createStoreHandle();
    } catch (error) {
      if (this.noteStoreFailure()) {
        logWarn('[sf-pool] Failed to create Software Factory store handle', {
          cause: error,
        });
      }
    }
    return this.storeHandle;
  }

  /**
   * Closes the (possibly broken) store handle and rate-limits the warning
   * noise: returns true when the caller should log the underlying error.
   */
  private noteStoreFailure(): boolean {
    void this.closeStore();
    return this.allowStoreWarning();
  }

  /**
   * Rate-limits backend outage warnings, shared by store and coordinator kick
   * failures: returns true when the caller should log.
   */
  private allowStoreWarning(): boolean {
    const now = Date.now();
    if (now - this.lastStoreWarnAt >= STORE_WARN_INTERVAL_MS) {
      this.lastStoreWarnAt = now;
      return true;
    }
    return false;
  }

  private async closeStore(): Promise<void> {
    const handle = this.storeHandle;
    this.storeHandle = null;
    if (handle) {
      try {
        await handle.close();
      } catch (error) {
        logWarn('[sf-pool] Failed to close store handle', { cause: error });
      }
    }
  }
}

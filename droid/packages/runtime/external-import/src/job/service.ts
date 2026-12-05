import {
  ExternalImportRequestErrorCode,
  ExternalImportRunner,
  ExternalImportSessionFlag,
} from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import {
  ExternalImportRequestFailure,
  ExternalImportStartStopped,
} from '../errors';
import { getImportedSessionOrigin } from '../origin';
import { StateUnwritableCause } from '../state/enums';
import { StateUnwritable } from '../state/errors';
import {
  isFinalJobState,
  readJobFile,
  removeOrphanJournal,
  writeJobFile,
} from '../state/jobs';
import { readUnfoldedJournal } from '../state/journal';
import {
  claimLease,
  currentLeaseSelf,
  releaseLease,
  releaseLeaseSync,
} from '../state/lease';
import { loadLedger } from '../state/ledger';
import { recoverJobs } from '../state/recovery';
import { isKnownItem, unreadJobSelectionOf } from '../state/schema';
import {
  ledgerScopeOf,
  refusingUnusableState,
  requireAdmission,
  requireGate,
  requireIdentity,
  requireLocalComputersAllowed,
  sameScope,
} from './access';
import { ITEM_DEADLINE_MS, MAX_EXPIRED_PLAN_ROOTS } from './constants';
import { listSessions } from './list';
import {
  countSourceFiles,
  createDefaultAdapters,
  createPlan,
  defaultWindowStart,
  refreshPlanLedger,
  sourceSummary,
} from './plan';
import { ledgerNamesRun, removeRun } from './remove';
import { createRun } from './runner';
import { jobSnapshot, pageOf } from './snapshot';
import {
  assertWithinRunLimit,
  continuedRun,
  ownerKindOf,
  prepareStart,
} from './start';

import type { JobFile, LeaseFile } from '../state/types';
import type {
  DiscoverParams,
  DiscoverResult,
  ExternalImportService,
  ExternalImportServiceOptions,
  GetJobResult,
  ImporterHost,
  ImporterIdentity,
  ItemResult,
  JobSnapshot,
  ListRunsParams,
  MetadataDiscoverResult,
  StartParams,
  StartResult,
} from '../types';
import type { ActiveRun, Plan } from './types';

function unknownImport(): ExternalImportRequestFailure {
  return new ExternalImportRequestFailure({
    reason: ExternalImportRequestErrorCode.UnknownImport,
  });
}

function planExpired(): ExternalImportRequestFailure {
  return new ExternalImportRequestFailure({
    reason: ExternalImportRequestErrorCode.PlanExpired,
  });
}

/**
 * Whether `listRuns` returns a run of the caller's scope: one in `states`,
 * or one that ended within `endedWithinMs`. With `endedWithinMs` alone, every
 * run that has not ended is listed as well.
 */
function isListed(
  job: JobFile,
  params: ListRunsParams,
  nowMs: number
): boolean {
  const final = isFinalJobState(job.state);
  const endedRecently =
    params.endedWithinMs !== undefined &&
    final &&
    (job.endedAtMs ?? job.updatedAtMs) >= nowMs - params.endedWithinMs;
  if (params.states) return params.states.includes(job.state) || endedRecently;
  return params.endedWithinMs === undefined || !final || endedRecently;
}

/** A result as `get` gives it: a removed session's has no Factory id to open. */
function resultForClient(item: ItemResult): ItemResult {
  if (!item.flags?.includes(ExternalImportSessionFlag.Removed)) return item;
  const { factorySessionId: _removed, ...rest } = item;
  return rest;
}

/**
 * The library's entry points bound to one host. The daemon makes one for its
 * handler and the terminal command one per invocation.
 */
export function createExternalImportService(
  host: ImporterHost,
  options: ExternalImportServiceOptions = {}
): ExternalImportService {
  const runs = new Map<string, ActiveRun>();
  /** Starts not answered yet, by import id: a repeat waits for the first. */
  const starting = new Map<string, Promise<StartResult>>();
  const plans = new Map<string, Plan>();
  /** Plans a run of this service still reads; an expired one is dropped but not stopped. */
  const busyPlans = new Set<Plan>();
  /**
   * The locations the user added to recently expired plans, by plan id, so a
   * start that names one searches them again in the plan that replaces it.
   */
  const expiredRoots = new Map<
    string,
    Pick<Plan, 'scope' | 'extraRoots'> & { hostId: string }
  >();
  /** How many times `shutdown` ran: a start begun before the last one begins no run. */
  let shutdowns = 0;
  /** Leases starts claimed and have not handed to a run yet, for `shutdown` to let go. */
  const startLeases = new Set<LeaseFile>();
  const createAdapters = options.createAdapters ?? createDefaultAdapters;
  const itemDeadlineMs = options.itemDeadlineMs ?? ITEM_DEADLINE_MS;

  function snapshotOf(job: JobFile): JobSnapshot {
    const run = runs.get(job.importId);
    return run
      ? jobSnapshot(run.job(), ExternalImportRunner.ThisDaemon, run.current())
      : jobSnapshot(job, ExternalImportRunner.OtherProcess);
  }

  /**
   * A run of the signed-in user and organisation, or undefined when there is
   * no job file of that id; another scope's run is unknown.
   */
  async function findJob(
    identity: ImporterIdentity,
    importId: string
  ): Promise<JobFile | undefined> {
    const job =
      runs.get(importId)?.job() ?? (await readJobFile(host, importId));
    if (job && !sameScope(job.scope, ledgerScopeOf(identity))) {
      throw unknownImport();
    }
    return job;
  }

  /** A run of the signed-in user and organisation; any other is unknown. */
  async function loadJob(
    identity: ImporterIdentity,
    importId: string
  ): Promise<JobFile> {
    const job = await findJob(identity, importId);
    if (!job) throw unknownImport();
    return job;
  }

  function dropExpiredPlans(): void {
    const nowMs = host.now();
    for (const [planId, plan] of plans) {
      if (plan.expiresAtMs > nowMs) continue;
      if (!busyPlans.has(plan)) plan.abort.abort();
      plans.delete(planId);
      if (plan.extraRoots && plan.extraRoots.length > 0) {
        expiredRoots.set(planId, {
          scope: plan.scope,
          hostId: plan.identity.hostId,
          extraRoots: plan.extraRoots,
        });
        for (const oldest of expiredRoots.keys()) {
          if (expiredRoots.size <= MAX_EXPIRED_PLAN_ROOTS) break;
          expiredRoots.delete(oldest);
        }
      }
    }
  }

  /** The locations an expired plan of this user, organisation and computer searched. */
  function expiredPlanRoots(
    identity: ImporterIdentity,
    planId: string | undefined
  ): DiscoverParams['extraRoots'] {
    const expired = planId === undefined ? undefined : expiredRoots.get(planId);
    if (
      !expired ||
      !sameScope(expired.scope, ledgerScopeOf(identity)) ||
      expired.hostId !== identity.hostId
    ) {
      return undefined;
    }
    return expired.extraRoots;
  }

  /** A plan this service holds for the same user, organisation and computer. */
  function livePlan(
    identity: ImporterIdentity,
    planId: string | undefined
  ): Plan | undefined {
    dropExpiredPlans();
    const plan = planId === undefined ? undefined : plans.get(planId);
    if (
      !plan ||
      !sameScope(plan.scope, ledgerScopeOf(identity)) ||
      plan.identity.hostId !== identity.hostId
    ) {
      return undefined;
    }
    return plan;
  }

  async function newPlan(
    identity: ImporterIdentity,
    extraRoots: DiscoverParams['extraRoots']
  ): Promise<Plan> {
    dropExpiredPlans();
    const plan = await createPlan({
      host,
      identity,
      extraRoots,
      adapters: createAdapters(),
      itemDeadlineMs,
    });
    plans.set(plan.planId, plan);
    return plan;
  }

  /**
   * The plan a start runs under: the one it names, or a new one with its
   * locations when that expired. A retry or a continuation needs none and
   * gets a new one with the earlier run's locations.
   */
  async function planForStart(
    identity: ImporterIdentity,
    params: StartParams,
    earlier: JobFile | undefined
  ): Promise<Plan> {
    const named = livePlan(identity, params.planId);
    if (named) return named;
    if (params.planId === undefined && earlier === undefined) {
      throw planExpired();
    }
    return await newPlan(
      identity,
      earlier
        ? earlier.filters.extraRoots
        : expiredPlanRoots(identity, params.planId)
    );
  }

  function holderRunner(importId: string): ExternalImportRunner {
    return runs.has(importId)
      ? ExternalImportRunner.ThisDaemon
      : ExternalImportRunner.OtherProcess;
  }

  /**
   * The refusal for a start or a remove that another run's lease blocks. A
   * run of the caller's user and organisation is named, with where it runs;
   * any other run, one whose job file cannot be read, or a lease that cannot
   * be read (no holder) is only reported busy, so nothing about another
   * scope's import leaks.
   */
  async function busyRefusal(
    identity: ImporterIdentity,
    holderImportId: string | undefined
  ): Promise<ExternalImportRequestFailure> {
    if (holderImportId === undefined) {
      return new ExternalImportRequestFailure({
        reason: ExternalImportRequestErrorCode.AnotherImportRunning,
      });
    }
    let holder: JobFile | undefined;
    try {
      holder =
        runs.get(holderImportId)?.job() ??
        (await readJobFile(host, holderImportId));
    } catch (error) {
      if (!(error instanceof StateUnwritable)) throw error;
      logWarn(
        '[ExternalImport] Run holding the import lease could not be read',
        error.logFields()
      );
    }
    if (!holder || !sameScope(holder.scope, ledgerScopeOf(identity))) {
      return new ExternalImportRequestFailure({
        reason: ExternalImportRequestErrorCode.AnotherImportRunning,
      });
    }
    return new ExternalImportRequestFailure({
      reason: ExternalImportRequestErrorCode.AnotherImportRunning,
      importId: holderImportId,
      runner: holderRunner(holderImportId),
    });
  }

  /**
   * `generation` is the count of shutdowns when the start was asked for: a
   * shutdown since then stops it at its next step, and lets go of a lease it
   * already claimed.
   */
  async function startRun(
    identity: ImporterIdentity,
    params: StartParams,
    onProgress: Parameters<ExternalImportService['start']>[1],
    generation: number
  ): Promise<JobSnapshot> {
    const stopIfShutDown = (): void => {
      if (shutdowns !== generation) throw new ExternalImportStartStopped();
    };
    assertWithinRunLimit(params);
    await recoverJobs(host, currentLeaseSelf(identity.hostId));
    stopIfShutDown();
    const earlierId = params.retry?.of ?? continuedRun(params);
    const earlier =
      earlierId === undefined ? undefined : await loadJob(identity, earlierId);
    stopIfShutDown();
    // A retry or a continuation is decided on the earlier run's job file. A
    // journal line past it that this build cannot read, such as one a newer
    // importer wrote, refuses the start before anything is written, and so
    // do filters or a selection naming a source this build does not know,
    // whose sessions it would leave out.
    if (earlier) {
      await readUnfoldedJournal(host, earlier);
      if (unreadJobSelectionOf(earlier)) {
        throw new StateUnwritable(StateUnwritableCause.NewerVersion);
      }
    }
    stopIfShutDown();
    const plan = await planForStart(identity, params, earlier);
    stopIfShutDown();
    const { job, items } = await prepareStart({
      host,
      identity,
      params,
      plan,
      earlier,
    });
    stopIfShutDown();
    const claim = await claimLease(host, {
      importId: job.importId,
      ownerKind: ownerKindOf(host),
      self: currentLeaseSelf(identity.hostId),
    });
    if (!claim.claimed) {
      throw await busyRefusal(identity, claim.holder?.importId);
    }
    if (shutdowns !== generation) {
      releaseLeaseSync(host, claim.lease);
      throw new ExternalImportStartStopped();
    }
    const release = async (): Promise<void> => {
      try {
        await releaseLease(host, claim.lease);
      } catch (releaseError) {
        // The start still answers as it would; the lease left behind
        // expires, and recovery then deletes it.
        logWarn(
          '[ExternalImport] Import lease was not released after a start that ran nothing',
          {
            reason: getErrorCode(releaseError) ?? 'unknown',
            ...StateUnwritable.fieldsOf(releaseError),
          }
        );
      }
    };
    let raced: JobFile | undefined;
    startLeases.add(claim.lease);
    try {
      // Another service may have run this id between the start's own check
      // and this claim; its job file is never written over.
      raced = await readJobFile(host, job.importId);
      if (!raced) {
        // The plan read the ledger at discovery; another run may have
        // imported its sessions since.
        await refreshPlanLedger(plan);
        await removeOrphanJournal(host, job.importId);
        // No await between this check and the run's registration below, so
        // a shutdown finds either no job file or the run.
        stopIfShutDown();
        await writeJobFile(host, job);
      }
    } catch (error) {
      startLeases.delete(claim.lease);
      await release();
      throw error;
    }
    startLeases.delete(claim.lease);
    if (raced) {
      await release();
      if (!sameScope(raced.scope, ledgerScopeOf(identity))) {
        throw unknownImport();
      }
      return snapshotOf(raced);
    }
    const queued = jobSnapshot(job, ExternalImportRunner.ThisDaemon);
    const run = createRun(host, {
      identity,
      job,
      items,
      plan,
      lease: claim.lease,
      itemDeadlineMs,
      ...(onProgress ? { onProgress } : {}),
      ...(options.setupStep ? { setupStep: options.setupStep } : {}),
    });
    runs.set(job.importId, run);
    busyPlans.add(plan);
    void run.finished.then(() => {
      runs.delete(job.importId);
      busyPlans.delete(plan);
      if (![...plans.values()].includes(plan)) plan.abort.abort();
    });
    return queued;
  }

  /**
   * The metadata pass: the gate must be on and the organisation must allow
   * local computers; sign-in is not required, and only the ledger of a
   * signed-in user is read, never written.
   */
  async function countFiles(
    params: DiscoverParams
  ): Promise<MetadataDiscoverResult> {
    requireGate(host);
    await requireLocalComputersAllowed(host);
    const identity = await host.identity();
    return await refusingUnusableState(async () => ({
      sources: await countSourceFiles({
        host,
        ledger:
          typeof identity === 'string'
            ? undefined
            : await loadLedger(host, ledgerScopeOf(identity)),
        extraRoots: params.extraRoots,
        adapters: createAdapters(),
        itemDeadlineMs,
      }),
    }));
  }

  async function discoverPlan(params: DiscoverParams): Promise<DiscoverResult> {
    const identity = await requireAdmission(host);
    return await refusingUnusableState(async () => {
      await recoverJobs(host, currentLeaseSelf(identity.hostId));
      const plan = await newPlan(identity, params.extraRoots);
      return {
        planId: plan.planId,
        expiresAtMs: plan.expiresAtMs,
        defaultWindowSinceMs: defaultWindowStart(plan),
        sources: [...plan.sources.values()].map((planSource) =>
          sourceSummary(plan, planSource)
        ),
      };
    });
  }

  function discover(
    params: DiscoverParams & { metadataOnly: true }
  ): Promise<MetadataDiscoverResult>;
  function discover(
    params: DiscoverParams & { metadataOnly?: false }
  ): Promise<DiscoverResult>;
  function discover(
    params: DiscoverParams
  ): Promise<DiscoverResult | MetadataDiscoverResult>;
  function discover(
    params: DiscoverParams
  ): Promise<DiscoverResult | MetadataDiscoverResult> {
    return params.metadataOnly === true
      ? countFiles(params)
      : discoverPlan(params);
  }

  return {
    isEnabled: () => host.isEnabled(),

    discover,
    async listItems(params) {
      const identity = await requireAdmission(host);
      return await refusingUnusableState(async () => {
        const plan = livePlan(identity, params.planId);
        if (!plan) throw planExpired();
        return await listSessions(plan, params);
      });
    },

    async start(params, onProgress) {
      const generation = shutdowns;
      const identity = await requireAdmission(host);
      const earlier = starting.get(params.importId);
      const attempt = (async (): Promise<StartResult> => {
        if (earlier) await Promise.allSettled([earlier]);
        return await refusingUnusableState(async () => {
          const known =
            runs.get(params.importId)?.job() ??
            (await readJobFile(host, params.importId));
          if (known) {
            // A start repeated with the same id answers with the run it began.
            if (!sameScope(known.scope, ledgerScopeOf(identity))) {
              throw unknownImport();
            }
            return { job: snapshotOf(known) };
          }
          return {
            job: await startRun(identity, params, onProgress, generation),
          };
        });
      })();
      starting.set(params.importId, attempt);
      try {
        return await attempt;
      } finally {
        if (starting.get(params.importId) === attempt) {
          starting.delete(params.importId);
        }
      }
    },

    async get(params) {
      const identity = await requireIdentity(host);
      return await refusingUnusableState(async () => {
        const job = await loadJob(identity, params.importId);
        const result: GetJobResult = { job: snapshotOf(job) };
        if (params.results) {
          const { states } = params.results;
          const known = job.items.filter(isKnownItem);
          const items = states
            ? known.filter((item) => states.includes(item.state))
            : known;
          const { page, nextCursor } = pageOf(
            items,
            params.results.cursor,
            params.results.limit
          );
          const shown = page.map(resultForClient);
          result.results =
            nextCursor === undefined
              ? { items: shown }
              : { items: shown, nextCursor };
        }
        return result;
      });
    },

    async cancel(params) {
      const identity = await requireIdentity(host);
      return await refusingUnusableState(async () => {
        const job = await loadJob(identity, params.importId);
        runs.get(params.importId)?.cancel();
        return { job: snapshotOf(job) };
      });
    },

    async listRuns(params) {
      const identity = await requireIdentity(host);
      return await refusingUnusableState(async () => {
        const jobs = await recoverJobs(host, currentLeaseSelf(identity.hostId));
        const scope = ledgerScopeOf(identity);
        const nowMs = host.now();
        // Another scope's run is never listed, even while it holds the
        // lease; a start it blocks is refused as busy without naming it.
        const listed = jobs
          .map((job) => runs.get(job.importId)?.job() ?? job)
          .filter(
            (job) => sameScope(job.scope, scope) && isListed(job, params, nowMs)
          );
        const { page, nextCursor } = pageOf(
          listed,
          params.cursor,
          params.limit
        );
        const runsPage = page.map(snapshotOf);
        return nextCursor === undefined
          ? { runs: runsPage }
          : { runs: runsPage, nextCursor };
      });
    },

    async remove(params) {
      const identity = await requireAdmission(host);
      return await refusingUnusableState(async () => {
        await recoverJobs(host, currentLeaseSelf(identity.hostId));
        const job = await findJob(identity, params.importId);
        if (job && !isFinalJobState(job.state)) {
          throw new ExternalImportRequestFailure({
            reason: ExternalImportRequestErrorCode.AnotherImportRunning,
            importId: job.importId,
            runner: holderRunner(job.importId),
          });
        }
        // As for a retry: a run whose journal goes past its job file with a
        // line this build cannot read is neither previewed nor changed.
        if (job) await readUnfoldedJournal(host, job);
        const scope = ledgerScopeOf(identity);
        // Pruning keeps no job file for an old run; its ledger entries still
        // name it, and they are what Remove deletes.
        if (
          !job &&
          !ledgerNamesRun(
            (await loadLedger(host, scope)).entries,
            params.importId
          )
        ) {
          throw unknownImport();
        }
        return await removeRun({
          host,
          identity,
          run: job ?? { importId: params.importId, scope },
          params,
          busyRefusal: (holderImportId) =>
            busyRefusal(identity, holderImportId),
        });
      });
    },

    getImportedSessionOrigin: async (params) =>
      await refusingUnusableState(() => getImportedSessionOrigin(host, params)),

    async waitForJob(importId) {
      const run = runs.get(importId);
      if (run) return await run.finished;
      const identity = await requireIdentity(host);
      return await refusingUnusableState(async () => {
        const job = await loadJob(identity, importId);
        if (!isFinalJobState(job.state)) throw unknownImport();
        return snapshotOf(job);
      });
    },

    shutdown() {
      shutdowns += 1;
      for (const run of runs.values()) run.shutdown();
      for (const lease of startLeases) releaseLeaseSync(host, lease);
      startLeases.clear();
      for (const plan of plans.values()) plan.abort.abort();
      plans.clear();
    },
  };
}

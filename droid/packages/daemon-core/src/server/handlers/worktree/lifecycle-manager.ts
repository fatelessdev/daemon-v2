import fs from 'node:fs';
import path from 'node:path';

import { SESSION_PLACEHOLDER_TITLE } from '@factory/common/session';
import {
  DroidWorkingState,
  WorktreeBranchMode,
  WorktreeLifecycle,
} from '@factory/droid-sdk-core/protocol/droid';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  branchHasOwnCommits,
  buildGeneratedBranchName,
  CheckoutRemovalInProgressError,
  claimCheckout,
  cleanupWorktree,
  countWorktreeLocalCommits,
  deleteRemoteWorktreeBranch,
  deleteWorktreeBranch,
  deleteWorktreeTrash,
  findAvailableBranchName,
  getDirectorySizeBytes,
  getExistingWorktreeSessionInfo,
  getWorktreeStatusEntries,
  hasPendingCheckoutDeletion,
  hasWorktreeUnlistedWork,
  hasWorktreeUserWork,
  holdCheckoutDeletion,
  isBranchPublished,
  isClaimPidOf,
  isFactoryManagedWorktreePath,
  isGeneratedBranchName,
  isWorktreeBranchUnavailableError,
  listFactoryManagedWorktrees,
  listWorktrees,
  markEphemeralWorktreeSetupCompleted,
  mayBePutBack,
  normalizeWorktreePath,
  readCheckoutOccupancy,
  readEphemeralWorktreeSetupReceipt,
  readWorktreeChangesFingerprint,
  readWorktreeCreationSnapshotState,
  readWorktreeHeadBranch,
  removeEmptyWorktreeGroupDirectories,
  resolveBranchRemote,
  renameBranch,
  resolveRepoRoot,
  resolveWorktreesRoot,
  setupWorktree,
  toWorktreeGroupName,
  validateGitRef,
  WorktreeCreationSnapshotState,
  WorktreeSetupError,
  writeSetupOutputSnapshot,
} from '@factory/runtime/git';
import { isPathEqualOrDescendant } from '@factory/runtime/shell/path-comparison';
import { assertNever } from '@factory/utils/errors';
import { sweepCleanClones } from '@factory/utils/mission/cleanClones';

import { getDaemonFolderTrust } from '../../../utils/folder-trust';
import { getWorktreeDefaults } from '../../../utils/settings';
import { SessionInventoryError } from '../errors';
import { BoundedExpiringMap } from '../expiring-map';
import { sessionIndexCache } from '../session-index-cache';
import {
  assertProfileExecutionAllowed,
  executeProfile,
  executeProfileCleanup,
  loadProfile,
  rememberLastUsedProfile,
  WorktreeProfileNotFoundError,
  WorktreeProfileTrustError,
} from '../worktree-profiles';
import {
  MAINTENANCE_MIN_INTERVAL_MS,
  WORKTREE_CHECKOUT_TIMEOUT_MS,
  WORKTREE_CREATION_MAX_CONCURRENT,
  WORKTREE_CREATION_MAX_CONCURRENT_PER_REPO,
  WORKTREE_RECOVERY_GRACE_PERIOD_MS,
  WORKTREE_RECOVERY_RETRY_MAX_INTERVAL_MS,
  WORKTREE_REMOVAL_MAX_CONCURRENT,
} from './constants';
import {
  AutoDeleteExemption,
  EphemeralProvenanceGap,
  WorktreeLaunchPhase,
  WorktreeRemovalPhase,
} from './enums';
import { WorktreeGuard } from './guard';
import { WorktreeOperationLimiter } from './operation-limiter';

import type { IAuthedDaemonConnection } from '../../types';
import type {
  InventoriedSession,
  SessionIndexEntry,
  SessionInventory,
} from '../types';
import type {
  AutoDeleteLimitParams,
  PrepareWorktreeForSessionParams,
  PreparedWorktreeSession,
  RemovalRefusal,
  TeardownWorktreeOptions,
  TeardownWorktreeResult,
  WorktreeLifecycleDeps,
  WorktreeOperationSlot,
  WorktreeSetupPhase,
  WorktreeSetupRunInfo,
} from './types';
import type { SessionWorktreeMetadata } from '@factory/common/session/settings';
import type {
  DaemonCheckoutGitBranchConflictData,
  DaemonListManagedWorktreesRequestParams,
  DaemonListManagedWorktreesResult,
  DaemonManagedWorktree,
  WorktreeSetupProfileFile,
} from '@factory/droid-sdk-core/protocol/daemon';
import type {
  CheckoutHold,
  WorktreeCleanupOutcome,
  WorktreeInfo,
  WorktreeSessionInfo,
  WorktreeSetupResult,
} from '@factory/runtime/git';

const WORKTREE_SIZE_CACHE_MAX_ENTRIES = 256;
const WORKTREE_SIZE_CACHE_TTL_MS = 5 * 60_000;
// `du` is IO-bound, so a few parallel scans finish a cold inventory sooner
// without saturating the disk.
const WORKTREE_SIZE_MEASUREMENT_CONCURRENCY = 4;
/**
 * How long one inventory request waits for cold size measurements. Sizes are
 * a secondary detail, so the request answers with whatever finished in time
 * (flagging `sizesPending`) while the cut-off measurements keep filling the
 * cache for the client's follow-up request, instead of holding the response
 * hostage to the slowest checkout.
 */
const WORKTREE_SIZE_REQUEST_BUDGET_MS = 5_000;

/** A session as seen by either the registry or the on-disk session index. */
interface WorktreeSessionLike {
  sessionId: string;
  cwd?: string;
  /** Further directories that tie the session to a checkout, as `cwd` does. */
  otherDirectories?: string[];
  archivedAt?: string;
  worktree?: SessionWorktreeMetadata;
}

/** The counts as one string, the same whatever order they were counted in. */
function describeCounts(counts: ReadonlyMap<string, number>): string {
  return [...counts]
    .map(([reason, count]) => `${reason}:${count}`)
    .sort()
    .join(',');
}

type RemovedWorktreeInfo = Omit<WorktreeSessionInfo, 'repoRoot'> & {
  repoRoot?: string;
};

/** Why an auto-delete pass leaves a managed worktree out of its count. */
type AutoDeleteBudgetExclusion = EphemeralProvenanceGap | AutoDeleteExemption;

/** Which sessions are pinned; all a pass asks of the lookup's answer. */
type PinnedSessionIds = Pick<ReadonlySet<string>, 'has'>;

/** What takes a counted worktree out of the budget while a pass runs. */
type AutoDeleteBudgetExemption =
  | AutoDeleteExemption
  | EphemeralProvenanceGap.PersistentRecorded;

/** The provenance gap each creation snapshot state leaves, if any. */
const CREATION_SNAPSHOT_GAPS: Record<
  WorktreeCreationSnapshotState,
  EphemeralProvenanceGap | undefined
> = {
  [WorktreeCreationSnapshotState.Present]: undefined,
  [WorktreeCreationSnapshotState.Missing]:
    EphemeralProvenanceGap.CreationSnapshotMissing,
  [WorktreeCreationSnapshotState.Unreadable]:
    EphemeralProvenanceGap.ProvenanceUnreadable,
  [WorktreeCreationSnapshotState.Invalid]:
    EphemeralProvenanceGap.CreationSnapshotInvalid,
};

/** A missing checkout and the sessions its removal has to be recorded on. */
interface WorktreeRemoval {
  worktreeInfo: RemovedWorktreeInfo;
  /** Sessions that ran in the checkout. */
  sessionIds: Set<string>;
  /** Sessions in child checkouts grouped beneath it. */
  childSessionIds: Set<string>;
  /** Whether any of `sessionIds` could record the removal but has not. */
  unrecorded: boolean;
}

interface ManagedWorktreeSessionLike extends WorktreeSessionLike {
  title?: string;
  updatedAt: number;
  callingSessionId?: string;
}

function mergeWorktreeSessionCandidates(
  indexedSessions: SessionIndexEntry[],
  liveSessions: ManagedWorktreeSessionLike[]
): ManagedWorktreeSessionLike[] {
  const indexedById = new Map(
    indexedSessions.map((session) => [session.sessionId, session])
  );
  const candidates = new Map<string, ManagedWorktreeSessionLike>();

  for (const session of indexedSessions) {
    candidates.set(session.sessionId, {
      ...session,
      updatedAt: Math.floor(session.mtime / 1000),
    });
  }
  for (const liveSession of liveSessions) {
    const indexed = indexedById.get(liveSession.sessionId);
    const indexedLifecycle = indexed?.worktree?.lifecycle;
    const worktree =
      liveSession.worktree &&
      liveSession.worktree.lifecycle === undefined &&
      indexedLifecycle !== undefined
        ? { ...liveSession.worktree, lifecycle: indexedLifecycle }
        : liveSession.worktree;
    candidates.set(liveSession.sessionId, {
      ...indexed,
      ...liveSession,
      worktree,
      archivedAt: liveSession.archivedAt,
      title: indexed?.title,
    });
  }

  return [...candidates.values()];
}

/**
 * The checkout an archived session's record names as its ephemeral worktree
 * and has not recorded as removed.
 */
function archivedEphemeralWorktreePath(
  session: InventoriedSession | undefined
): string | undefined {
  const worktree = session?.archivedAt ? session.worktree : undefined;
  return worktree?.lifecycle === WorktreeLifecycle.Ephemeral &&
    !worktree.removedAt
    ? worktree.path || undefined
    : undefined;
}

function samePath(left: string | undefined, right: string): boolean {
  return left !== undefined && normalizeWorktreePath(left) === right;
}

/** When `worktree` recorded the checkout at `normalizedPath` as removed. */
function recordedRemovalAt(
  worktree: SessionWorktreeMetadata | undefined,
  normalizedPath: string
): string | undefined {
  return worktree?.removedAt && samePath(worktree.path, normalizedPath)
    ? worktree.removedAt
    : undefined;
}

/**
 * Whether a worktree checkout is really gone. An unmounted volume makes every
 * path under it look deleted, so the absence only counts when the directory
 * the checkout lived in is still reachable. A checkout always sits at
 * `<worktrees root>/<group>/<repo>`, so its grandparent is the root it
 * belonged to, whether or not that is still the configured one. Nor is a
 * checkout gone while a removal has yet to read it for user work, and may
 * put it back.
 */
export function isWorktreeCheckoutMissing(checkoutPath: string): boolean {
  if (fs.existsSync(checkoutPath)) {
    return false;
  }
  return (
    fs.existsSync(path.dirname(path.dirname(checkoutPath))) &&
    !mayBePutBack(checkoutPath)
  );
}

function getErrorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/**
 * Run one stage of a worktree operation and report how long it took and
 * whether it succeeded, however it ended. A stage that reports failure
 * without throwing passes `isSuccess`.
 */
async function timePhase<T>({
  run,
  isSuccess,
  report,
}: {
  run: () => Promise<T>;
  isSuccess?: (result: T) => boolean;
  report: (durationMs: number, success: boolean) => void;
}): Promise<T> {
  const startedAt = Date.now();
  let success = false;
  try {
    const result = await run();
    success = isSuccess?.(result) ?? true;
    return result;
  } finally {
    report(Date.now() - startedAt, success);
  }
}

/**
 * Whether a session ran in the worktree at `normalizedPath`: its recorded
 * worktree metadata names the checkout, or its cwd or one of its other
 * directories is the checkout or a directory inside it. That half matches
 * descendants because a session can be started in a subdirectory of a
 * checkout; matching it exactly would make every protection built on this
 * read that checkout as unreferenced.
 */
function referencesWorktree(
  session: WorktreeSessionLike,
  normalizedPath: string
): boolean {
  return (
    samePath(session.worktree?.path, normalizedPath) ||
    [session.cwd, ...(session.otherDirectories ?? [])].some(
      (directory) =>
        directory !== undefined &&
        isPathEqualOrDescendant(
          normalizeWorktreePath(directory),
          normalizedPath
        )
    )
  );
}

/**
 * Owns the lifecycle of Factory-managed git worktrees: creation holds, the
 * auto-delete limit, explicit teardown, and the session bookkeeping
 * that has to follow a checkout being removed.
 *
 * Every pass here is best-effort — none of them may keep a session from
 * starting — and every pass has to agree on which worktrees are off limits, so
 * the "may I touch this worktree" decisions all live in this class rather than
 * at the call sites.
 */
export class WorktreeLifecycleManager {
  private readonly guard = new WorktreeGuard();

  private readonly creationLimiter = new WorktreeOperationLimiter({
    maxConcurrent: WORKTREE_CREATION_MAX_CONCURRENT,
    maxConcurrentPerRepo: WORKTREE_CREATION_MAX_CONCURRENT_PER_REPO,
  });

  private readonly removalLimiter = new WorktreeOperationLimiter({
    maxConcurrent: WORKTREE_REMOVAL_MAX_CONCURRENT,
    // Removal touches a repository only to drop an admin entry,
    // so the overall limit is the only one that bounds it.
    maxConcurrentPerRepo: WORKTREE_REMOVAL_MAX_CONCURRENT,
  });

  private readonly worktreeSizeCache = new BoundedExpiringMap<{
    sizeBytes: number | undefined;
  }>(WORKTREE_SIZE_CACHE_MAX_ENTRIES);

  /** In-flight size scans by normalized worktree path, so requests join instead of racing duplicate `du` runs. */
  private readonly sizeMeasurements = new Map<
    string,
    Promise<number | undefined>
  >();

  /** In-flight teardowns by normalized worktree path, so passes join instead of racing. */
  private readonly teardowns = new Map<
    string,
    Promise<TeardownWorktreeResult>
  >();

  /**
   * Sessions whose branch name is settled: the client named the branch itself,
   * or the name derived for it has already been replaced from the session title.
   */
  private readonly settledBranchSessions = new Set<string>();

  /**
   * Checkouts (by normalized path) whose branch name is settled. The branch
   * belongs to the checkout, not to any one session: after a rename, every
   * later session sharing the checkout inherits the renamed (still
   * `droid/`-prefixed, still commit-less) branch, and without this its own
   * title would rename it again — out from under the agents already told the
   * first name.
   */
  private readonly settledBranchCheckouts = new Set<string>();

  private autoDeletePass: Promise<void> | undefined;

  private queuedAutoDeletePass:
    | {
        context: IAuthedDaemonConnection;
        params: AutoDeleteLimitParams;
      }
    | undefined;

  private maintenancePass: Promise<void> | undefined;

  private lastMaintenanceAt = 0;

  private recoveryCompleted = false;

  private recoveryPass: Promise<void> | undefined;

  private lastRecoveryAttemptAt: number | undefined;

  private recoveryFailureCount = 0;

  /** The exclusion breakdown the last auto-delete pass reported. */
  private reportedBudgetExclusions = '';

  /** The findings breakdown the last session inventory reported. */
  private reportedInventoryFindings = '';

  private readonly deps: WorktreeLifecycleDeps;

  constructor(deps: WorktreeLifecycleDeps) {
    this.deps = deps;
  }

  /**
   * Why a removal of the checkout at `checkoutPath` is refused right now, or
   * nothing: Factory did not create it, or a claim on it is not one the
   * removal ends. Those are the claims that name a session the removal
   * closes, which is every session recorded in the checkout, and that the
   * process this daemon hosts that session in holds. A teardown ends those
   * hosts, so their claims are gone when the removal closes the checkout,
   * and every other claim would refuse it there: a launch's, which names no
   * session, whichever process holds it; one naming a session some other
   * process hosts, or hosts too. The one reading behind the inventory's
   * `removable` and a teardown's refusal before it closes or runs anything;
   * the removal itself asks again by closing the checkout. A checkout an
   * earlier removal closed, or whose directory is gone, has nothing left to
   * refuse; one off its path that another removal may still put back is
   * that removal's.
   */
  private async inspectRemoval(
    checkoutPath: string,
    sessions: SessionIndexEntry[]
  ): Promise<RemovalRefusal | undefined> {
    if (!fs.existsSync(checkoutPath)) {
      return mayBePutBack(checkoutPath) ? 'in_use' : undefined;
    }
    const occupancy = await readCheckoutOccupancy(checkoutPath);
    if (occupancy.state === 'not_created_by_factory') {
      return occupancy.state;
    }
    if (occupancy.state === 'closed') {
      return undefined;
    }
    const closed = this.collectSessionIds(checkoutPath, sessions, {
      includeArchived: true,
    });
    return occupancy.occupants.every((claim) => {
      if (claim?.session === undefined || !closed.has(claim.session)) {
        return false;
      }
      const hostPid = this.deps.registry.getSessionHostPid(claim.session);
      return hostPid !== undefined && isClaimPidOf(claim.pid, hostPid);
    })
      ? undefined
      : 'in_use';
  }

  /**
   * Every live checkout under the configured Factory-managed root, enriched
   * with the lifecycle Factory recorded for it, its sessions, and whether a
   * removal would accept it. A checkout's sessions are the top-level,
   * unarchived sessions that reference it ({@link referencesWorktree}),
   * newest first. A session whose record says the checkout at this path was
   * removed is left out: it worked in an earlier checkout at the same path.
   * A checkout with no lifecycle is one Factory adopted rather than created,
   * so it is intentionally omitted instead of guessing whether it belongs in
   * the ephemeral or persistent section.
   */
  async listManagedWorktrees(
    params: DaemonListManagedWorktreesRequestParams = {}
  ): Promise<DaemonListManagedWorktreesResult> {
    const worktreesRoot = await WorktreeLifecycleManager.resolveWorktreesRoot();
    const [sessions, managedWorktrees] = await Promise.all([
      this.loadSessions(),
      listFactoryManagedWorktrees(worktreesRoot),
    ]);
    const removable = await Promise.all(
      managedWorktrees.map((worktree) =>
        this.inspectRemoval(worktree.path, sessions).then(
          (refusal) => refusal === undefined,
          (error: unknown) => {
            logWarn('[Daemon] Worktree list could not read a checkout', {
              reason: 'worktree_ownership_unreadable',
              errorName: getErrorName(error),
            });
            return false;
          }
        )
      )
    );
    const liveSessions = this.deps.registry.getAllSessionsWithStates();
    const candidates = mergeWorktreeSessionCandidates(sessions, liveSessions);
    const worktrees: DaemonManagedWorktree[] = managedWorktrees.flatMap(
      (worktree, index) => {
        const { lifecycle } = this.resolveRecordedWorktreeMetadata(
          sessions,
          worktree.path,
          liveSessions
        );
        if (!lifecycle) {
          return [];
        }

        const normalizedPath = normalizeWorktreePath(worktree.path);
        const associatedSessions = candidates
          .filter(
            (session) =>
              !session.archivedAt &&
              !session.callingSessionId &&
              !recordedRemovalAt(session.worktree, normalizedPath) &&
              referencesWorktree(session, normalizedPath)
          )
          .map((session) => ({
            sessionId: session.sessionId,
            title: session.title?.trim() || SESSION_PLACEHOLDER_TITLE,
            updatedAt: session.updatedAt,
          }))
          .sort(
            (left, right) =>
              right.updatedAt - left.updatedAt ||
              left.sessionId.localeCompare(right.sessionId)
          );

        return [
          {
            path: worktree.path,
            repoRoot: worktree.repoRoot,
            ...(worktree.branch ? { branch: worktree.branch } : {}),
            lifecycle,
            sessions: associatedSessions,
            removable: removable[index] === true,
          },
        ];
      }
    );

    worktrees.sort(
      (left, right) =>
        left.repoRoot.localeCompare(right.repoRoot) ||
        left.path.localeCompare(right.path)
    );
    const result: DaemonListManagedWorktreesResult = { worktrees };
    if (params.includeSizes) {
      const sizesPending = await this.populateWorktreeSizes(worktrees);
      if (sizesPending) {
        result.sizesPending = true;
      }
    }
    return result;
  }

  /**
   * Fills `sizeBytes` from the cache and whatever measurements finish within
   * the request budget. Returns true when the budget cut some measurements
   * off; those keep running so their answers land in the cache for the next
   * request.
   */
  private async populateWorktreeSizes(
    worktrees: DaemonManagedWorktree[]
  ): Promise<boolean> {
    const uncached: Array<{
      worktree: DaemonManagedWorktree;
      normalizedPath: string;
    }> = [];
    for (const worktree of worktrees) {
      const normalizedPath = normalizeWorktreePath(worktree.path);
      const cached = this.worktreeSizeCache.get(normalizedPath);
      if (cached) {
        if (cached.sizeBytes !== undefined) {
          worktree.sizeBytes = cached.sizeBytes;
        }
        continue;
      }
      uncached.push({ worktree, normalizedPath });
    }
    if (uncached.length === 0) {
      return false;
    }

    // After the budget lapses the response is being serialized, so late
    // measurements must stop mutating the worktree entries it carries.
    let acceptingResults = true;
    let nextIndex = 0;
    const measureNext = async (): Promise<void> => {
      while (nextIndex < uncached.length) {
        const entry = uncached[nextIndex++];
        if (!entry) {
          continue;
        }
        const sizeBytes = await this.measureWorktreeSize(
          entry.worktree.path,
          entry.normalizedPath
        );
        if (acceptingResults && sizeBytes !== undefined) {
          entry.worktree.sizeBytes = sizeBytes;
        }
      }
    };
    const pool = Promise.all(
      Array.from(
        {
          length: Math.min(
            WORKTREE_SIZE_MEASUREMENT_CONCURRENCY,
            uncached.length
          ),
        },
        async () => measureNext()
      )
    );

    let budgetTimer: NodeJS.Timeout | undefined;
    try {
      const outcome = await Promise.race([
        pool.then(() => 'done' as const),
        new Promise<'budget'>((resolve) => {
          budgetTimer = setTimeout(
            () => resolve('budget'),
            WORKTREE_SIZE_REQUEST_BUDGET_MS
          );
        }),
      ]);
      if (outcome === 'done') {
        return false;
      }
      pool.catch((error: unknown) => {
        logWarn('[Daemon] Managed worktree background size scan failed', {
          cause: error,
        });
      });
      return true;
    } finally {
      acceptingResults = false;
      if (budgetTimer) {
        clearTimeout(budgetTimer);
      }
    }
  }

  /**
   * Measures one checkout, joining a scan another request already started,
   * and caches the outcome — failures included, so a broken checkout is not
   * rescanned on every request.
   */
  private measureWorktreeSize(
    worktreePath: string,
    normalizedPath: string
  ): Promise<number | undefined> {
    const inFlight = this.sizeMeasurements.get(normalizedPath);
    if (inFlight) {
      return inFlight;
    }
    const measurement = getDirectorySizeBytes(worktreePath)
      .then((sizeBytes) => {
        this.worktreeSizeCache.set(
          normalizedPath,
          { sizeBytes },
          Date.now() + WORKTREE_SIZE_CACHE_TTL_MS
        );
        return sizeBytes;
      })
      .finally(() => {
        this.sizeMeasurements.delete(normalizedPath);
      });
    this.sizeMeasurements.set(normalizedPath, measurement);
    return measurement;
  }

  /**
   * Wait for a turn to create a worktree from the repository `cwd` is in. The
   * caller holds it across every git step of the launch (origin fetch,
   * checkout, origin pull) and hands it to `prepareWorktreeForSession`, which
   * releases it before the setup script.
   */
  async acquireCreationSlot(params: {
    sessionId: string;
    cwd: string;
  }): Promise<WorktreeOperationSlot> {
    const { sessionId, cwd } = params;
    const granted: { slot?: WorktreeOperationSlot } = {};
    try {
      return await this.timeSetupPhase(
        sessionId,
        WorktreeLaunchPhase.QueueWait,
        async () => {
          granted.slot = await this.creationLimiter.acquire(
            resolveRepoRoot(cwd) ?? cwd,
            {
              onQueued: ({ active, queued }) =>
                logInfo('[Daemon] Worktree creation queued', {
                  sessionId,
                  count: active,
                  pendingCount: queued,
                }),
            }
          );
          return granted.slot;
        }
      );
    } catch (error) {
      // A slot granted before the phase log threw never reaches the caller,
      // so nothing else would release it.
      granted.slot?.release();
      throw error;
    }
  }

  /**
   * Run one stage of a session's worktree preparation and log how long it
   * took, alongside how many creations were running and waiting when it
   * finished, so a slow launch shows which stage slowed down and under what
   * load. A stage that reports failure without throwing passes `isSuccess`.
   */
  async timeSetupPhase<T>(
    sessionId: string,
    phase: WorktreeSetupPhase,
    run: () => Promise<T>,
    isSuccess?: (result: T) => boolean
  ): Promise<T> {
    return await timePhase({
      run,
      isSuccess,
      report: (durationMs, success) =>
        this.logSetupPhase(sessionId, phase, durationMs, success),
    });
  }

  private logSetupPhase(
    sessionId: string,
    phase: WorktreeSetupPhase,
    durationMs: number,
    success: boolean
  ): void {
    const { active, queued } = this.creationLimiter.getLoad();
    logInfo('[Daemon] Worktree setup phase finished', {
      sessionId,
      phase,
      durationMs,
      success,
      count: active,
      pendingCount: queued,
    });
  }

  /**
   * Derive (or reuse) the worktree a new session will run in and execute its
   * setup profile in it, holding the checkout for the whole time so a
   * concurrent auto-delete pass cannot remove it. The caller
   * releases the returned reservation once the session is registered.
   *
   * A setup script that fails is not a failed preparation: the checkout
   * exists and the session runs in it, with the failure carried back on
   * `setup` for the transcript. When the cwd is not a git repository the
   * session falls back to it instead of failing; every other setup failure
   * discards the new checkout and rethrows.
   */
  async prepareWorktreeForSession(
    params: PrepareWorktreeForSessionParams,
    context: IAuthedDaemonConnection
  ): Promise<PreparedWorktreeSession> {
    const { sessionId, cwd, worktreeName } = params;
    const lifecycle = params.lifecycle ?? WorktreeLifecycle.Ephemeral;
    if (
      params.branchMode === WorktreeBranchMode.Existing &&
      !params.baseBranch
    ) {
      throw new WorktreeSetupError(
        'Existing branch mode requires a selected branch'
      );
    }

    // A request may name the root for its own run (`--worktree-dir`). That only
    // decides where this checkout lands: the managed root, which governs what
    // cleanup is allowed to touch, stays the user's setting.
    const settingsRoot = await WorktreeLifecycleManager.resolveWorktreesRoot();
    const worktreesRoot = params.worktreesRootOverride
      ? resolveWorktreesRoot(params.worktreesRootOverride)
      : settingsRoot;

    // Make room for the worktree about to be created. Deliberately not
    // awaited: a teardown can run a cleanup agent and a cleanup script per
    // worktree, and no session start may wait on that. The count can sit one
    // over the limit until the pass catches up. A persistent worktree is not
    // counted, so creating one only converges what already exists.
    //
    // The pass always runs over the managed root, never an override root: the
    // limit budgets the managed root, and enumerating an arbitrary override
    // directory would put checkouts outside the daemon's management on its
    // deletion path. A checkout landing outside the managed root spends none
    // of that root's slots either.
    void this.enforceAutoDeleteLimit(context, {
      limit: params.autoDeleteLimit,
      worktreesRoot: settingsRoot,
      reserveSlot:
        lifecycle !== WorktreeLifecycle.Persistent &&
        samePath(worktreesRoot, normalizeWorktreePath(settingsRoot)),
    });

    // Setup claims the checkout as soon as it exists; the claim, with the
    // persistent parent's, lasts until the session's own process holds the
    // checkout, so no removal anywhere can take it while a setup profile is
    // still running.
    const holds: CheckoutHold[] = [];
    const reservation: CheckoutHold = {
      release: () => {
        for (const hold of holds.splice(0)) hold.release();
      },
    };

    let worktreeInfo: WorktreeSessionInfo | undefined;
    let created: WorktreeSetupResult;
    let setupRun: WorktreeSetupRunInfo | undefined;
    let setupProfile: WorktreeSetupProfileFile | undefined;
    const onPhaseFinished = (
      phase: WorktreeSetupPhase,
      durationMs: number,
      success: boolean
    ): void => this.logSetupPhase(sessionId, phase, durationMs, success);
    const checkoutStop = new AbortController();
    try {
      const checkoutControls = {
        signal: checkoutStop.signal,
        env: await this.deps.buildNonInteractiveGitEnv(cwd),
      };
      const checkoutTimer = setTimeout(
        () =>
          checkoutStop.abort(
            new WorktreeSetupError(
              `Worktree checkout took longer than ${WORKTREE_CHECKOUT_TIMEOUT_MS / 60_000} minutes and was stopped`,
              { reason: 'checkout_timeout' }
            )
          ),
        WORKTREE_CHECKOUT_TIMEOUT_MS
      );
      try {
        // When a base branch is provided (Desktop worktree sessions), use
        // the selected-base semantics. Otherwise, fall back to the legacy
        // `<current-branch>-wt` path.
        if (params.baseBranch) {
          created = await setupWorktree(true, {
            worktreesRoot,
            worktreeName,
            cwd,
            selectedBaseBranch: params.baseBranch,
            branchMode: params.branchMode,
            existingBranchStartRef: params.existingBranchStartRef,
            newBranch: params.newBranch,
            promptSlug: params.promptSlug,
            newBranchStartRef: params.newBranchStartRef,
            workspaceSnapshot: params.workspaceSnapshot,
            seedWorktreeIncludes: params.seedWorktreeIncludes,
            onPhaseFinished,
            checkoutControls,
          });
        } else {
          created = await setupWorktree(true, {
            worktreesRoot,
            worktreeName,
            cwd,
            newBranch: params.newBranch,
            promptSlug: params.promptSlug,
            uniqueSuffix: worktreeName,
            workspaceSnapshot: params.workspaceSnapshot,
            seedWorktreeIncludes: params.seedWorktreeIncludes,
            onPhaseFinished,
            checkoutControls,
          });
        }
      } finally {
        clearTimeout(checkoutTimer);
      }
      worktreeInfo = created.worktreeInfo;
      holds.push(created.reservation);
      if (worktreeInfo.parentWorktreePath) {
        if (
          await this.isLivePersistentParent(worktreeInfo.parentWorktreePath)
        ) {
          // Hold the parent until the child session is registered. Otherwise
          // another daemon client can remove it while a setup profile runs,
          // before the child is visible in the registry.
          holds.push(await claimCheckout(worktreeInfo.parentWorktreePath));
        } else {
          const {
            parentWorktreePath: _unverifiedParentWorktreePath,
            ...verifiedWorktreeInfo
          } = worktreeInfo;
          worktreeInfo = verifiedWorktreeInfo;
        }
      }
      if (params.newBranch) {
        // The branch is the client's own choice, so nothing later gets to
        // improve on it, however well it reads.
        this.settledBranchSessions.add(sessionId);
      }
      if (worktreeInfo.isNewlyCreated) {
        // A fresh checkout carries a fresh branch: a settled marker left by a
        // torn-down checkout that used the same path must not bind it.
        this.settledBranchCheckouts.delete(
          normalizeWorktreePath(worktreeInfo.path)
        );
      }
      // Branch names and checkout paths derive from user content (prompt
      // slugs, branch names), so they stay out of telemetry.
      logInfo('[Daemon] Session worktree prepared', {
        sessionId,
        state: worktreeInfo.isNewlyCreated ? 'created' : 'reused',
      });
      params.onProgress?.({ type: 'worktree-created', worktreeInfo });
      await params.afterCreation?.(worktreeInfo);
      params.creationSlot?.release();

      // A setup profile is named by id only; the daemon resolves what
      // actually runs from the file as it stands, so a client cannot hand it
      // a script.
      if (params.setupProfileId) {
        const profileId = params.setupProfileId;

        const { file: profile, filePath: profilePath } = loadProfile(
          { cwd },
          profileId
        );
        await assertProfileExecutionAllowed(profile, worktreeInfo.repoRoot);

        logInfo('[Daemon] Worktree running setup profile', {
          sessionId,
          externalId: profileId,
          count: profile.script?.length ?? 0,
        });

        const scriptToRun = profile.script?.trim();
        if (scriptToRun) {
          setupProfile = profile;
          params.onProgress?.({
            type: 'setup-script-started',
            run: {
              ...(profile.name ? { profileName: profile.name } : {}),
              ...(profilePath ? { profilePath } : {}),
              script: scriptToRun,
            },
          });
        }

        const profileCwd = worktreeInfo.path;
        const profileRepoRoot = worktreeInfo.repoRoot;
        const execResult = await this.timeSetupPhase(
          sessionId,
          WorktreeLaunchPhase.SetupScript,
          async () =>
            executeProfile(profile, {
              cwd: profileCwd,
              repoRoot: profileRepoRoot,
              env: this.deps.buildProfileEnv(context),
              loginPath: await this.deps.resolveLoginPath?.(),
            }),
          (result) => result.success
        );

        const executedScript = scriptToRun;
        if (executedScript) {
          setupRun = {
            ...(profile.name ? { profileName: profile.name } : {}),
            ...(profilePath ? { profilePath } : {}),
            script: executedScript,
            output: execResult.output,
            exitCode: execResult.exitCode,
            ...(execResult.success
              ? {}
              : {
                  failureMessage:
                    execResult.errorMessage ?? 'Setup script failed',
                }),
          };
          params.onProgress?.({ type: 'setup-script-finished', run: setupRun });
        }

        // Record what the setup script left untracked so later teardown
        // passes can tell script output apart from user work. Only a
        // just-created checkout is guaranteed to contain nothing else at this
        // point; a reused worktree may already hold untracked user files,
        // which a snapshot taken now would wrongly mark disposable. A failed
        // run is snapshotted too: what it managed to write before giving up
        // is still script output, and treating it as user work would exempt
        // the checkout from cleanup forever.
        // Best-effort: without the snapshot the checkout just stays preserved.
        if (worktreeInfo.isNewlyCreated) {
          try {
            const { untracked } = await getWorktreeStatusEntries(
              worktreeInfo.path
            );
            await writeSetupOutputSnapshot(worktreeInfo.path, untracked);
          } catch (error) {
            logWarn('[Daemon] Worktree failed to snapshot setup output', {
              sessionId,
              errorName: error instanceof Error ? error.name : typeof error,
            });
          }
        }

        // Remember the last-used profile only after successful match
        // and execution.
        if (execResult.success) {
          // Best-effort, like the snapshot write above: a failed preselection
          // bookkeeping write must not discard the worktree the setup script
          // just populated.
          try {
            rememberLastUsedProfile({ cwd }, profileId);
          } catch (error) {
            logWarn('[Daemon] Worktree failed to record last-used profile', {
              sessionId,
              externalId: profileId,
              errorName: error instanceof Error ? error.name : typeof error,
            });
          }
        }
      }

      // A setup profile can run for minutes, and the checkout can also be
      // removed directly through Git despite the claim. Never persist
      // provenance that stopped being live while setup was running.
      if (
        worktreeInfo.parentWorktreePath &&
        !(await this.isLivePersistentParent(worktreeInfo.parentWorktreePath))
      ) {
        const {
          parentWorktreePath: _removedParentWorktreePath,
          ...verifiedWorktreeInfo
        } = worktreeInfo;
        worktreeInfo = verifiedWorktreeInfo;
      }

      // This is the durable recovery authority for a checkout whose session
      // metadata is later lost. Never backfill reused or persistent worktrees,
      // and never let a failed receipt write turn successful setup into a
      // failed launch: without the receipt recovery simply preserves it.
      if (
        worktreeInfo.isNewlyCreated &&
        lifecycle === WorktreeLifecycle.Ephemeral
      ) {
        try {
          const recorded = await markEphemeralWorktreeSetupCompleted(
            worktreeInfo.path
          );
          if (!recorded) {
            logWarn(
              '[Daemon] Worktree setup completion receipt was not recorded',
              { sessionId, reason: 'creation_snapshot_missing' }
            );
          }
        } catch (error) {
          logWarn(
            '[Daemon] Worktree failed to record setup completion receipt',
            { sessionId, errorName: getErrorName(error) }
          );
        }
      }
    } catch (err) {
      // Setup failed, so either the worktree is being discarded below or no
      // worktree exists at all; the creation hold is no longer needed, and
      // would refuse the discard.
      reservation.release();
      if (
        err instanceof WorktreeSetupError &&
        /Not inside a git repository/i.test(err.message)
      ) {
        logWarn(
          '[Daemon] Worktree requested but cwd is not a git repo; falling back to cwd',
          {
            sessionId,
            errorName: err instanceof Error ? err.name : typeof err,
          }
        );
      } else if (
        err instanceof WorktreeProfileNotFoundError ||
        err instanceof WorktreeProfileTrustError
      ) {
        // Rethrown verbatim: both carry a user-facing message ("not found",
        // "trust the repository folder first") that the generic wrap below
        // would bury.
        if (worktreeInfo) {
          await this.discardNewWorktree(
            context,
            worktreeInfo,
            'profile load failure'
          );
        }
        throw err;
      } else if (isWorktreeBranchUnavailableError(err)) {
        // Existing-branch safety failures are actionable launch errors. Keep
        // their message intact, including an occupying checkout's path when
        // Git supplied one, rather than replacing it with a generic failure.
        throw err;
      } else if (
        checkoutStop.signal.aborted &&
        err === checkoutStop.signal.reason
      ) {
        // Setup already removed what the stopped checkout left behind; the
        // stop's message is the explanation the user needs, which the generic
        // wrap below would bury.
        throw err;
      } else {
        if (worktreeInfo) {
          await this.discardNewWorktree(
            context,
            worktreeInfo,
            'setup failure',
            setupProfile
          );
        }
        if (err instanceof CheckoutRemovalInProgressError) throw err;
        throw new MetaError('Failed to set up worktree for session', {
          cause: err,
          sessionId,
        });
      }
    }

    return {
      worktreeInfo,
      reservation,
      cwd: worktreeInfo?.path ?? cwd,
      ...(setupRun ? { setup: setupRun } : {}),
      ...(setupProfile ? { setupProfile } : {}),
    };
  }

  /**
   * The live worktree a session's persisted metadata describes, for registry
   * registration. A session whose checkout was already removed has no live
   * worktree, so it contributes no protection and no sidebar path.
   */
  static toWorktreeSessionInfo(
    metadata: SessionWorktreeMetadata | undefined
  ): WorktreeSessionInfo | undefined {
    if (!metadata?.path || metadata.removedAt) {
      return undefined;
    }
    return {
      name: path.basename(path.dirname(metadata.path)),
      path: metadata.path,
      branch: metadata.branch ?? '',
      repoRoot: metadata.repoRoot,
      ...(metadata.parentWorktreePath
        ? { parentWorktreePath: metadata.parentWorktreePath }
        : {}),
      isNewlyCreated: false,
    };
  }

  // ---------------------------------------------------------------------
  // Protection
  // ---------------------------------------------------------------------

  /** Whether a worktree has an agent mid-turn in it. */
  private isActivelyWorkedIn(worktreePath: string): boolean {
    const normalized = normalizeWorktreePath(worktreePath);
    return this.deps.registry
      .getAllSessionsWithStates()
      .some(
        (session) =>
          session.workingState !== DroidWorkingState.Idle &&
          referencesWorktree(session, normalized)
      );
  }

  /**
   * Whether listener/live-client presence indicates recent use of a worktree.
   * The registry excludes an idle disconnected client when its inactivity
   * timeout is disabled, so this signal remains bounded.
   */
  private isRecentlyUsed(
    liveSessions: WorktreeSessionLike[],
    worktreePath: string
  ): boolean {
    const normalized = normalizeWorktreePath(worktreePath);
    return liveSessions.some(
      (session) =>
        this.deps.registry.isSessionRecentlyUsedForCleanup(session.sessionId) &&
        referencesWorktree(session, normalized)
    );
  }

  /**
   * The sessions the user pinned in `organizationId`. An unanswered lookup
   * reads as nothing pinned: a pin only exempts a worktree from the
   * auto-delete budget, and holding every deletion back while the backend is
   * unreachable would let worktrees pile up past the limit. Under disk
   * pressure there is no limit to pile past, and nothing is budgeted to
   * stay, so there it reads as every session pinned.
   */
  private async lookUpPinnedSessionIds(
    organizationId: string,
    underPressure: boolean
  ): Promise<PinnedSessionIds> {
    return (
      (await this.deps.lookUpPinnedSessionIds(organizationId)) ??
      (underPressure ? { has: () => true } : new Set())
    );
  }

  /**
   * What exempts each of `worktreePaths` from the auto-delete budget in one
   * snapshot of session records and pins, indexed once for all of them: a
   * session that recorded the checkout persistent, a session in it whose
   * settings cannot be used and so may have, an unarchived session in it
   * from another organization (pins are stored per organization, so this
   * lookup cannot see its pin; a session with no recorded organization counts
   * as the caller's), or an unarchived pinned session in it. An archived
   * session's pin protects nothing: archiving says the user is done with it.
   */
  private classifyBudgetExemptions(
    worktreePaths: Iterable<string>,
    sessions: InventoriedSession[],
    pinnedSessionIds: PinnedSessionIds,
    organizationId: string
  ): Map<string, AutoDeleteBudgetExemption> {
    const recordedSessions = this.indexRecordedWorktreeSessions(sessions);
    const unreadableSessions = sessions.filter(
      (session) => session.settingsUnusable
    );
    const otherOrganizationSessions = sessions.filter(
      (session) =>
        !session.archivedAt &&
        session.organizationId !== undefined &&
        session.organizationId !== organizationId
    );
    const pinnedSessions = [
      ...sessions,
      ...this.deps.registry.getAllSessionsWithStates(),
    ].filter(
      (session) =>
        !session.archivedAt && pinnedSessionIds.has(session.sessionId)
    );
    const exemptions = new Map<string, AutoDeleteBudgetExemption>();
    for (const worktreePath of worktreePaths) {
      const normalized = normalizeWorktreePath(worktreePath);
      const inWorktree = (session: WorktreeSessionLike): boolean =>
        referencesWorktree(session, normalized);
      if (
        WorktreeLifecycleManager.hasPersistentRecord(
          recordedSessions.get(normalized) ?? []
        )
      ) {
        exemptions.set(worktreePath, EphemeralProvenanceGap.PersistentRecorded);
      } else if (unreadableSessions.some(inWorktree)) {
        exemptions.set(
          worktreePath,
          AutoDeleteExemption.SessionRecordUnreadable
        );
      } else if (otherOrganizationSessions.some(inWorktree)) {
        exemptions.set(
          worktreePath,
          AutoDeleteExemption.OtherOrganizationSession
        );
      } else if (pinnedSessions.some(inWorktree)) {
        exemptions.set(worktreePath, AutoDeleteExemption.PinnedSession);
      }
    }
    return exemptions;
  }

  /**
   * The lifecycle a worktree was created with, from the most recently touched
   * session that ran in it. Archived sessions count: a persistent worktree that
   * the user archived every session of must still not be auto-deleted.
   * `hasSessionOnRecord` tells a checkout whose sessions record no lifecycle
   * because Factory adopted it rather than creating it apart from one nothing
   * references at all.
   *
   * A session is matched on its cwd as well as its recorded worktree path:
   * only a session the daemon created in worktree mode carries the metadata,
   * so a checkout made any other way (`droid --worktree`, or by hand) would
   * otherwise read as referenced by nothing and be collected out from under
   * its sessions.
   */
  private resolveLifecycle(
    sessions: SessionIndexEntry[],
    worktreePath: string
  ): { hasSessionOnRecord: boolean; lifecycle: WorktreeLifecycle | undefined } {
    const { hasSessionOnRecord, lifecycle } =
      this.resolveRecordedWorktreeMetadata(sessions, worktreePath);
    return { hasSessionOnRecord, lifecycle };
  }

  /** Whether provenance points to a linked checkout recorded as persistent. */
  private async isLivePersistentParent(
    parentWorktreePath: string
  ): Promise<boolean> {
    const normalizedParentPath = normalizeWorktreePath(parentWorktreePath);
    const liveParent = await getExistingWorktreeSessionInfo(parentWorktreePath);
    if (
      !liveParent ||
      normalizeWorktreePath(liveParent.path) !== normalizedParentPath
    ) {
      return false;
    }

    const liveLifecycle = this.resolveLifecycle([], parentWorktreePath);
    if (liveLifecycle.lifecycle !== undefined) {
      return liveLifecycle.lifecycle === WorktreeLifecycle.Persistent;
    }
    // An index that cannot be read leaves the parent unproven, so the child
    // is created without its provenance rather than not at all.
    let indexedSessions: SessionIndexEntry[];
    try {
      indexedSessions = await sessionIndexCache.getAll();
    } catch (error) {
      logWarn('[Daemon] Could not read a parent worktree lifecycle', {
        errorName: getErrorName(error),
      });
      return false;
    }
    return (
      this.resolveLifecycle(indexedSessions, parentWorktreePath).lifecycle ===
      WorktreeLifecycle.Persistent
    );
  }

  /**
   * The worktree at `worktreePath` as the sessions that ran in it recorded it,
   * for a checkout git no longer answers for: one whose directory was deleted
   * outside Factory, or whose `.git/worktrees` admin entry was pruned from
   * under it. Both leave a checkout the user can still see and ask to delete,
   * and refusing that request is what strands it. It reads the same
   * candidates as the inventory, live sessions included.
   *
   * A session records `worktree.path` for any linked checkout it ran in,
   * including one Factory adopted rather than created, and the path may hold
   * another checkout since, so this metadata never makes a path Factory's to
   * remove; it names the repository whose registration at the path decides.
   */
  resolveRecordedWorktreeInfo(
    worktreePath: string,
    sessions: SessionIndexEntry[]
  ): WorktreeSessionInfo | undefined {
    const normalized = normalizeWorktreePath(worktreePath);
    const recorded = mergeWorktreeSessionCandidates(
      sessions,
      this.deps.registry.getAllSessionsWithStates()
    )
      .filter(
        (session) =>
          session.worktree?.path &&
          normalizeWorktreePath(session.worktree.path) === normalized
      )
      .sort((left, right) => right.updatedAt - left.updatedAt)[0]?.worktree;
    // The recorded path is carried through verbatim rather than in its
    // comparable form, which is case-folded: it is what git was given when the
    // checkout was created and what the removal is stamped back onto sessions.
    const checkoutPath = recorded?.path;
    if (!checkoutPath || !recorded?.repoRoot) {
      return undefined;
    }
    return {
      name: path.basename(path.dirname(checkoutPath)),
      path: checkoutPath,
      branch: recorded.branch ?? '',
      repoRoot: recorded.repoRoot,
      isNewlyCreated: false,
    };
  }

  /**
   * Recorded lifecycle and parent provenance for a checkout. Live registry
   * state wins over persisted metadata; among persisted sessions the newest
   * settings record wins. A record marked removed describes a checkout that
   * is gone, so it never supplies a live checkout's lifecycle, wherever its
   * session works now.
   */
  resolveRecordedWorktreeMetadata(
    sessions: SessionIndexEntry[],
    worktreePath: string,
    liveSessions = this.deps.registry.getAllSessionsWithStates()
  ): {
    hasSessionOnRecord: boolean;
    lifecycle: WorktreeLifecycle | undefined;
    parentWorktreePath: string | undefined;
  } {
    const normalized = normalizeWorktreePath(worktreePath);
    const runsInWorktree = (session: WorktreeSessionLike): boolean =>
      referencesWorktree(session, normalized);
    const fromRegistry = liveSessions.filter(
      (session) => !session.worktree?.removedAt && runsInWorktree(session)
    );
    const onRecord = sessions
      .filter(
        (session) => !session.worktree?.removedAt && runsInWorktree(session)
      )
      .sort(
        (left, right) =>
          (right.settingsMtime ?? right.mtime) -
          (left.settingsMtime ?? left.mtime)
      );
    const recordedWorktrees = [
      ...fromRegistry.map((session) => session.worktree),
      ...onRecord.map((session) => session.worktree),
    ];
    return {
      hasSessionOnRecord: recordedWorktrees.length > 0,
      lifecycle: recordedWorktrees.find((worktree) => worktree?.lifecycle)
        ?.lifecycle,
      parentWorktreePath: recordedWorktrees.find(
        (worktree) => worktree?.parentWorktreePath
      )?.parentWorktreePath,
    };
  }

  resolveManagedWorktreeConflict({
    indexedSessions,
    liveSessions = this.deps.registry.getAllSessionsWithStates(),
    worktreePath,
  }: {
    indexedSessions: SessionIndexEntry[];
    liveSessions?: ManagedWorktreeSessionLike[];
    worktreePath: string;
  }): DaemonCheckoutGitBranchConflictData | undefined {
    const normalizedWorktreePath = normalizeWorktreePath(worktreePath);
    const matchingSessions = mergeWorktreeSessionCandidates(
      indexedSessions,
      liveSessions
    )
      .filter(
        (session) =>
          session.worktree?.lifecycle !== undefined &&
          !session.worktree.removedAt &&
          samePath(session.worktree.path, normalizedWorktreePath)
      )
      .sort((left, right) => {
        const archivedDifference =
          Number(Boolean(left.archivedAt)) - Number(Boolean(right.archivedAt));
        return archivedDifference || right.updatedAt - left.updatedAt;
      });
    const recordedSession = matchingSessions[0];
    if (!recordedSession?.worktree?.lifecycle) {
      return undefined;
    }

    const worktree: DaemonCheckoutGitBranchConflictData['worktree'] =
      recordedSession.worktree.lifecycle === WorktreeLifecycle.Persistent
        ? {
            lifecycle: WorktreeLifecycle.Persistent,
            path: worktreePath,
            repoRoot: recordedSession.worktree.repoRoot,
          }
        : {
            lifecycle: WorktreeLifecycle.Ephemeral,
            path: worktreePath,
            repoRoot: recordedSession.worktree.repoRoot,
            sessionId:
              matchingSessions.find((session) => !session.callingSessionId)
                ?.sessionId ?? recordedSession.sessionId,
          };
    return {
      reason: 'branch_occupied_by_managed_worktree',
      worktree,
    };
  }

  /**
   * Indexed and live sessions that recorded worktree metadata, keyed by the
   * normalized checkout path. A lifecycle is only ever recorded together with
   * the checkout path, so sessions matched by cwd alone cannot contribute one.
   */
  private indexRecordedWorktreeSessions(
    sessions: SessionIndexEntry[]
  ): Map<string, WorktreeSessionLike[]> {
    const byPath = new Map<string, WorktreeSessionLike[]>();
    for (const source of [
      sessions,
      this.deps.registry.getAllSessionsWithStates(),
    ]) {
      for (const session of source) {
        if (!session.worktree?.path) {
          continue;
        }
        const key = normalizeWorktreePath(session.worktree.path);
        const recorded = byPath.get(key);
        if (recorded) {
          recorded.push(session);
        } else {
          byPath.set(key, [session]);
        }
      }
    }
    return byPath;
  }

  /** Whether a session on record for the checkout recorded it persistent. */
  private static hasPersistentRecord(
    sessionsOnRecord: WorktreeSessionLike[]
  ): boolean {
    return sessionsOnRecord.some(
      (session) => session.worktree?.lifecycle === WorktreeLifecycle.Persistent
    );
  }

  /**
   * What keeps session records from showing the checkout was created
   * ephemeral, or nothing when they show it: the session that created it
   * recorded `ephemeral` and no removal, and no session on record for it
   * recorded `persistent`.
   */
  private static findCreatorRecordGap(
    sessionsOnRecord: WorktreeSessionLike[],
    worktreePath: string
  ): EphemeralProvenanceGap | undefined {
    if (WorktreeLifecycleManager.hasPersistentRecord(sessionsOnRecord)) {
      return EphemeralProvenanceGap.PersistentRecorded;
    }

    // Daemon creation names the group after the creating session's ID.
    // Later adopting sessions can inherit a lifecycle, but cannot prove it.
    // The name keeps the ID's case, which the normalized path may have folded.
    const groupName = path.basename(path.dirname(path.resolve(worktreePath)));
    const creators = sessionsOnRecord.filter(
      (session) =>
        toWorktreeGroupName(
          WorktreeLifecycleManager.worktreeNameForSession(session.sessionId)
        ) === groupName
    );
    if (creators.length === 0) {
      return EphemeralProvenanceGap.CreatorSessionMissing;
    }
    return creators.every(
      (session) =>
        !session.worktree?.removedAt &&
        session.worktree?.lifecycle === WorktreeLifecycle.Ephemeral
    )
      ? undefined
      : EphemeralProvenanceGap.CreatorLifecycleUnproven;
  }

  /**
   * What keeps the checkout from proving it was created ephemeral, or nothing
   * when it proves it: a parseable creation snapshot once session records
   * show the lifecycle, and otherwise only a receipt. A session record that
   * says persistent wins over both, since they prove only how the checkout
   * was created.
   */
  private async findEphemeralProvenanceGap(
    recordedSessions: Map<string, WorktreeSessionLike[]>,
    worktreePath: string
  ): Promise<EphemeralProvenanceGap | undefined> {
    try {
      const sessionsOnRecord =
        recordedSessions.get(normalizeWorktreePath(worktreePath)) ?? [];
      const creatorGap = WorktreeLifecycleManager.findCreatorRecordGap(
        sessionsOnRecord,
        worktreePath
      );
      if (creatorGap === EphemeralProvenanceGap.PersistentRecorded) {
        return creatorGap;
      }
      if (
        creatorGap !== undefined &&
        (await readEphemeralWorktreeSetupReceipt(worktreePath)) !== undefined
      ) {
        return undefined;
      }
      // When session records prove the lifecycle, a parseable snapshot is all
      // that is left to prove. Otherwise the checkout is already left out and
      // this read only names why: a missing or bad snapshot comes first, since
      // no session record could have made up for it.
      const snapshotGap =
        CREATION_SNAPSHOT_GAPS[
          await readWorktreeCreationSnapshotState(worktreePath)
        ];
      return snapshotGap ?? creatorGap;
    } catch (error) {
      logWarn('[Daemon] Worktree could not verify cleanup provenance', {
        reason: 'cleanup_provenance_unreadable',
        errorName: getErrorName(error),
      });
      return EphemeralProvenanceGap.ProvenanceUnreadable;
    }
  }

  /** Whether Git's repository inventory still names this exact checkout. */
  private static async isRegisteredWorktree(
    worktreeInfo: WorktreeSessionInfo,
    inventories?: Map<string, Promise<WorktreeInfo[]>>
  ): Promise<boolean> {
    let inventory = inventories?.get(worktreeInfo.repoRoot);
    if (!inventory) {
      inventory = listWorktrees(worktreeInfo.repoRoot);
      inventories?.set(worktreeInfo.repoRoot, inventory);
    }
    const normalizedPath = normalizeWorktreePath(worktreeInfo.path);
    return (await inventory).some((worktree) =>
      samePath(worktree.path, normalizedPath)
    );
  }

  // ---------------------------------------------------------------------
  // Root
  // ---------------------------------------------------------------------

  /**
   * The one root whose worktrees this class creates, budgets and recovers,
   * from the current worktree directory setting. Which checkouts are
   * Factory's to remove is decided by the mark their creation left, not by
   * this root.
   */
  static async resolveWorktreesRoot(): Promise<string> {
    return resolveWorktreesRoot(
      (await getWorktreeDefaults()).worktreeDirectory
    );
  }

  /**
   * The worktree name a session's checkout is created under. Cleanup relies
   * on it to identify the session that created a checkout without a receipt.
   */
  static worktreeNameForSession(sessionId: string): string {
    return sessionId.slice(-8);
  }

  // ---------------------------------------------------------------------
  // Teardown
  // ---------------------------------------------------------------------

  /**
   * Tear one worktree down: settle whether uncommitted user work forces
   * preservation, then run the cleanup script of the setup profile the
   * worktree was created with, close the sessions that ran in it, remove the
   * checkout, and archive those sessions.
   *
   * The archive comes last because it is the client-visible end of the
   * deletion: archiving broadcasts to every connected client, which drops the
   * checkout's rows — and with them the progress the sidebar reports on those
   * rows — so announcing it before the checkout is gone would report a
   * deletion that can still fail. "Gone" means off its path and out of git's
   * worktree list; the files themselves are deleted in the background after
   * that. Closing the sessions is what has to happen before removal, because
   * this daemon's own workers hold the checkout like any other Droid process.
   *
   * Concurrent teardowns of the same worktree join the first one instead of
   * racing its removal; a forced request that joins a non-forced
   * teardown retries with force once that teardown is done. Teardowns of
   * different worktrees remove their checkouts through the removal limiter,
   * so a burst of deletions queues rather than slowing every one of them.
   */
  async teardown(
    context: IAuthedDaemonConnection,
    worktreeInfo: WorktreeSessionInfo,
    sessions: SessionIndexEntry[],
    warnings: string[],
    options: TeardownWorktreeOptions = {}
  ): Promise<TeardownWorktreeResult> {
    const key = normalizeWorktreePath(worktreeInfo.path);
    // Loop rather than joining once: by the time a joined pass has settled,
    // another forced caller may already have started a fresh pass for the
    // same checkout, and starting ours regardless would race its removal.
    let inFlight = this.teardowns.get(key);
    while (inFlight) {
      const joined = await inFlight;
      if (options.force !== true || joined.cleanupResult.removed) {
        return joined;
      }
      inFlight = this.teardowns.get(key);
    }

    const run = this.runTeardown(
      context,
      worktreeInfo,
      sessions,
      warnings,
      options
    ).finally(() => this.teardowns.delete(key));
    this.teardowns.set(key, run);
    return run;
  }

  private async runTeardown(
    context: IAuthedDaemonConnection,
    worktreeInfo: WorktreeSessionInfo,
    sessions: SessionIndexEntry[],
    warnings: string[],
    {
      force = false,
      preserveRecentlyUsedSession = false,
      preserveSessionUse = false,
      preserveBeforeRemoval,
      skipProfileCleanup = false,
    }: TeardownWorktreeOptions
  ): Promise<TeardownWorktreeResult> {
    // Snapshot the victim sessions before anything mutates them: closing a
    // running session drops it from the registry, and a pre-init session
    // (single-line jsonl the index skips) exists only in the registry —
    // collecting again after the close would miss it and leave its removedAt
    // unstamped.
    const removalSessionIds = this.collectSessionIds(
      worktreeInfo.path,
      sessions,
      { includeArchived: true }
    );
    const unarchivedSessionIds = this.collectSessionIds(
      worktreeInfo.path,
      sessions,
      { includeArchived: false }
    );

    // Asked before anything is closed or run, and of a forced deletion too:
    // a checkout that is not Factory's is never removed, and one a Droid
    // process holds for anything but a session this teardown closes is left
    // to it. A launch holds both its new checkout and its persistent parent
    // this way until its worker does.
    const refusal = await this.inspectRemoval(worktreeInfo.path, sessions);
    if (refusal) {
      return {
        archivedSessionIds: [],
        cleanupResult: { removed: false, reason: refusal },
      };
    }
    if (
      preserveRecentlyUsedSession &&
      this.isRecentlyUsed(
        this.deps.registry.getAllSessionsWithStates(),
        worktreeInfo.path
      )
    ) {
      return {
        archivedSessionIds: [],
        cleanupResult: { removed: false, reason: 'in_use' },
      };
    }
    if (
      preserveSessionUse &&
      (this.collectSessionIds(worktreeInfo.path, [], {
        includeArchived: false,
      }).size > 0 ||
        this.isActivelyWorkedIn(worktreeInfo.path))
    ) {
      return {
        archivedSessionIds: [],
        cleanupResult: { removed: false, reason: 'in_use' },
      };
    }

    // Blockers already known are screened before anything acts on the
    // checkout: closing its sessions would take away the user's only handle
    // on their uncommitted work, and the cleanup script tears down what the
    // setup script started, re-runs on every retry pass and is not
    // idempotent-safe. Commits and the pull request are screened here only
    // when a cleanup script will run, since nothing else acts before the final
    // check; that check can still keep the checkout after the script ran. The
    // working tree is read last, after any network wait, so an edit made
    // during one is still seen.
    const cleanupProfile = skipProfileCleanup
      ? undefined
      : await this.findSetupProfileCleanup(worktreeInfo, sessions);
    if (!force) {
      const blocker = this.isRecordedPersistent(worktreeInfo.path, sessions)
        ? EphemeralProvenanceGap.PersistentRecorded
        : cleanupProfile && (await this.findCommitBlocker(worktreeInfo));
      if (blocker) {
        return this.preserveFor(worktreeInfo.path, blocker);
      }
      // The checkout's own commits are not part of this reading: they live
      // on the branch, which no teardown deletes on its own, and
      // `findCommitBlocker` asks about them.
      if (await hasWorktreeUserWork(worktreeInfo.path)) {
        this.guard.markPreserved(worktreeInfo.path);
        logInfo('[Daemon] Preserved worktree with uncommitted changes', {
          reason: 'uncommitted_changes',
        });
        return {
          archivedSessionIds: [],
          cleanupResult: { removed: false, reason: 'uncommitted_changes' },
        };
      }
    }
    // The cleanup script tears down whatever the setup script started, so it
    // runs while the checkout and its sessions are still around. An explicit
    // force delete still runs it exactly once, right here. It runs before a
    // removal slot is taken: it is the user's own workload, which can run for
    // minutes, and must not hold up other deletions.
    if (cleanupProfile) {
      await this.runSetupProfileCleanup(context, worktreeInfo, cleanupProfile);
    }

    // Nothing the daemon tracks shows an edit made outside a session, say in
    // an editor, while this teardown waits for a removal slot. Record what the
    // checkout holds now, cleanup script output included, so a write during
    // the wait still preserves it.
    const changesBeforeQueue = force
      ? undefined
      : await this.readChangesFingerprint(worktreeInfo.path);

    const checkoutTrustRoot = getDaemonFolderTrust().checkoutTrustRoot(
      worktreeInfo.path
    );
    // Taken before the final checks, so they run right before removal.
    const removalSlot = await this.acquireRemovalSlot(worktreeInfo.repoRoot);
    let currentSessions: InventoriedSession[];
    let cleanupResult: WorktreeCleanupOutcome;
    let settleDecision: (() => void) | undefined;
    try {
      // The answers that wait on the network come first, then the session
      // records, and the working tree last, so a commit, edit or record made
      // while an earlier read was out is read after it, never before. The
      // working tree goes last because an edit is the one loss nothing
      // restores; its fingerprint covers HEAD, so a commit made during the
      // inventory read counts as a change too. From the session checks below
      // to closing the sessions nothing yields, so a session that loads
      // meanwhile cannot slip past them.
      const keptByCaller = force ? undefined : await preserveBeforeRemoval?.();
      const commitBlocker = force
        ? undefined
        : await this.findCommitBlocker(worktreeInfo);
      // Absence from the session list is never deletion authority, so an
      // unattended removal reads the complete inventory.
      currentSessions = force
        ? await this.loadSessions()
        : await this.readSessionInventory();
      // The checkout's own files are left to the fingerprint, so the cleanup
      // script's output there cannot preserve the checkout while a commit or
      // a record can. The fingerprint covers what a status lists and no
      // more, so work a status does not list is asked about again: a
      // repository inside the checkout or an operation git stopped partway
      // may have come to hold some while this teardown waited.
      const changedWhileQueued =
        !force &&
        (changesBeforeQueue === undefined ||
          (await hasWorktreeUnlistedWork(worktreeInfo.path)) ||
          (await this.readChangesFingerprint(worktreeInfo.path)) !==
            changesBeforeQueue);
      // The same question as at the start, which binds a forced deletion too:
      // a launch may have claimed the checkout while this teardown waited.
      const refusalNow = await this.inspectRemoval(
        worktreeInfo.path,
        currentSessions
      );

      // Inspection, cleanup scripts, and the wait for a removal slot can run
      // for minutes. Re-check immediately before closing sessions so a session
      // that loaded or went mid-turn during that time is preserved, and so is
      // a checkout written to meanwhile. A forced deletion proceeds because
      // the user explicitly confirmed it.
      if (!force) {
        const blocker = this.isRecordedPersistent(
          worktreeInfo.path,
          currentSessions
        )
          ? EphemeralProvenanceGap.PersistentRecorded
          : commitBlocker;
        if (blocker) {
          return this.preserveFor(worktreeInfo.path, blocker);
        }
        // The caller owns this condition and reports it, so the worktree is
        // neither logged nor put in the preserve cooldown here.
        if (keptByCaller?.(currentSessions)) {
          return {
            archivedSessionIds: [],
            cleanupResult: { removed: false, reason: 'in_use' },
          };
        }
        const becameInUse =
          (preserveSessionUse &&
            this.collectSessionIds(worktreeInfo.path, currentSessions, {
              includeArchived: false,
            }).size > 0) ||
          (preserveRecentlyUsedSession
            ? this.isRecentlyUsed(
                this.deps.registry.getAllSessionsWithStates(),
                worktreeInfo.path
              )
            : this.isActivelyWorkedIn(worktreeInfo.path));
        if (becameInUse) {
          this.guard.markPreserved(worktreeInfo.path);
          logInfo(
            '[Daemon] Preserved worktree that went active during cleanup',
            { reason: 'in_use' }
          );
          return {
            archivedSessionIds: [],
            cleanupResult: { removed: false, reason: 'in_use' },
          };
        }
        if (changedWhileQueued) {
          this.guard.markPreserved(worktreeInfo.path);
          logInfo('[Daemon] Preserved worktree changed while queued', {
            reason: 'uncommitted_changes',
          });
          return {
            archivedSessionIds: [],
            cleanupResult: { removed: false, reason: 'uncommitted_changes' },
          };
        }
      }
      if (refusalNow) {
        return {
          archivedSessionIds: [],
          cleanupResult: { removed: false, reason: refusalNow },
        };
      }
      // Decided, with nothing yielded since the checks: the checkout is
      // pending deletion from here, not from when it leaves its path, so a
      // pass under disk pressure in another repository's slot counts it.
      settleDecision = holdCheckoutDeletion();

      // A session started in the checkout during the wait would lose its
      // directory too, so it joins the sessions collected up front. Those stay
      // even if they have left the registry since, so their removal is still
      // recorded.
      for (const sessionId of this.collectSessionIds(
        worktreeInfo.path,
        currentSessions,
        { includeArchived: true }
      )) {
        removalSessionIds.add(sessionId);
      }
      for (const sessionId of this.collectSessionIds(
        worktreeInfo.path,
        currentSessions,
        { includeArchived: false }
      )) {
        unarchivedSessionIds.add(sessionId);
      }

      // Closed before removal, which a worker still holding the checkout
      // would refuse. If any session cannot close, preserve the checkout
      // rather than leaving that process running in a deleted cwd.
      const closeFailedSessionIds = await this.closeWorktreeSessions(
        removalSessionIds,
        warnings
      );
      if (closeFailedSessionIds.size > 0) {
        this.guard.markPreserved(worktreeInfo.path);
        logInfo('[Daemon] Preserved worktree with an open session', {
          reason: 'in_use',
        });
        return {
          archivedSessionIds: [],
          cleanupResult: { removed: false, reason: 'in_use' },
        };
      }

      cleanupResult = await this.timeRemovalPhase(
        WorktreeRemovalPhase.Removal,
        async () =>
          cleanupWorktree(worktreeInfo, {
            force,
            // The user-work check above already passed (or force overrode
            // it); without this, untracked files the cleanup script just
            // wrote would re-block the removal the script was run for.
            skipDirtyCheck: true,
            // Unlinking a checkout with installed dependencies takes most of
            // a minute, and the archive below (which drops the checkout's
            // rows on every client) must not wait for it: the checkout's path
            // is free and git has forgotten it once it is moved aside. Only a
            // Delete's answer waits for the files, afterwards and for a
            // bounded time, through the outcome's `deletion`.
            deferDeletion: true,
          }),
        (outcome) => outcome.removed
      );
    } finally {
      settleDecision?.();
      removalSlot.release();
    }

    if (!cleanupResult.removed) {
      this.guard.markPreserved(worktreeInfo.path);
      // A checkout that survived keeps its sessions: they still point at a
      // directory that is there, and leaving them listed is what lets the
      // user retry the deletion the failure just reported.
      return { archivedSessionIds: [], cleanupResult };
    }

    this.worktreeSizeCache.delete(normalizeWorktreePath(worktreeInfo.path));
    this.guard.clearPreserved(worktreeInfo.path);
    await this.forgetCheckoutTrust(checkoutTrustRoot, cleanupResult);
    // A child launched beneath this checkout while its removal queued may
    // have closed since, leaving the refreshed index its only record.
    const childSessionIds = this.collectChildSessionIds(worktreeInfo.path, [
      ...sessions,
      ...currentSessions,
    ]);
    this.markRemoved(worktreeInfo, removalSessionIds, childSessionIds);

    const archivedSessionIds = await this.archiveWorktreeSessions(
      unarchivedSessionIds,
      warnings
    );

    return { archivedSessionIds, cleanupResult };
  }

  /** Wait for a turn to remove a checkout from the repository at `repoRoot`. */
  private async acquireRemovalSlot(
    repoRoot: string
  ): Promise<WorktreeOperationSlot> {
    const granted: { slot?: WorktreeOperationSlot } = {};
    try {
      return await this.timeRemovalPhase(
        WorktreeRemovalPhase.QueueWait,
        async () => {
          granted.slot = await this.removalLimiter.acquire(repoRoot, {
            onQueued: ({ active, queued }) =>
              logInfo('[Daemon] Worktree removal queued', {
                count: active,
                pendingCount: queued,
              }),
          });
          return granted.slot;
        }
      );
    } catch (error) {
      // A slot granted before the phase log threw never reaches the caller,
      // so nothing else would release it.
      granted.slot?.release();
      throw error;
    }
  }

  private async timeRemovalPhase<T>(
    phase: WorktreeRemovalPhase,
    run: () => Promise<T>,
    isSuccess?: (result: T) => boolean
  ): Promise<T> {
    return await timePhase({
      run,
      isSuccess,
      report: (durationMs, success) => {
        const { active, queued } = this.removalLimiter.getLoad();
        logInfo('[Daemon] Worktree removal phase finished', {
          phase,
          durationMs,
          success,
          count: active,
          pendingCount: queued,
        });
      },
    });
  }

  /** Roll back a newly created worktree after session startup fails. */
  async discardNewWorktree(
    context: IAuthedDaemonConnection,
    worktreeInfo: WorktreeSessionInfo,
    reason: string,
    setupProfile?: WorktreeSetupProfileFile
  ): Promise<void> {
    if (!worktreeInfo.isNewlyCreated) {
      return;
    }
    if (setupProfile?.cleanupScript?.trim()) {
      try {
        const cleanupResult = await executeProfileCleanup(setupProfile, {
          cwd: worktreeInfo.path,
          repoRoot: worktreeInfo.repoRoot,
          env: this.deps.buildProfileEnv(context),
          loginPath: await this.deps.resolveLoginPath?.(),
        });
        if (!cleanupResult.success) {
          logWarn('[Daemon] Worktree rollback cleanup script failed', {
            count: cleanupResult.exitCode,
          });
        }
      } catch (error) {
        logWarn('[Daemon] Worktree rollback cleanup script errored', {
          errorName: getErrorName(error),
        });
      }
    }
    const checkoutTrustRoot = getDaemonFolderTrust().checkoutTrustRoot(
      worktreeInfo.path
    );
    // Cleanup output and the checkout path derive from user content, so
    // telemetry records only that a discard happened and why.
    await cleanupWorktree(worktreeInfo, {
      // Nothing of the user's has run in this just-created checkout, so
      // whatever the failed setup wrote before giving up is disposable script
      // output. No setup output snapshot exists yet on these failure paths, so
      // a non-forced removal would read that output as user work and leak a
      // checkout that later non-forced passes then refuse to touch.
      force: true,
      deferDeletion: true,
    })
      .then(async (outcome) => {
        logInfo('[Daemon] Discarded new worktree', { reason });
        await this.forgetCheckoutTrust(checkoutTrustRoot, outcome);
      })
      .catch((error: unknown) => {
        logWarn('[Daemon] Worktree cleanup after discard failed', {
          reason,
          errorName: getErrorName(error),
        });
      });
  }

  /**
   * Drop the checkout's trust entry, whether a launch or the user granted it,
   * once cleanup has removed the checkout. `already_missing` is not that: it
   * is an `existsSync` miss, which an unreadable or unmounted checkout also
   * produces, and a checkout that is still there keeps its entry like any
   * trusted folder deleted outside Factory. Best effort: the removal has
   * happened whether or not the entry goes with it.
   */
  private async forgetCheckoutTrust(
    checkoutTrustRoot: string,
    outcome: WorktreeCleanupOutcome
  ): Promise<void> {
    if (!outcome.removed || outcome.reason === 'already_missing') return;
    try {
      await getDaemonFolderTrust().forgetRemovedCheckout(checkoutTrustRoot);
    } catch (error) {
      logWarn('[Daemon] Failed to forget trust of a removed worktree', {
        errorName: getErrorName(error),
      });
    }
  }

  // ---------------------------------------------------------------------
  // Branch naming
  // ---------------------------------------------------------------------

  /**
   * Give the branch this session's worktree runs on a name derived from the
   * session's title, replacing the one derived from the first words of the
   * prompt before the session existed.
   *
   * Only a branch Droid named itself is ever rewritten, and only while it is
   * exactly as it was cut: no commits of its own, nothing pushed, still checked
   * out in the checkout the session was given, and no teardown of that checkout
   * in flight. Every other case is somewhere the user has taken the branch, and
   * a rename there would move ground they are standing on.
   *
   * Returns what the caller needs to announce the rename, or nothing when the
   * branch was left alone. Renaming is a convenience, so the caller treats a
   * failure as "not renamed" rather than as a failed session.
   */
  async renameGeneratedBranchForTitle(params: {
    sessionId: string;
    title: string;
  }): Promise<
    { branch: string; previousBranch: string; checkoutPath: string } | undefined
  > {
    const { sessionId, title } = params;
    const worktreeInfo = this.deps.registry.getWorktreeInfo(sessionId);
    if (!worktreeInfo?.branch || !isGeneratedBranchName(worktreeInfo.branch)) {
      return undefined;
    }
    // One rename per session: the title can be regenerated (a fork, a retry),
    // and a branch that keeps moving is worse than one named a turn too early.
    if (this.settledBranchSessions.has(sessionId)) {
      return undefined;
    }
    const checkoutKey = normalizeWorktreePath(worktreeInfo.path);
    // One rename per checkout too: a later session started in the same
    // checkout inherits the renamed branch, which still looks freshly cut,
    // and its title must not move it again.
    if (this.settledBranchCheckouts.has(checkoutKey)) {
      return undefined;
    }
    const { repoRoot } = worktreeInfo;
    const previousBranch = worktreeInfo.branch;
    const derivedBranch = buildGeneratedBranchName(title);
    if (derivedBranch === previousBranch) {
      return undefined;
    }
    if (this.teardowns.has(checkoutKey)) {
      return undefined;
    }

    // Claimed before the git work rather than after: the title notification can
    // arrive twice in quick succession, and both passes would otherwise get as
    // far as renaming.
    this.settledBranchSessions.add(sessionId);
    this.settledBranchCheckouts.add(checkoutKey);

    const liveBranch = await readWorktreeHeadBranch(worktreeInfo.path);
    if (liveBranch !== previousBranch) {
      return undefined;
    }
    if (
      (await branchHasOwnCommits(repoRoot, previousBranch)) ||
      (await isBranchPublished(repoRoot, previousBranch))
    ) {
      logInfo(
        '[Daemon] Worktree keeping the branch name a session started on',
        { sessionId }
      );
      return undefined;
    }

    const branch = await findAvailableBranchName(
      repoRoot,
      derivedBranch,
      await listWorktrees(repoRoot)
    );
    await validateGitRef(branch, repoRoot);
    // Checked again on the other side of the awaited reads: a teardown that
    // started inside them deletes the branch by the name it captured, and a
    // rename landing now would leave the renamed branch behind as a stray.
    if (this.teardowns.has(checkoutKey)) {
      return undefined;
    }
    await renameBranch(repoRoot, previousBranch, branch);
    logInfo('[Daemon] Worktree renamed the branch derived for a session', {
      sessionId,
    });

    await this.recordBranch(worktreeInfo.path, branch);

    return { branch, previousBranch, checkoutPath: worktreeInfo.path };
  }

  /**
   * Record a checkout's branch on every session that runs in it: in the registry
   * that the session lists answer from, and in the settings on disk that outlive
   * the registry.
   */
  private async recordBranch(
    worktreePath: string,
    branch: string
  ): Promise<void> {
    const sessionIds = this.collectSessionIds(
      worktreePath,
      await this.loadSessions(),
      { includeArchived: true }
    );
    for (const sessionId of sessionIds) {
      this.deps.registry.setWorktreeBranch(sessionId, branch);
      const settingsPath = this.deps.getSessionSettingsPath(sessionId);
      if (!settingsPath) {
        continue;
      }
      try {
        this.deps.mutateSessionSettings(settingsPath, (settings) => ({
          ...settings,
          worktree: settings.worktree
            ? { ...settings.worktree, branch }
            : settings.worktree,
        }));
        void sessionIndexCache.invalidate(sessionId);
      } catch (error) {
        logWarn('[Daemon] Failed to record a worktree branch', {
          sessionId,
          errorName: getErrorName(error),
        });
      }
    }
  }

  /** Delete the worktree branch in the parent repository and/or on its remote. */
  static async deleteBranches(
    worktreeInfo: WorktreeSessionInfo,
    options: {
      deleteLocalBranch: boolean;
      deleteRemoteBranch: boolean;
      warnings: string[];
    }
  ): Promise<{ localBranchDeleted: boolean; remoteBranchDeleted: boolean }> {
    const { branch, repoRoot } = worktreeInfo;
    let localBranchDeleted = false;
    let remoteBranchDeleted = false;

    // Remote first: `git branch -D` drops the `branch.<name>.remote` config
    // used to resolve which remote the branch tracks.
    if (options.deleteRemoteBranch) {
      try {
        await deleteRemoteWorktreeBranch(repoRoot, branch);
        remoteBranchDeleted = true;
        logInfo('[Daemon] Worktree remote branch deleted');
      } catch (error) {
        options.warnings.push('Failed to delete the remote branch.');
        logWarn('[Daemon] Worktree failed to delete remote branch', {
          errorName: getErrorName(error),
        });
      }
    }

    if (options.deleteLocalBranch) {
      try {
        await deleteWorktreeBranch(repoRoot, branch);
        localBranchDeleted = true;
        logInfo('[Daemon] Worktree local branch deleted');
      } catch (error) {
        options.warnings.push('Failed to delete the local branch.');
        logWarn('[Daemon] Worktree failed to delete local branch', {
          errorName: getErrorName(error),
        });
      }
    }

    return { localBranchDeleted, remoteBranchDeleted };
  }

  // ---------------------------------------------------------------------
  // Auto-delete limit
  // ---------------------------------------------------------------------

  /** Converge ephemeral worktrees to the configured limit in the background. */
  enforceAutoDeleteLimit(
    context: IAuthedDaemonConnection,
    params: AutoDeleteLimitParams
  ): Promise<void> {
    if (this.autoDeletePass) {
      this.queuedAutoDeletePass = { context, params };
      return this.autoDeletePass;
    }

    return this.runAutoDeletePasses(
      this.runAutoDeleteLimitPass(context, params)
    );
  }

  /**
   * Seat `firstPass`, then each limit request queued behind it, as the one
   * auto-delete pass in flight. No pass rejects.
   */
  private runAutoDeletePasses(firstPass: Promise<void>): Promise<void> {
    this.autoDeletePass = (async () => {
      try {
        await firstPass;
        for (
          let next = this.queuedAutoDeletePass;
          next;
          next = this.queuedAutoDeletePass
        ) {
          this.queuedAutoDeletePass = undefined;
          await this.runAutoDeleteLimitPass(next.context, next.params);
        }
      } finally {
        // In the tick of the queue's last read, so no request finds a seat
        // that will run nothing more and waits in the queue behind it.
        this.autoDeletePass = undefined;
      }
    })();
    return this.autoDeletePass;
  }

  /**
   * Remove one idle ephemeral worktree from the filesystem `device` names,
   * which is under disk pressure: the first in the auto-delete pass's order
   * that the pass and its teardown let go. It is the auto-delete pass with
   * nothing budgeted to stay, ended at its first removal, so every exemption
   * and every teardown check of a limit pass holds here too. Whether another
   * worktree goes is the caller's next pass to decide. `isPressured` says
   * whether the caller's latest disk sample still calls for a removal.
   *
   * It takes the auto-delete seat, and nothing waits for it: a read of a
   * mount that has stopped answering holds the seat, not its caller. While a
   * pass is seated this starts none, and the caller's next pass asks again.
   */
  reclaimIdleWorktree(
    context: IAuthedDaemonConnection,
    device: number,
    isPressured: () => boolean
  ): Promise<void> {
    return (
      this.autoDeletePass ??
      this.runAutoDeletePasses(
        this.runAutoDeletePressurePass(context, device, isPressured)
      )
    );
  }

  private async runAutoDeletePressurePass(
    context: IAuthedDaemonConnection,
    device: number,
    isPressured: () => boolean
  ): Promise<void> {
    try {
      const worktreesRoot =
        await WorktreeLifecycleManager.resolveWorktreesRoot();
      // What an earlier daemon left half-deleted on the device is queued for
      // deletion first; nothing else sweeps it on a computer no client lists
      // sessions on.
      await deleteWorktreeTrash(worktreesRoot, [], device);
      // A removal is owed only while the disk still reads as pressured and no
      // checkout is pending deletion, that trash and any other caller's
      // removal included: its bytes may be all the disk needs. The pass asks
      // again at each of its decisions, the last inside the removal slot.
      const owed = (): boolean =>
        isPressured() && !hasPendingCheckoutDeletion();
      if (owed()) {
        await this.runAutoDeletePass(context, worktreesRoot, {
          device,
          budget: 0,
          owed,
        });
      }
    } catch (error) {
      logWarn('[Daemon] Worktree reclaim pass failed', {
        errorName: getErrorName(error),
        ...(error instanceof SessionInventoryError && {
          reason: error.reason,
        }),
      });
    }
  }

  private async runAutoDeleteLimitPass(
    context: IAuthedDaemonConnection,
    { limit, worktreesRoot, reserveSlot = true }: AutoDeleteLimitParams
  ): Promise<void> {
    if (limit <= 0) {
      // The setting is validated as >= 1, so this is a corrupt value. Treating
      // it as "no limit" is the safe reading: the arithmetic below would
      // otherwise read it as "keep nothing" and delete every worktree.
      return;
    }
    try {
      await this.runAutoDeletePass(context, worktreesRoot, {
        limit,
        // A pass that runs ahead of a creation keeps a slot free for it,
        // unless the worktree being created is persistent and spends nothing.
        budget: Math.max(limit - (reserveSlot ? 1 : 0), 0),
      });
    } catch (error) {
      logWarn('[Daemon] Worktree auto-delete pass failed', {
        count: limit,
        errorName: getErrorName(error),
        ...(error instanceof SessionInventoryError && {
          reason: error.reason,
        }),
      });
    }
  }

  /**
   * One pass over the ephemeral worktrees under `worktreesRoot`: down to the
   * `budget` a limit leaves or, under disk pressure, over the worktrees the
   * pressured `device` held when the pass listed them, with nothing budgeted
   * to stay, until one removal.
   */
  private async runAutoDeletePass(
    context: IAuthedDaemonConnection,
    worktreesRoot: string,
    goal:
      | { device?: undefined; limit: number; budget: number }
      | { device: number; budget: 0; owed: () => boolean }
  ): Promise<void> {
    const { budget, device } = goal;
    const underPressure = device !== undefined;
    const managedWorktrees = await listFactoryManagedWorktrees(
      worktreesRoot,
      device
    );
    // Upper bound before per-checkout provenance reads: excluding unproven
    // worktrees can only lower the count.
    if (managedWorktrees.length - budget <= 0) {
      return;
    }

    // The complete inventory, not the session list: the list leaves out the
    // empty drafts whose records may be all that marks a checkout persistent.
    const sessions = await this.readSessionInventory();
    const recordedSessions = this.indexRecordedWorktreeSessions(sessions);
    const exclusions = new Map<AutoDeleteBudgetExclusion, number>();
    const exclude = (reason: AutoDeleteBudgetExclusion): void => {
      exclusions.set(reason, (exclusions.get(reason) ?? 0) + 1);
    };
    const ephemeralWorktrees: WorktreeSessionInfo[] = [];
    for (const worktree of managedWorktrees) {
      const provenanceGap = await this.findEphemeralProvenanceGap(
        recordedSessions,
        worktree.path
      );
      if (provenanceGap === undefined) {
        ephemeralWorktrees.push(worktree);
      } else {
        exclude(provenanceGap);
      }
    }
    // Pins are looked up for the connection's organization only, so a
    // worktree with an open session from another organization may be pinned
    // where this pass cannot see it. It is left to that organization's passes:
    // neither counted nor deleted here. A worktree with a pinned open session
    // spends nothing from the budget, like a persistent one. The pin lookup is
    // a network call, skipped when the count is already within budget without
    // it: dropping the pinned worktrees can only lower it.
    const organizationId = context.user.orgId;
    const ephemeralPaths = ephemeralWorktrees.map((worktree) => worktree.path);
    let countExemptions = this.classifyBudgetExemptions(
      ephemeralPaths,
      sessions,
      new Set(),
      organizationId
    );
    if (ephemeralWorktrees.length - countExemptions.size > budget) {
      countExemptions = this.classifyBudgetExemptions(
        ephemeralPaths,
        sessions,
        await this.lookUpPinnedSessionIds(organizationId, underPressure),
        organizationId
      );
    }
    const budgetedWorktrees = ephemeralWorktrees.filter((worktree) => {
      const exemption = countExemptions.get(worktree.path);
      if (exemption !== undefined) {
        exclude(exemption);
      }
      return exemption === undefined;
    });
    // The report is the limit's: it goes out when its breakdown changes, and
    // a pressure pass counts another set of worktrees.
    if (!underPressure) {
      this.reportBudgetExclusions(exclusions, managedWorktrees.length);
    }
    const overflow = budgetedWorktrees.length - budget;
    if (overflow <= 0) {
      return;
    }

    const lastUsedAtByWorktree = new Map<string, number>();
    for (const session of sessions) {
      const sessionWorktreePath = session.worktree?.path;
      if (!sessionWorktreePath) {
        continue;
      }
      const key = normalizeWorktreePath(sessionWorktreePath);
      lastUsedAtByWorktree.set(
        key,
        Math.max(lastUsedAtByWorktree.get(key) ?? 0, session.mtime)
      );
    }

    // Least recently used first. The whole list stays in play: a candidate
    // holding work is passed over rather than spending one of the deletions
    // the overflow calls for, so the next one down gets considered instead.
    const liveSessions = this.deps.registry.getAllSessionsWithStates();
    const candidates = budgetedWorktrees
      .filter(
        (worktree) =>
          !this.isRecentlyUsed(liveSessions, worktree.path) &&
          !this.guard.isInPreserveCooldown(worktree.path)
      )
      .map((worktree) => ({
        worktree,
        lastUsedAt:
          lastUsedAtByWorktree.get(normalizeWorktreePath(worktree.path)) ?? 0,
      }))
      .sort((left, right) => left.lastUsedAt - right.lastUsedAt)
      .map(({ worktree }) => worktree);

    if (candidates.length === 0) {
      return;
    }

    if (goal.device !== undefined) {
      logInfo('[Daemon] Reclaiming an idle worktree under disk pressure', {
        count: candidates.length,
      });
    } else {
      logInfo('[Daemon] Auto-deleting worktrees over the limit', {
        count: overflow,
        value: goal.limit,
      });
    }

    // The budget is the worktrees counted against it that remain; one leaves
    // only on its removal. Earlier teardowns give the user time to pin a
    // session in any of them, reopen one in another organization or adopt one
    // as persistent, candidate or not, so every read of the complete
    // inventory and the pins classifies them all, and a deletion is owed while
    // the unexempt ones exceed the budget. The newest read decides: the one
    // before each teardown, which must see a record the session index leaves
    // out because the teardown runs the cleanup script before its own read,
    // then the teardown's own in its removal slot.
    const remaining = new Set(
      budgetedWorktrees.map((worktree) => worktree.path)
    );
    const classifyRemaining = (
      currentSessions: InventoriedSession[],
      pins: PinnedSessionIds
    ) =>
      this.classifyBudgetExemptions(
        remaining,
        [...sessions, ...currentSessions],
        pins,
        organizationId
      );
    let exemptions = new Map<string, AutoDeleteBudgetExemption>();
    const owesDeletion = (): boolean =>
      (goal.device === undefined || goal.owed()) &&
      [...remaining].filter((worktreePath) => !exemptions.has(worktreePath))
        .length > budget;
    // The teardown's own verdict inside its removal slot. The pins arrive over
    // the network ahead of its other reads, and are matched against the
    // complete inventory it reads there.
    const keepUnlessOwed = (worktreePath: string) => async () => {
      const pins = await this.lookUpPinnedSessionIds(
        organizationId,
        underPressure
      );
      return (sessionsNow: InventoriedSession[]): boolean => {
        exemptions = classifyRemaining(sessionsNow, pins);
        return exemptions.has(worktreePath) || !owesDeletion();
      };
    };
    for (const worktreeInfo of candidates) {
      if (!owesDeletion()) {
        break;
      }
      // Re-checked right before each teardown: an earlier candidate's
      // teardown can run a cleanup script for minutes, plenty of time for a
      // session to load in a worktree that was idle when the candidate list
      // was built.
      if (
        this.isRecentlyUsed(
          this.deps.registry.getAllSessionsWithStates(),
          worktreeInfo.path
        ) ||
        this.guard.isInPreserveCooldown(worktreeInfo.path)
      ) {
        logInfo('[Daemon] Auto-delete skipped busy worktree', {
          reason: 'in_use',
        });
        continue;
      }
      // The checkout at this path may also have been replaced in that time,
      // and a replacement is only deletable on its own receipt or snapshot.
      if (
        (await this.findEphemeralProvenanceGap(
          recordedSessions,
          worktreeInfo.path
        )) !== undefined
      ) {
        logInfo('[Daemon] Auto-delete skipped unproven worktree', {
          reason: 'ephemeral_provenance_unproven',
        });
        continue;
      }
      const [currentSessions, currentPins] = await Promise.all([
        this.readSessionInventory(),
        this.lookUpPinnedSessionIds(organizationId, underPressure),
      ]);
      exemptions = classifyRemaining(currentSessions, currentPins);
      if (!owesDeletion()) {
        break;
      }
      const exemption = exemptions.get(worktreeInfo.path);
      if (exemption !== undefined) {
        switch (exemption) {
          case AutoDeleteExemption.PinnedSession:
            logInfo('[Daemon] Auto-delete skipped pinned worktree', {
              reason: exemption,
            });
            break;
          case AutoDeleteExemption.OtherOrganizationSession:
            logInfo(
              '[Daemon] Auto-delete skipped worktree open in another organization',
              { reason: exemption }
            );
            break;
          case EphemeralProvenanceGap.PersistentRecorded:
            logInfo(
              '[Daemon] Auto-delete skipped worktree recorded persistent',
              { reason: exemption }
            );
            break;
          case AutoDeleteExemption.SessionRecordUnreadable:
            logInfo(
              '[Daemon] Auto-delete skipped worktree with an unreadable session record',
              { reason: exemption }
            );
            break;
          default:
            assertNever(exemption);
        }
        continue;
      }
      const { cleanupResult } = await this.teardown(
        context,
        worktreeInfo,
        sessions,
        [],
        {
          preserveRecentlyUsedSession: true,
          preserveBeforeRemoval: keepUnlessOwed(worktreeInfo.path),
          // No user script runs on a disk under pressure: it can run for
          // minutes and write to the filesystem the pass is relieving.
          skipProfileCleanup: underPressure,
        }
      );
      if (cleanupResult.removed) {
        remaining.delete(worktreeInfo.path);
        // One that was already gone freed nothing now.
        if (underPressure && cleanupResult.reason !== 'already_missing') {
          break;
        }
      } else {
        logInfo('[Daemon] Auto-delete preserved worktree', {
          reason: cleanupResult.reason ?? 'unknown',
        });
        // A removal that got as far as failing was this pass's one attempt:
        // on a filesystem with no inode left it leaves the checkout closed to
        // Droid, and so would the next.
        if (underPressure && cleanupResult.reason === 'removal_failed') {
          break;
        }
      }
    }
  }

  /**
   * Report how many managed worktrees an auto-delete pass left out of its
   * count, one line per reason. A pass runs ahead of every worktree creation
   * and finds the same leftovers each time, so the report only goes out when
   * the breakdown changes.
   */
  private reportBudgetExclusions(
    exclusions: ReadonlyMap<AutoDeleteBudgetExclusion, number>,
    totalCount: number
  ): void {
    const breakdown = describeCounts(exclusions);
    if (breakdown === this.reportedBudgetExclusions) {
      return;
    }
    this.reportedBudgetExclusions = breakdown;
    for (const [reason, count] of exclusions) {
      logInfo('[Daemon] Auto-delete left worktrees out of the limit', {
        reason,
        count,
        totalCount,
      });
    }
  }

  // ---------------------------------------------------------------------
  // Maintenance
  // ---------------------------------------------------------------------

  /**
   * Reconcile worktree state with the filesystem in the background: archive
   * sessions whose checkout is gone and prune stale filesystem debris.
   *
   * Rate-limited and fire-and-forget, because the triggers are list requests
   * that must not pay for a filesystem sweep.
   */
  scheduleMaintenance(
    context: IAuthedDaemonConnection,
    { immediate = false }: { immediate?: boolean } = {}
  ): void {
    if (
      this.maintenancePass !== undefined ||
      (!immediate &&
        Date.now() - this.lastMaintenanceAt < MAINTENANCE_MIN_INTERVAL_MS)
    ) {
      return;
    }
    this.maintenancePass = this.runMaintenance(context)
      .catch((error: unknown) =>
        logWarn('[Daemon] Worktree maintenance pass failed', {
          errorName: getErrorName(error),
        })
      )
      .finally(() => {
        this.lastMaintenanceAt = Date.now();
        this.maintenancePass = undefined;
      });
  }

  /**
   * Join whatever background work is in flight. The cleanup passes are
   * deliberately fire-and-forget, so this is how a caller that needs their
   * effects (a teardown that must not race a pass, a test) waits for them.
   */
  async whenIdle(): Promise<void> {
    await Promise.allSettled([
      this.autoDeletePass,
      this.maintenancePass,
      this.recoveryPass,
      ...this.teardowns.values(),
    ]);
  }

  /** One maintenance sweep. Exposed for tests and for explicit triggers. */
  async runMaintenance(
    _context: IAuthedDaemonConnection,
    knownSessions?: SessionIndexEntry[]
  ): Promise<void> {
    const sessions = knownSessions ?? (await this.loadSessions());
    const worktreesRoot = await WorktreeLifecycleManager.resolveWorktreesRoot();
    await this.archiveSessionsWithRemovedWorktrees(sessions, worktreesRoot);
    await WorktreeLifecycleManager.sweepWorktreeDebris(sessions, worktreesRoot);
  }

  /**
   * Run crash recovery once per daemon process, after the first session list
   * gives the daemon an authenticated context. Routine sidebar refreshes keep
   * scheduling cheap maintenance, but never repeat this destructive scan.
   */
  scheduleRecovery(context: IAuthedDaemonConnection): void {
    // A pass that failed is likely to fail the same way again, and each
    // attempt reads every session file, so the wait doubles with each one.
    const retryIntervalMs = Math.min(
      MAINTENANCE_MIN_INTERVAL_MS *
        2 ** Math.max(this.recoveryFailureCount - 1, 0),
      WORKTREE_RECOVERY_RETRY_MAX_INTERVAL_MS
    );
    if (
      this.recoveryCompleted ||
      this.recoveryPass ||
      (this.lastRecoveryAttemptAt !== undefined &&
        Date.now() - this.lastRecoveryAttemptAt < retryIntervalMs)
    ) {
      return;
    }
    this.lastRecoveryAttemptAt = Date.now();
    this.recoveryPass = this.runRecovery(context)
      .then(() => {
        this.recoveryCompleted = true;
      })
      .catch((error: unknown) => {
        this.recoveryFailureCount += 1;
        logWarn('[Daemon] Worktree recovery pass failed', {
          errorName: getErrorName(error),
          ...(error instanceof SessionInventoryError && {
            reason: error.reason,
          }),
          attempt: this.recoveryFailureCount,
        });
      })
      .finally(() => {
        this.recoveryPass = undefined;
      });
  }

  /**
   * Reclaim old completed ephemeral checkouts left behind by a crash. Every
   * candidate needs a durable setup receipt, exact live Git registration, no
   * active session reference, and the ordinary unattended-deletion checks.
   */
  async runRecovery(
    context: IAuthedDaemonConnection,
    knownSessions?: SessionIndexEntry[],
    now = Date.now()
  ): Promise<void> {
    const sessions = knownSessions ?? (await this.readSessionInventory());
    // Daemon (factory-deviations row 235): clean clones left by archived or
    // vanished agent sessions, swept once per daemon process like the crash
    // orphans below.
    const liveSessionIds = new Set(
      [...sessions, ...this.deps.registry.getAllSessionsWithStates()]
        .filter((session) => !session.archivedAt)
        .map((session) => session.sessionId)
    );
    await sweepCleanClones((sessionId) => liveSessionIds.has(sessionId), {
      now,
    }).catch((error: unknown) =>
      logWarn('[Daemon] Clean clone sweep failed', {
        errorName: getErrorName(error),
      })
    );
    const worktreesRoot = await WorktreeLifecycleManager.resolveWorktreesRoot();
    const managedWorktrees = await listFactoryManagedWorktrees(worktreesRoot);
    const liveSessions = this.deps.registry.getAllSessionsWithStates();
    const registrationInventories = new Map<string, Promise<WorktreeInfo[]>>();

    for (const worktreeInfo of managedWorktrees) {
      try {
        const hasActiveReference =
          this.collectSessionIds(worktreeInfo.path, sessions, {
            includeArchived: false,
          }).size > 0;
        if (
          hasActiveReference ||
          this.isRecentlyUsed(liveSessions, worktreeInfo.path) ||
          this.guard.isInPreserveCooldown(worktreeInfo.path)
        ) {
          continue;
        }
        const receipt = await readEphemeralWorktreeSetupReceipt(
          worktreeInfo.path
        );
        if (
          !receipt ||
          now - Date.parse(receipt.setupCompletedAt) <
            WORKTREE_RECOVERY_GRACE_PERIOD_MS
        ) {
          continue;
        }
        if (
          !(await WorktreeLifecycleManager.isRegisteredWorktree(
            worktreeInfo,
            registrationInventories
          ))
        ) {
          continue;
        }
        await this.teardown(context, worktreeInfo, sessions, [], {
          preserveRecentlyUsedSession: true,
          preserveSessionUse: true,
        });
      } catch (error) {
        // A teardown that could not take its own inventory says nothing
        // about this checkout, so the pass fails and is tried again.
        if (error instanceof SessionInventoryError) {
          throw error;
        }
        // One unreadable checkout must not keep later candidates from being
        // inspected. It stays in place, which is the fail-closed outcome.
        logWarn('[Daemon] Recovery preserved unreadable worktree', {
          errorName: getErrorName(error),
        });
      }
    }
  }

  /**
   * Remove a proven ephemeral checkout after its last session is archived.
   */
  async cleanupAfterSessionArchive(
    context: IAuthedDaemonConnection,
    sessionId: string
  ): Promise<void> {
    // The archived session has to prove its own worktree record: one whose
    // settings cannot be used reads as unarchived here, and nothing is removed.
    // Its own files answer for most archives, which name no such worktree, so
    // only the others pay for a read of every session on disk.
    if (
      !archivedEphemeralWorktreePath(
        await sessionIndexCache.readSession(sessionId)
      )
    ) {
      return;
    }
    const sessions = await this.readSessionInventory();
    const worktreePath = archivedEphemeralWorktreePath(
      sessions.find((session) => session.sessionId === sessionId)
    );
    if (!worktreePath) {
      return;
    }
    const normalizedPath = normalizeWorktreePath(worktreePath);
    if (
      this.collectSessionIds(worktreePath, sessions, {
        includeArchived: false,
      }).size > 0
    ) {
      return;
    }
    if (
      (await this.findEphemeralProvenanceGap(
        this.indexRecordedWorktreeSessions(sessions),
        worktreePath
      )) !== undefined
    ) {
      logInfo('[Daemon] Worktree archived-session cleanup lacks provenance', {
        reason: 'ephemeral_provenance_unproven',
      });
      return;
    }
    const worktreeInfo = await getExistingWorktreeSessionInfo(worktreePath);
    if (
      !worktreeInfo ||
      !samePath(worktreeInfo.path, normalizedPath) ||
      !(await WorktreeLifecycleManager.isRegisteredWorktree(worktreeInfo))
    ) {
      return;
    }
    await this.teardown(context, worktreeInfo, sessions, [], {
      preserveSessionUse: true,
    });
  }

  /**
   * Sweep the leftovers the checkout-level passes cannot see: group
   * directories with no checkout left in them, and checkouts moved aside
   * whose background deletion a restart cut short. Session metadata also
   * points at checkouts under a root the user has since changed away from,
   * whose trash is beside them. The helpers are best-effort internally, so
   * one bad directory cannot abort maintenance.
   */
  private static async sweepWorktreeDebris(
    sessions: SessionIndexEntry[],
    worktreesRoot: string
  ): Promise<void> {
    removeEmptyWorktreeGroupDirectories(worktreesRoot);
    await deleteWorktreeTrash(
      worktreesRoot,
      sessions.flatMap((session) => session.worktree?.path ?? [])
    );
  }

  /**
   * Collect the worktree checkouts that sessions record and that no longer
   * exist, so each removal is recorded, and archive the sessions that went
   * with them: one left listed puts a dead directory in the sidebar alongside
   * the live projects. A session with a removed record that works at the
   * repository root the record names is left as it is: that is where a
   * restore moves a session out of such a checkout.
   */
  private async archiveSessionsWithRemovedWorktrees(
    sessions: SessionIndexEntry[],
    worktreesRoot: string
  ): Promise<void> {
    const removedWorktrees = new Map<string, RemovedWorktreeInfo>();
    for (const session of sessions) {
      const { cwd } = session;
      if (
        !cwd ||
        !WorktreeLifecycleManager.belongsToWorktree(session, cwd, worktreesRoot)
      ) {
        continue;
      }
      const checkoutPath = session.worktree?.path ?? cwd;
      if (!isWorktreeCheckoutMissing(checkoutPath)) {
        continue;
      }

      const normalizedCheckoutPath = normalizeWorktreePath(checkoutPath);
      if (!removedWorktrees.has(normalizedCheckoutPath)) {
        removedWorktrees.set(normalizedCheckoutPath, {
          name: path.basename(path.dirname(checkoutPath)),
          path: checkoutPath,
          branch: session.worktree?.branch ?? '',
          repoRoot: session.worktree?.repoRoot,
          isNewlyCreated: false,
        });
      }

      if (session.archivedAt) {
        continue;
      }
      // A restore moves a session out of its removed worktree to the
      // repository root the record names and keeps the record, so a session
      // at that root no longer works in the checkout the record removed.
      if (
        session.worktree?.removedAt &&
        samePath(session.worktree.repoRoot, normalizeWorktreePath(cwd))
      ) {
        continue;
      }
      try {
        await this.deps.archiveSession(session.sessionId);
        session.archivedAt = new Date().toISOString();
        logInfo('[Daemon] Archived session with removed worktree', {
          sessionId: session.sessionId,
        });
      } catch (error) {
        logWarn('[Daemon] Worktree failed to archive session', {
          sessionId: session.sessionId,
          errorName: getErrorName(error),
        });
      }
    }

    for (const removal of this.collectRemovalReferences(
      sessions,
      removedWorktrees
    )) {
      // A removal every session already records was handled by the teardown
      // or an earlier pass. Recording it again would rewrite each settings file
      // and re-broadcast the removal on every pass for as long as the sessions
      // exist. A child still naming the checkout as its parent means an
      // earlier clear failed, so that one is retried.
      if (!removal.unrecorded && removal.childSessionIds.size === 0) {
        continue;
      }
      this.markRemoved(
        removal.worktreeInfo,
        removal.sessionIds,
        removal.childSessionIds
      );
    }
  }

  /**
   * `collectSessionIds` (archived included) and `collectChildSessionIds` for
   * every removed checkout, from one walk over the sessions. Removed checkouts
   * accumulate for as long as their sessions stay indexed, so scanning every
   * session once per checkout grows with the product of the two.
   */
  private collectRemovalReferences(
    sessions: SessionIndexEntry[],
    removedWorktrees: Map<string, RemovedWorktreeInfo>
  ): WorktreeRemoval[] {
    const removals = new Map<string, WorktreeRemoval>();
    for (const [normalizedPath, worktreeInfo] of removedWorktrees) {
      removals.set(normalizedPath, {
        worktreeInfo,
        sessionIds: new Set(),
        childSessionIds: new Set(),
        unrecorded: false,
      });
    }
    const indexedById = new Map(
      sessions.map((session) => [session.sessionId, session])
    );
    const candidates: WorktreeSessionLike[] = [
      ...sessions,
      ...this.deps.registry.getAllSessionsWithStates(),
    ];
    for (const session of candidates) {
      // The registry's copy of a session never carries the removal; the
      // settings file behind its index entry is what records it.
      const recorded = indexedById.get(session.sessionId) ?? session;
      const noteReference = (normalizedPath: string): void => {
        const removal = removals.get(normalizedPath);
        if (!removal) {
          return;
        }
        removal.sessionIds.add(session.sessionId);
        // `markRemoved` cannot record a removal without a repository root.
        if (
          !recordedRemovalAt(recorded.worktree, normalizedPath) &&
          (recorded.worktree?.repoRoot ?? removal.worktreeInfo.repoRoot)
        ) {
          removal.unrecorded = true;
        }
      };
      if (session.worktree?.path) {
        noteReference(normalizeWorktreePath(session.worktree.path));
      }
      if (session.cwd !== undefined) {
        // As in `referencesWorktree`, a cwd refers to the checkout it is in or
        // any checkout above it.
        let directory = normalizeWorktreePath(session.cwd);
        for (;;) {
          noteReference(directory);
          const parent = path.dirname(directory);
          if (parent === directory) {
            break;
          }
          directory = parent;
        }
      }
      if (session.worktree?.parentWorktreePath) {
        removals
          .get(normalizeWorktreePath(session.worktree.parentWorktreePath))
          ?.childSessionIds.add(session.sessionId);
      }
    }
    return [...removals.values()];
  }

  /**
   * Whether this session ran in a worktree checkout: one in the managed root,
   * or one its own metadata records. The metadata half is what keeps a session
   * whose checkout lived under a root the user has since changed away from
   * from being stranded on a directory that no longer exists.
   */
  private static belongsToWorktree(
    session: SessionIndexEntry,
    cwd: string,
    worktreesRoot: string
  ): boolean {
    return (
      isFactoryManagedWorktreePath(cwd, worktreesRoot) ||
      samePath(session.worktree?.path, normalizeWorktreePath(cwd))
    );
  }

  // ---------------------------------------------------------------------
  // Session bookkeeping
  // ---------------------------------------------------------------------

  /**
   * Close the given sessions that are still running, so nothing holds the
   * worktree directory open while it is being removed. The caller collects the
   * ids up front, because closing a session removes it from the registry — the
   * only place a pre-init session is visible.
   *
   * Returns the sessions that would not close. Any one of them keeps the
   * checkout in place so a running process never loses its working directory.
   */
  private async closeWorktreeSessions(
    sessionIds: Set<string>,
    warnings: string[]
  ): Promise<Set<string>> {
    const closeFailedSessionIds = new Set<string>();
    // A retiring worker is no longer routable, but still owns its checkout
    // until close finishes. The live inventory includes both states.
    const liveSessionIds = new Set(
      this.deps.registry
        .getAllSessionsWithStates()
        .map((session) => session.sessionId)
    );
    // Every close begins in this one synchronous pass, before any is awaited:
    // the caller read the sessions' activity a moment ago, and `closeSession`
    // marks its session closing before it first yields, so no turn starts in
    // between. Each close gets its handler in the same pass, so one that
    // rejects while an earlier one is still shutting down is a recorded
    // failure, not an unhandled rejection.
    const closes = [...sessionIds]
      .filter((sessionId) => liveSessionIds.has(sessionId))
      .map((sessionId) =>
        this.deps.closeSession(sessionId).catch((error: unknown) => {
          closeFailedSessionIds.add(sessionId);
          warnings.push(
            `Failed to close session ${sessionId}; worktree preserved.`
          );
          logWarn('[Daemon] Failed to close worktree session', {
            sessionId,
            errorName: getErrorName(error),
          });
        })
      );
    await Promise.all(closes);

    return closeFailedSessionIds;
  }

  /**
   * Archive the given sessions that are still there: closing an empty draft
   * deletes it, and what is gone has nothing to archive. Runs once the
   * checkout is actually gone: the archive is what tells every client the
   * deletion is done, so it must not announce one that is still removing
   * files.
   */
  private async archiveWorktreeSessions(
    sessionIds: Iterable<string>,
    warnings: string[]
  ): Promise<string[]> {
    const archivedSessionIds: string[] = [];
    for (const sessionId of sessionIds) {
      if (!this.deps.getSessionSettingsPath(sessionId)) {
        continue;
      }
      try {
        await this.deps.archiveSession(sessionId);
        archivedSessionIds.push(sessionId);
      } catch (error) {
        warnings.push(`Failed to archive session ${sessionId}.`);
        logWarn('[Daemon] Failed to archive worktree session', {
          sessionId,
          errorName: getErrorName(error),
        });
      }
    }

    return archivedSessionIds;
  }

  /**
   * Every session that ran in `worktreePath`, matched by persisted worktree
   * metadata or by cwd so a session that recorded none, because the checkout
   * was made any other way (`droid --worktree`, or by hand), is included too.
   */
  collectSessionIds(
    worktreePath: string,
    sessions: WorktreeSessionLike[],
    { includeArchived }: { includeArchived: boolean }
  ): Set<string> {
    const normalized = normalizeWorktreePath(worktreePath);
    const sessionIds = new Set<string>();
    const candidates: WorktreeSessionLike[] = [
      ...sessions,
      ...this.deps.registry.getAllSessionsWithStates(),
    ];
    for (const session of candidates) {
      if (
        (includeArchived || !session.archivedAt) &&
        referencesWorktree(session, normalized)
      ) {
        sessionIds.add(session.sessionId);
      }
    }
    return sessionIds;
  }

  /** Sessions in child checkouts grouped beneath the worktree being removed. */
  private collectChildSessionIds(
    parentWorktreePath: string,
    sessions: SessionIndexEntry[]
  ): Set<string> {
    const normalizedParentPath = normalizeWorktreePath(parentWorktreePath);
    const sessionIds = new Set<string>();
    const candidates: WorktreeSessionLike[] = [
      ...sessions,
      ...this.deps.registry.getAllSessionsWithStates(),
    ];
    for (const session of candidates) {
      if (
        samePath(session.worktree?.parentWorktreePath, normalizedParentPath)
      ) {
        sessionIds.add(session.sessionId);
      }
    }
    return sessionIds;
  }

  /**
   * Record that a worktree checkout is gone on every session that ran in it, so
   * those sessions keep resolving to their parent project instead of to a
   * directory that no longer exists. The ids are collected before teardown
   * mutates anything, for the same reason as in `closeWorktreeSessions`.
   */
  private markRemoved(
    worktreeInfo: RemovedWorktreeInfo,
    sessionIds: Set<string>,
    childSessionIds: Set<string>
  ): void {
    this.deps.onWorktreeRemoved?.(worktreeInfo.path);
    const removedAt = new Date().toISOString();
    const normalizedPath = normalizeWorktreePath(worktreeInfo.path);
    for (const sessionId of sessionIds) {
      const settingsPath = this.deps.getSessionSettingsPath(sessionId);
      if (!settingsPath) {
        continue;
      }
      try {
        this.deps.mutateSessionSettings(settingsPath, (settings) => {
          const repoRoot = settings.worktree?.repoRoot ?? worktreeInfo.repoRoot;
          if (!repoRoot) {
            return settings;
          }
          return {
            ...settings,
            worktree: {
              ...(worktreeInfo.branch ? { branch: worktreeInfo.branch } : {}),
              ...settings.worktree,
              path: worktreeInfo.path,
              repoRoot,
              // A session that already recorded this removal keeps the time
              // it was first recorded.
              removedAt:
                recordedRemovalAt(settings.worktree, normalizedPath) ??
                removedAt,
            },
          };
        });
        void sessionIndexCache.invalidate(sessionId);
      } catch (error) {
        logWarn('[Daemon] Failed to record worktree removal', {
          sessionId,
          errorName: getErrorName(error),
        });
      }
    }
    for (const sessionId of childSessionIds) {
      this.deps.registry.clearParentWorktreePath(sessionId, worktreeInfo.path);
      const settingsPath = this.deps.getSessionSettingsPath(sessionId);
      if (!settingsPath) {
        continue;
      }
      try {
        this.deps.mutateSessionSettings(settingsPath, (settings) => {
          if (
            !settings.worktree ||
            !samePath(settings.worktree.parentWorktreePath, normalizedPath)
          ) {
            return settings;
          }
          const {
            parentWorktreePath: _removedParentWorktreePath,
            ...worktree
          } = settings.worktree;
          return { ...settings, worktree };
        });
        void sessionIndexCache.invalidate(sessionId);
      } catch (error) {
        logWarn('[Daemon] Failed to clear removed parent worktree', {
          sessionId,
          cause: error,
        });
      }
    }
  }

  // ---------------------------------------------------------------------
  // Setup profile cleanup
  // ---------------------------------------------------------------------

  /**
   * The setup profile a worktree was created with, from the session metadata of
   * the (now archived or deleted) sessions that used it.
   */
  private static findSetupProfileId(
    sessions: SessionIndexEntry[],
    worktreePath: string
  ): string | undefined {
    const normalized = normalizeWorktreePath(worktreePath);
    return sessions
      .filter(
        (session) =>
          session.worktree?.setupProfileId &&
          samePath(session.worktree.path, normalized)
      )
      .sort((left, right) => right.mtime - left.mtime)[0]?.worktree
      ?.setupProfileId;
  }

  /**
   * The cleanup script a teardown would run: the one in the setup profile the
   * worktree was created with, when that profile loads, has one, and may run.
   */
  private async findSetupProfileCleanup(
    worktreeInfo: WorktreeSessionInfo,
    sessions: SessionIndexEntry[]
  ): Promise<WorktreeSetupProfileFile | undefined> {
    const profileId = WorktreeLifecycleManager.findSetupProfileId(
      sessions,
      worktreeInfo.path
    );
    if (!profileId) {
      return;
    }

    let profile;
    try {
      ({ file: profile } = loadProfile(
        { cwd: worktreeInfo.repoRoot },
        profileId
      ));
    } catch (error) {
      logWarn('[Daemon] Worktree failed to load setup profile for cleanup', {
        externalId: profileId,
        errorName: getErrorName(error),
      });
      return;
    }

    if (!profile.cleanupScript) {
      return;
    }

    try {
      await assertProfileExecutionAllowed(profile, worktreeInfo.repoRoot);
    } catch (error) {
      logWarn('[Daemon] Worktree skipping setup profile cleanup', {
        externalId: profileId,
        errorName: getErrorName(error),
      });
      return;
    }
    return profile;
  }

  /**
   * Run the cleanup script of the setup profile a worktree was created with,
   * while the worktree still exists, to tear down whatever the setup script
   * started. Cleanup is best-effort: a failing script must not block removal.
   */
  private async runSetupProfileCleanup(
    context: IAuthedDaemonConnection,
    worktreeInfo: WorktreeSessionInfo,
    profile: WorktreeSetupProfileFile
  ): Promise<void> {
    logInfo('[Daemon] Worktree running setup profile cleanup', {
      externalId: profile.id,
    });

    try {
      const execResult = await executeProfileCleanup(profile, {
        cwd: worktreeInfo.path,
        repoRoot: worktreeInfo.repoRoot,
        env: this.deps.buildProfileEnv(context),
        loginPath: await this.deps.resolveLoginPath?.(),
      });
      if (!execResult.success) {
        logWarn('[Daemon] Worktree cleanup script failed', {
          externalId: profile.id,
          count: execResult.exitCode,
        });
      }
    } catch (error) {
      logWarn('[Daemon] Worktree cleanup script errored', {
        externalId: profile.id,
        errorName: getErrorName(error),
      });
    }
  }

  // ---------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------

  /**
   * Snapshot of the session index. Entries are copied because the best-effort
   * passes annotate them (backfilled worktree metadata, archive timestamps) and
   * must not mutate the objects the shared cache handed out.
   */
  private async loadSessions(): Promise<SessionIndexEntry[]> {
    return (await sessionIndexCache.getAll()).map((session) => ({
      ...session,
    }));
  }

  /**
   * Every session on disk, read from its own files, which an unattended
   * deletion needs before it may call a worktree unreferenced. A session
   * whose settings cannot be used counts as an open one wherever it runs, so
   * it holds its own worktree and no other. Rejects when the inventory could
   * not account for every file.
   */
  private async readSessionInventory(): Promise<InventoriedSession[]> {
    const inventory = await sessionIndexCache.readInventory();
    this.reportInventoryFindings(inventory);
    return inventory.sessions;
  }

  /**
   * Report how many session files the inventory met in each state it reads
   * past, one line per state. Each pass that takes an inventory finds the
   * same files, so the report only goes out when the breakdown changes.
   */
  private reportInventoryFindings({
    findings,
    fileCount,
  }: SessionInventory): void {
    const breakdown = describeCounts(findings);
    if (breakdown === this.reportedInventoryFindings) {
      return;
    }
    this.reportedInventoryFindings = breakdown;
    for (const [reason, count] of findings) {
      logInfo('[Daemon] Session inventory met unusable session files', {
        reason,
        count,
        totalCount: fileCount,
      });
    }
  }

  /**
   * Keep a checkout an unattended teardown found a reason to keep, and log
   * which; the outcome maps it onto its shared vocabulary.
   */
  private preserveFor(
    worktreePath: string,
    blocker:
      | EphemeralProvenanceGap.PersistentRecorded
      | 'local_commits'
      | 'open_pull_request'
  ): TeardownWorktreeResult {
    this.guard.markPreserved(worktreePath);
    logInfo(
      blocker === EphemeralProvenanceGap.PersistentRecorded
        ? '[Daemon] Preserved worktree recorded persistent'
        : '[Daemon] Preserved worktree holding work',
      { reason: blocker }
    );
    return {
      archivedSessionIds: [],
      cleanupResult: { removed: false, reason: 'in_use' },
    };
  }

  /**
   * Whether a session on record for the checkout, in `sessions` or the live
   * registry, recorded it persistent.
   */
  private isRecordedPersistent(
    worktreePath: string,
    sessions: SessionIndexEntry[]
  ): boolean {
    const normalized = normalizeWorktreePath(worktreePath);
    for (const source of [
      sessions,
      this.deps.registry.getAllSessionsWithStates(),
    ]) {
      for (const session of source) {
        if (
          session.worktree?.lifecycle === WorktreeLifecycle.Persistent &&
          session.worktree.path &&
          normalizeWorktreePath(session.worktree.path) === normalized
        ) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Whether the branch's commits keep the checkout: its pull request is still
   * open, or the checkout holds commits no remote has. The pull request
   * lookup waits on the network, so the commit count follows it and sees a
   * commit made meanwhile. The working tree is not part of this reading.
   */
  private async findCommitBlocker(
    worktreeInfo: WorktreeSessionInfo
  ): Promise<'local_commits' | 'open_pull_request' | undefined> {
    const remote = worktreeInfo.branch
      ? await resolveBranchRemote(worktreeInfo.repoRoot, worktreeInfo.branch)
      : undefined;
    const pullRequest =
      worktreeInfo.branch && remote
        ? await this.deps.lookUpBranchPullRequest({
            cwd: worktreeInfo.path,
            branch: worktreeInfo.branch,
            remote,
          })
        : undefined;
    if (pullRequest?.state === 'open') {
      return 'open_pull_request';
    }
    if (
      await WorktreeLifecycleManager.hasLocalCommits(
        worktreeInfo,
        remote,
        pullRequest?.state === 'merged' ? pullRequest.headSha : undefined
      )
    ) {
      return 'local_commits';
    }
    return undefined;
  }

  /**
   * Check for commits no remote has beyond the merged pull request's head,
   * the cached upstream, or the setup snapshot baseline, or failing all of
   * them, any commits no remote has. An unknown count cannot prove the
   * checkout holds nothing unpublished, so it counts as holding work.
   */
  private static async hasLocalCommits(
    worktreeInfo: WorktreeSessionInfo,
    remote: string | undefined,
    mergedHeadSha: string | undefined
  ): Promise<boolean> {
    const localCommits = await countWorktreeLocalCommits({
      worktreePath: worktreeInfo.path,
      ...(mergedHeadSha ? { mergedHeadSha } : {}),
      ...(worktreeInfo.branch && remote
        ? {
            upstreamRef: `refs/remotes/${remote}/${worktreeInfo.branch}`,
          }
        : {}),
    });
    return localCommits === undefined || localCommits > 0;
  }

  /**
   * What the checkout's changes read as right now, or nothing when they
   * cannot be read, which a teardown treats as changed so it preserves the
   * worktree.
   */
  private async readChangesFingerprint(
    worktreePath: string
  ): Promise<string | undefined> {
    try {
      return await readWorktreeChangesFingerprint(worktreePath);
    } catch (error) {
      logWarn('[Daemon] Failed to read worktree changes', {
        errorName: getErrorName(error),
      });
      return undefined;
    }
  }
}
